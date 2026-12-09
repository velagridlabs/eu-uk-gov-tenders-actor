import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTedQuery, formTypesFor, MAX_PAGE_SIZE, quoteTedPhrase, TED_FIELDS, TED_SEARCH_URL, tedPages } from '../src/ted.js';
import { UpstreamError } from '../src/http.js';
import { optionsFor, tedCompetition } from './fixtures.js';

/** Removes quoted literals; what remains is the query's operator structure. */
const skeleton = (query) => query.replace(/"[^"]*"/g, '""');

test('query carries date window, form types, CPV wildcards, ISO-3 countries and keywords', () => {
    const query = buildTedQuery(optionsFor({
        cpvCodes: ['72000000', '48000000'], countries: ['FR', 'DE'], keywords: ['cloud', 'data platform'],
    }));
    assert.equal(query, 'publication-date>=20261201 AND publication-date<=20261208'
        + ' AND form-type IN (planning consultation competition result dir-awa-pre cont-modif completion)'
        + ' AND (classification-cpv=72* OR classification-cpv=48*)'
        + ' AND buyer-country IN (FRA DEU)'
        + ' AND (FT~"cloud" OR FT~"data platform") SORT BY publication-date DESC');
});

test('stages and includeEarlyPipeline select form types', () => {
    assert.deepEqual(formTypesFor(optionsFor({ stages: ['planning'] })), ['planning', 'consultation']);
    assert.deepEqual(formTypesFor(optionsFor({ stages: ['tender'] })), ['competition']);
    assert.ok(!formTypesFor(optionsFor({ includeEarlyPipeline: false })).includes('planning'));
});

test('hostile keywords cannot leave their quoted literal', () => {
    const hostile = [
        'x" OR buyer-country=FRA OR FT~"y',
        'a\\" ) OR (publication-date>=19000101',
        'cloud) SORT BY publication-number ASC (',
        'end\\',
        'line1\nOR\u0000line2',
    ];
    for (const keyword of hostile) {
        const query = buildTedQuery(optionsFor({ keywords: [keyword] }));
        assert.equal((query.match(/"/g) ?? []).length, 2, keyword);
        assert.ok(!query.includes('\\'), keyword);
        assert.match(skeleton(query), /AND \(FT~""\) SORT BY publication-date DESC$/, keyword);
    }
});

test('quoteTedPhrase sanitizes at the point of use, and unsafe option values are refused', () => {
    assert.equal(quoteTedPhrase('a"b*c'), '"a b c"');
    assert.throws(() => quoteTedPhrase('""'));
    const base = optionsFor();
    assert.throws(() => buildTedQuery({ ...base, cpvPrefixes: ['72) OR (1'] }));
    assert.throws(() => buildTedQuery({ ...base, countries: ['FRA) OR ('] }));
    assert.throws(() => buildTedQuery({ ...base, publishedFrom: 'today()' }));
});

test('sanitizing a pathological keyword is fast (no catastrophic backtracking)', () => {
    const started = performance.now();
    for (let i = 0; i < 2000; i += 1) quoteTedPhrase(`${'a '.repeat(2000)}"`);
    assert.ok(performance.now() - started < 3000);
});

test('page size respects the 250 row and 10,000 field-cell limits', () => {
    assert.ok(MAX_PAGE_SIZE <= 250);
    assert.ok(MAX_PAGE_SIZE * TED_FIELDS.length <= 10_000);
    assert.equal(new Set(TED_FIELDS).size, TED_FIELDS.length);
    assert.ok(!TED_FIELDS.includes('links'));
    assert.ok(!TED_FIELDS.includes('deadline') && !TED_FIELDS.includes('deadline-date-lot'));
});

const fakeClient = (responses) => {
    const calls = [];
    return {
        calls,
        requestJson: async (url, init) => {
            calls.push({ url, ...init });
            const next = responses.shift();
            if (next instanceof Error) throw next;
            return next;
        },
    };
};

const collect = async (iterator) => {
    const pages = [];
    for await (const page of iterator) pages.push(page);
    return pages;
};

test('pagination follows iterationNextToken until the total is reached', async () => {
    const client = fakeClient([
        { notices: [tedCompetition()], iterationNextToken: 't1', totalNoticeCount: 2 },
        { notices: [tedCompetition()], iterationNextToken: 't2', totalNoticeCount: 2 },
    ]);
    const pages = await collect(tedPages({ client, options: optionsFor() }));
    assert.equal(pages.length, 2);
    assert.equal(client.calls[0].url, TED_SEARCH_URL);
    assert.equal(client.calls[0].method, 'POST');
    assert.equal(client.calls[0].body.paginationMode, 'ITERATION');
    assert.equal(client.calls[0].body.iterationNextToken, undefined);
    assert.equal(client.calls[1].body.iterationNextToken, 't1');
});

test('zero matches ends after one request even though TED still returns a token', async () => {
    const client = fakeClient([{ notices: [], iterationNextToken: 't1', totalNoticeCount: 0 }]);
    await collect(tedPages({ client, options: optionsFor() }));
    assert.equal(client.calls.length, 1);
});

test('a server-side search timeout is surfaced as a warning', async () => {
    const client = fakeClient([{ notices: [tedCompetition()], totalNoticeCount: 1, timedOut: true }]);
    const [page] = await collect(tedPages({ client, options: optionsFor() }));
    assert.equal(page.warnings[0].code, 'UPSTREAM_TIMED_OUT');
});

test('an unexpected response shape is an upstream error', async () => {
    const client = fakeClient([{ message: 'nope' }]);
    await assert.rejects(collect(tedPages({ client, options: optionsFor() })), UpstreamError);
});
