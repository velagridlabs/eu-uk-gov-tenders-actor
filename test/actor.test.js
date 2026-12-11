// End to end: the real Apify SDK, local storage and test pay-per-event mode; only fetch is mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INPUT = { publishedFrom: '2026-12-01', publishedTo: '2026-12-08' };

async function withStorage(callback) {
    const dir = await mkdtemp(path.join(tmpdir(), 'tenders-'));
    try {
        await mkdir(path.join(dir, 'key_value_stores/default'), { recursive: true });
        await callback(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

async function runActor(dir, { input = INPUT, mode = 'ok', env = {} } = {}) {
    await writeFile(path.join(dir, 'key_value_stores/default/INPUT.json'), JSON.stringify(input));
    const child = spawn(process.execPath, ['--import', './test/mock_fetch.js', '--import', './test/mock_sdk.js', 'src/main.js'], {
        cwd: root,
        env: {
            ...process.env,
            CRAWLEE_STORAGE_DIR: dir,
            CRAWLEE_PURGE_ON_START: 'false',
            ACTOR_TEST_PAY_PER_EVENT: 'true',
            ACTOR_USE_CHARGING_LOG_DATASET: 'true',
            MOCK_MODE: mode,
            ...env,
        },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    return { code, output };
}

async function readDataset(dir, name) {
    const folder = path.join(dir, 'datasets', name);
    let files;
    try {
        files = await readdir(folder);
    } catch {
        return [];
    }
    const items = files.filter((f) => /^\d+\.json$/.test(f)).sort();
    return Promise.all(items.map(async (f) => JSON.parse(await readFile(path.join(folder, f), 'utf8'))));
}

const readValue = async (dir, key) => {
    const folder = path.join(dir, 'key_value_stores/default');
    const file = (await readdir(folder)).find((f) => (f === key || f === `${key}.json`));
    return JSON.parse(await readFile(path.join(folder, file), 'utf8'));
};

const charges = async (dir) => (await readDataset(dir, 'charging_log'))
    .filter((c) => c.eventName === 'tender-extracted')
    .reduce((sum, c) => sum + c.chargedCount, 0);

test('delivers from both sources and charges tender-extracted once per record', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir);
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 8);
    assert.equal(new Set(rows.map((r) => `${r.source}:${r.noticeId}`)).size, 8);
    assert.equal(await charges(dir), 8);
    assert.equal((await readValue(dir, 'OUTPUT')).charged, 8);
    assert.equal(Object.keys((await readValue(dir, 'RUN_STATE')).delivered).length, 8);
}));

test('maximum total charge stops the run cleanly', () => withStorage(async (dir) => {
    // In local test mode every event costs $1.
    const { code, output } = await runActor(dir, { env: { ACTOR_MAX_TOTAL_CHARGE_USD: '3' } });
    assert.equal(code, 0, output);
    assert.equal((await readDataset(dir, 'default')).length, 3);
    assert.equal(await charges(dir), 3);
    assert.equal((await readValue(dir, 'OUTPUT')).chargeLimitReached, true);
}));

test('a restarted run does not rewrite or recharge delivered notices', () => withStorage(async (dir) => {
    await runActor(dir, { input: { ...INPUT, maxItems: 3 } });
    await rm(path.join(dir, 'datasets/charging_log'), { recursive: true, force: true });
    const { code, output } = await runActor(dir, { input: { ...INPUT, maxItems: 5 } });
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 5);
    assert.equal(new Set(rows.map((r) => `${r.source}:${r.noticeId}`)).size, 5);
    assert.equal(await charges(dir), 2);
}));

test('an empty result succeeds and is unbilled', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { mode: 'empty' });
    assert.equal(code, 0, output);
    assert.equal((await readDataset(dir, 'default')).length, 0);
    assert.equal(await charges(dir), 0);
}));

test('one source down: the run succeeds, delivers the other and records a warning', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { mode: 'ted-down' });
    assert.equal(code, 0, output);
    assert.equal(await charges(dir), 4);
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.sources.eu_ted.status, 'failed');
    assert.equal(summary.warnings[0].httpStatus, 400);
}));

test('every source down fails the run and is unbilled', () => withStorage(async (dir) => {
    const { code } = await runActor(dir, { mode: 'down' });
    assert.notEqual(code, 0);
    assert.equal(await charges(dir), 0);
}));

test('invalid input fails before any request or charge', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { input: { cpvCodes: ['nope'] } });
    assert.notEqual(code, 0);
    assert.match(output, /Invalid input/);
    assert.equal(await charges(dir), 0);
}));

const countBy = (rows, field) => rows.reduce((acc, row) => ({ ...acc, [row[field]]: (acc[row[field]] ?? 0) + 1 }), {});

test('buyerKeywords keeps only matching buyers; filtered tenders are not written or charged', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { input: { ...INPUT, buyerKeywords: ['WALSALL'] } });
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.deepEqual(countBy(rows, 'source'), { uk_fts: 4 });
    assert.equal(await charges(dir), 4);
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.charged, 4);
    assert.deepEqual(summary.relevanceFiltered, { buyerKeywords: 4, excludeKeywords: 0 });
    assert.equal(summary.sources.eu_ted.filteredOut, 4);
}));

test('excludeKeywords drops matching tenders before charging', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { input: { ...INPUT, excludeKeywords: ['mattress'] } });
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.deepEqual(countBy(rows, 'source'), { eu_ted: 4 });
    assert.equal(await charges(dir), 4);
    assert.deepEqual((await readValue(dir, 'OUTPUT')).relevanceFiltered, { buyerKeywords: 0, excludeKeywords: 4 });
}));

test('a query whose tenders are all filtered out succeeds at $0', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, {
        input: { ...INPUT, buyerKeywords: ['council'], excludeKeywords: ['waste'] },
    });
    assert.equal(code, 0, output);
    assert.equal((await readDataset(dir, 'default')).length, 0);
    assert.equal(await charges(dir), 0);
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.charged, 0);
    assert.deepEqual(summary.relevanceFiltered, { buyerKeywords: 4, excludeKeywords: 4 });
}));

test('invalid buyerKeywords fail before any request or charge', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { input: { ...INPUT, buyerKeywords: ['x'.repeat(101)] } });
    assert.notEqual(code, 0);
    assert.match(output, /Invalid input/);
    assert.equal(await charges(dir), 0);
}));

test('transient dataset write errors are retried and every tender is delivered and charged once', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { env: { MOCK_SDK: 'push-flaky' } });
    assert.equal(code, 0, output);
    assert.match(output, /attempt 1\/3/);
    assert.match(output, /attempt 2\/3/);
    const rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 8);
    assert.equal(await charges(dir), 8);
    assert.equal((await readValue(dir, 'OUTPUT')).charged, 8);
}));

test('a dataset that stays down: 3 attempts, nothing charged, run fails cleanly with OUTPUT', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { env: { MOCK_SDK: 'push-down' } });
    assert.notEqual(code, 0);
    assert.equal((await readDataset(dir, 'default')).length, 0);
    assert.equal(await charges(dir), 0);
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.charged, 0);
    assert.equal(summary.delivered, 0);
    assert.ok(summary.warnings.some((w) => w.code === 'DELIVERY_FAILED' && /3 attempt/.test(w.message)));
}));

test('a charge that throws after debiting keeps the row and reports the exact charged count', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { env: { MOCK_SDK: 'charge-throw' } });
    assert.notEqual(code, 0, 'a failed charge stops the run');
    assert.match(output, /charge could not be confirmed/);
    const rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 2, 'the possibly-billed second tender is in the dataset');
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.delivered, 2);
    assert.equal(summary.charged, 2, 'OUTPUT.charged comes from getChargedEventCount');
    assert.equal(await charges(dir), summary.charged);
    assert.ok(summary.warnings.some((w) => w.code === 'CHARGE_FAILED'));
    const state = await readValue(dir, 'RUN_STATE');
    assert.equal(Object.keys(state.delivered).length, 2);
    // The possibly-billed tender stays pending, so a resurrect settles it with the same key.
    assert.equal(state.pending.keys.length, 1);
    assert.equal(summary.awaitingChargeConfirmation, 1);
}));

test('an aborting event drains the tender in flight and writes RUN_STATE and OUTPUT before exit', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { env: { MOCK_SDK: 'aborting' } });
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 3);
    assert.equal(await charges(dir), 3);
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.status, 'aborted');
    assert.equal(summary.charged, 3);
    assert.equal(summary.delivered, 3);
    const state = await readValue(dir, 'RUN_STATE');
    assert.equal(state.pending, null);
    assert.equal(Object.keys(state.delivered).length, 3);
}));

test('a migrating event saves progress and the run resumes as a new segment without repeats', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { env: { MOCK_SDK: 'migrating' } });
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 8);
    assert.equal(new Set(rows.map((r) => `${r.source}:${r.noticeId}`)).size, 8);
    assert.equal(await charges(dir), 8);
    const summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.status, 'succeeded');
    assert.equal(summary.charged, 8);
    assert.equal(summary.runSegments, 2);
}));

test('each charge carries a unique per-record idempotency key', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir, { env: { MOCK_SDK_LOG_KEYS: '1' } });
    assert.equal(code, 0, output);
    const keys = [...output.matchAll(/IDEMPOTENCY_KEY (\S+)/g)].map((m) => m[1]);
    assert.equal(keys.length, 8);
    assert.equal(new Set(keys).size, 8);
    for (const key of keys) assert.match(key, /:tender-extracted:(eu_ted|uk_fts):/);
}));

const DELTA_INPUT = { ...INPUT, deltaMode: true, stateStoreName: 'e2e-tender-watch' };

/** A new run on the same machine: fresh default dataset and key-value store, same named stores. */
async function newRun(dir) {
    await rm(path.join(dir, 'datasets'), { recursive: true, force: true });
    await rm(path.join(dir, 'key_value_stores/default'), { recursive: true, force: true });
    await mkdir(path.join(dir, 'key_value_stores/default'), { recursive: true });
}

test('delta mode over three real-SDK runs: 8 new, then $0, then only the amended TED notice', () => withStorage(async (dir) => {
    let result = await runActor(dir, { input: DELTA_INPUT });
    assert.equal(result.code, 0, result.output);
    let rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 8);
    assert.ok(rows.every((row) => row.changeType === 'new'));
    assert.equal(await charges(dir), 8);
    let summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.delta.newCount, 8);
    assert.equal(summary.delta.trackedKeysTotal, 8);
    const state = JSON.parse(await readFile(path.join(dir, 'key_value_stores/e2e-tender-watch/DELTA_STATE.json'), 'utf8'));
    assert.equal(Object.keys(state.keys).length, 8);
    const rollups = await readValue(dir, 'BUYER_ROLLUPS');
    assert.equal(rollups.noticeCount, 8);
    assert.deepEqual(rollups.buyers.map((b) => [b.buyerName, b.noticeCount]), [
        ['Verbandsgemeinde Ransbach-Baumbach', 4], ['Walsall Council', 4],
    ]);
    assert.deepEqual(Object.keys(rollups.totals.estimatedValueByCurrency), ['EUR', 'GBP']);

    await newRun(dir);
    result = await runActor(dir, { input: DELTA_INPUT });
    assert.equal(result.code, 0, result.output);
    assert.equal((await readDataset(dir, 'default')).length, 0);
    assert.equal(await charges(dir), 0);
    summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.charged, 0);
    assert.equal(summary.deltaSkippedUnchanged, 8);
    assert.match(result.output, /0 new, 0 amended, 8 unchanged skipped at \$0/);

    await newRun(dir);
    result = await runActor(dir, { input: DELTA_INPUT, mode: 'amended' });
    assert.equal(result.code, 0, result.output);
    rows = await readDataset(dir, 'default');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].noticeId, '2-2026');
    assert.equal(rows[0].changeType, 'amended');
    assert.deepEqual(rows[0].changedFields, ['deadlineAt', 'estimatedValue']);
    assert.equal(await charges(dir), 1);
    summary = await readValue(dir, 'OUTPUT');
    assert.equal(summary.delta.amendedCount, 1);
    assert.equal(summary.deltaSkippedUnchanged, 7);
}));

test('without delta mode records are snapshots and BUYER_ROLLUPS is written for free', () => withStorage(async (dir) => {
    const { code, output } = await runActor(dir);
    assert.equal(code, 0, output);
    const rows = await readDataset(dir, 'default');
    assert.ok(rows.every((row) => row.changeType === 'snapshot' && row.changedFields.length === 0));
    assert.equal(await charges(dir), 8, 'rollups add no charge');
    assert.equal((await readValue(dir, 'BUYER_ROLLUPS')).noticeCount, 8);
    assert.equal((await readValue(dir, 'OUTPUT')).buyerRollups.enabled, true);
    assert.deepEqual(await readdir(path.join(dir, 'key_value_stores')), ['default'], 'no delta store is created');
}));

test('includeBuyerRollups false skips BUYER_ROLLUPS; an invalid stateStoreName fails before any charge', () => withStorage(async (dir) => {
    let result = await runActor(dir, { input: { ...INPUT, includeBuyerRollups: false } });
    assert.equal(result.code, 0, result.output);
    assert.ok(!(await readdir(path.join(dir, 'key_value_stores/default'))).some((f) => f.startsWith('BUYER_ROLLUPS')));
    await newRun(dir);
    result = await runActor(dir, { input: { ...DELTA_INPUT, stateStoreName: '../escape' } });
    assert.notEqual(result.code, 0);
    assert.match(result.output, /Invalid input/);
    assert.equal(await charges(dir), 0);
}));

test('a damaged DELTA_STATE fails the run at $0 and is left untouched', () => withStorage(async (dir) => {
    const storeDir = path.join(dir, 'key_value_stores/e2e-tender-watch');
    await mkdir(storeDir, { recursive: true });
    await writeFile(path.join(storeDir, 'DELTA_STATE.json'), JSON.stringify({ something: 'else' }));
    const { code, output } = await runActor(dir, { input: DELTA_INPUT });
    assert.notEqual(code, 0);
    assert.match(output, /Delta state error/);
    assert.equal((await readDataset(dir, 'default')).length, 0);
    assert.equal(await charges(dir), 0);
    assert.deepEqual(JSON.parse(await readFile(path.join(storeDir, 'DELTA_STATE.json'), 'utf8')), { something: 'else' });
}));
