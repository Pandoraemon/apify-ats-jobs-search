const ATS_SHORT = { greenhouse: 'gh', ashby: 'ash', lever: 'lev' };
const ATS_FULL = { gh: 'greenhouse', ash: 'ashby', lev: 'lever', greenhouse: 'greenhouse', ashby: 'ashby', lever: 'lever' };

export function formatCompanyName(slug) {
  if (!slug) return '';
  return String(slug)
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export function inferWorkplaceType({ explicit, isRemoteFlag, location, title }) {
  const exp = String(explicit || '').toLowerCase();
  if (exp === 'remote') return { workplaceType: 'remote', isRemote: true };
  if (exp === 'hybrid') return { workplaceType: 'hybrid', isRemote: false };
  if (exp === 'onsite' || exp === 'on-site' || exp === 'on_site') return { workplaceType: 'onsite', isRemote: false };

  const text = `${location || ''} ${title || ''}`.toLowerCase();
  if (isRemoteFlag === true) return { workplaceType: 'remote', isRemote: true };
  if (/\bhybrid\b/.test(text)) return { workplaceType: 'hybrid', isRemote: false };
  if (/\b(remote|work from home|wfh|anywhere|distributed)\b/.test(text)) return { workplaceType: 'remote', isRemote: true };
  if (/\b(on-?site|in-?office|in person)\b/.test(text)) return { workplaceType: 'onsite', isRemote: false };
  return { workplaceType: 'unknown', isRemote: false };
}

export function inferSeniority(title) {
  const t = String(title || '').toLowerCase();
  if (/\b(intern|internship|co-?op)\b/.test(t)) return 'intern';
  if (/\b(ceo|cto|cfo|coo|cmo|cpo|ciso|chief\s+\w+\s+officer)\b/.test(t)) return 'executive';
  if (/\b(vp|vice president|svp|evp|head of)\b/.test(t)) return 'executive';
  if (/\b(director|senior director|sr\.?\s*director)\b/.test(t)) return 'director';
  if (/\b(engineering manager|manager|team lead|tech lead)\b/.test(t)) return 'manager';
  if (/\b(principal|distinguished|fellow|architect|staff)\b/.test(t)) return 'staff';
  if (/\b(senior|sr\.?|lead|iii|iv|l5|l6)\b/.test(t)) return 'senior';
  if (/\b(junior|jr\.?|entry[- ]level|associate|new grad|graduate|level 1|i)\b/.test(t)) return 'entry';
  return 'mid';
}

export function inferEmploymentType(raw, title) {
  const s = `${raw || ''} ${title || ''}`.toLowerCase();
  if (/\b(intern|internship|co-?op)\b/.test(s)) return 'internship';
  if (/\b(contract|contractor|freelance|temporary|temp)\b/.test(s)) return 'contract';
  if (/\b(part[- ]?time)\b/.test(s)) return 'part_time';
  if (/\b(full[- ]?time|permanent|regular)\b/.test(s)) return 'full_time';
  return 'full_time';
}

export function normalizeAnnualUsd(min, max, currency, interval) {
  const cur = String(currency || '').toUpperCase();
  if (cur && cur !== 'USD' && cur !== '$') return null;
  const val = Number.isFinite(max) && max > 0 ? max : (Number.isFinite(min) && min > 0 ? min : null);
  if (!val) return null;
  const iv = String(interval || 'yearly').toLowerCase();
  let annual = val;
  if (/hour/.test(iv)) annual = val * 2080;
  else if (/month/.test(iv)) annual = val * 12;
  else if (/week/.test(iv)) annual = val * 52;
  else if (val < 500) annual = val * 2080; // hourly heuristic
  if (annual < 15000 || annual > 3000000) return null;
  return Math.round(annual);
}

function parseAshbySalary(job) {
  const tiers = job?.compensation?.compensationTiers;
  if (Array.isArray(tiers)) {
    for (const tier of tiers) {
      const comps = Array.isArray(tier?.components) ? tier.components : [];
      const sal = comps.find((c) => /salary|base/i.test(c?.compensationType || '')) || comps[0];
      if (sal && (sal.minValue || sal.maxValue)) {
        const min = Number.isFinite(Number(sal.minValue)) ? Number(sal.minValue) : null;
        const max = Number.isFinite(Number(sal.maxValue)) ? Number(sal.maxValue) : null;
        const currency = sal.currencyCode || 'USD';
        const interval = sal.interval || 'yearly';
        return {
          salaryMin: min,
          salaryMax: max,
          salaryCurrency: currency,
          salaryInterval: interval,
          salaryAnnualUsd: normalizeAnnualUsd(min, max, currency, interval),
        };
      }
    }
  }
  const summary = job?.compensation?.compensationTierSummary || job?.compensationTierSummary || '';
  const m = String(summary).match(/\$\s*([\d,.]+)\s*([kK])?\s*[–—-]\s*\$?\s*([\d,.]+)\s*([kK])?/);
  if (m) {
    const min = parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1);
    const max = parseFloat(m[3].replace(/,/g, '')) * (m[4] ? 1000 : 1);
    if (Number.isFinite(min) && Number.isFinite(max)) {
      return {
        salaryMin: min,
        salaryMax: max,
        salaryCurrency: 'USD',
        salaryInterval: 'yearly',
        salaryAnnualUsd: normalizeAnnualUsd(min, max, 'USD', 'yearly'),
      };
    }
  }
  return { salaryMin: null, salaryMax: null, salaryCurrency: null, salaryInterval: null, salaryAnnualUsd: null };
}

function parseLeverSalary(job) {
  const sr = job?.salaryRange;
  if (sr && (sr.min || sr.max)) {
    const min = Number.isFinite(Number(sr.min)) ? Number(sr.min) : null;
    const max = Number.isFinite(Number(sr.max)) ? Number(sr.max) : null;
    const currency = sr.currency || 'USD';
    const interval = sr.interval || 'yearly';
    return {
      salaryMin: min,
      salaryMax: max,
      salaryCurrency: currency,
      salaryInterval: interval,
      salaryAnnualUsd: normalizeAnnualUsd(min, max, currency, interval),
    };
  }
  return { salaryMin: null, salaryMax: null, salaryCurrency: null, salaryInterval: null, salaryAnnualUsd: null };
}

function toIsoDate(val) {
  if (!val) return null;
  if (typeof val === 'number') {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const s = String(val);
  const m = s.match(/^\d{4}-\d{2}-\d{2}/);
  if (m) return m[0];
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

export function stripHtml(html, maxLen = 12000) {
  if (!html) return null;
  const text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|br|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text ? text.slice(0, maxLen) : null;
}

export function normalizeBoardJobs(ats, slug, data, firstSeenMap = null, nowDate = new Date().toISOString().slice(0, 10)) {
  const results = [];

  if (ats === 'greenhouse' && Array.isArray(data?.jobs)) {
    for (const j of data.jobs) {
      const id = `gh:${slug}:${j.id}`;
      const title = String(j.title || '').trim();
      if (!title) continue;
      const location = j.location?.name ? String(j.location.name).trim() : null;
      const { workplaceType, isRemote } = inferWorkplaceType({ location, title });
      const postedAt = toIsoDate(j.first_published || j.updated_at);
      const updatedAt = toIsoDate(j.updated_at);
      const firstSeenAt = (firstSeenMap && firstSeenMap[id]) || postedAt || nowDate;
      results.push({
        jobId: id,
        ats: 'greenhouse',
        company: j.company_name ? String(j.company_name).trim() : formatCompanyName(slug),
        companySlug: slug,
        title,
        location,
        isRemote,
        workplaceType,
        department: j.departments?.[0]?.name ? String(j.departments[0].name).trim() : null,
        seniority: inferSeniority(title),
        employmentType: inferEmploymentType(null, title),
        salaryMin: null,
        salaryMax: null,
        salaryCurrency: null,
        salaryInterval: null,
        salaryAnnualUsd: null,
        postedAt: postedAt || firstSeenAt,
        updatedAt: updatedAt || postedAt || firstSeenAt,
        firstSeenAt,
        applyUrl: j.absolute_url || `https://boards.greenhouse.io/${slug}/jobs/${j.id}`,
        descriptionText: j.content ? stripHtml(j.content) : null,
      });
    }
  } else if (ats === 'ashby' && Array.isArray(data?.jobs)) {
    const companyName = data.organizationName ? String(data.organizationName).trim() : formatCompanyName(slug);
    for (const j of data.jobs) {
      if (j.isListed === false) continue;
      const id = `ash:${slug}:${j.id}`;
      const title = String(j.title || '').trim();
      if (!title) continue;
      const location = j.location ? String(j.location).trim() : null;
      const { workplaceType, isRemote } = inferWorkplaceType({
        explicit: j.workplaceType,
        isRemoteFlag: j.isRemote,
        location,
        title,
      });
      const sal = parseAshbySalary(j);
      const postedAt = toIsoDate(j.publishedAt);
      const firstSeenAt = (firstSeenMap && firstSeenMap[id]) || postedAt || nowDate;
      results.push({
        jobId: id,
        ats: 'ashby',
        company: companyName,
        companySlug: slug,
        title,
        location,
        isRemote,
        workplaceType,
        department: (j.department || j.team) ? String(j.department || j.team).trim() : null,
        seniority: inferSeniority(title),
        employmentType: inferEmploymentType(j.employmentType, title),
        ...sal,
        postedAt: postedAt || firstSeenAt,
        updatedAt: postedAt || firstSeenAt,
        firstSeenAt,
        applyUrl: j.jobUrl || j.applyUrl || `https://jobs.ashbyhq.com/${slug}/${j.id}`,
        descriptionText: null,
      });
    }
  } else if (ats === 'lever' && Array.isArray(data)) {
    const companyName = formatCompanyName(slug);
    for (const j of data) {
      const id = `lev:${slug}:${j.id}`;
      const title = String(j.text || '').trim();
      if (!title) continue;
      const location = (j.categories?.location || j.country) ? String(j.categories?.location || j.country).trim() : null;
      const { workplaceType, isRemote } = inferWorkplaceType({
        explicit: j.workplaceType,
        location,
        title,
      });
      const sal = parseLeverSalary(j);
      const postedAt = toIsoDate(j.createdAt);
      const firstSeenAt = (firstSeenMap && firstSeenMap[id]) || postedAt || nowDate;
      results.push({
        jobId: id,
        ats: 'lever',
        company: companyName,
        companySlug: slug,
        title,
        location,
        isRemote,
        workplaceType,
        department: (j.categories?.department || j.categories?.team) ? String(j.categories?.department || j.categories?.team).trim() : null,
        seniority: inferSeniority(title),
        employmentType: inferEmploymentType(j.categories?.commitment, title),
        ...sal,
        postedAt: postedAt || firstSeenAt,
        updatedAt: postedAt || firstSeenAt,
        firstSeenAt,
        applyUrl: j.hostedUrl || j.applyUrl || `https://jobs.lever.co/${slug}/${j.id}`,
        descriptionText: null,
      });
    }
  }

  return results;
}

// Compact storage representation to keep gzipped index ~30-35 bytes/job
export function toCompact(job) {
  const c = {
    id: job.jobId,
    a: ATS_SHORT[job.ats] || job.ats,
    c: job.company,
    s: job.companySlug,
    t: job.title,
    w: job.workplaceType === 'remote' ? 'r' : job.workplaceType === 'hybrid' ? 'h' : job.workplaceType === 'onsite' ? 'o' : 'u',
    n: job.seniority,
    p: job.postedAt,
    url: job.applyUrl,
  };
  if (job.location) c.l = job.location;
  if (job.department) c.d = job.department;
  if (job.employmentType && job.employmentType !== 'full_time') c.e = job.employmentType;
  if (job.salaryMin != null) c.mn = job.salaryMin;
  if (job.salaryMax != null) c.mx = job.salaryMax;
  if (job.salaryCurrency) c.cu = job.salaryCurrency;
  if (job.salaryInterval && job.salaryInterval !== 'yearly') c.iv = job.salaryInterval;
  if (job.salaryAnnualUsd != null) c.au = job.salaryAnnualUsd;
  if (job.updatedAt && job.updatedAt !== job.postedAt) c.u = job.updatedAt;
  if (job.firstSeenAt && job.firstSeenAt !== job.postedAt) c.fs = job.firstSeenAt;
  return c;
}

export function fromCompact(c) {
  const wp = c.w === 'r' ? 'remote' : c.w === 'h' ? 'hybrid' : c.w === 'o' ? 'onsite' : 'unknown';
  return {
    jobId: c.id,
    ats: ATS_FULL[c.a] || c.a,
    company: c.c,
    companySlug: c.s,
    title: c.t,
    location: c.l ?? null,
    isRemote: wp === 'remote',
    workplaceType: wp,
    department: c.d ?? null,
    seniority: c.n ?? 'mid',
    employmentType: c.e ?? 'full_time',
    salaryMin: c.mn ?? null,
    salaryMax: c.mx ?? null,
    salaryCurrency: c.cu ?? null,
    salaryInterval: c.iv ?? (c.mn != null || c.mx != null ? 'yearly' : null),
    salaryAnnualUsd: c.au ?? null,
    postedAt: c.p ?? null,
    updatedAt: c.u ?? c.p ?? null,
    firstSeenAt: c.fs ?? c.p ?? null,
    applyUrl: c.url ?? null,
    descriptionText: null,
  };
}

const SLUG_RE = /^[a-zA-Z0-9._-]{1,80}$/;

export function parseDirectBoard(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  // Format: greenhouse:stripe | ashby:openai | lever:palantir
  const colon = s.match(/^(greenhouse|gh|ashby|ash|lever|lev):([a-zA-Z0-9._-]{1,80})$/i);
  if (colon) {
    return { ats: ATS_FULL[colon[1].toLowerCase()], slug: colon[2] };
  }

  // URL formats (strictly allowlisted official ATS domains only -> zero SSRF risk)
  try {
    const u = new URL(s.startsWith('http') ? s : `https://${s}`);
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    if ((host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io' || host === 'job-boards.eu.greenhouse.io') && parts[0]) {
      if (SLUG_RE.test(parts[0])) return { ats: 'greenhouse', slug: parts[0] };
    }
    if (host === 'boards-api.greenhouse.io' && parts[0] === 'v1' && parts[1] === 'boards' && parts[2]) {
      if (SLUG_RE.test(parts[2])) return { ats: 'greenhouse', slug: parts[2] };
    }
    if ((host === 'jobs.ashbyhq.com' || host === 'api.ashbyhq.com')) {
      const slug = host === 'api.ashbyhq.com' ? parts[2] : parts[0];
      if (slug && SLUG_RE.test(slug)) return { ats: 'ashby', slug };
    }
    if (host === 'jobs.lever.co' || host === 'jobs.eu.lever.co' || host === 'api.lever.co') {
      const slug = host === 'api.lever.co' ? parts[2] : parts[0];
      if (slug && SLUG_RE.test(slug)) return { ats: 'lever', slug };
    }
  } catch {
    return null;
  }
  return null;
}

export function boardApiUrl(ats, slug) {
  if (ats === 'greenhouse') return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`;
  if (ats === 'ashby') return `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`;
  if (ats === 'lever') return `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`;
  throw new Error(`Unsupported ATS: ${ats}`);
}
