import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { parseInput } from './input.js';
import { createHttpClient } from './http.js';
import { tedPages } from './ted.js';
import { ukPages } from './uk_fts.js';
import { normalizeTed, normalizeUk } from './normalize.js';
import {
    CHARGE_EVENT_NAME, initState, reconcileState, recordKey, runPipeline, settlePendingDelivery,
} from './pipeline.js';
import {
    createRunControl, createSerialPersister, registerShutdownHandlers, scheduleTimeoutGuard,
} from './run_state.js';
import { createDeliverer } from './delivery.js';
import {
    DELTA_STATE_KEY, DeltaStateError, TRACKED_FIELDS, createDeltaTracker,
} from './delta.js';
import { BUYER_ROLLUPS_KEY, ROLLUP_FIELDS, createRollupCollector } from './rollups.js';

export const STATE_KEY = 'RUN_STATE';
export const SUMMARY_KEY = 'OUTPUT';
const MIGRATION_WAIT_MS = 120_000;
/** Throttle for the named delta store write while deliveries happen (it is also written at every stop). */
const DELTA_SAVE_INTERVAL_MS = 15_000;

/** Row fields reloaded after a migration or resurrect: dedupe, counters, delta fingerprints, rollups. */
export const RELOADED_ROW_FIELDS = Object.freeze([...new Set([
    'source', 'noticeId', 'isEarlyPipeline', 'changeType', ...TRACKED_FIELDS, ...ROLLUP_FIELDS,
])]);

const SOURCE_ADAPTERS = {
    eu_ted: { pages: tedPages, normalize: normalizeTed },
    uk_fts: { pages: ukPages, normalize: normalizeUk },
};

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
            fields: [...RELOADED_ROW_FIELDS],
        });
        rows.push(...page.items);
        if (page.items.length < 1000) return rows;
    }
}

/**
 * The KV `OUTPUT` summary, cumulative across resurrected or migrated run segments (counters come
 * from RUN_STATE). `charged` is the SDK's per-event count, loaded from the platform at start, so
 * synthetic $0 events are excluded and restarts stay accurate.
 */
export function buildSummary({
    state, totals = null, progress = {}, warnings = [], isPpe, chargingManager, startedAt, now = Date.now,
    status = 'succeeded', delta = null, rollups = null,
}) {
    const { counters } = state;
    const finished = status !== 'running';
    const deltaEnabled = Boolean(delta?.enabled);
    return {
        actor: 'eu-uk-gov-tenders',
        vendor: 'VelaGrid Labs',
        chargeEvent: CHARGE_EVENT_NAME,
        status,
        window: state.window,
        delivered: counters.delivered,
        charged: isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : 0,
        earlyPipeline: counters.earlyPipeline,
        duplicatesSkipped: counters.duplicatesSkipped,
        // Delta mode: previously delivered notices whose tracked fields did not change; never written, never charged.
        deltaSkippedUnchanged: deltaEnabled ? counters.deltaSkippedUnchanged : 0,
        delta: {
            enabled: deltaEnabled,
            stateStoreName: deltaEnabled ? delta.stateStoreName : null,
            stateKey: deltaEnabled ? DELTA_STATE_KEY : null,
            firstRun: deltaEnabled ? delta.tracker.firstRun : null,
            newCount: deltaEnabled ? counters.deltaNew : 0,
            amendedCount: deltaEnabled ? counters.deltaAmended : 0,
            skippedUnchangedCount: deltaEnabled ? counters.deltaSkippedUnchanged : 0,
            trackedKeysTotal: deltaEnabled ? delta.tracker.size : null,
            trackedFields: deltaEnabled ? [...TRACKED_FIELDS] : [],
        },
        buyerRollups: {
            enabled: Boolean(rollups),
            key: rollups ? BUYER_ROLLUPS_KEY : null,
            noticeCount: rollups ? rollups.size : 0,
        },
        // Tenders dropped by buyerKeywords / excludeKeywords: never written, never charged.
        relevanceFiltered: totals?.relevanceFiltered ?? progress.relevanceFiltered ?? { buyerKeywords: 0, excludeKeywords: 0 },
        bySource: { ...counters.bySource },
        sources: totals?.sources ?? progress.reports?.() ?? {},
        warnings: [...warnings, ...(totals?.warnings ?? progress.warnings ?? [])],
        chargeLimitReached: totals?.chargeLimitReached ?? false,
        itemLimitReached: totals?.itemLimitReached ?? false,
        awaitingChargeConfirmation: state.pending?.keys?.length ?? 0,
        runSegments: state.segments ?? 1,
        elapsedMs: now() - startedAt,
        updatedAt: new Date(now()).toISOString(),
        finishedAt: finished ? new Date(now()).toISOString() : null,
    };
}

/**
 * One run segment (a fresh start, a resurrect or a post-migration restart) with every platform
 * dependency injected. Loads RUN_STATE, reconciles it with the dataset, settles a tender left
 * unconfirmed by a killed segment, registers the aborting/migrating/persistState handlers and the
 * timeout guard, runs the pipeline, and always leaves a durable RUN_STATE and a cumulative OUTPUT.
 */
export async function executeRun({
    parsed,
    makeSources,
    isPpe,
    getValue,
    setValue,
    loadDeliveredItems,
    pushData,
    charge,
    getRemainingBudget = () => Infinity,
    chargingManager,
    on = () => {},
    off = () => {},
    runId = 'local',
    timeoutAt = null,
    logger = log,
    now = Date.now,
    summaryIntervalMs = 5000,
    deltaSaveIntervalMs = DELTA_SAVE_INTERVAL_MS,
    openStateStore = null,
    sleep,
}) {
    const startedAt = now();
    const { state, options } = restoreState(await getValue(STATE_KEY), parsed.options);
    state.segments = (Number.isFinite(state.segments) ? state.segments : 0) + 1;
    // After a migration or resurrection the dataset can be ahead of the last saved state.
    const deliveredItems = await loadDeliveredItems();
    reconcileState(state, deliveredItems);
    // The platform's count for this run, loaded by the SDK at start (before this segment charges).
    const platformChargedCount = isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : null;

    // Delta mode: load the fingerprints of earlier runs before anything can be delivered or charged.
    // A missing record is a first run; an unreadable or foreign one stops the run at $0.
    let delta = null;
    if (options.deltaMode) {
        if (!openStateStore) throw new DeltaStateError('Delta mode needs a key-value store, but none is available.');
        const store = await openStateStore(options.stateStoreName);
        const tracker = createDeltaTracker(await store.getValue(DELTA_STATE_KEY), { storeName: options.stateStoreName, now });
        // Rows this run already delivered (before a kill, migration or resurrect) are tracked from the rows.
        tracker.mergeDelivered(deliveredItems);
        delta = { enabled: true, stateStoreName: options.stateStoreName, store, tracker };
    }
    const rollups = options.includeBuyerRollups ? createRollupCollector() : null;
    rollups?.addAll(deliveredItems);

    const { sources, warnings: sourceWarnings } = makeSources(options, { fetchedAt: new Date(startedAt).toISOString() });
    const inputWarnings = [...parsed.warnings.map((message) => ({ source: null, code: 'INPUT', message })), ...sourceWarnings];
    if (delta?.tracker.invalidEntries) {
        inputWarnings.push({
            source: null,
            code: 'DELTA_STATE_ENTRIES_IGNORED',
            message: `${delta.tracker.invalidEntries} unreadable entries in ${DELTA_STATE_KEY} were ignored; those notices count as new.`,
        });
    }

    const control = createRunControl();
    const progress = {};
    let totals = null;
    let status = 'running';

    const statePersister = createSerialPersister({
        write: (snapshot) => setValue(STATE_KEY, snapshot),
        snapshot: () => state,
        logger,
        label: STATE_KEY,
    });
    const currentSummary = () => buildSummary({
        state,
        totals,
        progress,
        warnings: inputWarnings,
        isPpe,
        chargingManager,
        startedAt,
        now,
        status: control.stopReason ?? status,
        delta,
        rollups,
    });
    const summaryPersister = createSerialPersister({
        write: (snapshot) => setValue(SUMMARY_KEY, snapshot),
        snapshot: currentSummary,
        logger,
        label: SUMMARY_KEY,
    });
    // DELTA_STATE holds fingerprints of delivered rows only (commit() runs after the write), so it may
    // be saved at any moment; it is saved on a throttle while delivering, at every stop and at the end.
    const deltaPersister = delta && createSerialPersister({
        write: (snapshot) => delta.store.setValue(DELTA_STATE_KEY, snapshot),
        snapshot: () => delta.tracker.serialize({ runId }),
        logger,
        label: `${DELTA_STATE_KEY} (store "${delta.stateStoreName}")`,
    });
    const flushDelta = async () => {
        if (!deltaPersister || !delta.tracker.dirty) return;
        try {
            await deltaPersister.flush();
        } catch (err) {
            delta.tracker.markDirty();
            throw err;
        }
    };
    const rollupsPersister = rollups && createSerialPersister({
        write: (snapshot) => setValue(BUYER_ROLLUPS_KEY, snapshot),
        snapshot: () => rollups.build({ now: now(), deltaMode: Boolean(delta) }),
        logger,
        label: BUYER_ROLLUPS_KEY,
    });
    const flushOutputs = async () => {
        const results = await Promise.allSettled([
            flushDelta(),
            rollupsPersister?.flush(),
        ]);
        await summaryPersister.flush();
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
    };
    const handlers = registerShutdownHandlers({
        on,
        control,
        flushState: statePersister.flush,
        flushSummary: flushOutputs,
        logger,
    });
    const cancelTimeoutGuard = scheduleTimeoutGuard({
        timeoutAt,
        control,
        logger,
        now,
        onHardStop: async () => {
            await control.drain();
            await statePersister.flushSafe();
            await flushOutputs().catch((err) => logger.error(`Could not persist the run outputs: ${err?.message ?? err}`));
        },
    });

    // RUN_STATE on every call (write-ahead and after every charge); OUTPUT at most every few seconds,
    // so even a hard kill leaves a recent cumulative summary behind.
    let lastSummaryAt = now();
    let lastDeltaAt = now();
    const persist = async () => {
        await statePersister.flush();
        if (now() - lastSummaryAt >= summaryIntervalMs) {
            lastSummaryAt = now();
            summaryPersister.flushSafe();
            rollupsPersister?.flushSafe();
        }
        if (delta && now() - lastDeltaAt >= deltaSaveIntervalMs) {
            lastDeltaAt = now();
            flushDelta().catch((err) => logger.warning(`Could not save ${DELTA_STATE_KEY}: ${err?.message ?? err}`));
        }
    };
    const onDelivered = (delta || rollups) ? (record) => {
        delta?.tracker.commit(record);
        rollups?.add(record);
    } : null;
    const idempotencyKeyFor = idempotencyKeyFactory(runId);

    try {
        // Record this segment (and the pinned window) before anything else can happen in it.
        await statePersister.flush();
        await settlePendingDelivery({
            state,
            deliveredKeys: new Set(deliveredItems.map(recordKey)),
            isPpe,
            charge,
            platformChargedCount,
            persist: statePersister.flush,
            logger,
        });
        await summaryPersister.flushSafe();
        logger.info('Starting EU TED & UK Find a Tender Procurement Extractor (VelaGrid Labs)', {
            ...options,
            payPerEvent: isPpe,
            runSegment: state.segments,
            resumedRecords: state.counters.delivered,
            ...(delta ? { deltaTrackedKeys: delta.tracker.size, deltaFirstRun: delta.tracker.firstRun } : {}),
        });

        totals = await runPipeline({
            sources,
            options,
            state,
            isPpe,
            getRemainingBudget,
            // The row is written first (retried), then charged once with an idempotency key; see delivery.js.
            deliver: createDeliverer({
                isPpe,
                eventName: CHARGE_EVENT_NAME,
                pushData,
                charge,
                idempotencyKeyFor,
                logger,
                ...(sleep ? { sleep } : {}),
            }),
            idempotencyKeyFor,
            persist,
            control,
            track: (promise) => control.track(promise),
            logger,
            progress,
            classify: delta ? (record) => delta.tracker.classify(record) : null,
            onDelivered,
        });
        status = totals.deliveryHalted ? 'failed' : 'succeeded';
    } catch (err) {
        status = 'failed';
        throw err;
    } finally {
        cancelTimeoutGuard();
        await statePersister.flushSafe();
        if (deltaPersister) {
            await flushDelta().catch((err) => {
                const message = `Could not save delta state to store "${delta.stateStoreName}": ${err?.message ?? err}. `
                    + 'The next run may deliver (and charge) some of this run\'s notices again.';
                logger.error(message);
                inputWarnings.push({ source: null, code: 'DELTA_STATE_SAVE_FAILED', message });
            });
        }
        await rollupsPersister?.flushSafe();
        await summaryPersister.flushSafe();
        // A later segment in this process registers its own handlers; this one's state is final.
        for (const [event, handler] of Object.entries(handlers)) off(event, handler);
    }
    return { totals, summary: currentSummary(), stopReason: control.stopReason };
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

    const chargingManager = Actor.getChargingManager();
    const isPpe = Boolean(chargingManager.getPricingInfo().isPayPerEvent);
    const env = Actor.getEnv();
    const client = createHttpClient({ logger: log });

    const runSegment = () => executeRun({
        parsed,
        makeSources: (options, { fetchedAt }) => buildSources(options, client, { fetchedAt, logger: log }),
        isPpe,
        getValue: (key) => Actor.getValue(key),
        setValue: (key, value) => Actor.setValue(key, value),
        loadDeliveredItems: loadDeliveredRows,
        openStateStore: (name) => Actor.openKeyValueStore(name),
        pushData: (record) => Actor.pushData(record),
        charge: (options) => Actor.charge(options),
        getRemainingBudget: () => chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME),
        chargingManager,
        // The SDK itself calls Actor.reboot() on migrating and Actor.exit() on aborting; these handlers
        // stop new work, let the tender in flight finish, and save RUN_STATE and OUTPUT first.
        on: (event, handler) => Actor.on(event, handler),
        off: (event, handler) => Actor.off(event, handler),
        runId: env.actorRunId ?? `local-${Date.now()}`,
        timeoutAt: env.timeoutAt ?? null,
        logger: log,
    });
    let segmentResult;
    try {
        segmentResult = await runSegment();
    } catch (err) {
        if (err.name !== 'DeltaStateError') throw err;
        await Actor.fail(`Delta state error: ${err.message} Nothing further was delivered or charged.`);
        return;
    }
    let { totals, summary, stopReason } = segmentResult;
    while (stopReason === 'migrating') {
        // Never report a migrated run as finished: on the platform the SDK's Actor.reboot() replaces
        // this container (RUN_STATE and OUTPUT are already saved). If it is still alive after the
        // wait, or when running locally, where reboot is a no-op, resume here as a new segment.
        if (Actor.isAtHome()) await new Promise((resolve) => { setTimeout(resolve, MIGRATION_WAIT_MS); });
        log.info('Resuming after the migration event.');
        ({ totals, summary, stopReason } = await runSegment());
    }
    log.info('Run finished', summary);

    if (totals.deliveryHalted) {
        const reason = totals.deliveryHalted === 'CHARGE_FAILED'
            ? 'a charge could not be confirmed by the platform'
            : 'a tender could not be written to the dataset (it was not charged)';
        await Actor.fail(`Stopped after ${summary.delivered} delivered tenders because ${reason}. `
            + 'Delivered tenders are kept; see OUTPUT warnings.');
        return;
    }

    const reports = Object.values(totals.sources);
    const failed = Object.entries(totals.sources).filter(([, report]) => report.status !== 'ok').map(([name]) => name);
    if (summary.delivered === 0 && reports.length && reports.every((report) => report.status === 'failed')) {
        await Actor.fail('Every requested procurement source was unavailable. Nothing was charged.');
        return;
    }

    const deltaNote = summary.delta.enabled
        ? `; delta: ${summary.delta.newCount} new, ${summary.delta.amendedCount} amended, `
            + `${summary.deltaSkippedUnchanged} unchanged skipped at $0`
        : '';
    const message = `${summary.delivered} tenders delivered (${summary.earlyPipeline} early pipeline)${deltaNote}`
        + `${failed.length ? `; INCOMPLETE: ${failed.join(', ')} failed, see OUTPUT warnings` : ''}`
        + `${totals.chargeLimitReached ? '; stopped at your maximum total charge' : ''}`
        + `${totals.itemLimitReached ? '; stopped at maxItems' : ''}`
        + `${stopReason === 'timeout' ? '; stopped before the run timeout, resurrect the run to continue' : ''}.`;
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
