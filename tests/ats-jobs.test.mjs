import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  normalizeBoardJobs,
  toCompact,
  fromCompact,
  parseDirectBoard,
  inferSeniority,
  inferWorkplaceType,
  normalizeAnnualUsd,
  stripHtml,
} from '../src/lib/normalizer.js';
import { filterAndRankJobs, selectShardName } from '../src/lib/search.js';

test('normalizes Greenhouse, Ashby (with salary), and Lever jobs accurately and round-trips compact format', () => {
  const gh = normalizeBoardJobs('greenhouse', 'stripe', {
    jobs: [
      {
        id: 101,
        title: 'Staff Backend Engineer (Remote - US)',
        company_name: 'Stripe',
        location: { name: 'Remote, United States' },
        departments: [{ name: 'Engineering' }],
        first_published: '2026-12-16T10:00:00Z',
        updated_at: '2026-12-17T01:00:00Z',
        absolute_url: 'https://boards.greenhouse.io/stripe/jobs/101',
      },
    ],
  });
  assert.equal(gh.length, 1);
  assert.equal(gh[0].jobId, 'gh:stripe:101');
  assert.equal(gh[0].isRemote, true);
  assert.equal(gh[0].workplaceType, 'remote');
  assert.equal(gh[0].seniority, 'staff');
  assert.equal(gh[0].postedAt, '2026-12-16');

  const ash = normalizeBoardJobs('ashby', 'openai', {
    organizationName: 'OpenAI',
    jobs: [
      {
        id: 'abc-1',
        title: 'Senior Research Engineer',
        department: 'Research',
        location: 'San Francisco, CA',
        workplaceType: 'Hybrid',
        isRemote: false,
        isListed: true,
        publishedAt: '2026-12-17T03:00:00Z',
        jobUrl: 'https://jobs.ashbyhq.com/openai/abc-1',
        compensation: {
          compensationTiers: [{
            components: [{ compensationType: 'Salary', minValue: 250000, maxValue: 370000, currencyCode: 'USD', interval: '1_YEAR' }],
          }],
        },
      },
      { id: 'hidden', title: 'Unlisted', isListed: false },
    ],
  });
  assert.equal(ash.length, 1);
  assert.equal(ash[0].salaryMin, 250000);
  assert.equal(ash[0].salaryMax, 370000);
  assert.equal(ash[0].salaryAnnualUsd, 370000);
  assert.equal(ash[0].workplaceType, 'hybrid');
  assert.equal(ash[0].seniority, 'senior');

  const lev = normalizeBoardJobs('lever', 'palantir', [
    {
      id: 'lev-9',
      text: 'Software Engineer Intern',
      categories: { location: 'New York, NY', department: 'Engineering', commitment: 'Internship' },
      workplaceType: 'onsite',
      salaryRange: { min: 60, max: 75, currency: 'USD', interval: 'per-hour-wage' },
      createdAt: Date.parse('2026-12-10T00:00:00Z'),
      hostedUrl: 'https://jobs.lever.co/palantir/lev-9',
    },
  ]);
  assert.equal(lev.length, 1);
  assert.equal(lev[0].seniority, 'intern');
  assert.equal(lev[0].employmentType, 'internship');
  assert.equal(lev[0].salaryAnnualUsd, 75 * 2080);

  // Round-trip compact storage
  for (const job of [...gh, ...ash, ...lev]) {
    const rt = fromCompact(toCompact(job));
    assert.equal(rt.jobId, job.jobId);
    assert.equal(rt.ats, job.ats);
    assert.equal(rt.company, job.company);
    assert.equal(rt.title, job.title);
    assert.equal(rt.isRemote, job.isRemote);
    assert.equal(rt.salaryAnnualUsd, job.salaryAnnualUsd);
    assert.equal(rt.applyUrl, job.applyUrl);
  }
});

test('parses direct ATS URLs/shorthands safely and blocks non-ATS SSRF URLs', () => {
  assert.deepEqual(parseDirectBoard('https://boards.greenhouse.io/stripe'), { ats: 'greenhouse', slug: 'stripe' });
  assert.deepEqual(parseDirectBoard('https://job-boards.greenhouse.io/anthropic/jobs/123'), { ats: 'greenhouse', slug: 'anthropic' });
  assert.deepEqual(parseDirectBoard('https://jobs.ashbyhq.com/linear'), { ats: 'ashby', slug: 'linear' });
  assert.deepEqual(parseDirectBoard('https://jobs.lever.co/zoox'), { ats: 'lever', slug: 'zoox' });
  assert.deepEqual(parseDirectBoard('ashby:openai'), { ats: 'ashby', slug: 'openai' });

  // Must block arbitrary / internal / metadata URLs
  assert.equal(parseDirectBoard('http://169.254.169.254/latest/meta-data'), null);
  assert.equal(parseDirectBoard('http://127.0.0.1:8080/admin'), null);
  assert.equal(parseDirectBoard('https://evil.example.com/stripe'), null);
  assert.equal(parseDirectBoard('greenhouse:../../etc/passwd'), null);
});

test('filters, ranks, selects shards, and deduplicates seen jobIds cleanly', () => {
  assert.equal(selectShardName('24h'), '24h');
  assert.equal(selectShardName('7d'), '7d');
  assert.equal(selectShardName('30d'), 'all');
  assert.equal(selectShardName('all'), 'all');

  const now = new Date('2026-12-17T08:00:00Z');
  const compactJobs = [
    toCompact({
      jobId: 'gh:stripe:1', ats: 'greenhouse', company: 'Stripe', companySlug: 'stripe',
      title: 'Senior Software Engineer', location: 'Remote, US', isRemote: true, workplaceType: 'remote',
      department: 'Engineering', seniority: 'senior', employmentType: 'full_time',
      salaryMin: 200000, salaryMax: 260000, salaryCurrency: 'USD', salaryInterval: 'yearly', salaryAnnualUsd: 260000,
      postedAt: '2026-12-17', updatedAt: '2026-12-17', firstSeenAt: '2026-12-17', applyUrl: 'https://a',
    }),
    toCompact({
      jobId: 'ash:openai:2', ats: 'ashby', company: 'OpenAI', companySlug: 'openai',
      title: 'AI Engineer Intern', location: 'San Francisco, CA', isRemote: false, workplaceType: 'onsite',
      department: 'Engineering', seniority: 'intern', employmentType: 'internship',
      salaryMin: 120000, salaryMax: 140000, salaryCurrency: 'USD', salaryInterval: 'yearly', salaryAnnualUsd: 140000,
      postedAt: '2026-12-16', updatedAt: '2026-12-16', firstSeenAt: '2026-12-16', applyUrl: 'https://b',
    }),
    toCompact({
      jobId: 'lev:ramp:3', ats: 'lever', company: 'Ramp', companySlug: 'ramp',
      title: 'Staff AI Engineer', location: 'Remote - Anywhere', isRemote: true, workplaceType: 'remote',
      department: 'AI', seniority: 'staff', employmentType: 'full_time',
      salaryMin: 280000, salaryMax: 350000, salaryCurrency: 'USD', salaryInterval: 'yearly', salaryAnnualUsd: 350000,
      postedAt: '2026-12-01', updatedAt: '2026-12-01', firstSeenAt: '2026-12-01', applyUrl: 'https://c',
    }),
  ];

  // Keyword + remote + exclude + salary sort
  const r1 = filterAndRankJobs(compactJobs, {
    keywords: ['software engineer', 'ai engineer'],
    excludeKeywords: ['intern'],
    remoteOnly: true,
    minSalaryUsd: 250000,
    postedWithin: 'all',
    sortBy: 'salary_desc',
  }, { isCompact: true, now });
  assert.equal(r1.totalMatched, 2);
  assert.equal(r1.items[0].jobId, 'lev:ramp:3');
  assert.equal(r1.items[1].jobId, 'gh:stripe:1');

  // 24h filter + seen deduplication
  const r2 = filterAndRankJobs(compactJobs, {
    keywords: ['engineer'],
    postedWithin: '24h',
  }, { isCompact: true, seenIds: new Set(['gh:stripe:1']), now });
  assert.equal(r2.totalMatched, 1);
  assert.equal(r2.items[0].jobId, 'ash:openai:2');

  // Helper checks
  assert.equal(inferSeniority('Principal Security Architect'), 'staff');
  assert.equal(inferWorkplaceType({ location: 'London (Hybrid)', title: 'PM' }).workplaceType, 'hybrid');
  assert.equal(normalizeAnnualUsd(100, 120, 'USD', 'per-hour-wage'), 120 * 2080);
  assert.equal(stripHtml('<p>Hello &amp; <b>world</b></p>'), 'Hello & world');
});

test('validates all .actor JSON schemas, nullable dataset fields, and board catalog integrity', () => {
  const actor = JSON.parse(fs.readFileSync(new URL('../.actor/actor.json', import.meta.url), 'utf8'));
  const input = JSON.parse(fs.readFileSync(new URL('../.actor/input_schema.json', import.meta.url), 'utf8'));
  const dataset = JSON.parse(fs.readFileSync(new URL('../.actor/dataset_schema.json', import.meta.url), 'utf8'));
  const boards = JSON.parse(fs.readFileSync(new URL('../data/boards.json', import.meta.url), 'utf8'));

  assert.equal(actor.actorSpecification, 1);
  assert.equal(input.schemaVersion, 1);
  assert.equal(dataset.actorSpecification, 1);

  // Every optional field that can be null must allow null in dataset_schema.json
  for (const nullableKey of ['location', 'department', 'salaryMin', 'salaryMax', 'salaryCurrency', 'salaryInterval', 'salaryAnnualUsd', 'descriptionText']) {
    const t = dataset.fields.properties[nullableKey].type;
    assert.ok(Array.isArray(t) && t.includes('null'), `${nullableKey} must allow null`);
  }

  const totalBoards = boards.greenhouse.length + boards.ashby.length + boards.lever.length;
  assert.ok(totalBoards >= 10000, `Expected >= 10,000 boards, got ${totalBoards}`);
});
