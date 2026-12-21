import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { Actor, log } from 'apify';
import { createHttpAgent, fetchBoardJson, sleep } from './lib/fetcher.js';
import { normalizeBoardJobs, toCompact } from './lib/normalizer.js';

const BOARDS_PATH = new URL('../data/boards.json', import.meta.url);

// Stream-read gzipped NDJSON cache (boardKey \t jsonArrayLine) into a low-RAM Map<boardKey, Buffer>
async function loadProviderBoardCache(buf) {
  const map = new Map();
  if (!buf || buf.length === 0) return map;
  const tmp = path.join(os.tmpdir(), `cache-${Date.now()}-${Math.random().toString(36).slice(2)}.gz`);
  fs.writeFileSync(tmp, buf);
  try {
    const stream = (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)
      ? fs.createReadStream(tmp).pipe(zlib.createGunzip())
      : fs.createReadStream(tmp);
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const tab = line.indexOf('\t');
      if (tab > 0) {
        const key = line.slice(0, tab);
        const ndjsonChunk = line.slice(tab + 1); // compact JSON array string of compact jobs
        map.set(key, Buffer.from(ndjsonChunk, 'utf8'));
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return map;
}

function gzipFileToBuffer(filePath, level = 9) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const gz = zlib.createGzip({ level });
    gz.on('data', (c) => chunks.push(c));
    gz.on('end', () => resolve(Buffer.concat(chunks)));
    gz.on('error', reject);
    fs.createReadStream(filePath).on('error', reject).pipe(gz);
  });
}

export async function runIndexer() {
  const t0 = Date.now();
  const input = (await Actor.getInput()) || {};
  const storeName = process.env.INDEX_STORE_NAME || input.storeName || 'ats-jobs-live-index';
  const maxBoardsPerAts = Number(input.maxBoardsPerAts) > 0 ? Number(input.maxBoardsPerAts) : Infinity;

  const boardsData = JSON.parse(fs.readFileSync(BOARDS_PATH, 'utf8'));
  const kv = await Actor.openKeyValueStore(storeName);

  const prevEtags = (await kv.getValue('etags')) || {};
  const goneCounts = (await kv.getValue('gone-counts')) || {};
  const nextEtags = { ...prevEtags };
  const nextGone = { ...goneCounts };

  const now = new Date();
  const nowDate = now.toISOString().slice(0, 10);
  const cutoff24h = new Date(now.getTime() - 2 * 86400 * 1000).toISOString().slice(0, 10);
  const cutoff7d = new Date(now.getTime() - 8 * 86400 * 1000).toISOString().slice(0, 10);

  // Ephemeral disk NDJSON streams -> O(1) V8 heap regardless of total job count!
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-idx-'));
  const allPath = path.join(workDir, 'jobs-all.ndjson');
  const d7Path = path.join(workDir, 'jobs-7d.ndjson');
  const h24Path = path.join(workDir, 'jobs-24h.ndjson');

  const allStream = fs.createWriteStream(allPath);
  const d7Stream = fs.createWriteStream(d7Path);
  const h24Stream = fs.createWriteStream(h24Path);

  const countsByAts = { greenhouse: 0, ashby: 0, lever: 0 };
  const countsByShard = { h24: 0, d7: 0, all: 0 };
  let activeCompanies = 0;

  function emitCompactJobs(ats, compactJobs) {
    if (!compactJobs || compactJobs.length === 0) return;
    activeCompanies++;
    countsByAts[ats] += compactJobs.length;
    for (const j of compactJobs) {
      const line = JSON.stringify(j) + '\n';
      allStream.write(line);
      countsByShard.all++;
      const effDate = j.p || j.fs || nowDate;
      if (effDate >= cutoff7d) {
        d7Stream.write(line);
        countsByShard.d7++;
        if (effDate >= cutoff24h) {
          h24Stream.write(line);
          countsByShard.h24++;
        }
      }
    }
  }

  // Run one provider at a time OR stream each provider to its own disk cache file so V8 heap stays <150 MB
  async function crawlProvider(ats, slugs, { concurrency, baseDelayMs }) {
    const cacheKey = `cache-${ats}-ndjson-gz`;
    const prevCache = await loadProviderBoardCache(await kv.getValue(cacheKey));
    const outCachePath = path.join(workDir, `cache-${ats}.ndjson`);
    const outCacheStream = fs.createWriteStream(outCachePath);

    const activeSlugs = slugs
      .filter((s) => (nextGone[`${ats}:${s}`] || 0) < 3)
      .slice(0, maxBoardsPerAts);

    const st = {
      ats,
      total: activeSlugs.length,
      skippedGone: slugs.length - activeSlugs.length,
      s200: 0,
      s304: 0,
      s404: 0,
      rateLimited: 0,
      errors: 0,
      wireBytes: 0,
      jobs: 0,
    };

    const agent = createHttpAgent(Math.max(8, concurrency * 2));
    let idx = 0;
    let dynamicDelayMs = baseDelayMs;
    const pStart = Date.now();

    async function worker() {
      while (true) {
        const i = idx++;
        if (i >= activeSlugs.length) break;
        const slug = activeSlugs[i];
        const key = `${ats}:${slug}`;
        const prevBuf = prevCache.get(key);
        const etag = prevEtags[key] && prevBuf ? prevEtags[key] : null;

        const r = await fetchBoardJson(ats, slug, { agent, etag, maxRetries: 2 });
        st.wireBytes += r.wireBytes || 0;

        if (r.status === 200 && r.data) {
          st.s200++;
          delete nextGone[key];
          if (r.etag) nextEtags[key] = r.etag;
          const compact = normalizeBoardJobs(ats, slug, r.data, null, nowDate).map(toCompact);
          if (compact.length > 0) {
            emitCompactJobs(ats, compact);
            outCacheStream.write(`${key}\t${JSON.stringify(compact)}\n`);
            st.jobs += compact.length;
          }
          // Release previous cache buffer immediately to help GC
          prevCache.delete(key);
        } else if (r.status === 304 && prevBuf) {
          st.s304++;
          delete nextGone[key];
          try {
            const compact = JSON.parse(prevBuf.toString('utf8'));
            emitCompactJobs(ats, compact);
            outCacheStream.write(`${key}\t${prevBuf.toString('utf8')}\n`);
            st.jobs += compact.length;
          } catch {}
          prevCache.delete(key);
        } else if (r.status === 404 || r.status === 410) {
          st.s404++;
          nextGone[key] = (nextGone[key] || 0) + 1;
          if (nextGone[key] >= 3) delete nextEtags[key];
          prevCache.delete(key);
        } else if (r.status === 406 || r.status === 429) {
          st.rateLimited++;
          dynamicDelayMs = Math.min(dynamicDelayMs + 120, 1500);
          // Preserve cached jobs if temporarily rate-limited
          if (prevBuf) {
            try {
              const compact = JSON.parse(prevBuf.toString('utf8'));
              emitCompactJobs(ats, compact);
              outCacheStream.write(`${key}\t${prevBuf.toString('utf8')}\n`);
              st.jobs += compact.length;
            } catch {}
          }
          await sleep(4000);
        } else {
          st.errors++;
          if (prevBuf) {
            try {
              const compact = JSON.parse(prevBuf.toString('utf8'));
              emitCompactJobs(ats, compact);
              outCacheStream.write(`${key}\t${prevBuf.toString('utf8')}\n`);
              st.jobs += compact.length;
            } catch {}
          }
        }

        if ((i + 1) % 500 === 0) {
          const rssMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
          log.info(`[${ats}] progress ${i + 1}/${activeSlugs.length} | 200=${st.s200} 304=${st.s304} 404=${st.s404} rl=${st.rateLimited} jobs=${st.jobs} rss=${rssMB}MB`);
        }
        if (dynamicDelayMs > 0) await sleep(dynamicDelayMs);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    agent.destroy();
    prevCache.clear();
    await new Promise((res) => outCacheStream.end(res));

    const gzCache = await gzipFileToBuffer(outCachePath, 6);
    await kv.setValue(cacheKey, gzCache, { contentType: 'application/gzip' });
    fs.rmSync(outCachePath, { force: true });

    st.sec = +((Date.now() - pStart) / 1000).toFixed(1);
    return st;
  }

  try {
    log.info(`Starting streaming daily ATS index refresh into KV store "${storeName}" (sequential providers for low peak RAM)...`);
    // Run providers sequentially so only one provider's ETag board cache is in memory at a time (<180 MB RSS at 512 MB)
    const stGh = await crawlProvider('greenhouse', boardsData.greenhouse, { concurrency: 3, baseDelayMs: 220 });
    const stAsh = await crawlProvider('ashby', boardsData.ashby, { concurrency: 3, baseDelayMs: 200 });
    const stLev = await crawlProvider('lever', boardsData.lever, { concurrency: 4, baseDelayMs: 70 });

    await Promise.all([
      new Promise((res) => allStream.end(res)),
      new Promise((res) => d7Stream.end(res)),
      new Promise((res) => h24Stream.end(res)),
    ]);

    log.info('Gzip-compressing sharded NDJSON files from disk...', { activeCompanies, countsByShard, countsByAts });
    const [gz24h, gz7d, gzAll] = await Promise.all([
      gzipFileToBuffer(h24Path, 9),
      gzipFileToBuffer(d7Path, 9),
      gzipFileToBuffer(allPath, 9),
    ]);

    const meta = {
      updatedAt: now.toISOString(),
      format: 'ndjson.gz',
      source: boardsData.source,
      totalCatalogCompanies: boardsData.greenhouse.length + boardsData.ashby.length + boardsData.lever.length,
      activeCompaniesWithOpenJobs: activeCompanies,
      totalJobs: countsByShard.all,
      countsByAts,
      countsByShard,
      shardSizesKB: {
        h24: +(gz24h.length / 1024).toFixed(1),
        d7: +(gz7d.length / 1024).toFixed(1),
        all: +(gzAll.length / 1024).toFixed(1),
      },
      providers: [stGh, stAsh, stLev],
      wallSec: +((Date.now() - t0) / 1000).toFixed(1),
      totalWireMB: +((stGh.wireBytes + stAsh.wireBytes + stLev.wireBytes) / 1024 / 1024).toFixed(2),
    };

    // Publish shards first, then meta.json atomically
    await kv.setValue('jobs-24h.json.gz', gz24h, { contentType: 'application/gzip' });
    await kv.setValue('jobs-7d.json.gz', gz7d, { contentType: 'application/gzip' });
    await kv.setValue('jobs-all.json.gz', gzAll, { contentType: 'application/gzip' });
    await kv.setValue('meta.json', meta);
    await kv.setValue('etags', nextEtags);
    await kv.setValue('gone-counts', nextGone);

    await Actor.setValue('OUTPUT', meta);
    log.info('Daily ATS index refresh complete.', meta);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
