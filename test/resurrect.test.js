/**
 * T-036 kill + resurrect regression suite (field benchmark 2026-12-09, §2 #1 and §3 #4).
 *
 * Two other Actors double-billed after a timeout + resurrect because processed-item state was only
 * saved on the SDK's periodic `persistState` event. This suite proves, for every point at which a
 * run can die, that a resurrected run produces 0 duplicate PPE charges, 0 duplicate dataset rows,
 * no delivered-but-unbilled tender, and an OUTPUT whose `charged` equals the charging manager's
 * count. `persistState` is NEVER fired here.
 *
 * The fake platform mirrors what matters on Apify:
 * - the key-value store and dataset survive a kill; a dead process writes nothing more;
 * - a charge is registered by the platform before the client sees the response, and the platform
 *   deduplicates charges by idempotency key within a run (a resurrect keeps the run ID);
 * - the SDK counts a charge locally before calling the platform, and a new segment's charging
 *   manager starts from the platform's count for the run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHARGE_EVENT_NAME, recordKey } from '../src/pipeline.js';
import { STATE_KEY, SUMMARY_KEY, executeRun } from '../src/main.js';
import { parseInput } from '../src/input.js';
import { normalizeTed, normalizeUk } from '../src/normalize.js';
import { NOW, tedCompetition, ukPipeline } from './fixtures.js';

const RUN_ID = 'Rz9TestRun0000001';
const quiet = { info() {}, warning() {}, error() {}, debug() {} };
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const hang = () => new Promise(() => {});
const TED = Array.from({ length: 20 }, (_, i) => ({ ...tedCompetition(), 'publication-number': `${1000 + i}-2026` }));
const UK = Array.from({ length: 20 }, (_, i) => ({ ...ukPipeline(), id: `${100000 + i}-2026` }));
const RAW = { publishedFrom: '2026-12-01', publishedTo: '2026-12-08', maxItems: 30 };
const EXPECTED_ROWS = 30;

async function* pagesOf(items, size = 7) {
    for (let i = 0; i < items.length; i += size) yield { items: items.slice(i, i + size), warnings: [] };
}

const makeSources = (_options, { fetchedAt }) => ({
    sources: [
        { name: 'eu_ted', pages: pagesOf(TED), normalize: (raw) => normalizeTed(raw, { fetchedAt }) },
        { name: 'uk_fts', pages: pagesOf(UK), normalize: (raw) => normalizeUk(raw, { fetchedAt }) },
    ],
    warnings: [],
});

function createPlatform() {
    return {
        kv: new Map(),
        dataset: [],
        /** idempotencyKey -> count actually billed by the platform */
        ledger: new Map(),
        chargeRequests: [],
        get billed() { return [...this.ledger.values()].reduce((a, b) => a + b, 0); },
    };
}

/** Start one run segment (one container) against a shared platform. */
function startSegment(platform, {
    killAt = Infinity, hooks = {}, budget = Infinity, timeoutAt = null, ioMs = 0, raw = RAW, chargeThrows = null,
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
        persistStateEvents: 0,
        async emit(event) {
            if (event === 'persistState') proc.persistStateEvents += 1;
            await Promise.all((handlers.get(event) ?? []).map((h) => h({})));
        },
    };
    // One I/O step: the process may die here; once dead, nothing completes and nothing lands.
    const step = async () => {
        if (proc.dead) return hang();
        steps += 1;
        if (steps === killAt) proc.kill();
        if (ioMs) await new Promise((r) => { setTimeout(r, ioMs); });
        if (proc.dead) return hang();
        return undefined;
    };
    let localCharged = platform.billed; // a new segment's charging manager starts from the platform
    const chargingManager = { getChargedEventCount: (name) => (name === CHARGE_EVENT_NAME ? localCharged : 0) };

    const done = executeRun({
        parsed: parseInput(raw, { now: NOW }),
        makeSources,
        isPpe: true,
        getValue: async (key) => { await step(); return clone(platform.kv.get(key)); },
        setValue: async (key, value) => {
            await step();
            platform.kv.set(key, clone(value));
            hooks.afterSetValue?.(key, value, proc);
            await step();
        },
        loadDeliveredItems: async () => { await step(); return clone(platform.dataset); },
        pushData: async (record) => {
            await step();
            platform.dataset.push(clone(record));
            hooks.afterPush?.(record, proc);
            await step();
        },
        charge: async ({ eventName, count, idempotencyKey }) => {
            assert.equal(eventName, CHARGE_EVENT_NAME);
            await step();
            localCharged += Math.min(count, budget - localCharged); // SDK: counted before the API call
            platform.chargeRequests.push(idempotencyKey);
            if (!platform.ledger.has(idempotencyKey)) platform.ledger.set(idempotencyKey, count);
            hooks.afterPlatformCharge?.(idempotencyKey, proc, count);
            await step(); // the response travelling back
            if (chargeThrows?.(idempotencyKey)) throw new Error('charge response lost');
            return { chargedCount: count, eventChargeLimitReached: budget - localCharged <= 0 };
        },
        getRemainingBudget: () => budget - localCharged,
        chargingManager,
        on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        off: (event, handler) => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler)),
        runId: RUN_ID,
        timeoutAt,
        logger: quiet,
        sleep: async () => {},
    });
    return { proc, done };
}

async function runSegment(platform, options) {
    const segment = startSegment(platform, options);
    const outcome = await Promise.race([
        segment.done.then((r) => ({ finished: true, result: r }), (error) => ({ finished: true, error })),
        segment.proc.killed.then(() => ({ finished: false })),
    ]);
    return { ...segment, ...outcome };
}

function assertExactlyOnce(platform, expectedRows = EXPECTED_ROWS) {
    const keys = platform.dataset.map(recordKey);
    assert.equal(new Set(keys).size, keys.length, '0 duplicate dataset rows');
    assert.equal(keys.length, expectedRows, 'every tender delivered');
    assert.equal(platform.billed, keys.length, 'one billed event per delivered row');
    for (const key of keys) {
        assert.equal(platform.ledger.get(`${RUN_ID}:${CHARGE_EVENT_NAME}:${key}`), 1, `billed exactly once: ${key}`);
    }
    assert.equal(platform.kv.get(STATE_KEY).pending, null, 'no unconfirmed tender left');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.charged, platform.billed, 'OUTPUT.charged equals the platform-billed count');
    assert.equal(output.delivered, keys.length);
}

async function killAndResurrect(options) {
    const platform = createPlatform();
    const first = await runSegment(platform, options);
    let segments = 1;
    let last = first;
    while (!last.finished || last.error || last.result?.stopReason || last.result?.totals?.deliveryHalted) {
        segments += 1;
        assert.ok(segments < 6, 'run converges');
        last = await runSegment(platform, {});
        assert.equal(last.proc.persistStateEvents, 0);
    }
    return { platform, first, last, segments };
}

test('kill after the write-ahead announcement, before the row is written', async () => {
    let writes = 0;
    const { platform, first } = await killAndResurrect({
        hooks: { afterSetValue: (key, value, proc) => { if (key === STATE_KEY && value.pending && (writes += 1) === 5) proc.kill(); } },
    });
    assert.equal(first.finished, false);
    assertExactlyOnce(platform);
});

test('kill after the row landed, before the charge: billed once on resume, never written twice', async () => {
    let pushes = 0;
    const { platform } = await killAndResurrect({
        hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 7) proc.kill(); } },
    });
    assertExactlyOnce(platform);
});

test('kill after the platform registered the charge, before the response: not charged again', async () => {
    let charges = 0;
    const { platform } = await killAndResurrect({
        hooks: { afterPlatformCharge: (_k, proc) => { if ((charges += 1) === 7) proc.kill(); } },
    });
    assertExactlyOnce(platform);
    assert.equal(new Set(platform.chargeRequests).size, platform.chargeRequests.length, 'no repeat charge request');
});

test('kill -9 at every single I/O step of a run, then resurrect: 0 duplicate charges, 0 duplicate rows', async () => {
    const reference = await runSegment(createPlatform(), {});
    const total = reference.proc.steps();
    assert.ok(total > 100, String(total));
    for (let killAt = 1; killAt <= total; killAt += 1) {
        const { platform, first } = await killAndResurrect({ killAt });
        assert.equal(first.finished, false, `killed at step ${killAt}`);
        assertExactlyOnce(platform);
    }
});

test('a double kill (during the resurrect itself) still converges exactly once', async () => {
    const platform = createPlatform();
    let pushes = 0;
    await runSegment(platform, { hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 4) proc.kill(); } } });
    await runSegment(platform, { hooks: { afterPlatformCharge: (_k, proc) => proc.kill() } });
    const last = await runSegment(platform, {});
    assert.equal(last.finished, true);
    assertExactlyOnce(platform);
    assert.equal(platform.kv.get(SUMMARY_KEY).runSegments, 3);
});

test('aborting: tender in flight finishes, RUN_STATE and OUTPUT are written, resurrect completes once', async () => {
    const platform = createPlatform();
    let charges = 0;
    const first = await runSegment(platform, {
        hooks: { afterPlatformCharge: (_k, proc) => { if ((charges += 1) === 10) proc.emit('aborting'); } },
    });
    assert.equal(first.result.stopReason, 'aborted');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.status, 'aborted');
    assert.equal(platform.dataset.length, 10);
    assert.equal(output.charged, 10);
    assert.equal(output.delivered, 10);
    assert.equal(platform.kv.get(STATE_KEY).pending, null);

    await runSegment(platform, {});
    assertExactlyOnce(platform);
    assert.equal(platform.kv.get(SUMMARY_KEY).status, 'succeeded');
    assert.equal(platform.kv.get(SUMMARY_KEY).runSegments, 2);
});

test('migrating: state and OUTPUT are saved, the next segment continues without repeats', async () => {
    const platform = createPlatform();
    let pushes = 0;
    const first = await runSegment(platform, {
        hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 5) proc.emit('migrating'); } },
    });
    assert.equal(first.result.stopReason, 'migrating');
    assert.equal(platform.kv.get(SUMMARY_KEY).status, 'migrating');
    await runSegment(platform, {});
    assertExactlyOnce(platform);
});

test('timeout: the guard stops before the hard timeout and writes OUTPUT; resurrect completes once', async () => {
    const platform = createPlatform();
    const first = await runSegment(platform, { timeoutAt: Date.now() + 200, ioMs: 5 });
    assert.equal(first.result.stopReason, 'timeout');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.status, 'timeout');
    assert.ok(platform.dataset.length < EXPECTED_ROWS, String(platform.dataset.length));
    assert.equal(output.charged, platform.billed);
    assert.equal(output.delivered, platform.dataset.length);
    await runSegment(platform, {});
    assertExactlyOnce(platform);
});

test('a lost charge response fails the run; the resurrect settles it without a second charge', async () => {
    const platform = createPlatform();
    let charges = 0;
    const first = await runSegment(platform, { chargeThrows: () => (charges += 1) === 4 });
    assert.equal(first.result.totals.deliveryHalted, 'CHARGE_FAILED');
    assert.equal(platform.kv.get(STATE_KEY).pending.keys.length, 1);
    await runSegment(platform, {});
    assertExactlyOnce(platform);
    assert.equal(new Set(platform.chargeRequests).size, platform.chargeRequests.length, 'no repeat charge request');
});

test('budget limit across a resurrect: never billed beyond it, never billed twice', async () => {
    const platform = createPlatform();
    let pushes = 0;
    await runSegment(platform, { budget: 12, hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 6) proc.kill(); } } });
    const second = await runSegment(platform, { budget: 12 });
    assert.equal(second.result.totals.chargeLimitReached, true);
    assertExactlyOnce(platform, 12);
});

test('RUN_STATE is persisted right after every charge, without any persistState event', async () => {
    const platform = createPlatform();
    const snapshots = [];
    let charges = 0;
    const segment = await runSegment(platform, {
        hooks: {
            afterPlatformCharge: () => { charges += 1; },
            afterSetValue: (key, value) => { if (key === STATE_KEY) snapshots.push({ charges, value: clone(value) }); },
        },
    });
    assert.equal(segment.proc.persistStateEvents, 0);
    assert.equal(charges, EXPECTED_ROWS);
    for (let n = 1; n <= charges; n += 1) {
        const after = snapshots.find((s) => s.charges === n);
        assert.ok(after, `state written after charge ${n}`);
        assert.equal(after.value.pending, null);
        assert.equal(after.value.counters.charged, n);
    }
});
