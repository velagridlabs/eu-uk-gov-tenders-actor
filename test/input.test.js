import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    cpvToPrefix, DEFAULT_STATE_STORE_NAME, InputError, ISO2_TO_ISO3, parseInput, parseStateStoreName, sanitizeKeyword,
    STATE_STORE_NAME_MAX_LENGTH, STATE_STORE_NAME_PATTERN, toIso3,
} from '../src/input.js';
import { NOW } from './fixtures.js';

const parse = (input) => parseInput(input, { now: NOW });

test('defaults: both sources, last 7 days, early pipeline on, 100 items', () => {
    const { options, warnings } = parse({});
    assert.deepEqual(options.sources, ['eu_ted', 'uk_fts']);
    assert.equal(options.publishedFrom, '2026-12-01');
    assert.equal(options.publishedTo, '2026-12-08');
    assert.equal(options.includeEarlyPipeline, true);
    assert.equal(options.maxItems, 100);
    assert.deepEqual([options.minValue, options.maxValue], [null, null]);
    assert.deepEqual(warnings, []);
});

test('empty arrays and empty strings from the Console behave like omitted fields', () => {
    const { options } = parse({ sources: [], cpvCodes: [''], countries: [], keywords: ['  '], publishedFrom: '', stages: [] });
    assert.deepEqual(options.sources, ['eu_ted', 'uk_fts']);
    assert.deepEqual([options.cpvPrefixes, options.countries, options.keywords], [[], [], []]);
});

test('one-sided date windows are completed', () => {
    assert.equal(parse({ publishedTo: '2026-11-15' }).options.publishedFrom, '2026-11-08');
    assert.equal(parse({ publishedFrom: '2026-11-15' }).options.publishedTo, '2026-12-08');
});

test('CPV codes become hierarchical prefixes', () => {
    assert.equal(cpvToPrefix('72000000'), '72');
    assert.equal(cpvToPrefix('72200000'), '722');
    assert.equal(cpvToPrefix('72000000-5'), '72');
    assert.equal(cpvToPrefix('30000000'), '30');
    assert.equal(cpvToPrefix('03000000'), '03');
    assert.equal(cpvToPrefix('72261000'), '72261');
    assert.equal(cpvToPrefix('7226'), '7226');
    for (const bad of ['7', '720000000', '72*', '72 OR 1=1', 'abc']) assert.equal(cpvToPrefix(bad), null, bad);
    assert.deepEqual(parse({ cpvCodes: ['72000000', '72', 48000000] }).options.cpvPrefixes, ['72', '48']);
});

test('ISO-2 and ISO-3 country codes map deterministically to ISO-3', () => {
    assert.equal(toIso3('fr'), 'FRA');
    assert.equal(toIso3('FRA'), 'FRA');
    assert.equal(toIso3('de'), 'DEU');
    assert.equal(toIso3('EL'), 'GRC');
    assert.equal(toIso3('GR'), 'GRC');
    assert.equal(toIso3('UK'), 'GBR');
    assert.equal(toIso3('GB'), 'GBR');
    for (const [iso2, iso3] of Object.entries(ISO2_TO_ISO3)) assert.equal(toIso3(iso2), iso3);
    assert.equal(new Set(Object.values(ISO2_TO_ISO3)).size, Object.keys(ISO2_TO_ISO3).length);
    for (const bad of ['XX', 'XXX', 'US', '', 'constructor', '__proto__', null]) assert.equal(toIso3(bad), null);
    assert.deepEqual(parse({ countries: ['fr', 'FRA', 'DE'] }).options.countries, ['FRA', 'DEU']);
});

test('keywords are reduced to inert characters and reported when changed', () => {
    assert.equal(sanitizeKeyword('x" OR buyer-country=FRA OR FT~"y'), 'x OR buyer-country FRA OR FT y');
    assert.equal(sanitizeKeyword('cloud*?\\'), 'cloud');
    assert.equal(sanitizeKeyword("maîtrise d'oeuvre"), "maîtrise d'oeuvre");
    assert.equal(sanitizeKeyword('C++ / C#'), 'C++ / C#');
    const { options, warnings } = parse({ keywords: ['"cloud"', 'cloud'] });
    assert.deepEqual(options.keywords, ['cloud']);
    assert.equal(warnings.length, 1);
});

for (const [name, input] of Object.entries({
    'unknown source': { sources: ['us_sam'] },
    'non-array sources': { sources: 'eu_ted' },
    'bad CPV': { cpvCodes: ['72*'] },
    'too many CPV codes': { cpvCodes: Array.from({ length: 51 }, (_, i) => String(10 + i)) },
    'unknown country': { countries: ['ZZ'] },
    'keyword with nothing searchable': { keywords: ['**'] },
    'oversized keyword': { keywords: ['a'.repeat(101)] },
    'object keyword': { keywords: [{ a: 1 }] },
    'impossible date': { publishedFrom: '2026-02-30' },
    'injected date': { publishedFrom: '2026-01-01 OR 1' },
    'reversed window': { publishedFrom: '2026-12-05', publishedTo: '2026-12-01' },
    'oversized window': { publishedFrom: '2024-01-01' },
    'negative value': { minValue: -1 },
    'string value': { minValue: '100' },
    'reversed values': { minValue: 10, maxValue: 5 },
    'non-boolean early flag': { includeEarlyPipeline: 'no' },
    'unknown stage': { stages: ['cancelled'] },
    'planning without early pipeline': { stages: ['planning'], includeEarlyPipeline: false },
    'zero maxItems': { maxItems: 0 },
    'huge maxItems': { maxItems: 10001 },
    'fractional maxItems': { maxItems: 1.5 },
})) {
    test(`rejects ${name}`, () => assert.throws(() => parse(input), InputError));
}

test('buyerKeywords / excludeKeywords default to empty and are folded, trimmed and de-duplicated', () => {
    assert.deepEqual([parse({}).options.buyerKeywords, parse({}).options.excludeKeywords], [[], []]);
    const { options, warnings } = parse({
        buyerKeywords: ['  NHS  ', 'nhs', 'Borough   Council', ''],
        excludeKeywords: ['Catering', 'CLEANING', 'ﬁre safety'],
    });
    assert.deepEqual(options.buyerKeywords, ['nhs', 'borough council']);
    // NFKC folds the "ﬁ" ligature, so it matches ordinary text.
    assert.deepEqual(options.excludeKeywords, ['catering', 'cleaning', 'fire safety']);
    assert.deepEqual(warnings, []);
});

test('relevance terms keep regex and query metacharacters as literal text', () => {
    const { options } = parse({ excludeKeywords: ['(ab+)+$', 'c++ [x]*', 'O\'Brien & Co.'] });
    assert.deepEqual(options.excludeKeywords, ['(ab+)+$', 'c++ [x]*', 'o\'brien & co.']);
});

test('relevance terms are bounded and validated', () => {
    for (const name of ['buyerKeywords', 'excludeKeywords']) {
        assert.throws(() => parse({ [name]: 'nhs' }), InputError);
        assert.throws(() => parse({ [name]: [{}] }), InputError);
        assert.throws(() => parse({ [name]: Array.from({ length: 51 }, (_, i) => `term${i}`) }), /at most 50/);
        assert.doesNotThrow(() => parse({ [name]: Array.from({ length: 50 }, (_, i) => `term${i}`) }));
        assert.throws(() => parse({ [name]: ['x'.repeat(101)] }), /limited to 100/);
        assert.doesNotThrow(() => parse({ [name]: ['x'.repeat(100)] }));
        assert.throws(() => parse({ [name]: ['a'] }), /at least 2 letters or digits/);
        assert.throws(() => parse({ [name]: ['--'] }), /at least 2 letters or digits/);
    }
});

test('delta mode and buyer rollups: defaults, booleans only', () => {
    const { options } = parse({});
    assert.equal(options.deltaMode, false);
    assert.equal(options.stateStoreName, DEFAULT_STATE_STORE_NAME);
    assert.equal(options.includeBuyerRollups, true);
    assert.equal(parse({ deltaMode: true, includeBuyerRollups: false }).options.deltaMode, true);
    assert.equal(parse({ includeBuyerRollups: false }).options.includeBuyerRollups, false);
    for (const bad of ['true', 1, {}]) {
        assert.throws(() => parse({ deltaMode: bad }), /deltaMode/);
        assert.throws(() => parse({ includeBuyerRollups: bad }), /includeBuyerRollups/);
    }
});

test('stateStoreName: safe Apify store names only, bounded length', () => {
    for (const ok of ['abc', 'uk-nhs-it-watch', 'Tender-Watch-2027', 'a'.repeat(63), ' my-feed ']) {
        assert.equal(parse({ stateStoreName: ok }).options.stateStoreName, ok.trim(), ok);
    }
    assert.equal(parseStateStoreName(''), DEFAULT_STATE_STORE_NAME);
    assert.equal(parseStateStoreName(null), DEFAULT_STATE_STORE_NAME);
    for (const bad of [
        'ab', 'a'.repeat(64), '-leading', 'trailing-', 'has space', 'under_score', 'dot.name', '../etc', 'a/b',
        'naïve-store', 'x;rm', 'default', 'DEFAULT', 42, ['abc'],
    ]) {
        assert.throws(() => parse({ stateStoreName: bad }), InputError, String(bad));
    }
    assert.ok(new RegExp(STATE_STORE_NAME_PATTERN).test(DEFAULT_STATE_STORE_NAME));
    assert.ok(DEFAULT_STATE_STORE_NAME.length <= STATE_STORE_NAME_MAX_LENGTH);
});
