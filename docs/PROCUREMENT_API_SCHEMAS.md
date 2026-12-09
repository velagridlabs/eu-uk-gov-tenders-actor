# Procurement API schemas (verified live, 8–9 December 2026)

Everything below was observed by calling the two official APIs directly. Neither needs a key.

---

## 1. EU TED Search API v3

`POST https://api.ted.europa.eu/v3/notices/search` with `Content-Type: application/json`.

### Request

```json
{
  "query": "publication-date>=20261201 AND publication-date<=20261208 AND (classification-cpv=72* OR classification-cpv=48*) SORT BY publication-date DESC",
  "fields": ["publication-number", "notice-title", "buyer-name"],
  "limit": 250,
  "paginationMode": "ITERATION",
  "iterationNextToken": "<from the previous response; omit on the first call>"
}
```

- `fields` is required and closed: an unknown name returns HTTP 400 listing all ~1,830 supported names.
- `links` (xml, pdf, html, per language) is returned even though it is not requested.
- Optional `scope` (`ALL` default, `ACTIVE`).

### Response

```json
{ "notices": [ { "...requested fields...": "", "links": {} } ], "totalNoticeCount": 22036, "iterationNextToken": "AAAB…", "timedOut": false }
```

A field with no data is **absent**, not null.

### Limits

| Limit | Value | Error type |
| --- | --- | --- |
| `limit` | 250 | `SEARCH_EXCEEDS_MAX_LIMIT` |
| fields × limit | 10,000 | `SEARCH_FIELDS_PER_PAGE_EXCEEDS_MAX_LIMIT` |
| page × limit (`page` mode) | 15,000 | `SEARCH_WINDOW_TOO_WIDE` |
| bursts | HTTP 429 (nginx HTML, no `Retry-After`) after roughly 9 back-to-back requests | |

`ITERATION` mode has no window cap. It returns an `iterationNextToken` **even when there are no results**, so stop on an empty page or when `totalNoticeCount` is reached.

### Expert query syntax

| Need | Syntax | Notes |
| --- | --- | --- |
| Date range | `publication-date>=20261201 AND publication-date<=20261208` | `YYYYMMDD`; `today(-7)` also works |
| CPV | `classification-cpv=72*` or `classification-cpv IN (72000000 48000000)` | Exact codes are hierarchical (`72000000` matched the same 1,392 notices as `72*`). An unknown exact code (`99999999`) is HTTP 400 `QUERY_UNSUPPORTED_FIELD_VALUE`; an unknown prefix (`99*`) is just 0 results. |
| Buyer country | `buyer-country IN (FRA DEU)` | ISO 3166-1 alpha-3. Unknown values are HTTP 400. `GBR` is accepted. |
| Full text | `(FT~"cloud" OR FT~"data platform")` | Quoted value is a phrase. `FT~("a" OR "b")` is accepted but returned far fewer results than two `FT~` clauses, so it is not used. `*` acts as a wildcard inside the quotes; `\"` is an escaped quote. |
| Form type | `form-type IN (planning competition)` | |
| Sort | `SORT BY publication-date DESC` | |

**Injection handling:** keyword text is whitelisted to letters, digits, spaces and `- ' ’ . & / + # , : ( ) _`, so quotes, backslashes and wildcards never reach the query. CPV, country and date values are re-checked against fixed patterns while the query is built.

### Multilingual shapes

| Field | Shape |
| --- | --- |
| `notice-title` | `{ "eng": "Country – CPV label – title", "deu": "…" }` (all EU languages) |
| `title-proc`, `description-proc` | `{ "deu": "…" }` (usually the original language only) |
| `title-lot`, `title-part`, `description-lot`, `description-part`, `buyer-name` | `{ "deu": ["…", "…"] }` |
| `official-language` | `["DEU"]` |

### Notice types

| `form-type` | `notice-type` values seen (`notice-subtype`) | Actor stage |
| --- | --- | --- |
| `planning` | `pin-buyer` (1), `pin-only` (4, 5), `pin-rtl` (7), `pin-tran` (T01) | planning, early pipeline |
| `consultation` | `pmc` (E1) | planning, early pipeline |
| `competition` | `cn-standard`, `cn-social`, `cn-desg`, `qu-sy`, `pin-cfc-standard`, `pin-cfc-social` | tender |
| `result` | `can-standard`, `can-social`, `can-desg` | award |
| `dir-awa-pre` | `veat` | award |
| `cont-modif` | `can-modif` | award |
| `completion` | `compl` | award |
| `bri` | `brin-ecs`, `brin-eeig` | excluded (business registration, not procurement) |

A `pin-cfc-*` notice is a prior information notice **used as the call for competition**, so it is a live tender, not early pipeline.

### Values, dates, deadlines

- `publication-date`: `"2026-12-08+01:00"` (a date with offset, no time).
- `estimated-value-proc`: string (`"557385.00"`) with `estimated-value-cur-proc` string. Lot variants are string arrays; the currency array may be de-duplicated. `total-value` is a **number** with `total-value-cur` array.
- `0` is common and means "not disclosed". Some buyers publish `1` as a placeholder; it is passed through.
- Submission deadlines: `deadline-receipt-tender-date-lot` / `-time-lot`, `deadline-receipt-request-*` (request to participate), `deadline-receipt-expressions-*`. Date and time are separate: `"2027-01-21+01:00"`, `"12:00:00+01:00"`.
- **Trap:** the fields `deadline` and `deadline-date-lot` are BT-13, the deadline for *additional information requests* (they equalled `BT-13(d)-Lot`, days or weeks before `BT-131(d)-Lot`). The Actor does not use them.
- `classification-cpv` repeats codes (procedure and lot level); `main-classification-proc` is the primary one.

---

## 2. UK Find a Tender OCDS API

`GET https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages`

| Parameter | Verified behaviour |
| --- | --- |
| `updatedFrom`, `updatedTo` | `YYYY-MM-DDTHH:MM:SS` (a trailing `Z` is accepted). A date without time is HTTP 400. |
| `limit` | 1–100; outside that is HTTP 400. |
| `stages` | `planning`, `tender` or `award` (anything else is 400). **Not reliable:** `planning` returned 27 releases for a week in which the unfiltered feed held well over 100 planning releases in its last three days alone; a comma-separated list returns nothing; repeating it (`stages=planning&stages=tender`) returned no plain `planning` releases, so it is not a union either. The Actor filters stages itself. |
| `cursor` | Taken from `links.next`. A modified cursor is HTTP 400. |

Rate limit: HTTP 429, plain text body, `Retry-After: 120`, after a few dozen requests in a short period. A week is roughly 3,000 releases (about 31 pages), so a full-week scan normally waits once.

### Response

```json
{
  "uri": "…", "version": "1.1", "publishedDate": "…", "publisher": { "name": "Cabinet Office" },
  "releases": [ ],
  "links": { "next": "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages?updatedFrom=…&updatedTo=…&limit=100&cursor=…" }
}
```

`links` is **absent** on the last page. Releases are newest first. `links.next` comes from the response body, so the Actor follows it only if it is HTTPS, on `www.find-tender.service.gov.uk`, at the same path.

### Release structure used

| Output | Source |
| --- | --- |
| `noticeId` | `release.id` (`116354-2026`) |
| `ocid` | `release.ocid` (several releases can share one) |
| stage | notice type, else `release.tag` (`planning`, `planningUpdate`, `tender`, `tenderUpdate`, `tenderCancellation`, `award`, `contract`, `contractAmendment`, `contractTermination`, `implementation`; a release may carry several) |
| `publishedAt` | `release.date` (UTC) |
| `title`, `description` | `tender.title`, `tender.description` (legacy notices contain `<br/>` markup) |
| `buyerName`, `buyerCountry` | `buyer.name`; `parties[role=buyer].address.country` (often absent on legacy notices) |
| CPV (`scheme: "CPV"`) | `tender.classification` (mostly legacy), `tender.items[].additionalClassifications[]` and `.classification`, `awards[].items[]` |
| value | `tender.value { amount, amountGross, currency }` (`amount` excludes VAT, may be missing), else `tender.lots[].value`, else `awards[].value`, else `contracts[].value` |
| deadline | `tender.tenderPeriod.endDate`, else `tender.expressionOfInterestDeadline`, else `planning.milestones[type=engagement].dueDate` |
| language | `release.language` (`en`) |

`tender.communication.futureNoticeDate` (UK1/UK3) is when a later notice is expected, not a deadline.

### Procurement Act 2023 notice types

The type is `noticeType` on the document whose `id` equals the release id, under `planning.documents`, `tender.documents`, `awards[].documents` or `contracts[].documents`. `documentType` is not enough: UK1 and UK3 are both `plannedProcurementNotice`.

| Code | Notice | Actor stage |
| --- | --- | --- |
| **UK1** | Pipeline notice | planning, early pipeline |
| **UK2** | Preliminary market engagement notice | planning, early pipeline |
| UK3 | Planned procurement notice | planning, early pipeline |
| UK4 | Tender notice | tender |
| UK5 | Transparency notice (direct award) | award |
| UK6, UK7 | Contract award / contract details | award |
| UK9, UK10, UK11 | Implementation, contract change, termination | award |
| UK12 | Tender cancellation | tender |
| UK15 | seen with `documentType: awardNotice` | award |

Notices under older regimes (`legalBasis` `32014L0024`, health Provider Selection Regime, and so on) have no UK code; their `noticeTypeCode` in the output is the tag list, for example `award,contract`.
