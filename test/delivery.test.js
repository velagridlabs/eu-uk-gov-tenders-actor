import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createDeliverer, DeliveryError, isTransientError, PUSH_BACKOFF_MS, PUSH_MAX_ATTEMPTS, pushWithRetry,
} from '../src/delivery.js';
import { runPipeline } from '../src/pipeline.js';
import { normalizeTed } from '../src/normalize.js';
import { FETCHED_AT, optionsFor, tedCompetition } from './fixtures.js';

const silent = { info: () => {}, warning: () => {} };
const http = (status) => Object.assign(new Error(`HTTP ${status}`), { statusCode: status });
const RECORD = { source: 'eu_ted', noticeId: '1-2026' };

/** A dataset that fails the first `failures` writes, and a SDK-like charge counter. */
function fakeSdk({ failures = 0, failWith = () => http(503), chargeThrowsOn = null } = {}) {
    const rows = [];
    const sleeps = [];
    const charges = [];
    let pushCalls = 0;
    let chargedCount = 0;
    return {
        rows,
        sleeps,
        charges,
        chargedEventCount: () => chargedCount,
        pushCalls: () => pushCalls,
        sleep: async (ms) => { sleeps.push(ms); },
        pushData: async (record) => {
            pushCalls += 1;
            if (pushCalls <= failures) throw failWith();
            rows.push(record);
        },
        charge: async (options) => {
            charges.push(options);
            chargedCount += options.count; // like the SDK: counted locally before the platform call
            if (chargeThrowsOn === charges.length) throw http(502);
            return { chargedCount: options.count, eventChargeLimitReached: false };
        },
    };
}

const deliverer = (sdk, isPpe = true) => createDeliverer({
    isPpe,
    eventName: 'tender-extracted',
    pushData: sdk.pushData,
    charge: sdk.charge,
    idempotencyKeyFor: (r) => `run1:${r.source}:${r.noticeId}`,
    sleep: sdk.sleep,
    logger: silent,
});

test('defaults: 3 attempts with short bounded backoff', () => {
    assert.equal(PUSH_MAX_ATTEMPTS, 3);
    assert.ok(PUSH_BACKOFF_MS.every((ms) => ms > 0 && ms <= 2000));
});

test('transient vs permanent write errors', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(isTransientError(http(status)), true, status);
    for (const status of [400, 401, 403, 404, 413, 422]) assert.equal(isTransientError(http(status)), false, status);
    assert.equal(isTransientError(new Error('socket hang up')), true);
    assert.equal(isTransientError(Object.assign(new TypeError('fetch failed'))), true);
});

test('pushWithRetry succeeds on the third attempt after two transient errors', async () => {
    const sdk = fakeSdk({ failures: 2 });
    const attempts = await pushWithRetry(sdk.pushData, RECORD, { sleep: sdk.sleep });
    assert.equal(attempts, 3);
    assert.deepEqual(sdk.rows, [RECORD]);
    assert.deepEqual(sdk.sleeps, [250, 1000]);
});

test('pushWithRetry gives up after 3 attempts with a DeliveryError', async () => {
    const sdk = fakeSdk({ failures: 10 });
    await assert.rejects(pushWithRetry(sdk.pushData, RECORD, { sleep: sdk.sleep }), (err) => {
        assert.ok(err instanceof DeliveryError);
        assert.equal(err.attempts, 3);
        assert.equal(err.cause.statusCode, 503);
        return true;
    });
    assert.equal(sdk.pushCalls(), 3);
    assert.equal(sdk.sleeps.length, 2);
});

test('pushWithRetry does not retry a permanent error', async () => {
    const sdk = fakeSdk({ failures: 10, failWith: () => http(400) });
    await assert.rejects(pushWithRetry(sdk.pushData, RECORD, { sleep: sdk.sleep }), DeliveryError);
    assert.equal(sdk.pushCalls(), 1);
    assert.deepEqual(sdk.sleeps, []);
});

test('deliverer writes before it charges, once, with an idempotency key', async () => {
    const order = [];
    const deliver = createDeliverer({
        isPpe: true,
        eventName: 'tender-extracted',
        pushData: async () => { order.push('push'); },
        charge: async (options) => { order.push(['charge', options]); return { chargedCount: 1 }; },
        idempotencyKeyFor: () => 'run1:eu_ted:1-2026',
        logger: silent,
    });
    const result = await deliver(RECORD);
    assert.deepEqual(order, ['push', ['charge', { eventName: 'tender-extracted', count: 1, idempotencyKey: 'run1:eu_ted:1-2026' }]]);
    assert.deepEqual(result, { chargedCount: 1, eventChargeLimitReached: false, chargeError: null, pushAttempts: 1 });
});

test('deliverer never charges a row that could not be written', async () => {
    const sdk = fakeSdk({ failures: 10 });
    await assert.rejects(deliverer(sdk)(RECORD), DeliveryError);
    assert.equal(sdk.charges.length, 0);
});

test('deliverer keeps the row when the charge throws after debiting', async () => {
    const sdk = fakeSdk({ chargeThrowsOn: 1 });
    const result = await deliverer(sdk)(RECORD);
    assert.deepEqual(sdk.rows, [RECORD]);
    assert.equal(result.chargeError.statusCode, 502);
    assert.equal(sdk.charges.length, 1, 'the charge is not retried');
});

test('without PPE the deliverer only writes', async () => {
    const sdk = fakeSdk({ failures: 1 });
    const result = await deliverer(sdk, false)(RECORD);
    assert.equal(sdk.rows.length, 1);
    assert.equal(sdk.charges.length, 0);
    assert.equal(result.chargedCount, 0);
});

// Pipeline integration with the real deliverer.
const tedItems = (count) => Array.from({ length: count }, (_, i) => ({ ...tedCompetition(), 'publication-number': `${1000 + i}-2026` }));
const tedSource = (items) => ({
    name: 'eu_ted',
    pages: (async function* pages() { yield { items, warnings: [] }; }()),
    normalize: (raw) => normalizeTed(raw, { fetchedAt: FETCHED_AT }),
});

async function pipelineWith(sdk, { count = 5, input = {} } = {}) {
    const state = {};
    const persisted = [];
    const totals = await runPipeline({
        sources: [tedSource(tedItems(count))],
        options: optionsFor(input),
        state,
        isPpe: true,
        getRemainingBudget: () => 100,
        deliver: deliverer(sdk),
        persist: async (s) => { persisted.push({ delivered: s.counters.delivered, pending: s.pending }); },
        idempotencyKeyFor: (record) => `run:tender-extracted:${record.source}:${record.noticeId}`,
        logger: silent,
    });
    return { totals, state, persisted };
}

test('pipeline: a flaky write is retried and every tender is charged exactly once', async () => {
    const sdk = fakeSdk({ failures: 2 });
    const { totals } = await pipelineWith(sdk);
    assert.equal(sdk.rows.length, 5);
    assert.equal(sdk.charges.length, 5);
    assert.equal(new Set(sdk.charges.map((c) => c.idempotencyKey)).size, 5);
    assert.equal(totals.charged, 5);
    assert.equal(sdk.chargedEventCount(), totals.charged);
    assert.equal(totals.deliveryHalted, null);
});

test('pipeline: exhausted writes stop the run with nothing charged for the lost row', async () => {
    const sdk = fakeSdk({ failures: 3 });
    const { totals, state, persisted } = await pipelineWith(sdk);
    assert.equal(sdk.rows.length, 0);
    assert.equal(sdk.charges.length, 0);
    assert.equal(totals.delivered, 0);
    assert.equal(totals.deliveryHalted, 'DELIVERY_FAILED');
    assert.deepEqual(state.delivered, {});
    assert.equal(totals.warnings[0].code, 'DELIVERY_FAILED');
    // Announced before the write; kept so a resurrect can check whether a lost response hid a write.
    assert.equal(persisted[0].pending.keys.length, 1);
    assert.equal(persisted.at(-1).delivered, 0);
});

test('pipeline: a charge error keeps the delivered row, checkpoints it and stops', async () => {
    const sdk = fakeSdk({ chargeThrowsOn: 3 });
    const { totals, state, persisted } = await pipelineWith(sdk);
    assert.equal(sdk.rows.length, 3, 'the third (possibly billed) tender is delivered');
    assert.equal(totals.delivered, 3);
    assert.equal(Object.keys(state.delivered).length, 3);
    assert.equal(totals.charged, 2, 'only confirmed charges are counted by the pipeline');
    assert.equal(sdk.chargedEventCount(), 3, 'OUTPUT.charged uses the SDK count, which includes the possible debit');
    assert.equal(totals.deliveryHalted, 'CHARGE_FAILED');
    assert.equal(totals.warnings[0].code, 'CHARGE_FAILED');
    // Checkpointed right away with the tender still pending, so a resurrect settles it exactly once.
    assert.ok(persisted.some((p) => p.delivered === 3 && p.pending?.keys.length === 1));
});

test('pipeline: relevance-filtered tenders are never written or charged', async () => {
    const sdk = fakeSdk();
    const { totals } = await pipelineWith(sdk, { input: { excludeKeywords: ['Hochbehälter'] } });
    assert.equal(sdk.rows.length, 0);
    assert.equal(sdk.charges.length, 0);
    assert.equal(sdk.chargedEventCount(), 0);
    assert.deepEqual(totals.relevanceFiltered, { buyerKeywords: 0, excludeKeywords: 5 });
    assert.equal(totals.sources.eu_ted.filteredOut, 5);
});
