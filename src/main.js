import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { parseInput } from './input.js';
import { createHttpClient } from './http.js';
import { tedPages } from './ted.js';
import { ukPages } from './uk_fts.js';
import { normalizeTed, normalizeUk } from './normalize.js';
import { CHARGE_EVENT_NAME, initState, reconcileState, recordKey, runPipeline } from './pipeline.js';
import { createDeliverer } from './delivery.js';

export const STATE_KEY = 'RUN_STATE';
const PERSIST_INTERVAL_MS = 2000;

const SOURCE_ADAPTERS = {
    eu_ted: { pages: tedPages, normalize: normalizeTed },
    uk_fts: { pages: ukPages, normalize: normalizeUk },
};

/** Throttled RUN_STATE writer. Writes never overlap, so an older snapshot cannot land last. */
export function createStatePersister(state, setValue, { intervalMs = PERSIST_INTERVAL_MS, now = Date.now } = {}) {
    let lastSaved = 0;
    let chain = Promise.resolve();
    return ({ force = false } = {}) => {
        if (!force && now() - lastSaved < intervalMs) return chain;
        lastSaved = now();
        chain = chain.catch(() => {}).then(() => setValue(STATE_KEY, structuredClone(state)));
        return chain;
    };
}

/**
 * Loads RUN_STATE and pins the publication window, so a restart after midnight searches the same
 * default "last 7 days" as before.
 */
export function restoreState(saved, options) {
    const state = initState(saved ?? {});
    state.window ??= { publishedFrom: options.publishedFrom, publishedTo: options.publishedTo };
    return { state, options: { ...options, ...state.window } };
}

export function buildSources(options, client, { fetchedAt, logger }) {
    const warnings = [];
    const sources = [];
    for (const name of options.sources) {
        if (name === 'uk_fts' && options.countries.length && !options.countries.includes('GBR')) {
            const message = 'Skipped Find a Tender: "countries" does not include GB.';
            warnings.push({ source: name, code: 'SOURCE_SKIPPED', message });
            logger.info(message);
            continue;
        }
        const adapter = SOURCE_ADAPTERS[name];
        sources.push({
            name,
            pages: adapter.pages({ client, options }),
            normalize: (raw) => adapter.normalize(raw, { fetchedAt }),
        });
    }
    return { sources, warnings };
}

/**
 * One key per record per run: stable across a migration or resurrection of the same run, so the
 * platform can refuse a duplicate charge, and different across runs.
 */
export function idempotencyKeyFactory(runId) {
    return (record) => `${runId}:${CHARGE_EVENT_NAME}:${recordKey(record)}`.slice(0, 256);
}

async function loadDeliveredRows() {
    const dataset = await Actor.openDataset();
    const rows = [];
    for (;;) {
        const page = await dataset.getData({
            offset: rows.length,
            limit: 1000,
            fields: ['source', 'noticeId', 'isEarlyPipeline'],
        });
        rows.push(...page.items);
        if (page.items.length < 1000) return rows;
    }
}

export async function main() {
    await Actor.init();

    let parsed;
    try {
        parsed = parseInput((await Actor.getInput()) ?? {});
    } catch (err) {
        if (err.name !== 'InputError') throw err;
        await Actor.fail(`Invalid input: ${err.message}`);
        return;
    }
    for (const warning of parsed.warnings) log.warning(warning);

    const { state, options } = restoreState(await Actor.getValue(STATE_KEY), parsed.options);
    // After a migration or resurrection the dataset can be ahead of the last saved state.
    reconcileState(state, await loadDeliveredRows());
    const persist = createStatePersister(state, (key, value) => Actor.setValue(key, value));
    const persistNow = () => persist({ force: true }).catch((err) => log.warning(`Could not save state: ${err.message}`));
    let aborting = false;
    await persistNow();
    Actor.on('persistState', persistNow);
    Actor.on('migrating', persistNow);
    Actor.on('aborting', () => {
        aborting = true;
        return persistNow();
    });

    const chargingManager = Actor.getChargingManager();
    const isPpe = Boolean(chargingManager.getPricingInfo().isPayPerEvent);
    const startedAt = Date.now();
    const client = createHttpClient({ logger: log });
    const { sources, warnings: sourceWarnings } = buildSources(options, client, {
        fetchedAt: new Date(startedAt).toISOString(),
        logger: log,
    });

    log.info('Starting EU TED & UK Find a Tender Procurement Extractor (VelaGrid Labs)', {
        ...options,
        payPerEvent: isPpe,
        resumedRecords: state.counters.delivered,
    });

    const totals = await runPipeline({
        sources,
        options,
        state,
        isPpe,
        getRemainingBudget: () => chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME),
        // The row is written first (retried), then charged once with an idempotency key; see delivery.js.
        deliver: createDeliverer({
            isPpe,
            eventName: CHARGE_EVENT_NAME,
            pushData: (record) => Actor.pushData(record),
            charge: (options) => Actor.charge(options),
            idempotencyKeyFor: idempotencyKeyFactory(Actor.getEnv().actorRunId ?? `local-${startedAt}`),
            logger: log,
        }),
        persist: (_state, opts) => persist(opts),
        shouldStop: () => aborting,
        logger: log,
    });

    const warnings = [...parsed.warnings.map((message) => ({ source: null, code: 'INPUT', message })),
        ...sourceWarnings, ...totals.warnings];
    const summary = {
        actor: 'eu-uk-gov-tenders',
        vendor: 'VelaGrid Labs',
        chargeEvent: CHARGE_EVENT_NAME,
        window: state.window,
        delivered: totals.delivered,
        // Use the SDK's per-event count so synthetic $0 default-dataset-item events are excluded and restarts stay accurate.
        charged: isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : 0,
        earlyPipeline: totals.earlyPipeline,
        duplicatesSkipped: totals.duplicatesSkipped,
        // Tenders dropped by buyerKeywords / excludeKeywords: never written, never charged.
        relevanceFiltered: totals.relevanceFiltered,
        bySource: totals.bySource,
        sources: totals.sources,
        warnings,
        chargeLimitReached: totals.chargeLimitReached,
        itemLimitReached: totals.itemLimitReached,
        elapsedMs: Date.now() - startedAt,
        finishedAt: new Date().toISOString(),
    };
    await Actor.setValue('OUTPUT', summary);
    log.info('Run finished', summary);

    if (totals.deliveryHalted) {
        const reason = totals.deliveryHalted === 'CHARGE_FAILED'
            ? 'a charge could not be confirmed by the platform'
            : 'a tender could not be written to the dataset (it was not charged)';
        await Actor.fail(`Stopped after ${totals.delivered} delivered tenders because ${reason}. `
            + 'Delivered tenders are kept; see OUTPUT warnings.');
        return;
    }

    const reports = Object.values(totals.sources);
    const failed = Object.entries(totals.sources).filter(([, report]) => report.status !== 'ok').map(([name]) => name);
    if (totals.delivered === 0 && reports.length && reports.every((report) => report.status === 'failed')) {
        await Actor.fail('Every requested procurement source was unavailable. Nothing was charged.');
        return;
    }

    const message = `${totals.delivered} tenders delivered (${totals.earlyPipeline} early pipeline)`
        + `${failed.length ? `; INCOMPLETE: ${failed.join(', ')} failed, see OUTPUT warnings` : ''}`
        + `${totals.chargeLimitReached ? '; stopped at your maximum total charge' : ''}`
        + `${totals.itemLimitReached ? '; stopped at maxItems' : ''}.`;
    await Actor.exit(message);
}

const isEntryPoint = Boolean(process.argv[1])
    && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
    main().catch(async (err) => {
        log.exception(err, 'Fatal Actor error');
        await Actor.fail('Fatal Actor error. See the log for details.');
    });
}
