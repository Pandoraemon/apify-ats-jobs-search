import { fromCompact } from './normalizer.js';

function cleanList(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
}

export function cutoffDateFor(postedWithin, now = new Date()) {
  if (!postedWithin || postedWithin === 'all') return null;
  const days = postedWithin === '24h' ? 1 : postedWithin === '7d' ? 7 : postedWithin === '30d' ? 30 : null;
  if (!days) return null;
  return new Date(now.getTime() - days * 86400 * 1000).toISOString().slice(0, 10);
}

export function selectShardName(postedWithin) {
  if (postedWithin === '24h') return '24h';
  if (postedWithin === '7d') return '7d';
  return 'all';
}

// Streaming matcher + bounded collector so memory stays tiny even on broad queries
export function createJobCollector(input = {}, { isCompact = true, seenIds = null, now = new Date() } = {}) {
  const keywords = cleanList(input.keywords).map((phrase) => phrase.split(/\s+/).filter(Boolean));
  const excludeKeywords = cleanList(input.excludeKeywords);
  const companies = cleanList(input.companies);
  const locations = cleanList(input.locations);
  const departments = cleanList(input.departments);
  const atsSet = new Set(cleanList(input.atsPlatforms));
  const wpSet = new Set(cleanList(input.workplaceTypes));
  const senSet = new Set(cleanList(input.seniorityLevels));
  const remoteOnly = Boolean(input.remoteOnly);
  const onlyWithSalary = Boolean(input.onlyWithSalary);
  const minSalaryUsd = Number.isFinite(Number(input.minSalaryUsd)) && Number(input.minSalaryUsd) > 0
    ? Number(input.minSalaryUsd) : null;
  const cutoff = cutoffDateFor(input.postedWithin, now);
  const sortBy = input.sortBy || 'newest';
  const maxResults = Math.min(5000, Math.max(1, Number(input.maxResults) || 50));

  const cmp = (a, b) => {
    if (sortBy === 'salary_desc') {
      return (b.salaryAnnualUsd || 0) - (a.salaryAnnualUsd || 0) || (b.postedAt || '').localeCompare(a.postedAt || '');
    }
    if (sortBy === 'company') {
      return a.company.localeCompare(b.company) || (b.postedAt || '').localeCompare(a.postedAt || '');
    }
    return (b.postedAt || '').localeCompare(a.postedAt || '') || (b.salaryAnnualUsd || 0) - (a.salaryAnnualUsd || 0);
  };

  let totalMatched = 0;
  let buffer = [];
  const cap = Math.max(maxResults * 3, 2500);

  function add(raw) {
    const job = isCompact ? fromCompact(raw) : raw;

    if (seenIds && seenIds.has(job.jobId)) return;
    if (atsSet.size > 0 && !atsSet.has(job.ats)) return;
    if (remoteOnly && !job.isRemote) return;
    if (wpSet.size > 0 && !wpSet.has(job.workplaceType)) return;
    if (senSet.size > 0 && !senSet.has(job.seniority)) return;

    if (cutoff) {
      const effectiveDate = job.postedAt || job.firstSeenAt || '';
      if (!effectiveDate || effectiveDate < cutoff) return;
    }

    if (onlyWithSalary && job.salaryMin == null && job.salaryMax == null) return;
    if (minSalaryUsd != null) {
      if (job.salaryAnnualUsd == null || job.salaryAnnualUsd < minSalaryUsd) return;
    }

    if (companies.length > 0) {
      const coText = `${job.company} ${job.companySlug}`.toLowerCase();
      if (!companies.some((c) => coText.includes(c))) return;
    }

    if (locations.length > 0) {
      const locText = `${job.location || ''} ${job.workplaceType || ''}`.toLowerCase();
      if (!locations.some((l) => locText.includes(l))) return;
    }

    if (departments.length > 0) {
      const depText = `${job.department || ''} ${job.title}`.toLowerCase();
      if (!departments.some((d) => depText.includes(d))) return;
    }

    const titleLower = job.title.toLowerCase();
    if (excludeKeywords.length > 0 && excludeKeywords.some((ex) => titleLower.includes(ex))) return;

    if (keywords.length > 0) {
      const searchText = `${titleLower} ${(job.department || '').toLowerCase()} ${job.company.toLowerCase()}`;
      const hit = keywords.some((words) => words.every((w) => searchText.includes(w)));
      if (!hit) return;
    }

    totalMatched++;
    buffer.push(job);
    // Periodically compact buffer so broad unfiltered queries never blow memory
    if (buffer.length >= cap) {
      buffer.sort(cmp);
      buffer = buffer.slice(0, maxResults);
    }
  }

  function finalize() {
    buffer.sort(cmp);
    return {
      totalMatched,
      items: buffer.slice(0, maxResults),
    };
  }

  return { add, finalize };
}

export function filterAndRankJobs(records, input = {}, opts = {}) {
  const collector = createJobCollector(input, opts);
  for (const r of records) collector.add(r);
  return collector.finalize();
}
