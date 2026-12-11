/**
 * Input validation and normalization. Everything that later reaches an upstream query is
 * reduced here to a closed alphabet (digits, known country codes, whitelisted keyword text).
 */

export const SOURCES = Object.freeze(['eu_ted', 'uk_fts']);
export const STAGES = Object.freeze(['planning', 'tender', 'award']);
export const DEFAULT_WINDOW_DAYS = 7;
export const MAX_WINDOW_DAYS = 366;
export const DEFAULT_MAX_ITEMS = 100;
export const MAX_ITEMS_LIMIT = 10_000;
const MAX_CPV_CODES = 50;
const MAX_KEYWORDS = 20;
const MAX_KEYWORD_LENGTH = 100;
export const MAX_RELEVANCE_TERMS = 50;
export const MAX_RELEVANCE_TERM_LENGTH = 100;
const DAY_MS = 86_400_000;
export const DEFAULT_STATE_STORE_NAME = 'eu-uk-gov-tenders-delta-state';
export const STATE_STORE_NAME_MIN_LENGTH = 3;
export const STATE_STORE_NAME_MAX_LENGTH = 63;
/** Apify storage names: letters, digits and inner hyphens; no leading or trailing hyphen. */
export const STATE_STORE_NAME_PATTERN = '^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$';
const STATE_STORE_NAME_RE = new RegExp(STATE_STORE_NAME_PATTERN);

/** ISO 3166-1 alpha-2 -> alpha-3 for the countries TED accepts in `buyer-country`. */
export const ISO2_TO_ISO3 = Object.freeze({
    AT: 'AUT', BE: 'BEL', BG: 'BGR', HR: 'HRV', CY: 'CYP', CZ: 'CZE', DK: 'DNK', EE: 'EST', FI: 'FIN',
    FR: 'FRA', DE: 'DEU', GR: 'GRC', HU: 'HUN', IE: 'IRL', IT: 'ITA', LV: 'LVA', LT: 'LTU', LU: 'LUX',
    MT: 'MLT', NL: 'NLD', PL: 'POL', PT: 'PRT', RO: 'ROU', SK: 'SVK', SI: 'SVN', ES: 'ESP', SE: 'SWE',
    IS: 'ISL', LI: 'LIE', NO: 'NOR', CH: 'CHE', GB: 'GBR',
    AL: 'ALB', BA: 'BIH', MD: 'MDA', ME: 'MNE', MK: 'MKD', RS: 'SRB', TR: 'TUR', UA: 'UKR', XK: 'XKX',
    GE: 'GEO', AD: 'AND', MC: 'MCO', SM: 'SMR',
});
// The EU institutions write Greece as EL, and "UK" is the usual shorthand for GB.
const ISO2_ALIASES = Object.freeze({ EL: 'GR', UK: 'GB' });
const ISO3_CODES = new Set(Object.values(ISO2_TO_ISO3));

export class InputError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InputError';
    }
}

export function toIso3(code) {
    if (typeof code !== 'string') return null;
    const upper = code.trim().toUpperCase();
    if (ISO3_CODES.has(upper)) return upper;
    const iso2 = Object.hasOwn(ISO2_ALIASES, upper) ? ISO2_ALIASES[upper] : upper;
    return Object.hasOwn(ISO2_TO_ISO3, iso2) ? ISO2_TO_ISO3[iso2] : null;
}

/**
 * Keep only characters that are inert inside a quoted TED phrase. Quotes, backslashes, wildcards
 * and every other operator character become spaces.
 */
export function sanitizeKeyword(value) {
    return String(value)
        .normalize('NFC')
        .replace(/[^\p{L}\p{M}\p{N} \-'’.&/+#,:()_]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * CPV is hierarchical: trailing zeros of a full 8-digit code mean "this node and everything under
 * it", so 72000000 becomes the prefix 72. Shorter values are used as typed.
 */
export function cpvToPrefix(value) {
    const text = String(value).trim().replace(/-\d$/, '');
    if (!/^\d{2,8}$/.test(text)) return null;
    if (text.length < 8) return text;
    const trimmed = text.replace(/0+$/, '');
    return trimmed.length >= 2 ? trimmed : text.slice(0, 2);
}

function stringArray(raw, name) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new InputError(`"${name}" must be an array.`);
    return raw
        .map((entry) => {
            if (typeof entry !== 'string' && typeof entry !== 'number') {
                throw new InputError(`"${name}" may only contain strings.`);
            }
            return String(entry).trim();
        })
        .filter(Boolean);
}

function enumArray(raw, name, allowed) {
    const values = stringArray(raw, name).map((v) => v.toLowerCase());
    for (const value of values) {
        if (!allowed.includes(value)) {
            throw new InputError(`"${name}" accepts only ${allowed.join(', ')}.`);
        }
    }
    return [...new Set(values)];
}

function parseDate(raw, name) {
    if (raw === undefined || raw === null || raw === '') return null;
    const match = typeof raw === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
    if (match) {
        const [text, year] = match;
        const time = Date.parse(`${text}T00:00:00Z`);
        // Round-trip rejects impossible dates such as 2026-02-30.
        if (Number(year) >= 2000 && Number.isFinite(time) && new Date(time).toISOString().startsWith(text)) return text;
    }
    throw new InputError(`"${name}" must be a real date in YYYY-MM-DD format.`);
}

function parseAmount(raw, name) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
        throw new InputError(`"${name}" must be a number of 0 or more.`);
    }
    return raw;
}

/**
 * Case-insensitive substring terms for the bid-desk relevance filters. They are only ever compared
 * with String#includes (never compiled into a RegExp or sent upstream), so any character is safe.
 */
export const foldText = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

function relevanceTerms(raw, name) {
    const values = stringArray(raw, name);
    if (values.length > MAX_RELEVANCE_TERMS) {
        throw new InputError(`"${name}" accepts at most ${MAX_RELEVANCE_TERMS} entries.`);
    }
    return [...new Set(values.map((value) => {
        if (value.length > MAX_RELEVANCE_TERM_LENGTH) {
            throw new InputError(`Each "${name}" entry is limited to ${MAX_RELEVANCE_TERM_LENGTH} characters.`);
        }
        const folded = foldText(value);
        // A one-character term would match (or exclude) nearly every notice.
        if ((folded.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2) {
            throw new InputError(`"${name}" entry "${value.slice(0, 20)}" needs at least 2 letters or digits.`);
        }
        return folded;
    }))];
}

/**
 * The named key-value store that keeps delta fingerprints between runs. Only a closed alphabet is
 * accepted, so the name can never address another storage, a path or the run's default store.
 */
export function parseStateStoreName(raw) {
    if (raw === undefined || raw === null || raw === '') return DEFAULT_STATE_STORE_NAME;
    if (typeof raw !== 'string') throw new InputError('"stateStoreName" must be a string.');
    const name = raw.trim();
    if (name.length < STATE_STORE_NAME_MIN_LENGTH || name.length > STATE_STORE_NAME_MAX_LENGTH) {
        throw new InputError(`"stateStoreName" must be ${STATE_STORE_NAME_MIN_LENGTH} to ${STATE_STORE_NAME_MAX_LENGTH} characters long.`);
    }
    if (!STATE_STORE_NAME_RE.test(name)) {
        throw new InputError('"stateStoreName" may contain only letters a-z, digits and inner hyphens (e.g. "my-tender-watch").');
    }
    if (name.toLowerCase() === 'default') {
        throw new InputError('"stateStoreName" must not be "default": use a dedicated named store.');
    }
    return name;
}

function parseBoolean(raw, name, fallback) {
    const value = raw ?? fallback;
    if (typeof value !== 'boolean') throw new InputError(`"${name}" must be true or false.`);
    return value;
}

const shiftDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export function parseInput(raw = {}, { now = new Date() } = {}) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InputError('Input must be a JSON object.');
    }
    const warnings = [];

    const sources = enumArray(raw.sources, 'sources', SOURCES);

    const cpvRaw = stringArray(raw.cpvCodes, 'cpvCodes');
    if (cpvRaw.length > MAX_CPV_CODES) throw new InputError(`"cpvCodes" accepts at most ${MAX_CPV_CODES} entries.`);
    const cpvPrefixes = [...new Set(cpvRaw.map((value) => {
        const prefix = cpvToPrefix(value);
        if (!prefix) throw new InputError(`Invalid CPV code "${value.slice(0, 20)}": use 2 to 8 digits.`);
        return prefix;
    }))];

    const countries = [...new Set(stringArray(raw.countries, 'countries').map((value) => {
        const iso3 = toIso3(value);
        if (!iso3) throw new InputError(`Unsupported country code "${value.slice(0, 10)}": use ISO-2 or ISO-3, e.g. FR or FRA.`);
        return iso3;
    }))];

    const keywordRaw = stringArray(raw.keywords, 'keywords');
    if (keywordRaw.length > MAX_KEYWORDS) throw new InputError(`"keywords" accepts at most ${MAX_KEYWORDS} entries.`);
    const keywords = [...new Set(keywordRaw.map((value) => {
        if (value.length > MAX_KEYWORD_LENGTH) {
            throw new InputError(`Each keyword is limited to ${MAX_KEYWORD_LENGTH} characters.`);
        }
        const clean = sanitizeKeyword(value);
        // Rejected rather than dropped: silently losing a filter would return (and bill) unrelated notices.
        if ((clean.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2) {
            throw new InputError(`Keyword "${value.slice(0, 20)}" needs at least 2 letters or digits.`);
        }
        if (clean !== value.normalize('NFC').replace(/\s+/g, ' ')) {
            warnings.push(`Unsupported characters were removed from a keyword; searching for "${clean}".`);
        }
        return clean;
    }))];

    const buyerKeywords = relevanceTerms(raw.buyerKeywords, 'buyerKeywords');
    const excludeKeywords = relevanceTerms(raw.excludeKeywords, 'excludeKeywords');

    const today = now.toISOString().slice(0, 10);
    const publishedTo = parseDate(raw.publishedTo, 'publishedTo');
    const publishedFrom = parseDate(raw.publishedFrom, 'publishedFrom');
    const to = publishedTo ?? today;
    const from = publishedFrom ?? shiftDays(to, -DEFAULT_WINDOW_DAYS);
    if (from > to) throw new InputError('"publishedFrom" must not be after "publishedTo" (or after today).');
    if ((Date.parse(to) - Date.parse(from)) / DAY_MS > MAX_WINDOW_DAYS) {
        throw new InputError(`The publication window is limited to ${MAX_WINDOW_DAYS} days.`);
    }

    const minValue = parseAmount(raw.minValue, 'minValue');
    const maxValue = parseAmount(raw.maxValue, 'maxValue');
    if (minValue !== null && maxValue !== null && minValue > maxValue) {
        throw new InputError('"minValue" must not be greater than "maxValue".');
    }

    const includeEarlyPipeline = raw.includeEarlyPipeline ?? true;
    if (typeof includeEarlyPipeline !== 'boolean') throw new InputError('"includeEarlyPipeline" must be true or false.');

    const stages = enumArray(raw.stages, 'stages', STAGES);
    if (!includeEarlyPipeline && stages.length === 1 && stages[0] === 'planning') {
        throw new InputError('stages ["planning"] needs "includeEarlyPipeline": true; every planning notice is early pipeline.');
    }

    const maxItems = raw.maxItems ?? DEFAULT_MAX_ITEMS;
    if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_ITEMS_LIMIT) {
        throw new InputError(`"maxItems" must be a whole number from 1 to ${MAX_ITEMS_LIMIT}.`);
    }

    const deltaMode = parseBoolean(raw.deltaMode, 'deltaMode', false);
    // Validated even when delta mode is off, so a typo is caught before the first delta run.
    const stateStoreName = parseStateStoreName(raw.stateStoreName);
    const includeBuyerRollups = parseBoolean(raw.includeBuyerRollups, 'includeBuyerRollups', true);

    return {
        warnings,
        options: {
            sources: sources.length ? sources : [...SOURCES],
            cpvPrefixes,
            countries,
            keywords,
            buyerKeywords,
            excludeKeywords,
            publishedFrom: from,
            publishedTo: to,
            minValue,
            maxValue,
            includeEarlyPipeline,
            stages,
            maxItems,
            deltaMode,
            stateStoreName,
            includeBuyerRollups,
        },
    };
}
