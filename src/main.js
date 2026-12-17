import crypto from 'node:crypto';
import { Actor, log } from 'apify';
import { runIndexer } from './indexer.js';
import { createHttpAgent, enrichDescriptions, fetchBoardJson, fetchGzipJsonUrl, fetchRaw } from './lib/fetcher.js';
import { normalizeBoardJobs, parseDirectBoard } from './lib/normalizer.js';
import { filterAndRankJobs, selectShardName } from './lib/search.js';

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

    let rawRecords = [];
    let isCompact = true;
    let mode = 'index';
    let shardUsed = null;
    let indexUpdatedAt = null;
    let activeCompaniesCount = null;

    if (directBoards.length > 0) {
      mode = 'direct';
      isCompact = false;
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
            rawRecords.push(...normalizeBoardJobs(b.ats, b.slug, r.data));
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

      log.info(`Loading pre-indexed ATS shard "${shardUsed}"...`);
      const [{ data }, metaRes] = await Promise.all([
        fetchGzipJsonUrl(shardUrl, { agent }),
        process.env.INDEX_META_URL ? fetchRaw(process.env.INDEX_META_URL, { agent, timeoutMs: 8000 }) : Promise.resolve(null),
      ]);
      rawRecords = Array.isArray(data) ? data : [];
      if (metaRes?.status === 200 && metaRes.buffer) {
        try {
          const meta = JSON.parse(metaRes.buffer.toString('utf8'));
          indexUpdatedAt = meta.updatedAt || null;
          activeCompaniesCount = meta.activeCompaniesWithOpenJobs || null;
        } catch {}
      }
    }

    // Optional incremental seen-IDs deduplication stored in the caller's own KV store
    let seenStore = null;
    let seenKey = null;
    let seenSet = null;
    if (input.onlyNewSinceLastRun) {
      const storeName = String(input.stateName || 'ats-jobs-seen-state').replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 63) || 'ats-jobs-seen-state';
      seenStore = await Actor.openKeyValueStore(storeName);
      seenKey = queryStateKey(input);
      const prevIds = (await seenStore.getValue(seenKey)) || [];
      seenSet = new Set(Array.isArray(prevIds) ? prevIds : []);
    }

    const { totalMatched, items } = filterAndRankJobs(rawRecords, input, { isCompact, seenIds: seenSet });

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
        // On non-PPE local test runs, chargedCount may be 0 while chargeLimitReached is false -> emit all items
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
      scannedJobs: rawRecords.length,
      totalMatched,
      returnedJobs: toEmit.length,
      chargedCount,
      chargeLimitReached,
      onlyNewSinceLastRun: Boolean(input.onlyNewSinceLastRun),
      invalidDirectBoardsSkipped: invalidDirectCount,
      durationMs: Date.now() - t0,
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
