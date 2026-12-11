/**
 * T-031 delta mode across runs, on the real executeRun with a fake Apify platform:
 *  - per run: a default key-value store, a default dataset and a charge ledger (deduplicated by
 *    idempotency key, as the platform does within a run); a resurrect reuses all three;
 *  - across runs: the user-named key-value store holding DELTA_STATE;
 *  - a killed process completes no further I/O, so nothing it was about to write lands.
 *
 * Proves: run 1 bills N new notices, an identical run 2 bills $0, an amendment bills exactly the
 * amended notice with accurate changedFields, and a kill -9 at ANY I/O step (with or without a
 * resurrect) never double-bills, never duplicates a row and never marks an undelivered notice as
 * seen (0 silently skipped notices).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHARGE_EVENT_NAME, recordKey } from '../src/pipeline.js';
import { STATE_KEY, SUMMARY_KEY, executeRun } from '../src/main.js';
import { parseInput } from '../src/input.js';
import { normalizeTed, normalizeUk } from '../src/normalize.js';
import { DELTA_STATE_KEY, DeltaStateError } from '../src/delta.js';
import { BUYER_ROLLUPS_KEY } from '../src/rollups.js';
import { NOW, tedCompetition, tedPin, ukEngagement, ukPipeline } from './fixtures.js';

const STORE = 'tender-watch-test';
const quiet = { info() {}, warning() {}, error() {}, debug() {} };
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const hang = () => new Promise(() => {});
const BASE_INPUT = { publishedFrom: '2026-12-01', publishedTo: '2026-12-08', maxItems: 100, deltaMode: true, stateStoreName: STORE };

// ------------------------------------------------------------------ fixtures (EU TED + UK FTS)

const ted = (i, patch = {}) => ({
    ...(i % 3 === 2 ? tedPin() : tedCompetition()), 'publication-number': `${2000 + i}-2026`, ...patch,
});
const uk = (i, patch = {}) => ({ ...(i % 3 === 2 ? ukEngagement() : ukPipeline()), id: `${200000 + i}-2026`, ...patch });
const range = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);

/** Baseline data: 6 EU TED and 6 UK Find a Tender notices. */
const baseline = () => ({ ted: range(6).map((i) => ted(i)), uk: range(6).map((i) => uk(i)) });

async function* pagesOf(items, size = 4) {
    for (let i = 0; i < items.length; i += size) yield { items: items.slice(i, i + size), warnings: [] };
}

const sourcesFor = (data) => (_options, { fetchedAt }) => ({
    sources: [
        { name: 'eu_ted', pages: pagesOf(data.ted), normalize: (raw) => normalizeTed(raw, { fetchedAt }) },
        { name: 'uk_fts', pages: pagesOf(data.uk), normalize: (raw) => normalizeUk(raw, { fetchedAt }) },
    ],
    warnings: [],
});

// ------------------------------------------------------------------ fake platform

function createWorld() {
    return { stores: new Map(), runs: 0 };
}

function createRun(world) {
    world.runs += 1;
    return {
        runId: `Run${String(world.runs).padStart(14, '0')}`,
        kv: new Map(),
        dataset: [],
        ledger: new Map(),
        chargeRequests: [],
        get billed() { return [...this.ledger.values()].reduce((a, b) => a + b, 0); },
    };
}

const namedStore = (world, name) => {
    if (!world.stores.has(name)) world.stores.set(name, new Map());
    return world.stores.get(name);
};
const trackedKeys = (world) => Object.keys(namedStore(world, STORE).get(DELTA_STATE_KEY)?.keys ?? {});

function startSegment(world, run, data, {
    input = BASE_INPUT, killAt = Infinity, hooks = {}, budget = Infinity, deltaSaveIntervalMs = 15_000,
    failNamedWrites = false,
} = {}) {
    const handlers = new Map();
    let killResolve;
    let steps = 0;
    const proc = {
        dead: false,
        steps: () => steps,
        killed: new Promise((r) => { killResolve = r; }),
        kill() {
            if (!proc.dead) {
                proc.dead = true;
                killResolve();
            }
        },
        async emit(event) { await Promise.all((handlers.get(event) ?? []).map((h) => h({}))); },
    };
    const step = async () => {
        if (proc.dead) return hang();
        steps += 1;
        if (steps === killAt) proc.kill();
        await null;
        if (proc.dead) return hang();
        return undefined;
    };
    let localCharged = run.billed;
    const done = executeRun({
        parsed: parseInput(input, { now: NOW }),
        makeSources: sourcesFor(data),
        isPpe: true,
        getValue: async (key) => { await step(); return clone(run.kv.get(key)); },
        setValue: async (key, value) => { await step(); run.kv.set(key, clone(value)); await step(); },
        loadDeliveredItems: async () => { await step(); return clone(run.dataset); },
        openStateStore: async (name) => {
            await step();
            const store = namedStore(world, name);
            return {
                getValue: async (key) => { await step(); return clone(store.get(key)); },
                setValue: async (key, value) => {
                    await step();
                    if (failNamedWrites) throw new Error('store unavailable');
                    hooks.beforeNamedWrite?.(key, value, run);
                    store.set(key, clone(value));
                    await step();
                },
            };
        },
        pushData: async (record) => {
            await step();
            run.dataset.push(clone(record));
            hooks.afterPush?.(record, proc);
            await step();
        },
        charge: async ({ eventName, count, idempotencyKey }) => {
            assert.equal(eventName, CHARGE_EVENT_NAME);
            await step();
            localCharged += Math.min(count, budget - localCharged);
            run.chargeRequests.push(idempotencyKey);
            if (!run.ledger.has(idempotencyKey)) run.ledger.set(idempotencyKey, count);
            await step();
            return { chargedCount: count, eventChargeLimitReached: budget - localCharged <= 0 };
        },
        getRemainingBudget: () => budget - localCharged,
        chargingManager: { getChargedEventCount: (name) => (name === CHARGE_EVENT_NAME ? localCharged : 0) },
        on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        off: (event, handler) => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler)),
        runId: run.runId,
        logger: quiet,
        now: () => NOW.getTime(),
        deltaSaveIntervalMs,
        sleep: async () => {},
    });
    return { proc, done };
}

async function segment(world, run, data, options) {
    const seg = startSegment(world, run, data, options);
    const outcome = await Promise.race([
        seg.done.then((result) => ({ finished: true, result }), (error) => ({ finished: true, error })),
        seg.proc.killed.then(() => ({ finished: false })),
    ]);
    return { ...seg, ...outcome };
}

/** A whole run: first segment (maybe killed), then resurrects until it finishes cleanly. */
async function fullRun(world, data, { resurrect = true, ...options } = {}) {
    const run = createRun(world);
    let last = await segment(world, run, data, options);
    let segments = 1;
    while (resurrect && (!last.finished || last.error || last.result?.stopReason)) {
        segments += 1;
        assert.ok(segments < 6, 'run converges');
        last = await segment(world, run, data, { input: options.input });
    }
    return { run, last, segments, output: run.kv.get(SUMMARY_KEY), rows: run.dataset };
}

function assertExactlyOnce(run) {
    const keys = run.dataset.map(recordKey);
    assert.equal(new Set(keys).size, keys.length, '0 duplicate dataset rows');
    assert.equal(run.billed, keys.length, 'one billed event per delivered row');
    for (const key of keys) {
        assert.equal(run.ledger.get(`${run.runId}:${CHARGE_EVENT_NAME}:${key}`), 1, `billed exactly once: ${key}`);
    }
    assert.equal(new Set(run.chargeRequests).size, run.chargeRequests.length, 'no repeated charge request');
    assert.equal(run.kv.get(STATE_KEY).pending, null);
    assert.equal(run.kv.get(SUMMARY_KEY).charged, run.billed);
}

const byKey = (rows) => Object.fromEntries(rows.map((row) => [recordKey(row), row]));

// ------------------------------------------------------------------ multi-run sequence

test('delta sequence across EU TED and UK FTS: N new, then $0, then only the amended notice', async () => {
    const world = createWorld();
    const data = baseline();

    // Run 1: everything is new.
    const run1 = await fullRun(world, data);
    assertExactlyOnce(run1.run);
    assert.equal(run1.rows.length, 12);
    assert.equal(run1.run.billed, 12);
    assert.ok(run1.rows.every((row) => row.changeType === 'new' && row.changedFields.length === 0));
    assert.deepEqual(run1.output.bySource, { eu_ted: 6, uk_fts: 6 });
    assert.deepEqual(run1.output.delta, {
        enabled: true,
        stateStoreName: STORE,
        stateKey: DELTA_STATE_KEY,
        firstRun: true,
        newCount: 12,
        amendedCount: 0,
        skippedUnchangedCount: 0,
        trackedKeysTotal: 12,
        trackedFields: run1.output.delta.trackedFields,
    });
    assert.equal(run1.output.deltaSkippedUnchanged, 0);
    assert.equal(trackedKeys(world).length, 12);

    // Run 2: identical data -> nothing delivered, $0.
    const run2 = await fullRun(world, baseline());
    assert.equal(run2.rows.length, 0);
    assert.equal(run2.run.billed, 0);
    assert.equal(run2.output.charged, 0);
    assert.equal(run2.output.deltaSkippedUnchanged, 12);
    assert.equal(run2.output.delta.firstRun, false);
    assert.equal(run2.output.delta.skippedUnchangedCount, 12);
    assert.deepEqual(run2.output.sources.eu_ted.unchanged, 6);
    assert.deepEqual(run2.output.sources.uk_fts.unchanged, 6);
    assert.equal(run2.run.kv.get(BUYER_ROLLUPS_KEY).noticeCount, 0);

    // Run 3: one TED notice gets a new deadline and a new value -> exactly that notice, billed once.
    const amendedTed = baseline();
    amendedTed.ted[1] = ted(1, {
        'deadline-receipt-tender-date-lot': ['2027-03-01+01:00'],
        'deadline-receipt-tender-time-lot': ['12:00:00+01:00'],
        'estimated-value-proc': '640000.00',
    });
    const run3 = await fullRun(world, amendedTed);
    assertExactlyOnce(run3.run);
    assert.equal(run3.rows.length, 1);
    assert.equal(run3.run.billed, 1);
    assert.equal(run3.rows[0].noticeId, '2001-2026');
    assert.equal(run3.rows[0].changeType, 'amended');
    assert.deepEqual(run3.rows[0].changedFields, ['deadlineAt', 'estimatedValue']);
    assert.equal(run3.output.delta.amendedCount, 1);
    assert.equal(run3.output.delta.newCount, 0);
    assert.equal(run3.output.deltaSkippedUnchanged, 11);
    const rollups3 = run3.run.kv.get(BUYER_ROLLUPS_KEY);
    assert.equal(rollups3.noticeCount, 1);
    assert.equal(rollups3.deltaMode, true);
    assert.deepEqual(rollups3.totals.changeTypes, { amended: 1 });

    // Run 4: a UK notice is cancelled and re-valued in another currency, plus one brand-new UK notice.
    const amendedUk = structuredClone(amendedTed);
    amendedUk.uk[3] = uk(3, {
        tender: { ...ukPipeline().tender, status: 'cancelled', value: { amount: 9000000, currency: 'EUR' } },
    });
    amendedUk.uk.push(uk(6));
    const run4 = await fullRun(world, amendedUk);
    assertExactlyOnce(run4.run);
    assert.equal(run4.run.billed, 2);
    const rows4 = byKey(run4.rows);
    assert.deepEqual(rows4['uk_fts:200003-2026'].changedFields, ['tenderStatus', 'estimatedValue', 'currency']);
    assert.equal(rows4['uk_fts:200003-2026'].changeType, 'amended');
    assert.equal(rows4['uk_fts:200006-2026'].changeType, 'new');
    assert.equal(trackedKeys(world).length, 13);

    // Run 5: identical again -> $0.
    const run5 = await fullRun(world, structuredClone(amendedUk));
    assert.equal(run5.run.billed, 0);
    assert.equal(run5.output.deltaSkippedUnchanged, 13);
});

test('cosmetic differences are not amendments; description is not tracked', async () => {
    const world = createWorld();
    await fullRun(world, baseline());
    const cosmetic = baseline();
    // Same instant in another UTC offset, CPV order, whitespace, untracked description.
    cosmetic.ted[0] = ted(0, {
        'deadline-receipt-tender-date-lot': ['2027-01-21+00:00'],
        'deadline-receipt-tender-time-lot': ['09:00:00+00:00'],
        'classification-cpv': ['45231100', '45000000'],
        'title-proc': { deu: '  Anbindung   Hochbehälter - Los 02 ' },
        'description-proc': { deu: 'Ganz neue Beschreibung' },
    });
    const run = await fullRun(world, cosmetic);
    assert.equal(run.rows.length, 0);
    assert.equal(run.run.billed, 0);
});

test('relevance-filtered and maxItems-truncated notices are never recorded, so a later run delivers them', async () => {
    const world = createWorld();
    // Run 1 excludes every UK notice (all about mattresses / mental health) and caps TED at 4.
    const first = await fullRun(world, baseline(), {
        input: { ...BASE_INPUT, excludeKeywords: ['mattresses', 'mental health'], maxItems: 4 },
    });
    assert.equal(first.rows.length, 4);
    assert.deepEqual(first.output.relevanceFiltered, { buyerKeywords: 0, excludeKeywords: 6 });
    assert.equal(trackedKeys(world).length, 4);

    const second = await fullRun(world, baseline());
    assertExactlyOnce(second.run);
    assert.equal(second.rows.length, 8, 'the 2 untaken TED + 6 filtered UK notices are new');
    assert.ok(second.rows.every((row) => row.changeType === 'new'));
    assert.equal(second.output.deltaSkippedUnchanged, 4);
});

test('a damaged or foreign DELTA_STATE stops the run before anything is written or charged', async () => {
    for (const bad of [{ hello: 'world' }, 'text', { schema: 'velagrid/eu-uk-gov-tenders/delta-state', version: 99, keys: {}, layouts: {} }]) {
        const world = createWorld();
        namedStore(world, STORE).set(DELTA_STATE_KEY, bad);
        const run = createRun(world);
        const seg = await segment(world, run, baseline());
        assert.ok(seg.error instanceof DeltaStateError, String(seg.error));
        assert.equal(run.dataset.length, 0);
        assert.equal(run.billed, 0);
        assert.deepEqual(namedStore(world, STORE).get(DELTA_STATE_KEY), bad, 'state left untouched');
    }
});

test('delta mode off: records are snapshots, nothing is read from or written to the state store', async () => {
    const world = createWorld();
    const run = await fullRun(world, baseline(), { input: { ...BASE_INPUT, deltaMode: false } });
    assert.equal(run.rows.length, 12);
    assert.ok(run.rows.every((row) => row.changeType === 'snapshot'));
    assert.equal(world.stores.size, 0);
    assert.equal(run.output.delta.enabled, false);
    assert.equal(run.output.delta.stateStoreName, null);
    const again = await fullRun(world, baseline(), { input: { ...BASE_INPUT, deltaMode: false } });
    assert.equal(again.run.billed, 12, 'snapshot runs are independent');
});

test('a failed DELTA_STATE save is reported in OUTPUT (deliveries are kept)', async () => {
    const world = createWorld();
    const run = await fullRun(world, baseline(), { failNamedWrites: true });
    assert.equal(run.rows.length, 12);
    assertExactlyOnce(run.run);
    assert.ok(run.output.warnings.some((w) => w.code === 'DELTA_STATE_SAVE_FAILED'));
});

test('aborting mid-run saves DELTA_STATE with exactly the delivered notices', async () => {
    const world = createWorld();
    let pushes = 0;
    const run = await fullRun(world, baseline(), {
        resurrect: false,
        hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 5) proc.emit('aborting'); } },
    });
    assert.equal(run.last.result.stopReason, 'aborted');
    assert.deepEqual(trackedKeys(world).sort(), run.rows.map(recordKey).sort());
    const next = await fullRun(world, baseline());
    assert.equal(next.rows.length, 12 - run.rows.length, 'the rest is delivered by the next run');
    assert.equal(next.output.deltaSkippedUnchanged, run.rows.length);
});

// ------------------------------------------------------------------ kill -9 with delta mode

/** Run 2 data relative to baseline(): TED 2001 + UK 200002 amended, 4 new TED + 4 new UK, 10 unchanged. */
function secondRunData() {
    const data = baseline();
    data.ted[1] = ted(1, { 'estimated-value-proc': '999999.00' });
    data.uk[2] = uk(2, { tender: { ...ukEngagement().tender, title: 'Mental Health Prevention Support Service (re-scoped)' } });
    data.ted.push(...range(4, 6).map((i) => ted(i)));
    data.uk.push(...range(4, 6).map((i) => uk(i)));
    return data;
}
const SECOND_RUN_EXPECTED = new Map([
    ['eu_ted:2001-2026', 'amended'], ['uk_fts:200002-2026', 'amended'],
    ...range(4, 6).map((i) => [`eu_ted:${2000 + i}-2026`, 'new']),
    ...range(4, 6).map((i) => [`uk_fts:${200000 + i}-2026`, 'new']),
]);

async function seededWorld() {
    const world = createWorld();
    await fullRun(world, baseline());
    return world;
}

test('kill -9 at every I/O step of a delta run + resurrect: exactly once, nothing lost, next run is $0', async () => {
    const reference = await fullRun(await seededWorld(), secondRunData(), { deltaSaveIntervalMs: 0 });
    assert.equal(reference.rows.length, SECOND_RUN_EXPECTED.size);
    const total = (await segment(await seededWorld(), createRun(createWorld()), secondRunData(), { deltaSaveIntervalMs: 0 })).proc.steps();
    assert.ok(total > 80, String(total));

    for (let killAt = 1; killAt <= total + 1; killAt += 1) {
        const world = await seededWorld();
        const run2 = await fullRun(world, secondRunData(), { killAt, deltaSaveIntervalMs: 0 });
        assertExactlyOnce(run2.run);
        const delivered = byKey(run2.rows);
        assert.deepEqual(Object.keys(delivered).sort(), [...SECOND_RUN_EXPECTED.keys()].sort(), `killAt ${killAt}: every new/amended notice delivered`);
        for (const [key, type] of SECOND_RUN_EXPECTED) assert.equal(delivered[key].changeType, type, `${key} at ${killAt}`);
        assert.deepEqual(delivered['eu_ted:2001-2026'].changedFields, ['estimatedValue']);
        assert.deepEqual(delivered['uk_fts:200002-2026'].changedFields, ['title']);
        const output = run2.output;
        assert.equal(output.delta.newCount, 8, `killAt ${killAt}`);
        assert.equal(output.delta.amendedCount, 2, `killAt ${killAt}`);
        assert.equal(output.deltaSkippedUnchanged, 10, `killAt ${killAt}`);
        assert.equal(output.delta.trackedKeysTotal, 20);
        assert.equal(trackedKeys(world).length, 20);
        assert.equal(run2.run.kv.get(BUYER_ROLLUPS_KEY).noticeCount, 10);

        const run3 = await fullRun(world, secondRunData());
        assert.equal(run3.run.billed, 0, `killAt ${killAt}: follow-up run is $0`);
        assert.equal(run3.rows.length, 0);
    }
});

test('kill -9 at every I/O step WITHOUT a resurrect: DELTA_STATE never claims an undelivered notice', async () => {
    const total = (await segment(await seededWorld(), createRun(createWorld()), secondRunData(), { deltaSaveIntervalMs: 0 })).proc.steps();
    for (let killAt = 1; killAt <= total; killAt += 1) {
        const world = await seededWorld();
        const before = namedStore(world, STORE).get(DELTA_STATE_KEY).keys;
        let violations = 0;
        const crashed = await fullRun(world, secondRunData(), {
            killAt,
            resurrect: false,
            deltaSaveIntervalMs: 0,
            hooks: {
                // Every DELTA_STATE write: each changed fingerprint belongs to a row already in the dataset.
                beforeNamedWrite: (_key, value, run) => {
                    const landed = new Set(run.dataset.map(recordKey));
                    for (const [key, entry] of Object.entries(value.keys)) {
                        const changed = before[key]?.split(':')[2] !== entry.split(':')[2];
                        if (changed && !landed.has(key)) violations += 1;
                    }
                },
            },
        });
        assert.equal(violations, 0, `killAt ${killAt}`);
        // Single-run invariants held at the moment of death.
        const keys1 = crashed.rows.map(recordKey);
        assert.equal(new Set(keys1).size, keys1.length);
        assert.ok(crashed.run.billed <= keys1.length);

        // A fresh run later: every notice the crashed run did not deliver is still delivered.
        const next = await fullRun(world, secondRunData());
        assertExactlyOnce(next.run);
        const keys2 = new Set(next.rows.map(recordKey));
        for (const key of SECOND_RUN_EXPECTED.keys()) {
            assert.ok(keys1.includes(key) || keys2.has(key), `killAt ${killAt}: ${key} silently skipped`);
        }
        for (const key of keys2) assert.ok(SECOND_RUN_EXPECTED.has(key), `killAt ${killAt}: unexpected ${key}`);
    }
});
