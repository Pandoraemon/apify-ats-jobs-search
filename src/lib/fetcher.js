import https from 'node:https';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { boardApiUrl, stripHtml } from './normalizer.js';

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createHttpAgent(maxSockets = 24) {
  return new https.Agent({ keepAlive: true, maxSockets });
}

export function fetchRaw(url, { agent, etag = null, timeoutMs = 15000, maxBytes = 25 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const headers = {
      Accept: 'application/json, application/gzip, */*',
      'Accept-Encoding': 'gzip, br',
      'User-Agent': 'ATSJobsSearchAPI/1.0 (+https://apify.com/pandoraemon/ats-jobs-search-api)',
    };
    if (etag) headers['If-None-Match'] = etag;

    const req = https.get(url, { agent, headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && res.statusCode !== 304) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        if (!nextUrl.startsWith('https://')) return finish({ status: 400, wireBytes: 0, buffer: null, etag: null });
        return fetchRaw(nextUrl, { agent, etag, timeoutMs, maxBytes }).then(finish);
      }
      if (res.statusCode === 304) {
        res.resume();
        return finish({ status: 304, wireBytes: 0, buffer: null, etag: res.headers.etag || etag });
      }
      let wireBytes = 0;
      const chunks = [];
      res.on('data', (c) => {
        wireBytes += c.length;
        if (wireBytes <= maxBytes) chunks.push(c);
        else { req.destroy(); finish({ status: 413, wireBytes, buffer: null, etag: null }); }
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let body = raw;
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') body = zlib.gunzipSync(raw);
          else if (enc === 'br') body = zlib.brotliDecompressSync(raw);
          else if (enc === 'deflate') body = zlib.inflateSync(raw);
        } catch {
          return finish({ status: 599, wireBytes, buffer: null, etag: null });
        }
        finish({
          status: res.statusCode,
          wireBytes,
          buffer: body,
          etag: res.headers.etag || null,
          retryAfter: Number(res.headers['retry-after'] || 0) || 0,
        });
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); finish({ status: 0, wireBytes: 0, buffer: null, etag: null }); });
    req.on('error', () => finish({ status: 0, wireBytes: 0, buffer: null, etag: null }));
  });
}

export async function fetchBoardJson(ats, slug, { agent, etag = null, maxRetries = 2 } = {}) {
  const url = boardApiUrl(ats, slug);
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const r = await fetchRaw(url, { agent, etag, timeoutMs: 15000 });
    if (r.status === 304) return { status: 304, wireBytes: 0, etag: r.etag, data: null };
    if (r.status === 200 && r.buffer) {
      try {
        return { status: 200, wireBytes: r.wireBytes, etag: r.etag, data: JSON.parse(r.buffer.toString('utf8')) };
      } catch {
        return { status: 599, wireBytes: r.wireBytes, etag: null, data: null };
      }
    }
    if ((r.status === 406 || r.status === 429 || r.status >= 500 || r.status === 0) && attempt < maxRetries) {
      const waitMs = r.retryAfter > 0 ? Math.min(r.retryAfter * 1000, 30000) : (attempt + 1) * 4000;
      await sleep(waitMs);
      continue;
    }
    return { status: r.status, wireBytes: r.wireBytes || 0, etag: null, data: null };
  }
  return { status: 0, wireBytes: 0, etag: null, data: null };
}

// Stream a gzipped NDJSON (or legacy JSON array) URL with O(1) memory (<40 MB even for 500k jobs)
export function streamIndexUrl(url, onRecord, { agent, timeoutMs = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      agent,
      headers: {
        Accept: 'application/gzip, application/x-ndjson, application/json, */*',
        'User-Agent': 'ATSJobsSearchAPI/1.0',
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return streamIndexUrl(new URL(res.headers.location, url).toString(), onRecord, { agent, timeoutMs }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Failed to load index shard (HTTP ${res.statusCode})`));
      }

      let wireBytes = 0;
      let scannedCount = 0;
      res.on('data', (c) => { wireBytes += c.length; });

      // Apify KV records stored with application/gzip may already be gzip bytes
      const gunzip = zlib.createGunzip();
      res.pipe(gunzip);

      const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const s = line.trim();
        if (!s) return;
        if (s.startsWith('[')) {
          // Backwards compatibility for legacy JSON array shard
          try {
            const arr = JSON.parse(s);
            for (const item of arr) {
              scannedCount++;
              onRecord(item);
            }
          } catch {}
          return;
        }
        try {
          const obj = JSON.parse(s);
          scannedCount++;
          onRecord(obj);
        } catch {}
      });
      rl.on('close', () => resolve({ scannedCount, wireBytes }));
      gunzip.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('Index shard stream timeout')); });
    req.on('error', reject);
  });
}

export async function enrichDescriptions(jobs, { agent, maxJobs = 100 } = {}) {
  const target = jobs.slice(0, maxJobs);
  const ashbyCache = new Map();
  const leverCache = new Map();

  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= target.length) break;
      const job = target[i];
      if (job.descriptionText) continue;
      const rawId = job.jobId.split(':').slice(2).join(':');
      try {
        if (job.ats === 'greenhouse') {
          const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(job.companySlug)}/jobs/${encodeURIComponent(rawId)}`;
          const r = await fetchRaw(url, { agent, timeoutMs: 10000 });
          if (r.status === 200 && r.buffer) {
            const j = JSON.parse(r.buffer.toString('utf8'));
            job.descriptionText = stripHtml(j.content);
          }
          await sleep(180);
        } else if (job.ats === 'ashby') {
          let map = ashbyCache.get(job.companySlug);
          if (!map) {
            const r = await fetchBoardJson('ashby', job.companySlug, { agent, maxRetries: 1 });
            map = new Map();
            if (r.status === 200 && Array.isArray(r.data?.jobs)) {
              for (const x of r.data.jobs) map.set(String(x.id), x.descriptionPlain || stripHtml(x.descriptionHtml));
            }
            ashbyCache.set(job.companySlug, map);
          }
          job.descriptionText = map.get(rawId) ? String(map.get(rawId)).slice(0, 12000) : null;
        } else if (job.ats === 'lever') {
          let map = leverCache.get(job.companySlug);
          if (!map) {
            const r = await fetchBoardJson('lever', job.companySlug, { agent, maxRetries: 1 });
            map = new Map();
            if (r.status === 200 && Array.isArray(r.data)) {
              for (const x of r.data) map.set(String(x.id), x.descriptionPlain || stripHtml(x.description));
            }
            leverCache.set(job.companySlug, map);
          }
          job.descriptionText = map.get(rawId) ? String(map.get(rawId)).slice(0, 12000) : null;
        }
      } catch {
        // leave null on error
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, () => worker()));
  return jobs;
}
