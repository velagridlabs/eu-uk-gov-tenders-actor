import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    cleanText, joinTedDateTime, normalizeTed, normalizeUk, pickLanguage, tedStage, ukNoticeType, ukStage,
} from '../src/normalize.js';
import { FETCHED_AT, tedCompetition, tedPin, ukEngagement, ukLegacyAward, ukPipeline } from './fixtures.js';

const ted = (raw) => normalizeTed(raw, { fetchedAt: FETCHED_AT });
const uk = (raw) => normalizeUk(raw, { fetchedAt: FETCHED_AT });

const SCHEMA = ['source', 'noticeId', 'ocid', 'noticeStage', 'isEarlyPipeline', 'noticeTypeCode', 'title', 'description',
    'buyerName', 'buyerCountry', 'cpvCodes', 'primaryCpv', 'estimatedValue', 'currency', 'valueBasis', 'publishedAt',
    'deadlineAt', 'noticeUrl', 'languages', 'fetchedAt', 'tenderStatus', 'changeType', 'changedFields'];

test('both sources emit the same fields', () => {
    for (const record of [ted(tedCompetition()), ted(tedPin()), uk(ukPipeline()), uk(ukLegacyAward())]) {
        assert.deepEqual(Object.keys(record), SCHEMA);
    }
});

test('TED multilingual objects are flattened: English, then official language, then any', () => {
    assert.deepEqual(pickLanguage({ deu: 'A', eng: 'B' }, ['deu']), ['B']);
    assert.deepEqual(pickLanguage({ fra: ['F'], deu: ['D1', 'D2'] }, ['deu']), ['D1', 'D2']);
    assert.deepEqual(pickLanguage({ slv: 'S' }, ['deu']), ['S']);
    assert.deepEqual(pickLanguage({ eng: [''] , fra: ['F'] }), ['F']);
    assert.deepEqual(pickLanguage(undefined), []);
});

test('TED competition notice', () => {
    assert.deepEqual(ted(tedCompetition()), {
        source: 'eu_ted',
        noticeId: '853846-2026',
        ocid: null,
        noticeStage: 'tender',
        isEarlyPipeline: false,
        noticeTypeCode: 'cn-standard',
        title: 'Anbindung Hochbehälter - Los 02',
        description: 'Tief- und Leitungsbauarbeiten',
        buyerName: 'Verbandsgemeinde Ransbach-Baumbach',
        buyerCountry: 'DEU',
        cpvCodes: ['45000000', '45231100'],
        primaryCpv: '45000000',
        estimatedValue: 557385,
        currency: 'EUR',
        valueBasis: 'estimated',
        publishedAt: '2026-12-08',
        deadlineAt: '2027-01-21T10:00:00+01:00',
        noticeUrl: 'https://ted.europa.eu/en/notice/-/detail/853846-2026',
        languages: ['deu'],
        fetchedAt: FETCHED_AT,
        tenderStatus: null,
        changeType: 'snapshot',
        changedFields: [],
    });
});

test('TED prior information notice is early pipeline and reads part-level fields', () => {
    const record = ted(tedPin());
    assert.equal(record.noticeStage, 'planning');
    assert.equal(record.isEarlyPipeline, true);
    assert.equal(record.title, 'Publiczny transport zbiorowy');
    assert.equal(record.primaryCpv, '60112000');
    assert.equal(record.estimatedValue, null);
    assert.equal(record.deadlineAt, null);
});

test('TED form types map to stages', () => {
    assert.equal(tedStage('consultation'), 'planning');
    assert.equal(tedStage('competition'), 'tender');
    for (const type of ['result', 'dir-awa-pre', 'cont-modif', 'completion']) assert.equal(tedStage(type), 'award');
    assert.equal(tedStage('bri'), 'unknown');
});

test('TED value fallbacks: lot sum, award total, zero and mixed currencies', () => {
    const base = tedCompetition();
    delete base['estimated-value-proc'];
    const lots = ted({ ...base, 'estimated-value-lot': ['1200000', '1440000.5'], 'estimated-value-cur-lot': ['EUR'] });
    assert.deepEqual([lots.estimatedValue, lots.currency, lots.valueBasis], [2640000.5, 'EUR', 'lot_sum']);
    const total = ted(base);
    assert.deepEqual([total.estimatedValue, total.valueBasis], [600000, 'award_total']);
    const zero = ted({ ...base, 'total-value': 0, 'estimated-value-lot': ['0', '0'], 'estimated-value-cur-lot': ['SEK'] });
    assert.deepEqual([zero.estimatedValue, zero.currency, zero.valueBasis], [null, null, null]);
    const mixed = ted({ ...base, 'total-value': undefined, 'estimated-value-lot': ['1', '2'], 'estimated-value-cur-lot': ['EUR', 'SEK'] });
    assert.equal(mixed.estimatedValue, null);
});

test('TED date and time parts are joined without inventing a time', () => {
    assert.equal(joinTedDateTime('2027-01-27Z', '22:59:58Z'), '2027-01-27T22:59:58Z');
    assert.equal(joinTedDateTime('2027-01-27+01:00', '12:00:00+01:00'), '2027-01-27T12:00:00+01:00');
    assert.equal(joinTedDateTime('2027-01-27+01:00', undefined), '2027-01-27');
    assert.equal(joinTedDateTime('soon'), null);
});

test('notices without a usable id are dropped, never delivered', () => {
    assert.equal(ted({ ...tedCompetition(), 'publication-number': '../x' }), null);
    assert.equal(ted(null), null);
    assert.equal(uk({ tag: ['tender'] }), null);
});

test('UK1 pipeline notice is tagged early pipeline', () => {
    const record = uk(ukPipeline());
    assert.equal(record.noticeTypeCode, 'UK1');
    assert.equal(record.noticeStage, 'planning');
    assert.equal(record.isEarlyPipeline, true);
    assert.deepEqual(record.cpvCodes, ['90510000']);
    assert.deepEqual([record.estimatedValue, record.currency, record.valueBasis], [10000000, 'GBP', 'estimated']);
    // futureNoticeDate is not a response deadline.
    assert.equal(record.deadlineAt, null);
    assert.equal(record.noticeUrl, 'https://www.find-tender.service.gov.uk/Notice/116349-2026');
    assert.deepEqual(record.languages, ['eng']);
});

test('UK2 market engagement notice is early pipeline with its engagement deadline', () => {
    const record = uk(ukEngagement());
    assert.equal(record.noticeTypeCode, 'UK2');
    assert.equal(record.isEarlyPipeline, true);
    assert.equal(record.deadlineAt, '2027-01-12T23:59:59+00:00');
    assert.equal(record.buyerName, 'Central Bedfordshire Council');
    assert.equal(record.buyerCountry, 'GBR');
});

test('legacy UK award: tag-based stage, contract value, HTML stripped, country defaulted', () => {
    const record = uk(ukLegacyAward());
    assert.equal(record.noticeStage, 'award');
    assert.equal(record.isEarlyPipeline, false);
    assert.equal(record.noticeTypeCode, 'award,contract');
    assert.deepEqual([record.estimatedValue, record.valueBasis], [212439.73, 'award_total']);
    assert.equal(record.description, 'Desktop mapping GIS software solution.\n\nThree years & support.');
    assert.equal(record.buyerCountry, 'GBR');
    assert.equal(record.primaryCpv, '72000000');
});

test('UK notice type comes from the release\'s own document only', () => {
    const release = ukEngagement();
    release.planning.documents[0].id = '000001-2026';
    assert.equal(ukNoticeType(release), null);
});

test('UK stage from notice type and tags', () => {
    assert.equal(ukStage(['tender'], 'UK4'), 'tender');
    assert.equal(ukStage(['planning'], 'UK3'), 'planning');
    assert.equal(ukStage(['award'], 'UK5'), 'award');
    assert.equal(ukStage(['planning', 'tender'], null), 'tender');
    assert.equal(ukStage(['tenderCancellation'], null), 'tender');
    assert.equal(ukStage(['contractTermination'], null), 'award');
    assert.equal(ukStage(['planningUpdate'], null), 'planning');
    assert.equal(ukStage([], 'UK99'), 'unknown');
});

test('UK lot values are summed and gross-only amounts are used', () => {
    const release = ukPipeline();
    delete release.tender.value;
    release.tender.lots = [{ value: { amountGross: 100, currency: 'GBP' } }, { value: { amount: 50, currency: 'GBP' } }];
    const record = uk(release);
    assert.deepEqual([record.estimatedValue, record.valueBasis], [150, 'lot_sum']);
});

test('cleanText truncates, keeps comparison signs and stays fast on hostile markup', () => {
    assert.equal(cleanText('a'.repeat(20), 10), `${'a'.repeat(9)}…`);
    assert.equal(cleanText('value < 5 and > 2'), 'value < 5 and > 2');
    assert.equal(cleanText('   '), null);
    const started = performance.now();
    cleanText(`${'<a'.repeat(100_000)} ${' '.repeat(100_000)}x`);
    assert.ok(performance.now() - started < 2000);
});

test('UK tender status: OCDS tender.status, else a cancellation tag or UK12 means cancelled', () => {
    assert.equal(uk(ukPipeline()).tenderStatus, null);
    assert.equal(uk({ ...ukPipeline(), tender: { ...ukPipeline().tender, status: 'Active' } }).tenderStatus, 'active');
    assert.equal(uk({ ...ukPipeline(), tender: { ...ukPipeline().tender, status: '<script>' } }).tenderStatus, null);
    assert.equal(uk({ ...ukLegacyAward(), tag: ['tenderCancellation'] }).tenderStatus, 'cancelled');
    const uk12 = { ...ukPipeline(), planning: undefined, tender: { ...ukPipeline().tender, documents: [{ id: '116349-2026', noticeType: 'UK12' }] } };
    assert.equal(uk(uk12).tenderStatus, 'cancelled');
});

test('every normalized record starts as a snapshot with no changed fields', () => {
    for (const record of [ted(tedCompetition()), uk(ukEngagement())]) {
        assert.equal(record.changeType, 'snapshot');
        assert.deepEqual(record.changedFields, []);
    }
});
