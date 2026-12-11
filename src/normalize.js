/** Maps raw TED notices and Find a Tender OCDS releases onto one record shape. */
import { toIso3 } from './input.js';
import { UK_FTS_HOST } from './http.js';

export const MAX_DESCRIPTION_LENGTH = 5000;

/**
 * Change-tracking columns. Without delta mode every record is a plain "snapshot"; in delta mode the
 * pipeline replaces them with "new" or "amended" and the tracked fields that changed.
 */
export const CHANGE_TYPES = Object.freeze(['new', 'amended', 'snapshot']);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const asArray = (value) => (value === undefined || value === null ? [] : [value].flat(2));
const unique = (values) => [...new Set(values)];

export function cleanText(value, maxLength = MAX_DESCRIPTION_LENGTH) {
    if (typeof value !== 'string') return null;
    const text = value
        .slice(0, maxLength * 4)
        .replace(/<br\s*\/?>|<\/p>/gi, '\n')
        .replace(/<\/?[a-z][^<>]*>/gi, ' ')
        .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name) => ENTITIES[name])
        .replace(/\r/g, '')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ ?\n ?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (!text) return null;
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

const toAmount = (value) => {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    // Zero is how many notices say "not disclosed".
    return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : null;
};
const roundMoney = (value) => Math.round(value * 100) / 100;

/** Sum of amounts, but only when they all share one currency. */
function sumValues(amounts, currencies) {
    const numbers = amounts.map(toAmount).filter((n) => n !== null);
    const codes = unique(currencies.filter(Boolean));
    if (!numbers.length || codes.length > 1) return null;
    return { amount: roundMoney(numbers.reduce((a, b) => a + b, 0)), currency: codes[0] ?? null };
}

// ---------------------------------------------------------------- EU TED

/**
 * Pick one language from a TED multilingual object ({ "deu": "..." } or { "deu": ["..."] }):
 * English, then the notice's official languages, then whatever is there.
 */
export function pickLanguage(dict, preferred = []) {
    if (typeof dict === 'string') return [dict];
    if (!dict || typeof dict !== 'object') return [];
    for (const lang of ['eng', ...preferred, ...Object.keys(dict)]) {
        const values = asArray(dict[lang]).filter((v) => typeof v === 'string' && v.trim());
        if (values.length) return values;
    }
    return [];
}

export function tedStage(formType) {
    if (formType === 'planning' || formType === 'consultation') return 'planning';
    if (formType === 'competition') return 'tender';
    if (['result', 'dir-awa-pre', 'cont-modif', 'completion'].includes(formType)) return 'award';
    return 'unknown';
}

function tedValue(notice) {
    const single = (amountKey, currencyKey, basis) => {
        const sum = sumValues(asArray(notice[amountKey]), asArray(notice[currencyKey]));
        return sum && { ...sum, basis };
    };
    // total-value is a result figure, so it is only used when no estimate exists.
    return single('estimated-value-proc', 'estimated-value-cur-proc', 'estimated')
        ?? single('estimated-value-glo', 'estimated-value-cur-glo', 'estimated')
        ?? single('estimated-value-part', 'estimated-value-cur-part', 'estimated')
        ?? single('estimated-value-lot', 'estimated-value-cur-lot', 'lot_sum')
        ?? single('framework-estimated-value-glo', 'framework-estimated-value-cur-glo', 'framework')
        ?? single('framework-maximum-value-lot', 'framework-maximum-value-cur-lot', 'framework')
        ?? single('total-value', 'total-value-cur', 'award_total');
}

/** TED sends date "2027-01-21+01:00" and time "12:00:00+01:00" separately. */
export function joinTedDateTime(date, time) {
    const day = /^(\d{4}-\d{2}-\d{2})(Z|[+-]\d{2}:\d{2})?$/.exec(date ?? '');
    if (!day) return null;
    const clock = /^(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(time ?? '');
    // Without a time, report the date alone rather than inventing one.
    return clock ? `${day[1]}T${clock[1]}${clock[2] ?? day[2] ?? ''}` : day[1];
}

function tedDeadline(notice) {
    for (const kind of ['tender', 'request', 'expressions']) {
        const dates = asArray(notice[`deadline-receipt-${kind}-date-lot`]);
        const times = asArray(notice[`deadline-receipt-${kind}-time-lot`]);
        const joined = dates
            .map((date, i) => joinTedDateTime(date, times.length === dates.length ? times[i] : times[0]))
            .filter(Boolean)
            .sort((a, b) => Date.parse(a) - Date.parse(b));
        if (joined.length) return joined[0];
    }
    return null;
}

export function normalizeTed(notice, { fetchedAt }) {
    const noticeId = notice?.['publication-number'];
    if (typeof noticeId !== 'string' || !/^\d{1,8}-\d{4}$/.test(noticeId)) return null;

    const languages = unique(asArray(notice['official-language']).map((l) => String(l).toLowerCase()));
    const first = (...keys) => {
        for (const key of keys) {
            const values = pickLanguage(notice[key], languages);
            if (values.length) return values;
        }
        return [];
    };
    const stage = tedStage(notice['form-type']);
    const cpvCodes = unique([
        ...asArray(notice['main-classification-proc']),
        ...asArray(notice['classification-cpv']),
    ].filter((c) => /^\d{8}$/.test(c)));
    const primaryCpv = ['proc', 'part', 'lot']
        .flatMap((level) => asArray(notice[`main-classification-${level}`]))
        .find((c) => /^\d{8}$/.test(c)) ?? cpvCodes[0] ?? null;
    const value = tedValue(notice);
    const buyers = unique(first('buyer-name'));

    return {
        source: 'eu_ted',
        noticeId,
        ocid: null,
        noticeStage: stage,
        isEarlyPipeline: stage === 'planning',
        noticeTypeCode: notice['notice-type'] ?? null,
        title: cleanText(first('title-proc', 'title-part', 'title-lot', 'notice-title')[0], 500),
        description: cleanText(unique(first('description-proc', 'description-part', 'description-glo', 'description-lot')).join('\n\n')),
        buyerName: buyers.length ? buyers.join('; ') : null,
        buyerCountry: asArray(notice['buyer-country'])[0] ?? null,
        cpvCodes: unique([primaryCpv, ...cpvCodes].filter(Boolean)),
        primaryCpv,
        estimatedValue: value?.amount ?? null,
        currency: value?.currency ?? null,
        valueBasis: value?.basis ?? null,
        publishedAt: String(notice['publication-date'] ?? '').slice(0, 10) || null,
        deadlineAt: tedDeadline(notice),
        noticeUrl: `https://ted.europa.eu/en/notice/-/detail/${noticeId}`,
        languages,
        fetchedAt,
        // TED publishes a status change as a separate notice (stage / notice type), not as a field.
        tenderStatus: null,
        changeType: 'snapshot',
        changedFields: [],
    };
}

// ---------------------------------------------------------------- UK Find a Tender

const UK_NOTICE_STAGE = Object.freeze({
    UK1: 'planning', UK2: 'planning', UK3: 'planning',
    UK4: 'tender', UK12: 'tender',
    UK5: 'award', UK6: 'award', UK7: 'award', UK9: 'award', UK10: 'award', UK11: 'award', UK15: 'award',
});

const ISO639 = Object.freeze({ en: 'eng', cy: 'cym', gd: 'gla', ga: 'gle', fr: 'fra' });

function ukDocuments(release) {
    return [
        release.planning,
        release.tender,
        ...asArray(release.awards),
        ...asArray(release.contracts),
    ].flatMap((section) => asArray(section?.documents));
}

/** The Procurement Act 2023 notice type (UK1...UK17) of this release; legacy notices have none. */
export function ukNoticeType(release) {
    const own = ukDocuments(release)
        .find((doc) => doc?.id === release.id && /^UK\d{1,2}$/.test(doc.noticeType ?? ''));
    return own?.noticeType ?? null;
}

export function ukStage(tags, noticeType) {
    if (noticeType && Object.hasOwn(UK_NOTICE_STAGE, noticeType)) return UK_NOTICE_STAGE[noticeType];
    const has = (...prefixes) => asArray(tags).some((tag) => prefixes.some((p) => String(tag).startsWith(p)));
    if (has('award', 'contract', 'implementation')) return 'award';
    // A prior information notice used as a call for competition is tagged planning + tender.
    if (has('tender')) return 'tender';
    if (has('planning')) return 'planning';
    return 'unknown';
}

function ukCpvCodes(release) {
    const tender = release.tender ?? {};
    const items = [...asArray(tender.items), ...asArray(release.awards).flatMap((a) => asArray(a?.items))];
    return unique([
        tender.classification,
        ...items.flatMap((item) => [item?.classification, ...asArray(item?.additionalClassifications)]),
        ...asArray(tender.additionalClassifications),
    ]
        .filter((c) => c?.scheme === 'CPV' && /^\d{8}$/.test(c.id))
        .map((c) => c.id));
}

function ukValue(release) {
    const sum = (values, basis) => {
        const present = values.filter(Boolean);
        // `amount` excludes VAT; some notices only give the gross figure.
        const result = sumValues(present.map((v) => v.amount ?? v.amountGross), present.map((v) => v.currency));
        return result && { ...result, basis };
    };
    return sum([release.tender?.value], 'estimated')
        ?? sum(asArray(release.tender?.lots).map((lot) => lot?.value), 'lot_sum')
        ?? sum(asArray(release.awards).map((award) => award?.value), 'award_total')
        ?? sum(asArray(release.contracts).map((contract) => contract?.value), 'award_total');
}

function ukDeadline(release) {
    const milestone = asArray(release.planning?.milestones)
        .find((m) => m?.type === 'engagement' && m.dueDate);
    const value = release.tender?.tenderPeriod?.endDate
        ?? release.tender?.expressionOfInterestDeadline
        ?? milestone?.dueDate;
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

const OCDS_TENDER_STATUSES = new Set(['planning', 'planned', 'active', 'cancelled', 'unsuccessful', 'complete', 'withdrawn']);

/** OCDS `tender.status` (planned, active, cancelled, complete...); a cancellation tag implies "cancelled". */
export function ukTenderStatus(release) {
    const status = typeof release.tender?.status === 'string' ? release.tender.status.trim().toLowerCase() : null;
    if (status && OCDS_TENDER_STATUSES.has(status)) return status;
    if (asArray(release.tag).includes('tenderCancellation') || ukNoticeType(release) === 'UK12') return 'cancelled';
    return null;
}

function ukNoticeUrl(release) {
    if (/^\d{6}-\d{4}$/.test(release.id)) return `https://${UK_FTS_HOST}/Notice/${release.id}`;
    const url = ukDocuments(release).find((doc) => doc?.id === release.id)?.url;
    return typeof url === 'string' && url.startsWith(`https://${UK_FTS_HOST}/`) ? url : null;
}

export function normalizeUk(release, { fetchedAt }) {
    if (typeof release?.id !== 'string' || !release.id) return null;

    const noticeType = ukNoticeType(release);
    const stage = ukStage(release.tag, noticeType);
    const buyerParty = asArray(release.parties)
        .find((p) => p?.id === release.buyer?.id && asArray(p.roles).includes('buyer'))
        ?? asArray(release.parties).find((p) => asArray(p?.roles).includes('buyer'));
    const country = buyerParty?.address?.country;
    const cpvCodes = ukCpvCodes(release);
    const value = ukValue(release);
    const language = String(release.language ?? 'en').toLowerCase();

    return {
        source: 'uk_fts',
        noticeId: release.id,
        ocid: release.ocid ?? null,
        noticeStage: stage,
        isEarlyPipeline: stage === 'planning',
        noticeTypeCode: noticeType ?? (asArray(release.tag).join(',') || null),
        title: cleanText(release.tender?.title, 500),
        description: cleanText(release.tender?.description ?? release.description),
        buyerName: release.buyer?.name ?? buyerParty?.name ?? null,
        // Legacy-format notices omit the address country; the service is the UK's.
        buyerCountry: country ? toIso3(country) ?? String(country).toUpperCase() : 'GBR',
        cpvCodes,
        primaryCpv: cpvCodes[0] ?? null,
        estimatedValue: value?.amount ?? null,
        currency: value?.currency ?? null,
        valueBasis: value?.basis ?? null,
        publishedAt: typeof release.date === 'string' ? release.date : null,
        deadlineAt: ukDeadline(release),
        noticeUrl: ukNoticeUrl(release),
        languages: [ISO639[language] ?? language],
        fetchedAt,
        tenderStatus: ukTenderStatus(release),
        changeType: 'snapshot',
        changedFields: [],
    };
}
