# EU TED & UK Find a Tender Procurement Extractor

**Government tenders, awards and early-pipeline notices from the EU and the UK in one schema, by VelaGrid Labs.**

Data comes live from the two official APIs: [EU TED Search API v3](https://ted.europa.eu) and the [UK Find a Tender](https://www.find-tender.service.gov.uk) OCDS API. No browser, no proxies, no API key.

- **See opportunities before the tender opens:** UK Procurement Act 2023 **UK1 Pipeline** and **UK2 Preliminary Market Engagement** notices (plus UK3 Planned Procurement), and EU **Prior Information Notices** and market consultations, flagged with `isEarlyPipeline: true`.
- **Filter** by CPV code, buyer country, keyword, publication date, contract value and stage.
- **One record shape** for both sources, ready for a CRM, a spreadsheet or an AI agent.

---

## Use cases

- **Bid and sales teams:** a weekly feed of IT, construction or health tenders in your markets.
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
  "maxItems": 200
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `sources` | string[] | `["eu_ted", "uk_fts"]` | Which APIs to search. |
| `cpvCodes` | string[] | | 2–8 digits. A full code includes its children: `72000000` is all IT services. |
| `countries` | string[] | | ISO-2 or ISO-3. Find a Tender is searched only when empty or containing GB. |
| `keywords` | string[] | | Whole words or phrases, any one matches. |
| `publishedFrom` / `publishedTo` | `YYYY-MM-DD` | last 7 days | Inclusive; at most 366 days. |
| `minValue` / `maxValue` | integer | | In the notice's own currency. |
| `includeEarlyPipeline` | boolean | `true` | `false` drops all planning-stage notices. |
| `stages` | string[] | all | `planning`, `tender`, `award`. |
| `maxItems` | integer 1–10000 | `100` | Records delivered and charged. |

For **only early pipeline**, use `"stages": ["planning"]`.

---

## Output

Real UK2 record (description shortened):

```json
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
  "fetchedAt": "2026-12-08T23:21:35.399Z"
}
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

Dataset views: **Overview**, **Early pipeline** and **High value** are column layouts; use the input filters to narrow the rows themselves.

The key-value store record `OUTPUT` holds a run summary with per-source status and warnings.

---

## Read this before relying on the data

- **Values are not converted between currencies.** `minValue: 100000` means 100,000 of whatever the notice uses (EUR, GBP, SEK, PLN…). Notices without a value are excluded when a bound is set. Some buyers publish placeholders such as 1.
- **Keywords work differently per source:** TED searches the full notice text, Find a Tender results are matched on title, description and buyer name. Text is mostly in the buyer's language.
- **One notice, one record:** updates and later stages of a procurement are separate notices.
- **A notice published on both** TED and Find a Tender is returned from each; records are de-duplicated within a source only.
- **Large UK windows are slow:** Find a Tender has no CPV or keyword search and rate-limits clients (the Actor waits as asked, usually 2 minutes). A week takes a few minutes; months can take much longer.
- If one source is unavailable, the other is still delivered and the run's status message says **INCOMPLETE**.

---

## Pay-per-Event pricing

| Event | Price | Charged when |
| --- | --- | --- |
| `tender-extracted` | **$0.003 per tender** ($3.00 per 1,000 tenders) | A notice is delivered to the dataset. |

- **$0 for empty results, filtered-out notices and failed sources.**
- Set a maximum total charge on the run; the Actor stops cleanly when it is reached.
- Progress is saved across platform migrations, so a notice is not delivered or billed twice within a run.
- Separate runs are independent: schedule with a non-overlapping date window to avoid paying for the same notice again.

---

## Use with AI agents (MCP)

Connect through the [Apify MCP server](https://mcp.apify.com) from Claude, Cursor or any MCP client:

```json
{
  "mcpServers": {
    "apify": {
      "url": "https://mcp.apify.com/?actors=keratinous_molecule_o2d/eu-uk-gov-tenders",
      "headers": { "Authorization": "Bearer YOUR_APIFY_API_TOKEN" }
    }
  }
}
```

Example prompt: *"Find UK market engagement notices and EU prior information notices about cloud services from the last week."*

---

## Security and reliability

- Requests go only to `api.ted.europa.eu` and `www.find-tender.service.gov.uk` over HTTPS, redirects refused, 20-second timeout, response size cap, backoff on 429/5xx.
- Pagination links are validated against the same allowlist before they are followed.
- Search input is whitelisted before it reaches a query.

## Data licence and attribution

TED data © European Union, reusable under the European Commission's reuse policy. Find a Tender data is published under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/). The Actor does not extract contact fields, though free-text descriptions may mention them.

Built and maintained by **VelaGrid Labs**. Not affiliated with or endorsed by the European Union or the UK Government.
