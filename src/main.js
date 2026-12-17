import crypto from 'node:crypto';
import { Actor, log } from 'apify';
import { runIndexer } from './indexer.js';
import { createHttpAgent, enrichDescriptions, fetchBoardJson, fetchRaw, streamIndexUrl } from './lib/fetcher.js';
import { normalizeBoardJobs, parseDirectBoard } from './lib/normalizer.js';
import { createJobCollector, selectShardName } from './lib/search.js';

function getShardUrl(shard) {
  if (shard === '24h' && process.env.INDEX_24H_URL) return process.env.INDEX_24H_URL;
  if (shard === '7d' && process.env.INDEX_7D_URL) return process.env.INDEX_7D_URL;
  return process.env.INDEX_ALL_URL || '';
}

function queryStateKey(input) {
  const sig = JSON.stringify({
    k: input.keywords || [],
    ex: input.excludeKeywords || [],
    co: input.companies || [],
    loc: input.locations || [],
    rem: Boolean(input.remoteOnly),
    wp: input.workplaceTypes || [],
    sen: input.seniorityLevels || [],
    dep: input.departments || [],
    ats: input.atsPlatforms || [],
    sal: input.minSalaryUsd || null,
    db: input.directBoards || [],
  });
  return 'seen-' + crypto.createHash('sha256').update(sig).digest('hex').slice(0, 16);
}

async function runPublicSearch() {
  const t0 = Date.now();
  const input = (await Actor.getInput()) || {};
  const agent = createHttpAgent(16);

  try {
    const directBoards = Array.isArray(input.directBoards) ? input.directBoards.map(parseDirectBoard).filter(Boolean) : [];
    const invalidDirectCount = Array.isArray(input.directBoards) ? input.directBoards.length - directBoards.length : 0;

    // Optional incremental seen-IDs deduplication (supports explicit excludeJobIds + named KV store when permissions allow)
    let seenStore = null;
    let seenKey = null;
    let seenSet = Array.isArray(input.excludeJobIds) && input.excludeJobIds.length > 0
      ? new Set(input.excludeJobIds.map((x) => String(x)))
      : null;
    let kvStateWarning = null;
    if (input.onlyNewSinceLastRun) {
      try {
        const storeName = String(input.stateName || 'ats-jobs-seen-state').replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 63) || 'ats-jobs-seen-state';
        seenStore = await Actor.openKeyValueStore(storeName);
        seenKey = queryStateKey(input);
        const prevIds = (await seenStore.getValue(seenKey)) || [];
        if (!seenSet) seenSet = new Set();
        if (Array.isArray(prevIds)) {
          for (const id of prevIds) seenSet.add(id);
        }
      } catch (err) {
        kvStateWarning = 'Named KV state unavailable under LIMITED_PERMISSIONS; use postedWithin="24h" or pass excludeJobIds for deduplication.';
        log.warning(kvStateWarning, { detail: err?.message });
        seenStore = null;
      }
    }

    let mode = 'index';
    let shardUsed = null;
    let indexUpdatedAt = null;
    let activeCompaniesCount = null;
    let scannedJobs = 0;
    let collector;

    if (directBoards.length > 0) {
      mode = 'direct';
      collector = createJobCollector(input, { isCompact: false, seenIds: seenSet });
      const dedup = [...new Map(directBoards.map((b) => [`${b.ats}:${b.slug}`, b])).values()].slice(0, 100);
      log.info(`Direct live mode: crawling ${dedup.length} employer ATS board(s)...`);

      let idx = 0;
      async function worker() {
        while (true) {
          const i = idx++;
          if (i >= dedup.length) break;
          const b = dedup[i];
          const r = await fetchBoardJson(b.ats, b.slug, { agent, maxRetries: 1 });
          if (r.status === 200 && r.data) {
            const jobs = normalizeBoardJobs(b.ats, b.slug, r.data);
            scannedJobs += jobs.length;
            for (const j of jobs) collector.add(j);
          }
        }
      }
      await Promise.all(Array.from({ length: 4 }, () => worker()));
      activeCompaniesCount = dedup.length;
    } else {
      shardUsed = selectShardName(input.postedWithin || '7d');
      const shardUrl = getShardUrl(shardUsed);
      if (!shardUrl) {
        throw new Error('Search index URL is not configured on this Actor build. Please pass directBoards or contact the Actor developer.');
      }

      collector = createJobCollector(input, { isCompact: true, seenIds: seenSet });
      log.info(`Streaming pre-indexed ATS shard "${shardUsed}"...`);

      const [streamStats, metaRes] = await Promise.all([
        streamIndexUrl(shardUrl, (rec) => collector.add(rec), { agent }),
        process.env.INDEX_META_URL ? fetchRaw(process.env.INDEX_META_URL, { agent, timeoutMs: 8000 }) : Promise.resolve(null),
      ]);
      scannedJobs = streamStats.scannedCount;

      if (metaRes?.status === 200 && metaRes.buffer) {
        try {
          const meta = JSON.parse(metaRes.buffer.toString('utf8'));
          indexUpdatedAt = meta.updatedAt || null;
          activeCompaniesCount = meta.activeCompaniesWithOpenJobs || null;
        } catch {}
      }
    }

    const { totalMatched, items } = collector.finalize();

    // Respect Pay-Per-Event maxTotalChargeUsd before optional description fetching & pushing
    let toEmit = items;
    let chargedCount = 0;
    let chargeLimitReached = false;

    if (toEmit.length > 0) {
      const chargeResult = await Actor.charge({ eventName: 'job-result', count: toEmit.length });
      if (chargeResult?.eventChargeLimitReached) {
        chargeLimitReached = true;
      }
      if (typeof chargeResult?.chargedCount === 'number' && chargeResult.chargedCount >= 0) {
        chargedCount = chargeResult.chargedCount;
        if (chargeLimitReached && chargedCount < toEmit.length) {
          toEmit = toEmit.slice(0, chargedCount);
        }
      } else {
        chargedCount = toEmit.length;
      }
    }

    if (input.fetchDescriptions && toEmit.length > 0) {
      log.info(`Fetching full job descriptions for ${Math.min(100, toEmit.length)} matched job(s)...`);
      await enrichDescriptions(toEmit, { agent, maxJobs: 100 });
    }

    if (toEmit.length > 0) {
      await Actor.pushData(toEmit);
    }

    if (seenStore && seenKey && toEmit.length > 0) {
      for (const j of toEmit) seenSet.add(j.jobId);
      const nextList = [...seenSet].slice(-200000);
      await seenStore.setValue(seenKey, nextList);
    }

    const summary = {
      mode,
      shardUsed,
      indexUpdatedAt,
      activeCompaniesIndexed: activeCompaniesCount,
      scannedJobs,
      totalMatched,
      returnedJobs: toEmit.length,
      chargedCount,
      chargeLimitReached,
      onlyNewSinceLastRun: Boolean(input.onlyNewSinceLastRun),
      kvStateWarning,
      invalidDirectBoardsSkipped: invalidDirectCount,
      durationMs: Date.now() - t0,
      peakRssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      generatedAt: new Date().toISOString(),
    };

    await Actor.setValue('OUTPUT', summary);
    log.info('ATS jobs search completed.', summary);
  } finally {
    agent.destroy();
  }
}

await Actor.init();
try {
  if (process.env.ACTOR_MODE === 'indexer') {
    await runIndexer();
  } else {
    await runPublicSearch();
  }
  await Actor.exit();
} catch (err) {
  log.exception(err, 'ATS Jobs Search Actor run failed');
  await Actor.fail(err?.message || 'Actor run failed');
}
