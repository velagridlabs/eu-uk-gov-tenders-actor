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
    const child = spawn(process.execPath, ['--import', './test/mock_fetch.js', 'src/main.js'], {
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
