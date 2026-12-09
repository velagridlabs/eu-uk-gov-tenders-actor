/**
 * Interleaved multi-source delivery with filtering, dedupe, Pay-per-Event budget stop and
 * restart-safe progress.
 *
 * Invariants:
 *  - only a delivered tender record is charged; empty and failed sources cost nothing;
 *  - the budget is checked before every write, so no record is written that cannot be paid for;
 *  - `source:noticeId` is delivered once per run, including across restarts;
 *  - one source failing never discards what the other delivers;
 *  - bid-desk relevance filters (buyerKeywords / excludeKeywords) run before any write or charge;
 *  - a row is written before it is charged, so a billed tender is always in the dataset.
 */
import { UpstreamError } from './http.js';
import { DeliveryError } from './delivery.js';
import { foldText } from './input.js';

export const CHARGE_EVENT_NAME = 'tender-extracted';

export const recordKey = (record) => `${record.source}:${record.noticeId}`;

export function initState(state) {
    const target = state && typeof state === 'object' ? state : {};
    target.delivered ??= {};
    target.counters ??= {};
    for (const name of ['delivered', 'charged', 'earlyPipeline', 'duplicatesSkipped']) target.counters[name] ??= 0;
    target.counters.bySource ??= {};
    return target;
}

/** Re-apply rows already in the dataset (written after the last RUN_STATE save). */
export function reconcileState(state, datasetItems) {
    initState(state);
    const bySource = {};
    let early = 0;
    for (const item of datasetItems) {
        state.delivered[recordKey(item)] = 1;
        bySource[item.source] = (bySource[item.source] ?? 0) + 1;
        if (item.isEarlyPipeline) early += 1;
    }
    const { counters } = state;
    counters.delivered = Math.max(counters.delivered, datasetItems.length);
    counters.earlyPipeline = Math.max(counters.earlyPipeline, early);
    for (const [source, count] of Object.entries(bySource)) {
        counters.bySource[source] = Math.max(counters.bySource[source] ?? 0, count);
    }
    return state;
}

/** Lower-cased words only, padded so that `includes` matches whole words and phrases. No regex from input. */
const wordString = (text) => ` ${String(text ?? '').normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}+#]+/gu, ' ')
    .trim()} `;

export function matchesKeywords(record, keywords) {
    if (!keywords.length) return true;
    const haystack = wordString(`${record.title ?? ''}\n${record.description ?? ''}\n${record.buyerName ?? ''}`);
    return keywords.some((keyword) => haystack.includes(wordString(keyword)));
}

/**
 * Bid-desk relevance filters, applied to both sources after the search filters.
 * Plain case-insensitive substring tests (String#includes on folded text): no regex, no ReDoS.
 * @returns null when the record is kept, otherwise the name of the filter that dropped it.
 */
export function relevanceVerdict(record, { buyerKeywords = [], excludeKeywords = [] } = {}) {
    const buyer = foldText(record.buyerName);
    if (buyerKeywords.length && !buyerKeywords.some((term) => buyer.includes(term))) return 'buyerKeywords';
    if (excludeKeywords.length) {
        const text = `${foldText(record.title)}\n${foldText(record.description)}\n${buyer}`;
        if (excludeKeywords.some((term) => text.includes(term))) return 'excludeKeywords';
    }
    return null;
}

const londonDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function matchesFilters(record, options) {
    const { stages, includeEarlyPipeline, minValue, maxValue } = options;
    if (stages.length && !stages.includes(record.noticeStage)) return false;
    if (!includeEarlyPipeline && record.isEarlyPipeline) return false;

    if (minValue !== null || maxValue !== null) {
        // Compared in the notice's own currency. An undisclosed value cannot satisfy a bound.
        if (record.estimatedValue === null) return false;
        if (minValue !== null && record.estimatedValue < minValue) return false;
        if (maxValue !== null && record.estimatedValue > maxValue) return false;
    }

    // TED applies the date, CPV, country and keyword filters server-side (keywords over the full
    // notice text); Find a Tender has no such parameters, so they are applied here.
    if (record.source !== 'uk_fts') return true;

    const time = Date.parse(record.publishedAt);
    if (!Number.isFinite(time)) return false;
    const day = londonDate.format(time);
    if (day < options.publishedFrom || day > options.publishedTo) return false;
    if (options.cpvPrefixes.length
        && !record.cpvCodes.some((code) => options.cpvPrefixes.some((prefix) => code.startsWith(prefix)))) return false;
    if (options.countries.length && !options.countries.includes(record.buyerCountry)) return false;
    return matchesKeywords(record, options.keywords);
}

/**
 * @param sources [{ name, pages: AsyncIterable<{items, warnings}>, normalize(raw) }]
 * @param deliver writes one record (and charges it under PPE); resolves to the SDK ChargeResult.
 */
export async function runPipeline({
    sources,
    options,
    state,
    isPpe,
    getRemainingBudget,
    deliver,
    persist = async () => {},
    shouldStop = () => false,
    logger = { info: () => {}, warning: () => {} },
}) {
    initState(state);
    const { counters, delivered } = state;
    const warnings = [];
    let chargeLimitReached = false;
    // Set when a write or a charge fails for good; the run stops without delivering anything else.
    let deliveryHalted = null;
    const relevanceFiltered = { buyerKeywords: 0, excludeKeywords: 0 };

    const lanes = sources.map((source) => ({
        ...source,
        iterator: source.pages[Symbol.asyncIterator](),
        queue: [],
        exhausted: false,
        report: {
            status: 'ok', pagesFetched: 0, scanned: 0, matched: 0, filteredOut: 0, malformed: 0, delivered: 0,
        },
    }));

    const addWarning = (source, code, message, extra = {}) => {
        warnings.push({ source, code, message, ...extra });
        logger.warning(`[${source}] ${message}`);
    };

    const itemLimitReached = () => counters.delivered >= options.maxItems;
    const budgetExhausted = () => isPpe && getRemainingBudget() <= 0;
    const stopped = () => {
        if (budgetExhausted()) chargeLimitReached = true;
        return chargeLimitReached || Boolean(deliveryHalted) || itemLimitReached() || shouldStop();
    };

    async function fetchPage(lane) {
        let step;
        try {
            step = await lane.iterator.next();
        } catch (err) {
            lane.exhausted = true;
            lane.failed = true;
            const message = err instanceof UpstreamError ? err.message : 'Unexpected error while reading this source.';
            addWarning(lane.name, 'SOURCE_FAILED', message, { httpStatus: err?.status ?? null });
            return;
        }
        if (step.done) {
            lane.exhausted = true;
            return;
        }
        const { items, warnings: pageWarnings = [] } = step.value;
        lane.report.pagesFetched += 1;
        for (const warning of pageWarnings) addWarning(lane.name, warning.code, warning.message);

        for (const raw of items) {
            lane.report.scanned += 1;
            let record = null;
            try {
                record = lane.normalize(raw);
            } catch {
                // One unreadable notice must not end the source.
            }
            if (!record) {
                lane.report.malformed += 1;
            } else if (matchesFilters(record, options)) {
                const dropped = relevanceVerdict(record, options);
                if (dropped) {
                    // Never written, never charged.
                    relevanceFiltered[dropped] += 1;
                    lane.report.filteredOut += 1;
                } else {
                    lane.report.matched += 1;
                    lane.queue.push(record);
                }
            }
        }
    }

    async function deliverNext(lane) {
        while (lane.queue.length) {
            const record = lane.queue.shift();
            const key = recordKey(record);
            if (Object.hasOwn(delivered, key)) {
                counters.duplicatesSkipped += 1;
                continue;
            }
            let result;
            try {
                result = await deliver(record);
            } catch (err) {
                // The row is not in the dataset and was not charged; stop instead of skipping it silently.
                if (!(err instanceof DeliveryError)) throw err;
                lane.queue.unshift(record);
                deliveryHalted = 'DELIVERY_FAILED';
                addWarning(lane.name, 'DELIVERY_FAILED', `${err.message} Nothing was charged for it; the run stopped.`);
                await persist(state, { force: true });
                return;
            }
            if (isPpe) {
                if (result?.chargeError) {
                    // The row is in the dataset; the charge may or may not have reached the platform.
                    deliveryHalted = 'CHARGE_FAILED';
                    addWarning(lane.name, 'CHARGE_FAILED', `Charging for ${key} failed after the tender was delivered: `
                        + `${result.chargeError?.message ?? result.chargeError}. The run stopped; delivered tenders were kept.`);
                } else {
                    counters.charged += result?.chargedCount ?? 0;
                    if (result?.eventChargeLimitReached) chargeLimitReached = true;
                }
            }
            delivered[key] = 1;
            counters.delivered += 1;
            counters.bySource[lane.name] = (counters.bySource[lane.name] ?? 0) + 1;
            lane.report.delivered += 1;
            if (record.isEarlyPipeline) counters.earlyPipeline += 1;
            await persist(state, { force: chargeLimitReached || Boolean(deliveryHalted) });
            return;
        }
    }

    // The run's allowance (maxItems, or less if the budget is smaller) is shared: sources take turns
    // and none goes past an equal share while another can still fill its own. A page fetch may sit
    // out a 2-minute rate limit, so records already in hand and within their share are written first.
    const allowance = isPpe ? Math.min(options.maxItems, counters.delivered + getRemainingBudget()) : options.maxItems;
    const share = Math.ceil(allowance / Math.max(1, lanes.length));
    const withinShare = (lane) => (counters.bySource[lane.name] ?? 0) < share;
    const spent = (lane) => lane.exhausted && !lane.queue.length;
    let active = lanes;
    const mayDeliver = (lane) => withinShare(lane)
        || active.every((other) => other === lane || spent(other) || !withinShare(other));

    while (active.length && !stopped()) {
        for (const lane of active) {
            if (stopped()) break;
            if (!lane.queue.length && !lane.exhausted) {
                for (const other of active) {
                    while (other.queue.length && withinShare(other) && !stopped()) await deliverNext(other);
                }
                if (stopped()) break;
                await fetchPage(lane);
            }
            if (stopped()) break;
            if (mayDeliver(lane)) await deliverNext(lane);
        }
        active = active.filter((lane) => !spent(lane));
    }
    await persist(state, { force: true });

    const sourceReports = {};
    for (const lane of lanes) {
        if (lane.failed) lane.report.status = lane.report.delivered ? 'partial' : 'failed';
        if (lane.report.malformed) {
            addWarning(lane.name, 'MALFORMED_NOTICES', `${lane.report.malformed} notices could not be read and were skipped.`);
        }
        sourceReports[lane.name] = lane.report;
        await lane.iterator.return?.();
    }

    if (chargeLimitReached) logger.info('Maximum total charge reached; stopped without delivering further tenders.');
    else if (itemLimitReached()) logger.info(`Reached maxItems=${options.maxItems}; stopped.`);

    return {
        ...counters,
        sources: sourceReports,
        warnings,
        chargeLimitReached,
        itemLimitReached: itemLimitReached(),
        relevanceFiltered,
        deliveryHalted,
    };
}
