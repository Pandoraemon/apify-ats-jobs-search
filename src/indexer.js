import fs from 'node:fs';
import zlib from 'node:zlib';
import { Actor, log } from 'apify';
import { createHttpAgent, fetchBoardJson, sleep } from './lib/fetcher.js';
import { normalizeBoardJobs, toCompact } from './lib/normalizer.js';

const BOARDS_PATH = new URL('../data/boards.json', import.meta.url);

function loadJsonGz(buf) {
  if (!buf) return null;
  const raw = (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) ? zlib.gunzipSync(buf) : buf;
  return JSON.parse(raw.toString('utf8'));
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
  const prevFirstSeen = loadJsonGz(await kv.getValue('first-seen-gz')) || {};
  const prevJobsByBoard = loadJsonGz(await kv.getValue('jobs-by-board-gz')) || {};

  const nextEtags = { ...prevEtags };
  const nextGone = { ...goneCounts };
  const nextJobsByBoard = { ...prevJobsByBoard };
  const nextFirstSeen = {};

  const now = new Date();
  const nowDate = now.toISOString().slice(0, 10);
  const cutoff24h = new Date(now.getTime() - 2 * 86400 * 1000).toISOString().slice(0, 10);
  const cutoff7d = new Date(now.getTime() - 8 * 86400 * 1000).toISOString().slice(0, 10);

  const agent = createHttpAgent(20);

  async function crawlProvider(ats, slugs, { concurrency, baseDelayMs }) {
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

    let idx = 0;
    let dynamicDelayMs = baseDelayMs;
    const pStart = Date.now();

    async function worker() {
      while (true) {
        const i = idx++;
        if (i >= activeSlugs.length) break;
        const slug = activeSlugs[i];
        const key = `${ats}:${slug}`;
        const etag = prevEtags[key] && prevJobsByBoard[key] ? prevEtags[key] : null;

        const r = await fetchBoardJson(ats, slug, { agent, etag, maxRetries: 2 });
        st.wireBytes += r.wireBytes || 0;

        if (r.status === 200 && r.data) {
          st.s200++;
          delete nextGone[key];
          if (r.etag) nextEtags[key] = r.etag;
          const normalized = normalizeBoardJobs(ats, slug, r.data, prevFirstSeen, nowDate);
          nextJobsByBoard[key] = normalized.map(toCompact);
          st.jobs += normalized.length;
        } else if (r.status === 304) {
          st.s304++;
          delete nextGone[key];
          st.jobs += (nextJobsByBoard[key]?.length || 0);
        } else if (r.status === 404 || r.status === 410) {
          st.s404++;
          nextGone[key] = (nextGone[key] || 0) + 1;
          if (nextGone[key] >= 3) {
            delete nextJobsByBoard[key];
            delete nextEtags[key];
          }
        } else if (r.status === 406 || r.status === 429) {
          st.rateLimited++;
          dynamicDelayMs = Math.min(dynamicDelayMs + 150, 1500);
          await sleep(5000);
        } else {
          st.errors++;
        }

        if ((i + 1) % 500 === 0) {
          log.info(`[${ats}] progress ${i + 1}/${activeSlugs.length} | 200=${st.s200} 304=${st.s304} 404=${st.s404} rl=${st.rateLimited} jobs=${st.jobs}`);
        }
        if (dynamicDelayMs > 0) await sleep(dynamicDelayMs);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    st.sec = +((Date.now() - pStart) / 1000).toFixed(1);
    return st;
  }

  log.info(`Starting daily ATS index refresh into KV store "${storeName}"...`);
  const [stGh, stAsh, stLev] = await Promise.all([
    crawlProvider('greenhouse', boardsData.greenhouse, { concurrency: 2, baseDelayMs: 280 }),
    crawlProvider('ashby', boardsData.ashby, { concurrency: 3, baseDelayMs: 220 }),
    crawlProvider('lever', boardsData.lever, { concurrency: 5, baseDelayMs: 60 }),
  ]);
  agent.destroy();

  // Build sharded indexes & update firstSeenAt only for live jobs (auto-prunes closed jobs)
  const allJobs = [];
  const jobs24h = [];
  const jobs7d = [];
  const countsByAts = { greenhouse: 0, ashby: 0, lever: 0 };
  let activeCompanies = 0;

  for (const [boardKey, jobs] of Object.entries(nextJobsByBoard)) {
    if (!Array.isArray(jobs) || jobs.length === 0) continue;
    activeCompanies++;
    const ats = boardKey.startsWith('greenhouse:') ? 'greenhouse' : boardKey.startsWith('ashby:') ? 'ashby' : 'lever';
    countsByAts[ats] += jobs.length;

    for (const j of jobs) {
      const fs = prevFirstSeen[j.id] || j.fs || j.p || nowDate;
      nextFirstSeen[j.id] = fs;
      if (fs !== j.p) j.fs = fs;
      allJobs.push(j);
      const effDate = j.p || fs;
      if (effDate >= cutoff24h || fs >= cutoff24h) jobs24h.push(j);
      if (effDate >= cutoff7d || fs >= cutoff7d) jobs7d.push(j);
    }
  }

  const meta = {
    updatedAt: now.toISOString(),
    source: boardsData.source,
    totalCatalogCompanies: boardsData.greenhouse.length + boardsData.ashby.length + boardsData.lever.length,
    activeCompaniesWithOpenJobs: activeCompanies,
    totalJobs: allJobs.length,
    countsByAts,
    countsByShard: {
      h24: jobs24h.length,
      d7: jobs7d.length,
      all: allJobs.length,
    },
    providers: [stGh, stAsh, stLev],
    wallSec: +((Date.now() - t0) / 1000).toFixed(1),
    totalWireMB: +((stGh.wireBytes + stAsh.wireBytes + stLev.wireBytes) / 1024 / 1024).toFixed(2),
  };

  log.info('Compressing and publishing sharded index files...', {
    activeCompanies,
    totalJobs: allJobs.length,
    h24: jobs24h.length,
    d7: jobs7d.length,
  });

  const gzAll = zlib.gzipSync(Buffer.from(JSON.stringify(allJobs)), { level: 9 });
  const gz7d = zlib.gzipSync(Buffer.from(JSON.stringify(jobs7d)), { level: 9 });
  const gz24h = zlib.gzipSync(Buffer.from(JSON.stringify(jobs24h)), { level: 9 });
  const gzByBoard = zlib.gzipSync(Buffer.from(JSON.stringify(nextJobsByBoard)), { level: 6 });
  const gzFirstSeen = zlib.gzipSync(Buffer.from(JSON.stringify(nextFirstSeen)), { level: 6 });

  meta.shardSizesKB = {
    h24: +(gz24h.length / 1024).toFixed(1),
    d7: +(gz7d.length / 1024).toFixed(1),
    all: +(gzAll.length / 1024).toFixed(1),
  };

  // Write index shards first, then meta.json last as commit marker
  await kv.setValue('jobs-24h.json.gz', gz24h, { contentType: 'application/gzip' });
  await kv.setValue('jobs-7d.json.gz', gz7d, { contentType: 'application/gzip' });
  await kv.setValue('jobs-all.json.gz', gzAll, { contentType: 'application/gzip' });
  await kv.setValue('meta.json', meta);

  // Persist incremental crawler cache
  await kv.setValue('etags', nextEtags);
  await kv.setValue('gone-counts', nextGone);
  await kv.setValue('first-seen-gz', gzFirstSeen, { contentType: 'application/gzip' });
  await kv.setValue('jobs-by-board-gz', gzByBoard, { contentType: 'application/gzip' });

  await Actor.setValue('OUTPUT', meta);
  log.info('Daily ATS index refresh complete.', meta);
}
