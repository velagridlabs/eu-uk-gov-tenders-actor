/**
 * Contracting-authority (buyer) procurement rollups across the notices a run delivered, written to
 * the default key-value store as BUYER_ROLLUPS. Computed in-run at no extra charge.
 *
 * Rules:
 *  - buyer names from EU TED and UK Find a Tender are matched on a normalized key that folds case,
 *    Unicode width/compatibility forms, exotic whitespace and punctuation variants, but never strips
 *    accents or non-Latin letters ("Région" stays distinct from "Region", "Łódź" stays "łódź");
 *  - money is only ever summed within one currency: EUR, GBP, PLN... each get their own total;
 *  - deadlines are classified against the time the rollup is generated.
 */

export const BUYER_ROLLUPS_KEY = 'BUYER_ROLLUPS';
export const BUYER_ROLLUPS_SCHEMA = 'velagrid/eu-uk-gov-tenders/buyer-rollups';
export const URGENT_WINDOW_DAYS = 14;
export const MAX_ROLLUP_BUYERS = 5000;
const TOP_CPV_CODES = 10;
const MAX_NAME_VARIANTS = 5;
const DAY_MS = 86_400_000;
export const UNSPECIFIED_CURRENCY = 'UNSPECIFIED';

/** Fields a rollup needs from a dataset row (also used to reload rows after a resurrect). */
export const ROLLUP_FIELDS = Object.freeze([
    'source', 'noticeId', 'buyerName', 'buyerCountry', 'estimatedValue', 'currency', 'primaryCpv', 'cpvCodes',
    'deadlineAt', 'isEarlyPipeline', 'noticeStage', 'publishedAt', 'changeType',
]);

/** CPV 2008 divisions (first two digits). */
export const CPV_DIVISIONS = Object.freeze({
    '03': 'Agricultural, farming, fishing, forestry and related products',
    '09': 'Petroleum products, fuel, electricity and other sources of energy',
    14: 'Mining, basic metals and related products',
    15: 'Food, beverages, tobacco and related products',
    16: 'Agricultural machinery',
    18: 'Clothing, footwear, luggage articles and accessories',
    19: 'Leather and textile fabrics, plastic and rubber materials',
    22: 'Printed matter and related products',
    24: 'Chemical products',
    30: 'Office and computing machinery, equipment and supplies',
    31: 'Electrical machinery, apparatus, equipment and consumables; lighting',
    32: 'Radio, television, communication, telecommunication and related equipment',
    33: 'Medical equipments, pharmaceuticals and personal care products',
    34: 'Transport equipment and auxiliary products to transportation',
    35: 'Security, fire-fighting, police and defence equipment',
    37: 'Musical instruments, sport goods, games, toys, handicraft, art materials and accessories',
    38: 'Laboratory, optical and precision equipments (excl. glasses)',
    39: 'Furniture, furnishings, domestic appliances and cleaning products',
    41: 'Collected and purified water',
    42: 'Industrial machinery',
    43: 'Machinery for mining, quarrying, construction equipment',
    44: 'Construction structures and materials; auxiliary products to construction',
    45: 'Construction work',
    48: 'Software package and information systems',
    50: 'Repair and maintenance services',
    51: 'Installation services (except software)',
    55: 'Hotel, restaurant and retail trade services',
    60: 'Transport services (excl. waste transport)',
    63: 'Supporting and auxiliary transport services; travel agencies services',
    64: 'Postal and telecommunications services',
    65: 'Public utilities',
    66: 'Financial and insurance services',
    70: 'Real estate services',
    71: 'Architectural, construction, engineering and inspection services',
    72: 'IT services: consulting, software development, Internet and support',
    73: 'Research and development services and related consultancy services',
    75: 'Administration, defence and social security services',
    76: 'Services related to the oil and gas industry',
    77: 'Agricultural, forestry, horticultural, aquacultural and apicultural services',
    79: 'Business services: law, marketing, consulting, recruitment, printing and security',
    80: 'Education and training services',
    85: 'Health and social work services',
    90: 'Sewage, refuse, cleaning and environmental services',
    92: 'Recreational, cultural and sporting services',
    98: 'Other community, social and personal services',
});

/** Whitespace-collapsed display form of a buyer name (NFC, nothing else changed). */
export const displayBuyerName = (name) => (typeof name === 'string'
    ? name.normalize('NFC').replace(/[\s  -   　]+/gu, ' ').trim() || null
    : null);

/**
 * Matching key for a buyer name. Folds case, compatibility forms (full-width letters, ligatures),
 * every kind of space, typographic quotes and dashes, dots in abbreviations ("S.A." = "SA") and
 * commas; keeps accents and every script intact.
 */
export function normalizeBuyerName(name) {
    if (typeof name !== 'string') return null;
    const key = name
        .normalize('NFKC')
        .replace(/[­​-‍⁠﻿]/g, '')
        .replace(/[\p{Cc}\p{Z}]+/gu, ' ')
        .replace(/[‘’‚‛`´ʼ]/g, "'")
        .replace(/[‐-―−]/g, '-')
        .replace(/["“”„‟«»]/g, ' ')
        .toLowerCase()
        .replace(/\./g, '')
        .replace(/[,:]/g, ' ')
        .replace(/\s*;\s*/g, '; ')
        .replace(/\s*([-/])\s*/g, '$1')
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')')
        .replace(/\s+/g, ' ')
        .replace(/^[\s\-'/;]+|[\s\-'/;]+$/g, '')
        .normalize('NFC');
    return key || null;
}

const roundMoney = (value) => Math.round(value * 100) / 100;

/** Deadline instant in ms; a date without a time counts until the end of that day (UTC). */
export function deadlineTime(value) {
    if (typeof value !== 'string' || !value) return null;
    const text = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59Z` : value;
    const time = Date.parse(text);
    return Number.isFinite(time) ? time : null;
}

const increment = (map, key, by = 1) => { map.set(key, (map.get(key) ?? 0) + by); };
const sortedObject = (map) => Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const byCountThenKey = ([ka, a], [kb, b]) => (b - a) || (ka < kb ? -1 : ka > kb ? 1 : 0);

export const cpvDivision = (record) => {
    const code = record.primaryCpv ?? (Array.isArray(record.cpvCodes) ? record.cpvCodes[0] : null);
    return typeof code === 'string' && /^\d{8}$/.test(code) ? code.slice(0, 2) : null;
};

function createAccumulator() {
    return {
        noticeCount: 0,
        sources: new Map(),
        countries: new Map(),
        stages: new Map(),
        changeTypes: new Map(),
        money: new Map(),
        undisclosedValueNoticeCount: 0,
        cpv: new Map(),
        sectors: new Map(),
        earliest: null,
        upcomingDeadlineCount: 0,
        urgent: 0,
        early: 0,
        latestPublishedAt: null,
    };
}

function add(acc, record, { now }) {
    acc.noticeCount += 1;
    increment(acc.sources, record.source ?? 'unknown');
    if (record.buyerCountry) increment(acc.countries, record.buyerCountry);
    if (record.noticeStage) increment(acc.stages, record.noticeStage);
    if (record.changeType) increment(acc.changeTypes, record.changeType);

    const amount = record.estimatedValue;
    if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
        const code = typeof record.currency === 'string' && /^[A-Za-z]{3}$/.test(record.currency)
            ? record.currency.toUpperCase() : UNSPECIFIED_CURRENCY;
        const bucket = acc.money.get(code) ?? { total: 0, disclosedNoticeCount: 0, maxNoticeValue: 0 };
        bucket.total = roundMoney(bucket.total + amount);
        bucket.disclosedNoticeCount += 1;
        bucket.maxNoticeValue = Math.max(bucket.maxNoticeValue, amount);
        acc.money.set(code, bucket);
    } else {
        acc.undisclosedValueNoticeCount += 1;
    }

    if (record.primaryCpv) increment(acc.cpv, record.primaryCpv);
    const division = cpvDivision(record);
    if (division) increment(acc.sectors, division);

    const time = deadlineTime(record.deadlineAt);
    if (time !== null && time >= now) {
        acc.upcomingDeadlineCount += 1;
        if (!acc.earliest || time < acc.earliest.time) acc.earliest = { time, value: record.deadlineAt };
        if (time <= now + URGENT_WINDOW_DAYS * DAY_MS) acc.urgent += 1;
    }
    if (record.isEarlyPipeline) acc.early += 1;
    if (typeof record.publishedAt === 'string' && (!acc.latestPublishedAt || record.publishedAt > acc.latestPublishedAt)) {
        acc.latestPublishedAt = record.publishedAt;
    }
}

const sectorList = (sectors) => [...sectors.entries()].sort(byCountThenKey)
    .map(([division, count]) => ({ division, label: CPV_DIVISIONS[division] ?? null, count }));

function finish(acc) {
    return {
        noticeCount: acc.noticeCount,
        sources: [...acc.sources.keys()].sort(),
        countries: [...acc.countries.keys()].sort(),
        stages: sortedObject(acc.stages),
        estimatedValueByCurrency: sortedObject(acc.money),
        undisclosedValueNoticeCount: acc.undisclosedValueNoticeCount,
        primaryCpvCodes: [...acc.cpv.entries()].sort(byCountThenKey).slice(0, TOP_CPV_CODES)
            .map(([code, count]) => ({ code, count })),
        sectors: sectorList(acc.sectors),
        earliestDeadline: acc.earliest?.value ?? null,
        upcomingDeadlineCount: acc.upcomingDeadlineCount,
        urgentDeadlinesWithin14dCount: acc.urgent,
        earlyPipelineCount: acc.early,
        latestPublishedAt: acc.latestPublishedAt,
        changeTypes: sortedObject(acc.changeTypes),
    };
}

/**
 * @param records delivered records (or dataset rows with ROLLUP_FIELDS), each counted once per
 *   `source:noticeId`.
 */
export function buildBuyerRollups(records, {
    now = Date.now(), deltaMode = false, maxBuyers = MAX_ROLLUP_BUYERS,
} = {}) {
    const seen = new Set();
    const buyers = new Map();
    const totals = createAccumulator();
    let unattributed = 0;

    for (const record of records) {
        if (!record || typeof record !== 'object') continue;
        const id = `${record.source}:${record.noticeId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        add(totals, record, { now });

        const key = normalizeBuyerName(record.buyerName);
        if (!key) {
            unattributed += 1;
            continue;
        }
        let buyer = buyers.get(key);
        if (!buyer) {
            buyer = { acc: createAccumulator(), names: new Map() };
            buyers.set(key, buyer);
        }
        add(buyer.acc, record, { now });
        increment(buyer.names, displayBuyerName(record.buyerName));
    }

    const list = [...buyers.entries()].map(([buyerKey, { acc, names }]) => {
        const variants = [...names.entries()].sort(byCountThenKey).map(([name]) => name);
        return {
            buyerKey,
            buyerName: variants[0],
            nameVariants: variants.slice(0, MAX_NAME_VARIANTS),
            ...finish(acc),
        };
    }).sort((a, b) => (b.noticeCount - a.noticeCount) || (a.buyerKey < b.buyerKey ? -1 : a.buyerKey > b.buyerKey ? 1 : 0));

    const total = finish(totals);
    return {
        schema: BUYER_ROLLUPS_SCHEMA,
        version: 1,
        generatedAt: new Date(now).toISOString(),
        scope: deltaMode
            ? 'Notices delivered by this run in delta mode (new and amended since the previous run).'
            : 'Notices delivered to the default dataset by this run.',
        deltaMode,
        urgentWindowDays: URGENT_WINDOW_DAYS,
        noticeCount: total.noticeCount,
        buyerCount: list.length,
        unattributedNoticeCount: unattributed,
        totals: {
            sources: sortedObject(totals.sources),
            countries: sortedObject(totals.countries),
            stages: total.stages,
            estimatedValueByCurrency: total.estimatedValueByCurrency,
            undisclosedValueNoticeCount: total.undisclosedValueNoticeCount,
            sectors: total.sectors,
            earliestDeadline: total.earliestDeadline,
            urgentDeadlinesWithin14dCount: total.urgentDeadlinesWithin14dCount,
            earlyPipelineCount: total.earlyPipelineCount,
            changeTypes: total.changeTypes,
        },
        truncated: list.length > maxBuyers,
        buyers: list.slice(0, maxBuyers),
    };
}

/** Keeps the minimal projection of each delivered record, keyed so a row is never counted twice. */
export function createRollupCollector() {
    const rows = new Map();
    return {
        add(record) {
            const row = {};
            for (const field of ROLLUP_FIELDS) row[field] = record[field] ?? null;
            rows.set(`${record.source}:${record.noticeId}`, row);
        },
        addAll(records) { for (const record of records) this.add(record); },
        get size() { return rows.size; },
        build(options) { return buildBuyerRollups(rows.values(), options); },
    };
}
