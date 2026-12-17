# ATS Jobs Search API — 8,500+ Greenhouse, Ashby & Lever Career Sites

Search **260,000+ live open jobs** directly from **8,500+ active verified company career sites** (catalog of 10,700+ boards) on **Greenhouse**, **Ashby**, and **Lever** in milliseconds — refreshed daily from official public ATS JSON APIs, with **no login, no cookies, and no LinkedIn scraping blocks**.

Built for **job boards, recruiting agencies, AI job-search agents (MCP), Clay / n8n / Make workflows, and sales hiring-signal automation**.

---

## Why Use This Actor?

- **Direct Employer Source**: Jobs come straight from official Greenhouse, Ashby, and Lever public career APIs — no stale aggregator reposts or broken links.
- **10,000+ Pre-Indexed Companies + Direct Live Board Mode**: Search across the entire 10,000+ employer index in under 1 second, or pass specific company career URLs (`boards.greenhouse.io/stripe`, `jobs.ashbyhq.com/openai`, `jobs.lever.co/palantir`) to crawl live on demand.
- **Rich Structured Fields**: Normalized `workplaceType` (`remote` / `hybrid` / `onsite`), inferred `seniority` (`intern` to `executive`), `department`, disclosed `salaryMin` / `salaryMax` / `salaryAnnualUsd`, `postedAt`, `firstSeenAt`, and direct `applyUrl`.
- **Daily Incremental Subscriptions (`onlyNewSinceLastRun`)**: Schedule daily runs on Apify, n8n, or Make to receive **only brand-new jobs posted since your last run** — never pay twice for the same posting.
- **Optional Full Descriptions**: Keep `fetchDescriptions: false` for sub-second speed, or enable it to enrich matched postings with clean plain-text job descriptions.
- **Transparent Pay-Per-Event Pricing**: **$2.00 per 1,000 matched jobs** ($0.002/job) with Apify Store Discounts down to **$1.40 / 1,000 jobs** for Business plans. Zero results = $0 charged.

---

## Example Input

### 1. Search Remote AI / Software Engineering Jobs with Disclosed Salary (Last 7 Days)

```json
{
  "keywords": ["ai engineer", "software engineer"],
  "excludeKeywords": ["intern", "director"],
  "remoteOnly": true,
  "minSalaryUsd": 160000,
  "postedWithin": "7d",
  "sortBy": "salary_desc",
  "maxResults": 100
}
```

### 2. Daily New-Jobs Alert (Incremental Mode for Schedules & n8n)

```json
{
  "keywords": ["product manager", "founding engineer"],
  "locations": ["United States", "Remote"],
  "postedWithin": "24h",
  "onlyNewSinceLastRun": true,
  "stateName": "my-daily-job-alerts",
  "maxResults": 200
}
```

### 3. Live-Crawl Specific Company Career Sites

```json
{
  "directBoards": [
    "https://boards.greenhouse.io/stripe",
    "https://jobs.ashbyhq.com/openai",
    "https://jobs.lever.co/palantir"
  ],
  "keywords": ["engineer"],
  "fetchDescriptions": true,
  "maxResults": 50
}
```

---

## Example Output Item

```json
{
  "jobId": "ash:openai:abc-12345",
  "ats": "ashby",
  "company": "OpenAI",
  "companySlug": "openai",
  "title": "Senior Software Engineer, Inference",
  "location": "San Francisco, CA",
  "isRemote": false,
  "workplaceType": "hybrid",
  "department": "Engineering",
  "seniority": "senior",
  "employmentType": "full_time",
  "salaryMin": 295000,
  "salaryMax": 440000,
  "salaryCurrency": "USD",
  "salaryInterval": "1_YEAR",
  "salaryAnnualUsd": 440000,
  "postedAt": "2026-12-16",
  "updatedAt": "2026-12-16",
  "firstSeenAt": "2026-12-16",
  "applyUrl": "https://jobs.ashbyhq.com/openai/abc-12345",
  "descriptionText": null
}
```

---

## MCP & Automation Integrations

- **Apify MCP Server (`mcp.apify.com`)**: Connect directly to Claude Desktop, Cursor, Windsurf, or LangChain agents to answer *"Find newly posted remote Staff Rust jobs paying over $200k"*.
- **n8n / Make / Zapier**: Import the included [n8n workflow template](templates/n8n-fresh-jobs-alert.json) to pipe daily new jobs straight into Slack, Discord, Airtable, or Clay.

---

## Data Sources & Compliance

- Queries only **public, unauthenticated employer career board JSON APIs** (Greenhouse, Ashby, Lever). No logins, no private profiles, no PII scraping.
- Employer ATS board catalog initialized from CC0-1.0 public directory data (`elliottdehn/open-jobs`) and automatically pruned of inactive boards during daily refreshes.
