import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAllowedUrl, backoffDelayMs, createHttpClient, parseRetryAfter, UpstreamError } from '../src/http.js';
import { assertCursorUrl, buildUkUrl, ukPages } from '../src/uk_fts.js';
import { jsonResponse, optionsFor, ukPage, ukPipeline } from './fixtures.js';

const UK = 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages';

function clientWith(responses, extra = {}) {
    const calls = [];
    const sleeps = [];
    const client = createHttpClient({
        fetchImpl: async (url, init) => {
            calls.push({ url, init });
            const next = responses.shift();
            if (next instanceof Error) throw next;
            return next;
        },
        sleep: async (ms) => { sleeps.push(ms); },
        random: () => 0,
        intervals: {},
        ...extra,
    });
    return { client, calls, sleeps };
}

test('only the two official HTTPS hosts are requestable', () => {
    assert.ok(assertAllowedUrl('https://api.ted.europa.eu/v3/notices/search'));
    assert.ok(assertAllowedUrl(UK));
    for (const bad of [
        'http://api.ted.europa.eu/v3', 'https://ted.europa.eu/', 'https://api.ted.europa.eu.evil.test/',
        'https://evil.test/?u=https://api.ted.europa.eu', 'https://api.ted.europa.eu@evil.test/',
        'https://user:pw@api.ted.europa.eu/', 'https://api.ted.europa.eu:8443/', 'https://api.ted.europa.eu./',
        'https://169.254.169.254/latest/meta-data', 'file:///etc/passwd', '//api.ted.europa.eu', 'not a url', undefined,
    ]) {
        assert.throws(() => assertAllowedUrl(bad), UpstreamError, String(bad));
    }
});

test('a refused URL never reaches fetch', async () => {
    const { client, calls } = clientWith([]);
    await assert.rejects(client.requestJson('https://evil.test/'), UpstreamError);
    assert.equal(calls.length, 0);
});

test('requests refuse redirects and carry a timeout signal', async () => {
    const { client, calls } = clientWith([jsonResponse({ ok: true })]);
    assert.deepEqual(await client.requestJson(UK), { ok: true });
    assert.equal(calls[0].init.redirect, 'error');
    assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('429 honors Retry-After; 5xx and network errors back off exponentially', async () => {
    const { client, sleeps } = clientWith([
        jsonResponse('slow down', 429, { 'retry-after': '120' }),
        jsonResponse('oops', 503),
        new TypeError('fetch failed'),
        jsonResponse({ ok: 1 }),
    ]);
    assert.deepEqual(await client.requestJson(UK), { ok: 1 });
    assert.deepEqual(sleeps, [120_000, 1000, 2000]);
});

test('gives up after maxAttempts and reports the status', async () => {
    const { client, calls } = clientWith(Array.from({ length: 3 }, () => jsonResponse('x', 500)), { maxAttempts: 3 });
    await assert.rejects(client.requestJson(UK), (err) => err instanceof UpstreamError && err.status === 500);
    assert.equal(calls.length, 3);
});

test('4xx and an excessive Retry-After are not retried', async () => {
    for (const response of [jsonResponse('bad', 400), jsonResponse('x', 429, { 'retry-after': '3600' })]) {
        const { client, calls } = clientWith([response]);
        await assert.rejects(client.requestJson(UK), UpstreamError);
        assert.equal(calls.length, 1);
    }
});

test('oversized and non-JSON bodies are rejected', async () => {
    const big = clientWith([jsonResponse(`"${'a'.repeat(100)}"`)], { maxBytes: 10 });
    await assert.rejects(big.client.requestJson(UK), /size limit/);
    const html = clientWith([jsonResponse('<html>'), jsonResponse('<html>')], { maxAttempts: 2 });
    await assert.rejects(html.client.requestJson(UK), /invalid JSON/);
});

test('requests to one host are paced', async () => {
    let clock = 1000;
    const sleeps = [];
    const client = createHttpClient({
        fetchImpl: async () => jsonResponse({}),
        sleep: async (ms) => { sleeps.push(ms); clock += ms; },
        now: () => clock,
        intervals: { 'www.find-tender.service.gov.uk': 500 },
    });
    await client.requestJson(UK);
    await client.requestJson(UK);
    assert.deepEqual(sleeps, [500]);
});

test('retry helpers', () => {
    assert.equal(parseRetryAfter('2'), 2000);
    assert.equal(parseRetryAfter('Tue, 08 Dec 2026 00:00:10 GMT', Date.parse('2026-12-08T00:00:00Z')), 10_000);
    assert.equal(parseRetryAfter('garbage'), null);
    assert.equal(parseRetryAfter(null), null);
    assert.equal(backoffDelayMs(1, null, () => 0), 500);
    assert.equal(backoffDelayMs(20, null, () => 1), 30_000);
});

test('UK first-page URL carries the date window and limit', () => {
    const url = new URL(buildUkUrl(optionsFor()));
    assert.equal(url.searchParams.get('updatedFrom'), '2026-12-01T00:00:00');
    assert.equal(url.searchParams.get('updatedTo'), '2026-12-08T23:59:59');
    assert.equal(url.searchParams.get('limit'), '100');
    assert.equal(url.searchParams.has('stages'), false);
});

test('cursor URLs are accepted only for the Find a Tender endpoint', () => {
    assert.equal(assertCursorUrl(`${UK}?cursor=abc`), `${UK}?cursor=abc`);
    for (const bad of [
        'https://evil.test/api/1.0/ocdsReleasePackages?cursor=a',
        'http://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages',
        'https://api.ted.europa.eu/api/1.0/ocdsReleasePackages',
        'https://www.find-tender.service.gov.uk/Account/Login',
        `${UK}/../../../admin`,
        { href: UK.replace('www', 'evil') },
    ]) {
        assert.throws(() => assertCursorUrl(bad), UpstreamError, String(bad));
    }
});

test('ukPages follows links.next and stops when it is absent', async () => {
    const { client, calls } = clientWith([
        jsonResponse(ukPage([ukPipeline()], `${UK}?cursor=2`)),
        jsonResponse(ukPage([ukPipeline()])),
    ]);
    let pages = 0;
    for await (const page of ukPages({ client, options: optionsFor() })) pages += page.items.length;
    assert.equal(pages, 2);
    assert.equal(calls[1].url, `${UK}?cursor=2`);
});

test('ukPages refuses an SSRF cursor and a repeated cursor', async () => {
    for (const next of ['https://169.254.169.254/', `${UK}?cursor=loop`]) {
        const { client, calls } = clientWith([
            jsonResponse(ukPage([ukPipeline()], `${UK}?cursor=loop`)),
            jsonResponse(ukPage([ukPipeline()], next)),
        ]);
        await assert.rejects(async () => {
            for await (const page of ukPages({ client, options: optionsFor() })) assert.ok(page);
        }, UpstreamError);
        assert.equal(calls.length, 2);
    }
});
