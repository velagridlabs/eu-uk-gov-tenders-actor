# EU TED & UK Find a Tender Procurement Extractor

**Zero-maintenance EU & UK public procurement monitoring: a stateful stream of only the tenders that are new or amended since your last run, with EU TED and UK Find a Tender buyers normalized and rolled up — for bid desks, CRMs, n8n and AI agents at $0.003 per delivered tender. By [VelaGrid Labs](https://velagridlabs.com).**

Every record traces back to the official European Union ([TED](https://ted.europa.eu)) and UK ([Find a Tender](https://www.find-tender.service.gov.uk)) public procurement registries by source and notice ID: authoritative provenance, audit-grade verifiability and zero LLM hallucinations. Connect in 30 seconds via scheduled runs, webhooks, n8n/Make, REST API, or MCP — without building or maintaining dual-registry schemas, change tracking, pagination, or rate-limit handling yourself.

- **Only what changed since your last run (`deltaMode`):** the Actor remembers every notice it delivered to your feed. Scheduled runs deliver only **new** notices and notices **amended** in a tracked field (submission deadline, value or currency, stage or notice type, tender status such as a cancellation, title, CPV codes, buyer), each with `changeType` and the exact `changedFields`. Unchanged notices are skipped and **never charged**.
- **One view of every contracting authority (`BUYER_ROLLUPS`):** buyer names from both registries are normalized (case, spacing, punctuation, full-width and typographic variants, without ever stripping accents) and rolled up per authority: notice counts, sources, countries, estimated value **per currency** (EUR, GBP, PLN… are never added together), top CPV codes and sectors, earliest upcoming deadline, deadlines in the next 14 days and early-pipeline counts. Free: no extra charge.
- **Bid on fewer, better tenders:** filter by CPV code, buyer country, keyword, publication date, contract value, and stage, then narrow to target accounts (`buyerKeywords`) and drop irrelevant tenders (`excludeKeywords`) before billing.
- **Capture early-pipeline demand before tenders open:** UK Procurement Act 2023 **UK1 Pipeline**, **UK2 Preliminary Market Engagement**, and **UK3 Planned Procurement** notices, plus EU **Prior Information Notices (PIN)** and **market consultations (PMC)**, automatically flagged with `isEarlyPipeline: true`.
- **Zero-maintenance cross-registry operations:** handles EU TED v3 and UK OCDS pagination, rate-limit backoff, value/deadline normalization, and checkpointing under one consistent schema.
- **Pay only for tenders you keep:** filtered-out notices, unchanged notices in delta mode, empty searches, invalid input, and upstream outages cost **$0**.
- **Workflow & AI-agent ready:** drop-in output for CRMs, bid/no-bid spreadsheets, n8n/Make automations, and AI agents over MCP.

[Run it on Apify](https://apify.com/velagrid/eu-uk-gov-tenders) · [Source on GitHub](https://github.com/velagridlabs/eu-uk-gov-tenders-actor) · [VelaGrid Labs](https://velagridlabs.com)

---

## Pricing

Pay-per-Event, one event only:

| Event | Price | You pay for | You never pay for |
| --- | --- | --- | --- |
| `tender-extracted` | **$0.003 per tender** ($3.00 per 1,000) | A tender written to your dataset | Notices dropped by any filter (including `buyerKeywords` / `excludeKeywords`), unchanged notices skipped by `deltaMode`, buyer rollups, zero-match searches, invalid input, failed or unavailable sources, duplicates |

| Typical run | Tenders delivered | Cost |
| --- | --- | --- |
| Weekly IT feed for 3 countries | 150 | $0.45 |
| Daily UK early-pipeline watch | 40 | $0.12 |
| Daily delta run of a 7-day window (`deltaMode`), 300 notices scanned, 25 new or amended | 25 | $0.075 |
| Search that matches nothing | 0 | $0.00 |

- Set a **maximum total charge** on the run; the Actor checks the budget before every write and stops cleanly when it is reached.
- A tender is written to the dataset **before** it is charged, so you are never billed for a row you did not receive. Transient dataset errors are retried (3 attempts); each charge carries a per-tender idempotency key.
- Progress (`RUN_STATE`) is saved before every write and right after every charge, not only on periodic checkpoints, so a crash, timeout, abort, migration or resurrect never delivers or bills the same tender twice within a run, and a tender that reached your dataset is never left unbilled or billed again.
- Without `deltaMode`, separate runs are independent snapshots: a notice found again by an overlapping date window is delivered and charged again. With `deltaMode`, overlapping windows are safe: a notice already delivered to the same state store is skipped at $0 unless it was amended.
- Delta fingerprints are recorded only for tenders that actually reached your dataset, so a crash never marks an undelivered tender as seen; a resurrected run re-reads its own dataset and continues without delivering or charging anything twice.

---

## Use cases

- **Scheduled monitoring feeds:** run daily with `deltaMode` and push only new or amended tenders into a CRM, Slack, a spreadsheet or an n8n workflow; a deadline extension or a cancellation arrives as an `amended` record with `changedFields`.
- **Bid desks and sales teams:** a weekly feed of IT, construction or health tenders from the buyers you target, without the noise.
- **Account planning:** `BUYER_ROLLUPS` shows which contracting authorities are most active in your CPV sectors, what they are spending per currency and which deadlines fall in the next 14 days.
- **Early engagement:** find buyers running market engagement while the requirement can still be shaped.
- **Market intelligence:** who awards what, and for how much.
- **AI agents:** give an assistant a "find public tenders" tool through MCP.

---

## Input

Every field is optional. With no input you get up to 100 notices from the last 7 days, shared between both sources.

```json
{
  "cpvCodes": ["72000000", "48000000"],
  "countries": ["FR", "DE", "GB"],
  "keywords": ["cloud", "software"],
  "stages": ["planning", "tender"],
  "minValue": 100000,
  "buyerKeywords": ["NHS", "Council", "Ministerie"],
  "excludeKeywords": ["catering", "cleaning"],
  "maxItems": 200,
  "deltaMode": true,
  "stateStoreName": "de-fr-gb-cloud-watch"
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `sources` | string[] | `["eu_ted", "uk_fts"]` | Which APIs to search. |
| `cpvCodes` | string[] | | 2–8 digits. A full code includes its children: `72000000` is all IT services. |
| `countries` | string[] | | ISO-2 or ISO-3. Find a Tender is searched only when empty or containing GB. |
| `keywords` | string[] | | Whole words or phrases, any one matches. |
| `buyerKeywords` | string[] (≤ 50, ≤ 100 chars each) | | Keep only notices whose **buyer name** contains at least one term. Case-insensitive substring: `nhs` matches "NHS England" and "Leeds NHS Trust". |
| `excludeKeywords` | string[] (≤ 50, ≤ 100 chars each) | | Drop notices whose **title, description or buyer name** contains any term. Case-insensitive substring: `clean` also drops "cleaning". |
| `publishedFrom` / `publishedTo` | `YYYY-MM-DD` | last 7 days | Inclusive; at most 366 days. |
| `minValue` / `maxValue` | integer | | In the notice's own currency. |
| `includeEarlyPipeline` | boolean | `true` | `false` drops all planning-stage notices. |
| `stages` | string[] | all | `planning`, `tender`, `award`. |
| `maxItems` | integer 1–10000 | `100` | Records delivered and charged. |
| `deltaMode` | boolean | `false` | Deliver only notices that are new or amended since an earlier run with the same `stateStoreName`; unchanged notices are skipped at $0. |
| `stateStoreName` | string (3–63 chars: letters, digits, inner hyphens) | `eu-uk-gov-tenders-delta-state` | Named key-value store holding the delta state (record `DELTA_STATE`). Use one name per feed. |
| `includeBuyerRollups` | boolean | `true` | Write `BUYER_ROLLUPS` to the default key-value store. Free. |

For **only early pipeline**, use `"stages": ["planning"]`.

### Delta mode

With `"deltaMode": true` the Actor keeps a compact fingerprint of every notice it delivered, per `source:noticeId`, in the named key-value store `stateStoreName` (it persists across runs and schedules in your Apify account). Each later run with the same store:

| Notice | Result | Charged |
| --- | --- | --- |
| never delivered before | delivered, `changeType: "new"` | yes |
| delivered before, a tracked field changed | delivered, `changeType: "amended"`, `changedFields` lists them | yes |
| delivered before, nothing tracked changed | skipped, counted in `OUTPUT.deltaSkippedUnchanged` | **no** |

Tracked fields: `title`, `noticeStage`, `noticeTypeCode`, `tenderStatus`, `deadlineAt`, `estimatedValue`, `currency`, `valueBasis`, `primaryCpv`, `cpvCodes`, `buyerName`. Cosmetic differences are ignored: the same deadline instant written in another UTC offset, re-ordered CPV codes, extra whitespace, or a changed description.

- Use a **separate `stateStoreName` per feed** (for example one per client or per CPV watch list); two feeds sharing a store will suppress each other's notices, and concurrent runs on one store are not supported.
- Only notices that pass all your filters and are delivered are remembered. A notice dropped by a filter, by `maxItems` or by your charge limit is delivered by a later run as `new`.
- The store keeps the 50,000 most recently seen notices; older ones are pruned first.
- To start over, delete the `DELTA_STATE` record or use a new store name.
- EU TED and UK Find a Tender usually publish a formal change (corrigendum, UK change notice, award) as a **new notice** with its own ID, which delta mode delivers as `new`; `amended` catches changes to a notice ID you already have.

`buyerKeywords` and `excludeKeywords` are applied to both sources before anything is written or charged. They are plain text matches (never regular expressions), so characters such as `+`, `(` or `*` are matched literally. Buyer names and descriptions are mostly in the buyer's language: add local spellings (`Gemeinde`, `Ayuntamiento`, `Ministerie`) for EU countries.

---

## Output

One record per notice. Two real-shaped records from a `deltaMode` run, one EU TED contract notice whose deadline was amended and one new UK Find a Tender UK2 engagement notice (descriptions shortened):

```json
[
  {
    "source": "eu_ted",
    "noticeId": "853846-2026",
    "ocid": null,
    "noticeStage": "tender",
    "isEarlyPipeline": false,
    "noticeTypeCode": "cn-standard",
    "title": "Anbindung Hochbehälter - Los 02",
    "description": "Tief- und Leitungsbauarbeiten",
    "buyerName": "Verbandsgemeinde Ransbach-Baumbach",
    "buyerCountry": "DEU",
    "cpvCodes": ["45000000", "45231100"],
    "primaryCpv": "45000000",
    "estimatedValue": 557385,
    "currency": "EUR",
    "valueBasis": "estimated",
    "publishedAt": "2026-12-08",
    "deadlineAt": "2027-01-21T10:00:00+01:00",
    "noticeUrl": "https://ted.europa.eu/en/notice/-/detail/853846-2026",
    "languages": ["deu"],
    "fetchedAt": "2026-12-08T23:21:35.399Z",
    "tenderStatus": null,
    "changeType": "amended",
    "changedFields": ["deadlineAt"]
  },
  {
    "source": "uk_fts",
    "noticeId": "116354-2026",
    "ocid": "ocds-h6vhtk-07cde0",
    "noticeStage": "planning",
    "isEarlyPipeline": true,
    "noticeTypeCode": "UK2",
    "title": "CBC-2214-RFI-ZH Mental Health Prevention Support Service",
    "description": "Central Bedfordshire Council is undertaking Preliminary Market Engagement (PME) to inform the future procurement of Mental Health Prevention and Support Services…",
    "buyerName": "Central Bedfordshire Council",
    "buyerCountry": "GBR",
    "cpvCodes": ["85000000"],
    "primaryCpv": "85000000",
    "estimatedValue": null,
    "currency": null,
    "valueBasis": null,
    "publishedAt": "2026-12-08T21:31:06Z",
    "deadlineAt": "2027-01-12T23:59:59+00:00",
    "noticeUrl": "https://www.find-tender.service.gov.uk/Notice/116354-2026",
    "languages": ["eng"],
    "fetchedAt": "2026-12-08T23:21:35.399Z",
    "tenderStatus": null,
    "changeType": "new",
    "changedFields": []
  }
]
```

| Field | Notes |
| --- | --- |
| `noticeStage` | `planning`, `tender`, `award` or `unknown`. |
| `noticeTypeCode` | TED type (`cn-standard`, `pin-only`…) or UK code (`UK1`…); older UK formats show their OCDS tags. |
| `buyerCountry` | ISO-3. |
| `valueBasis` | Where the figure came from: `estimated`, `lot_sum`, `framework` (framework ceiling) or `award_total` (awarded amount, used when no estimate is published). |
| `publishedAt` | TED publishes a date; Find a Tender a date and time. |
| `deadlineAt` | Submission, participation or engagement deadline; earliest across lots. A date alone when no time is published. |
| `ocid` | UK only. |
| `tenderStatus` | UK Find a Tender OCDS status (`planned`, `active`, `cancelled`, `complete`, `unsuccessful`, `withdrawn`); `null` for EU TED, which publishes status changes as separate notices. |
| `changeType` | `snapshot` without delta mode; `new` or `amended` with `deltaMode`. |
| `changedFields` | Tracked fields that changed (amended notices only), e.g. `["deadlineAt", "estimatedValue"]`. |

### Dataset views

Column layouts in the Console and in the API (`/items?view=<name>`), sized for MCP clients and spreadsheets:

| View | Columns | For |
| --- | --- | --- |
| `overview` | buyer, title, country, CPV, deadline, value, currency, stage, published, source, URL | Triage of every delivered tender. |
| `early_pipeline` | early-pipeline flag, notice type (UK1/UK2/UK3, PIN/PMC), buyer, title, country, CPV, engagement deadline, URL | Pre-tender market engagement. Run with `"stages": ["planning"]` to get only these rows. |
| `high_value_tenders` | estimated value, currency, value basis, buyer, title, deadline, CPV, URL | Large contracts. Run with `minValue` to get only these rows. |
| `delta_changes` | change type, changed fields, buyer, title, deadline, value, currency, stage, notice type, status, URL | What is new or amended since the last run (`deltaMode`). |

Views choose columns; the input filters choose rows.

### Run summary

The key-value store record `OUTPUT` holds the run summary, kept up to date during the run, written on abort, migration and shortly before the run timeout, and cumulative across resurrects: `status` (`succeeded`, `aborted`, `timeout`, `failed`), `runSegments`, `delivered`, `charged` (exact count of `tender-extracted` events), `earlyPipeline`, `duplicatesSkipped`, `relevanceFiltered` (`{ "buyerKeywords": n, "excludeKeywords": n }` tenders dropped at $0), per-source status (`scanned`, `matched`, `filteredOut`, `unchanged`, `delivered`) and warnings, plus:

- `deltaSkippedUnchanged`: notices skipped at $0 because nothing tracked changed;
- `delta`: `{ "enabled", "stateStoreName", "firstRun", "newCount", "amendedCount", "skippedUnchangedCount", "trackedKeysTotal" }`;
- `buyerRollups`: whether `BUYER_ROLLUPS` was written and how many notices it covers.

### Buyer rollups

The key-value store record `BUYER_ROLLUPS` (on by default, free) aggregates the notices delivered by the run (in delta mode: the new and amended ones) per contracting authority. Shortened example:

```json
{
  "noticeCount": 2,
  "buyerCount": 1,
  "unattributedNoticeCount": 0,
  "totals": { "sources": { "uk_fts": 2 }, "estimatedValueByCurrency": { "GBP": { "total": 10212439.73, "disclosedNoticeCount": 2, "maxNoticeValue": 10000000 } } },
  "buyers": [
    {
      "buyerKey": "walsall council",
      "buyerName": "Walsall Council",
      "nameVariants": ["Walsall Council", "WALSALL COUNCIL"],
      "noticeCount": 2,
      "sources": ["uk_fts"],
      "countries": ["GBR"],
      "estimatedValueByCurrency": { "GBP": { "total": 10212439.73, "disclosedNoticeCount": 2, "maxNoticeValue": 10000000 } },
      "undisclosedValueNoticeCount": 0,
      "primaryCpvCodes": [{ "code": "72000000", "count": 1 }, { "code": "90510000", "count": 1 }],
      "sectors": [{ "division": "72", "label": "IT services: consulting, software development, Internet and support", "count": 1 }, { "division": "90", "label": "Sewage, refuse, cleaning and environmental services", "count": 1 }],
      "earliestDeadline": "2027-01-12T23:59:59+00:00",
      "urgentDeadlinesWithin14dCount": 1,
      "earlyPipelineCount": 1
    }
  ]
}
```

- Buyer names are matched on a normalized key that folds case, whitespace (including non-breaking and full-width spaces), typographic quotes and dashes, dots in abbreviations and commas. Accents and non-Latin scripts are kept as written, so `Région` and `Region` stay distinct; the most frequent spelling is shown as `buyerName`.
- Values are totalled **per currency** only, with the number of notices that disclosed a value; nothing is converted or mixed.
- `earliestDeadline` is the earliest deadline that has not passed when the rollup is written; `urgentDeadlinesWithin14dCount` counts deadlines within the next 14 days.
- Buyers are sorted by notice count; up to 5,000 buyers are listed (`truncated` says if there were more).

---

## Read this before relying on the data

- **Values are not converted between currencies.** `minValue: 100000` means 100,000 of whatever the notice uses (EUR, GBP, SEK, PLN…). Notices without a value are excluded when a bound is set. Some buyers publish placeholders such as 1.
- **Keywords work differently per source:** TED searches the full notice text, Find a Tender results are matched on title, description and buyer name. Text is mostly in the buyer's language.
- **One notice, one record:** updates and later stages of a procurement are usually separate notices (with `deltaMode` they arrive as `new`; `amended` means the same notice ID changed).
- **A notice published on both** TED and Find a Tender is returned from each; records are de-duplicated within a source only.
- **Large UK windows are slow:** Find a Tender has no CPV or keyword search and rate-limits clients (the Actor waits as asked, usually 2 minutes). A week takes a few minutes; months can take much longer.
- **`buyerKeywords` / `excludeKeywords` are applied after the search:** a strict buyer filter may scan many notices to find a few matches. Scanned-but-dropped notices are free but take time; combine with CPV or country filters on large windows.
- If one source is unavailable, the other is still delivered and the run's status message says **INCOMPLETE**.

---

## Use with AI agents (MCP)

Connect through the [Apify MCP server](https://mcp.apify.com) from Claude, Cursor, VS Code or any MCP client. Copy-paste config:

```json
{
  "mcpServers": {
    "apify": {
      "url": "https://mcp.apify.com/?actors=velagrid/eu-uk-gov-tenders",
      "headers": { "Authorization": "Bearer YOUR_APIFY_API_TOKEN" }
    }
  }
}
```

Example prompts:

- *"Find UK market engagement notices and EU prior information notices about cloud services from the last week."*
- *"List NHS tenders for software published this month, excluding anything about catering or cleaning, sorted by value."*
- *"Run my daily German construction watch in delta mode and tell me only what is new or had its deadline changed."*
- *"Which contracting authorities published the most IT tenders this week, and what is their total estimated value in each currency?"*

---

## Security and reliability

- Requests go only to `api.ted.europa.eu` and `www.find-tender.service.gov.uk` over HTTPS, redirects refused, 20-second timeout, response size cap, backoff on 429/5xx.
- Pagination links are validated against the same allowlist before they are followed.
- Search input is whitelisted before it reaches a query; relevance terms are matched as plain text and never sent upstream.
- If the dataset or the billing API fails for good mid-run, the Actor stops, keeps every delivered tender, writes `OUTPUT` with a `DELIVERY_FAILED` or `CHARGE_FAILED` warning and fails the run visibly.

## Data licence and attribution

TED data © European Union, reusable under the European Commission's reuse policy. Find a Tender data is published under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/). The Actor does not extract contact fields, though free-text descriptions may mention them.

Built and maintained by **[VelaGrid Labs](https://velagridlabs.com)** · [Apify Store](https://apify.com/velagrid/eu-uk-gov-tenders) · [GitHub](https://github.com/velagridlabs/eu-uk-gov-tenders-actor). Not affiliated with or endorsed by the European Union or the UK Government.
