/** EU TED Search API v3: expert-query builder and iteration-token pagination. */
import { sanitizeKeyword } from './input.js';
import { TED_HOST, UpstreamError } from './http.js';

export const TED_SEARCH_URL = `https://${TED_HOST}/v3/notices/search`;

/** `links` is returned automatically and must not be listed. */
export const TED_FIELDS = Object.freeze([
    'publication-number', 'publication-date', 'notice-type', 'form-type', 'official-language',
    'notice-title', 'title-proc', 'title-part', 'title-lot',
    'description-proc', 'description-part', 'description-glo', 'description-lot',
    'buyer-name', 'buyer-country',
    'classification-cpv', 'main-classification-proc', 'main-classification-part', 'main-classification-lot',
    'estimated-value-proc', 'estimated-value-cur-proc', 'estimated-value-part', 'estimated-value-cur-part',
    'estimated-value-glo', 'estimated-value-cur-glo', 'estimated-value-lot', 'estimated-value-cur-lot',
    'framework-estimated-value-glo', 'framework-estimated-value-cur-glo',
    'framework-maximum-value-lot', 'framework-maximum-value-cur-lot',
    'total-value', 'total-value-cur',
    // Submission deadlines only. TED's "deadline" / "deadline-date-lot" is the question deadline (BT-13).
    'deadline-receipt-tender-date-lot', 'deadline-receipt-tender-time-lot',
    'deadline-receipt-request-date-lot', 'deadline-receipt-request-time-lot',
    'deadline-receipt-expressions-date-lot', 'deadline-receipt-expressions-time-lot',
]);

// The API caps page size at 250 and (fields x page size) at 10,000.
export const MAX_PAGE_SIZE = Math.min(250, Math.floor(10_000 / TED_FIELDS.length));
const MAX_PAGES = 1000;

/** `bri` (business registration) is deliberately absent: it is not a procurement notice. */
export const FORM_TYPES_BY_STAGE = Object.freeze({
    planning: ['planning', 'consultation'],
    tender: ['competition'],
    award: ['result', 'dir-awa-pre', 'cont-modif', 'completion'],
});

export function formTypesFor({ stages, includeEarlyPipeline }) {
    const wanted = stages.length ? stages : Object.keys(FORM_TYPES_BY_STAGE);
    return wanted
        .filter((stage) => includeEarlyPipeline || stage !== 'planning')
        .flatMap((stage) => FORM_TYPES_BY_STAGE[stage]);
}

/** Sanitizes again at the point of use, so no caller can place operators inside the query. */
export function quoteTedPhrase(term) {
    const clean = sanitizeKeyword(term);
    if (!clean) throw new Error('Empty search phrase.');
    return `"${clean}"`;
}

function assertShape(value, pattern, label) {
    if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Unsafe ${label} in TED query.`);
    return value;
}

export function buildTedQuery(options) {
    const date = (value) => assertShape(value, /^\d{4}-\d{2}-\d{2}$/, 'date').replaceAll('-', '');
    const formTypes = formTypesFor(options);
    if (!formTypes.length) throw new Error('No TED form types selected.');

    const clauses = [
        `publication-date>=${date(options.publishedFrom)}`,
        `publication-date<=${date(options.publishedTo)}`,
        `form-type IN (${formTypes.join(' ')})`,
    ];
    if (options.cpvPrefixes.length) {
        // The wildcard form also accepts prefixes that are not themselves CPV codes (TED answers
        // HTTP 400 for an unknown exact code).
        const cpv = options.cpvPrefixes
            .map((prefix) => `classification-cpv=${assertShape(prefix, /^\d{2,8}$/, 'CPV prefix')}*`);
        clauses.push(`(${cpv.join(' OR ')})`);
    }
    if (options.countries.length) {
        const codes = options.countries.map((code) => assertShape(code, /^[A-Z]{3}$/, 'country code'));
        clauses.push(`buyer-country IN (${codes.join(' ')})`);
    }
    if (options.keywords.length) {
        // One FT~ per term: FT~("a" OR "b") does not behave as a union.
        clauses.push(`(${options.keywords.map((term) => `FT~${quoteTedPhrase(term)}`).join(' OR ')})`);
    }
    return `${clauses.join(' AND ')} SORT BY publication-date DESC`;
}

/** Yields `{ items, warnings }` per result page, newest first. */
export async function* tedPages({ client, options }) {
    const query = buildTedQuery(options);
    const postFiltered = options.minValue !== null || options.maxValue !== null;
    const limit = postFiltered ? MAX_PAGE_SIZE : Math.min(MAX_PAGE_SIZE, Math.max(20, options.maxItems));
    let token = null;
    let scanned = 0;

    for (let page = 1; page <= MAX_PAGES; page += 1) {
        const body = {
            query,
            fields: TED_FIELDS,
            limit,
            paginationMode: 'ITERATION',
            ...(token ? { iterationNextToken: token } : {}),
        };
        const response = await client.requestJson(TED_SEARCH_URL, { method: 'POST', body });
        if (!Array.isArray(response?.notices)) throw new UpstreamError('TED returned an unexpected response format.');

        scanned += response.notices.length;
        const warnings = response.timedOut
            ? [{ code: 'UPSTREAM_TIMED_OUT', message: 'TED reported a search timeout; results may be incomplete.' }]
            : [];
        yield { items: response.notices, warnings };

        const next = response.iterationNextToken;
        const total = Number(response.totalNoticeCount);
        if (!response.notices.length || typeof next !== 'string' || !next || next === token
            || (Number.isFinite(total) && scanned >= total)) return;
        token = next;
    }
    yield { items: [], warnings: [{ code: 'PAGE_CAP', message: `Stopped after ${MAX_PAGES} TED pages.` }] };
}
