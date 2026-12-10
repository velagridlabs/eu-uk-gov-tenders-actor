import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initState, matchesFilters, matchesKeywords, reconcileState, runPipeline } from '../src/pipeline.js';
import { buildSources, restoreState } from '../src/main.js';
import { createSerialPersister } from '../src/run_state.js';
import { UpstreamError } from '../src/http.js';
import { normalizeTed, normalizeUk } from '../src/normalize.js';
import {
    FETCHED_AT, optionsFor, tedCompetition, tedPin, ukEngagement, ukLegacyAward, ukPage, ukPipeline,
} from './fixtures.js';

const uk = (raw) => normalizeUk(raw, { fetchedAt: FETCHED_AT });
const silent = { info: () => {}, warning: () => {} };

const tedItems = (count, offset = 0) => Array.from({ length: count }, (_, i) => ({
    ...tedCompetition(), 'publication-number': `${1000 + offset + i}-2026`,
}));
const ukItems = (count) => Array.from({ length: count }, (_, i) => ({ ...ukPipeline(), id: `${100000 + i}-2026` }));

async function* pagesOf(...pages) {
    for (const page of pages) {
        if (page instanceof Error) throw page;
        yield { items: page, warnings: [] };
    }
}

const tedSource = (...pages) => ({ name: 'eu_ted', pages: pagesOf(...pages), normalize: (r) => normalizeTed(r, { fetchedAt: FETCHED_AT }) });
const ukSource = (...pages) => ({ name: 'uk_fts', pages: pagesOf(...pages), normalize: uk });

/** Mimics the SDK: pushData with an event name charges one unit and reports the limit. */
function biller(budget = Infinity) {
    const rows = [];
    let remaining = budget;
    return {
        rows,
        remaining: () => remaining,
        deliver: async (record) => {
            assert.ok(remaining > 0, 'must not write a record it cannot charge');
            rows.push(record);
            remaining -= 1;
            return { chargedCount: 1, eventChargeLimitReached: remaining <= 0 };
        },
    };
}

async function run(sources, { input = {}, budget, state = {}, isPpe = true } = {}) {
    const bill = biller(budget);
    const totals = await runPipeline({
        sources, options: optionsFor(input), state, isPpe, getRemainingBudget: bill.remaining, deliver: bill.deliver, logger: silent,
    });
    return { totals, rows: bill.rows, state };
}

test('both sources share maxItems equally', async () => {
    const { totals, rows } = await run([tedSource(tedItems(10)), ukSource(ukItems(10))], { input: { maxItems: 6 } });
    assert.equal(rows.length, 6);
    assert.equal(totals.charged, 6);
    assert.equal(totals.itemLimitReached, true);
    assert.deepEqual(totals.bySource, { eu_ted: 3, uk_fts: 3 });
});

test('an exhausted source hands its share to the other', async () => {
    const { rows } = await run([tedSource(tedItems(1)), ukSource(ukItems(10))], { input: { maxItems: 5 } });
    assert.deepEqual(rows.map((r) => r.source), ['eu_ted', 'uk_fts', 'uk_fts', 'uk_fts', 'uk_fts']);
});

test('records in hand are written before the other source\'s next page fetch', async () => {
    const writtenAtFetch = [];
    const rows = [];
    const slow = {
        ...ukSource(),
        pages: (async function* pages() {
            for (let i = 0; i < 3; i += 1) {
                writtenAtFetch.push(rows.length);
                yield { items: [], warnings: [] };
            }
        }()),
    };
    await runPipeline({
        sources: [tedSource(tedItems(10)), slow], options: optionsFor({ maxItems: 10 }), state: {}, isPpe: false,
        getRemainingBudget: () => 0, deliver: async (record) => { rows.push(record); }, logger: silent,
    });
    // TED's half (5) is out before the first slow fetch; the rest follows once the other source is spent.
    assert.equal(writtenAtFetch[0], 5);
    assert.equal(rows.length, 10);
});

test('a budget smaller than maxItems is also shared between sources', async () => {
    const { totals } = await run([tedSource(tedItems(20)), ukSource(ukItems(20))], { input: { maxItems: 1000 }, budget: 8 });
    assert.deepEqual(totals.bySource, { eu_ted: 4, uk_fts: 4 });
});

test('PPE budget stop is clean: no write beyond the limit and no further pages', async () => {
    let fetchedSecondPage = false;
    const source = {
        ...tedSource(),
        pages: (async function* pages() {
            yield { items: tedItems(5), warnings: [] };
            fetchedSecondPage = true;
            yield { items: tedItems(5, 5), warnings: [] };
        }()),
    };
    const { totals, rows } = await run([source], { budget: 3 });
    assert.equal(rows.length, 3);
    assert.equal(totals.charged, 3);
    assert.equal(totals.chargeLimitReached, true);
    assert.equal(fetchedSecondPage, false);
});

test('a budget that covers nothing fetches and writes nothing', async () => {
    const { totals, rows } = await run([tedSource(new UpstreamError('should not be called'))], { budget: 0 });
    assert.equal(rows.length, 0);
    assert.equal(totals.charged, 0);
    assert.deepEqual(totals.warnings, []);
});

test('a charge refused at the limit after the write keeps the (free) row and stops', async () => {
    // Write-then-charge: the row is already in the dataset, so it is recorded, never re-delivered, unbilled.
    const state = {};
    const totals = await runPipeline({
        sources: [tedSource(tedItems(3))], options: optionsFor(), state, isPpe: true, getRemainingBudget: () => 5,
        deliver: async () => ({ chargedCount: 0, eventChargeLimitReached: true }), logger: silent,
    });
    assert.equal(totals.delivered, 1);
    assert.equal(totals.charged, 0);
    assert.equal(totals.chargeLimitReached, true);
    assert.equal(Object.keys(state.delivered).length, 1);
});

test('without PPE nothing is charged', async () => {
    const { totals, rows } = await run([tedSource(tedItems(2))], { isPpe: false });
    assert.equal(rows.length, 2);
    assert.equal(totals.charged, 0);
});

test('zero matches and empty responses cost nothing', async () => {
    const { totals, rows } = await run([tedSource([]), ukSource(ukItems(3))], { input: { cpvCodes: ['11111111'] } });
    assert.equal(rows.length, 0);
    assert.equal(totals.charged, 0);
    assert.equal(totals.sources.uk_fts.scanned, 3);
    assert.equal(totals.sources.uk_fts.status, 'ok');
});

test('one failing source keeps the other\'s records and emits a structured warning', async () => {
    const { totals, rows } = await run([
        tedSource(new UpstreamError('api.ted.europa.eu returned HTTP 503.', { status: 503 })),
        ukSource(ukItems(3)),
    ]);
    assert.equal(rows.length, 3);
    assert.equal(totals.sources.eu_ted.status, 'failed');
    assert.deepEqual(totals.warnings[0], {
        source: 'eu_ted', code: 'SOURCE_FAILED', message: 'api.ted.europa.eu returned HTTP 503.', httpStatus: 503,
    });
});

test('a failure after some pages marks the source partial and keeps delivered rows', async () => {
    const { totals, rows } = await run([ukSource(ukItems(2), new UpstreamError('timed out'))]);
    assert.equal(rows.length, 2);
    assert.equal(totals.sources.uk_fts.status, 'partial');
});

test('all sources failing delivers and charges nothing', async () => {
    const { totals } = await run([tedSource(new Error('boom')), ukSource(new UpstreamError('down'))]);
    assert.equal(totals.delivered, 0);
    assert.equal(totals.charged, 0);
    assert.ok(Object.values(totals.sources).every((s) => s.status === 'failed'));
});

test('duplicates by source:noticeId are delivered once', async () => {
    const { totals, rows } = await run([tedSource(tedItems(2), tedItems(2)), ukSource(ukItems(1), ukItems(1))]);
    assert.equal(rows.length, 3);
    assert.equal(totals.duplicatesSkipped, 3);
});

test('a malformed notice is skipped without ending the source', async () => {
    const { totals, rows } = await run([tedSource([null, { 'publication-number': 5 }, ...tedItems(1)])]);
    assert.equal(rows.length, 1);
    assert.equal(totals.sources.eu_ted.malformed, 2);
});

test('RUN_STATE resume: already delivered notices are neither rewritten nor recharged', async () => {
    const state = {};
    const first = await run([tedSource(tedItems(5))], { state, budget: 2 });
    assert.equal(first.rows.length, 2);
    const resumed = await run([tedSource(tedItems(5))], { state: JSON.parse(JSON.stringify(state)), input: { maxItems: 4 } });
    assert.deepEqual(resumed.rows.map((r) => r.noticeId), ['1002-2026', '1003-2026']);
    assert.equal(resumed.totals.delivered, 4);
    assert.equal(resumed.totals.charged, 4);
});

test('reconcileState recovers rows written after the last save', async () => {
    const state = initState({});
    reconcileState(state, [
        { source: 'eu_ted', noticeId: '1000-2026', isEarlyPipeline: false },
        { source: 'uk_fts', noticeId: '100000-2026', isEarlyPipeline: true },
    ]);
    assert.equal(state.counters.delivered, 2);
    assert.equal(state.counters.earlyPipeline, 1);
    const { rows } = await run([tedSource(tedItems(2)), ukSource(ukItems(2))], { state });
    assert.deepEqual(rows.map((r) => r.noticeId).sort(), ['100001-2026', '1001-2026']);
});

test('restoreState pins the first run\'s date window across a restart', () => {
    const first = restoreState(null, optionsFor());
    const later = restoreState(structuredClone(first.state), { ...optionsFor(), publishedFrom: '2026-12-02', publishedTo: '2026-12-09' });
    assert.equal(later.options.publishedFrom, '2026-12-01');
    assert.equal(later.options.publishedTo, '2026-12-08');
});

test('serial persister: writes never overlap, queued writes coalesce and carry the latest state', async () => {
    const writes = [];
    const state = { n: 1 };
    let release;
    const gate = new Promise((r) => { release = r; });
    const persister = createSerialPersister({ write: async (v) => { await gate; writes.push(v.n); }, snapshot: () => state });
    const first = persister.flush();
    await new Promise((r) => { setImmediate(r); });
    state.n = 2;
    const second = persister.flush();
    state.n = 3;
    const third = persister.flush();
    release();
    await Promise.all([first, second, third]);
    assert.deepEqual(writes, [1, 3]);
    assert.equal(second, third);
});

test('shouldStop (abort) halts delivery', async () => {
    const bill = biller();
    await runPipeline({
        sources: [tedSource(tedItems(5))], options: optionsFor(), state: {}, isPpe: true,
        getRemainingBudget: bill.remaining, deliver: bill.deliver, shouldStop: () => bill.rows.length >= 2, logger: silent,
    });
    assert.equal(bill.rows.length, 2);
});

test('a storage or charging failure is fatal, not swallowed', async () => {
    await assert.rejects(runPipeline({
        sources: [tedSource(tedItems(2))], options: optionsFor(), state: {}, isPpe: true, getRemainingBudget: () => 5,
        deliver: async () => { throw new Error('dataset unavailable'); }, logger: silent,
    }), /dataset unavailable/);
});

test('stage and early-pipeline filters', () => {
    const planning = uk(ukPipeline());
    const award = uk(ukLegacyAward());
    assert.equal(matchesFilters(planning, optionsFor({ includeEarlyPipeline: false })), false);
    assert.equal(matchesFilters(award, optionsFor({ includeEarlyPipeline: false })), true);
    assert.equal(matchesFilters(planning, optionsFor({ stages: ['planning'] })), true);
    assert.equal(matchesFilters(award, optionsFor({ stages: ['planning', 'tender'] })), false);
});

test('CPV, country and date filters apply to UK records', () => {
    const record = uk(ukPipeline());
    assert.equal(matchesFilters(record, optionsFor({ cpvCodes: ['90000000'] })), true);
    assert.equal(matchesFilters(record, optionsFor({ cpvCodes: ['90510000'] })), true);
    assert.equal(matchesFilters(record, optionsFor({ cpvCodes: ['72000000'] })), false);
    assert.equal(matchesFilters(record, optionsFor({ countries: ['GB'] })), true);
    assert.equal(matchesFilters(record, optionsFor({ countries: ['FR'] })), false);
    assert.equal(matchesFilters(record, optionsFor({ publishedTo: '2026-12-07', publishedFrom: '2026-12-01' })), false);
    // 23:30 UTC in June is already the next day in London.
    const summer = { ...record, publishedAt: '2026-06-01T23:30:00Z' };
    assert.equal(matchesFilters(summer, optionsFor({ publishedFrom: '2026-06-02', publishedTo: '2026-06-02' })), true);
});

test('value bounds are inclusive and exclude undisclosed values', () => {
    const record = uk(ukPipeline());
    assert.equal(matchesFilters(record, optionsFor({ minValue: 10_000_000, maxValue: 10_000_000 })), true);
    assert.equal(matchesFilters(record, optionsFor({ minValue: 10_000_001 })), false);
    assert.equal(matchesFilters(record, optionsFor({ maxValue: 999 })), false);
    assert.equal(matchesFilters(uk(ukEngagement()), optionsFor({ minValue: 0 })), false);
});

test('UK keywords match whole words and phrases, case-insensitively, without regex', () => {
    const record = { title: 'Cloud-Hosting Services', description: 'AI tooling; maintenance (C++).', buyerName: 'Leeds City Council' };
    for (const hit of ['cloud', 'CLOUD HOSTING', 'cloud-hosting', 'ai', 'c++', 'leeds']) {
        assert.equal(matchesKeywords(record, [hit]), true, hit);
    }
    for (const miss of ['maint', 'host', 'c#', 'cloud services', '(a+)+$']) {
        assert.equal(matchesKeywords(record, [miss]), false, miss);
    }
});

test('UK source is skipped, with a warning, when countries exclude GB', () => {
    const client = { requestJson: async () => ukPage([]) };
    const args = { fetchedAt: FETCHED_AT, logger: silent };
    const skipped = buildSources(optionsFor({ countries: ['FR'] }), client, args);
    assert.deepEqual(skipped.sources.map((s) => s.name), ['eu_ted']);
    assert.equal(skipped.warnings[0].code, 'SOURCE_SKIPPED');
    assert.equal(buildSources(optionsFor({ countries: ['FR', 'GB'] }), client, args).sources.length, 2);
    assert.equal(buildSources(optionsFor({ sources: ['uk_fts'] }), client, args).sources.length, 1);
});

test('TED records are not re-filtered by CPV or keyword locally', () => {
    const record = normalizeTed(tedPin(), { fetchedAt: FETCHED_AT });
    assert.equal(matchesFilters(record, optionsFor({ keywords: ['unrelated'], cpvCodes: ['11111111'] })), true);
});

test('relevanceVerdict: buyerKeywords is a case-insensitive substring match on the buyer only', async () => {
    const { relevanceVerdict } = await import('../src/pipeline.js');
    const record = { buyerName: 'Walsall Metropolitan Borough COUNCIL', title: 'NHS waste', description: null };
    assert.equal(relevanceVerdict(record, optionsFor({ buyerKeywords: ['council'] })), null);
    assert.equal(relevanceVerdict(record, optionsFor({ buyerKeywords: ['WALSALL MET'] })), null);
    assert.equal(relevanceVerdict(record, optionsFor({ buyerKeywords: ['xx', 'borough'] })), null);
    assert.equal(relevanceVerdict(record, optionsFor({ buyerKeywords: ['nhs'] })), 'buyerKeywords', 'title is not the buyer');
    assert.equal(relevanceVerdict({ ...record, buyerName: null }, optionsFor({ buyerKeywords: ['council'] })), 'buyerKeywords');
    assert.equal(relevanceVerdict(record, optionsFor({})), null);
});

test('relevanceVerdict: excludeKeywords checks title, description and buyer', async () => {
    const { relevanceVerdict } = await import('../src/pipeline.js');
    const record = { buyerName: 'Gmina Dobrzany', title: 'Usługi transportu', description: 'School CATERING lot' };
    assert.equal(relevanceVerdict(record, optionsFor({ excludeKeywords: ['catering'] })), 'excludeKeywords');
    assert.equal(relevanceVerdict(record, optionsFor({ excludeKeywords: ['USŁUGI'] })), 'excludeKeywords');
    assert.equal(relevanceVerdict(record, optionsFor({ excludeKeywords: ['dobrzany'] })), 'excludeKeywords');
    assert.equal(relevanceVerdict(record, optionsFor({ excludeKeywords: ['cleaning'] })), null);
    // Substring, not whole word.
    assert.equal(relevanceVerdict(record, optionsFor({ excludeKeywords: ['cater'] })), 'excludeKeywords');
    // Exclusion wins over a buyer match.
    assert.equal(relevanceVerdict(record, optionsFor({ buyerKeywords: ['gmina'], excludeKeywords: ['catering'] })), 'excludeKeywords');
});

test('relevanceVerdict: hostile terms are literal and fast (no regex)', async () => {
    const { relevanceVerdict } = await import('../src/pipeline.js');
    const long = `${'a'.repeat(50_000)}!`;
    const options = optionsFor({ excludeKeywords: ['(ab+)+$', 'x .* y'], buyerKeywords: ['a'.repeat(100)] });
    const started = performance.now();
    assert.equal(relevanceVerdict({ buyerName: long, title: long, description: long }, options), null);
    assert.ok(performance.now() - started < 200);
    assert.equal(relevanceVerdict({ buyerName: 'a'.repeat(100), title: 'x .* y' }, options), 'excludeKeywords');
});

test('relevance filters run before deliver for both sources; filtered tenders are $0', async () => {
    const options = { buyerKeywords: ['walsall'], excludeKeywords: ['mattresses'] };
    const { totals, rows } = await run([tedSource(tedItems(3)), ukSource(ukItems(3))], { input: options });
    assert.equal(rows.length, 0);
    assert.equal(totals.charged, 0);
    assert.deepEqual(totals.relevanceFiltered, { buyerKeywords: 3, excludeKeywords: 3 });
    assert.equal(totals.sources.eu_ted.matched, 0);
    assert.equal(totals.sources.uk_fts.filteredOut, 3);
});
