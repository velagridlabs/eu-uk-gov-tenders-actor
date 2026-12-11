import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CPV_DIVISIONS, UNSPECIFIED_CURRENCY, buildBuyerRollups, createRollupCollector, deadlineTime, displayBuyerName,
    normalizeBuyerName,
} from '../src/rollups.js';
import { normalizeTed, normalizeUk } from '../src/normalize.js';
import { FETCHED_AT, tedCompetition, tedPin, ukEngagement, ukLegacyAward, ukPipeline } from './fixtures.js';

const NOW = Date.parse('2027-01-10T12:00:00Z');
let seq = 0;
const rec = (patch) => ({
    source: 'eu_ted',
    noticeId: `${(seq += 1)}-2026`,
    buyerName: 'Gmina Dobrzany',
    buyerCountry: 'POL',
    estimatedValue: null,
    currency: null,
    primaryCpv: null,
    cpvCodes: [],
    deadlineAt: null,
    isEarlyPipeline: false,
    noticeStage: 'tender',
    publishedAt: '2026-12-08',
    changeType: 'snapshot',
    ...patch,
});
const buyer = (rollups, key) => rollups.buyers.find((b) => b.buyerKey === key);

test('buyer names: case, spacing, punctuation and compatibility forms fold; accents and scripts survive', () => {
    const same = (a, b) => assert.equal(normalizeBuyerName(a), normalizeBuyerName(b), `${a} vs ${b}`);
    same('Walsall Council', '  WALSALL  council ');
    same('Ville de Paris – Direction des Achats', 'VILLE DE PARIS-DIRECTION DES ACHATS');
    same('Ville de Paris – Direction des Achats', 'Ville de Paris - Direction des Achats.');
    same('The Mayor’s Office for Policing and Crime', "THE MAYOR'S OFFICE FOR POLICING AND CRIME");
    same('Ｓｔａｄｔ Ｗｉｅｎ', 'Stadt Wien'); // full-width
    same('Empresa Municipal S.A.', 'EMPRESA MUNICIPAL SA');
    same('Gmina​ Dobrzany', 'gmina dobrzany'); // zero-width space
    same('„Zakład Gospodarki Komunalnej”', 'Zakład Gospodarki Komunalnej');
    same('NHS Leeds, West Yorkshire', 'NHS Leeds West Yorkshire');
    // Decomposed vs precomposed accents are the same buyer...
    same('Région Île-de-France', 'RÉGION ÎLE-DE-FRANCE');
    // ...but accents are never stripped and non-Latin scripts are kept.
    assert.equal(normalizeBuyerName('Région Île-de-France'), 'région île-de-france');
    assert.notEqual(normalizeBuyerName('Région Bretagne'), normalizeBuyerName('Region Bretagne'));
    assert.equal(normalizeBuyerName('Urząd Miasta Łódź'), 'urząd miasta łódź');
    assert.equal(normalizeBuyerName('Città di Torino'), 'città di torino');
    assert.equal(normalizeBuyerName('ΔΉΜΟΣ ΑΘΗΝΑΊΩΝ'), 'δήμος αθηναίων');
    assert.equal(normalizeBuyerName('Ayuntamiento de A Coruña'), 'ayuntamiento de a coruña');
    assert.equal(normalizeBuyerName('Straßenbauamt Köln'), 'straßenbauamt köln');
    assert.equal(normalizeBuyerName('   '), null);
    assert.equal(normalizeBuyerName(null), null);
    assert.equal(displayBuyerName('  Walsall  Council '), 'Walsall Council');
});

test('multi-currency isolation: EUR, GBP and PLN totals are never mixed', () => {
    const rollups = buildBuyerRollups([
        rec({ buyerName: 'Joint Agency', estimatedValue: 1_000_000, currency: 'EUR' }),
        rec({ buyerName: 'JOINT AGENCY', estimatedValue: 250_000.5, currency: 'EUR' }),
        rec({ buyerName: 'Joint Agency', estimatedValue: 400_000, currency: 'GBP', source: 'uk_fts' }),
        rec({ buyerName: 'Joint Agency', estimatedValue: 99, currency: 'pln' }),
        rec({ buyerName: 'Joint Agency', estimatedValue: 5, currency: null }),
        rec({ buyerName: 'Joint Agency', estimatedValue: null, currency: null }),
    ], { now: NOW });
    const agency = buyer(rollups, 'joint agency');
    assert.equal(agency.noticeCount, 6);
    assert.deepEqual(agency.estimatedValueByCurrency, {
        EUR: { total: 1_250_000.5, disclosedNoticeCount: 2, maxNoticeValue: 1_000_000 },
        GBP: { total: 400_000, disclosedNoticeCount: 1, maxNoticeValue: 400_000 },
        PLN: { total: 99, disclosedNoticeCount: 1, maxNoticeValue: 99 },
        [UNSPECIFIED_CURRENCY]: { total: 5, disclosedNoticeCount: 1, maxNoticeValue: 5 },
    });
    assert.equal(agency.undisclosedValueNoticeCount, 1);
    assert.deepEqual(agency.sources, ['eu_ted', 'uk_fts']);
    // No single mixed figure anywhere in the record.
    const json = JSON.stringify(rollups);
    assert.ok(!json.includes('1650099'), 'EUR + GBP + PLN never summed');
    assert.deepEqual(Object.keys(rollups.totals.estimatedValueByCurrency), ['EUR', 'GBP', 'PLN', UNSPECIFIED_CURRENCY]);
});

test('CPV codes and sectors are counted per notice, sorted by count then code', () => {
    const rollups = buildBuyerRollups([
        rec({ primaryCpv: '72000000', cpvCodes: ['72000000', '48000000'] }),
        rec({ primaryCpv: '72222300', cpvCodes: ['72222300'] }),
        rec({ primaryCpv: '48000000', cpvCodes: ['48000000'] }),
        rec({ primaryCpv: null, cpvCodes: ['45000000'] }),
        rec({ primaryCpv: null, cpvCodes: [] }),
    ], { now: NOW });
    const gmina = buyer(rollups, 'gmina dobrzany');
    assert.deepEqual(gmina.primaryCpvCodes, [
        { code: '48000000', count: 1 }, { code: '72000000', count: 1 }, { code: '72222300', count: 1 },
    ]);
    assert.deepEqual(gmina.sectors, [
        { division: '72', label: CPV_DIVISIONS['72'], count: 2 },
        { division: '45', label: 'Construction work', count: 1 },
        { division: '48', label: 'Software package and information systems', count: 1 },
    ]);
    assert.deepEqual(rollups.totals.sectors.map((s) => s.division), ['72', '45', '48']);
});

test('deadline urgency: earliest upcoming deadline, 14-day window, past deadlines ignored, date-only to end of day', () => {
    assert.equal(deadlineTime('2027-01-10'), Date.parse('2027-01-10T23:59:59Z'));
    assert.equal(deadlineTime('not a date'), null);
    const rollups = buildBuyerRollups([
        rec({ deadlineAt: '2027-01-05T12:00:00Z' }), // past
        rec({ deadlineAt: '2027-01-10' }), // today, end of day -> upcoming and urgent
        rec({ deadlineAt: '2027-01-24T12:00:00+00:00' }), // exactly 14 days -> urgent
        rec({ deadlineAt: '2027-01-24T12:00:01Z' }), // just outside
        rec({ deadlineAt: '2027-03-01T10:00:00+01:00', isEarlyPipeline: true, noticeStage: 'planning' }),
        rec({ deadlineAt: null, isEarlyPipeline: true, noticeStage: 'planning' }),
    ], { now: NOW });
    const gmina = buyer(rollups, 'gmina dobrzany');
    assert.equal(gmina.earliestDeadline, '2027-01-10');
    assert.equal(gmina.upcomingDeadlineCount, 4);
    assert.equal(gmina.urgentDeadlinesWithin14dCount, 2);
    assert.equal(gmina.earlyPipelineCount, 2);
    assert.deepEqual(gmina.stages, { planning: 2, tender: 4 });
    assert.equal(rollups.totals.urgentDeadlinesWithin14dCount, 2);
    assert.equal(rollups.urgentWindowDays, 14);
});

test('rollup over real-shaped EU TED and UK records: sources, countries, variants, ordering, dedupe', () => {
    const fetchedAt = FETCHED_AT;
    const records = [
        normalizeTed(tedCompetition(), { fetchedAt }),
        normalizeTed(tedPin(), { fetchedAt }),
        normalizeTed({ ...tedPin(), 'publication-number': '9-2026', 'buyer-name': { pol: ['GMINA  DOBRZANY'] } }, { fetchedAt }),
        normalizeUk(ukPipeline(), { fetchedAt }),
        normalizeUk({ ...ukPipeline(), id: '999-2026', buyer: { id: 'x', name: 'walsall council' } }, { fetchedAt }),
        normalizeUk(ukEngagement(), { fetchedAt }),
        normalizeUk(ukLegacyAward(), { fetchedAt }),
        normalizeUk(ukPipeline(), { fetchedAt }), // duplicate key, counted once
        { ...normalizeUk(ukEngagement(), { fetchedAt }), noticeId: 'nobuyer', buyerName: null },
    ];
    const rollups = buildBuyerRollups(records, { now: Date.parse('2026-12-20T00:00:00Z') });
    assert.equal(rollups.noticeCount, 8);
    assert.equal(rollups.unattributedNoticeCount, 1);
    assert.equal(rollups.buyerCount, 5);
    assert.deepEqual(rollups.buyers.map((b) => [b.buyerKey, b.noticeCount]), [
        ['gmina dobrzany', 2],
        ['walsall council', 2],
        ['central bedfordshire council', 1],
        ["the mayor's office for policing and crime", 1],
        ['verbandsgemeinde ransbach-baumbach', 1],
    ]);
    const walsall = buyer(rollups, 'walsall council');
    assert.equal(walsall.buyerName, 'Walsall Council');
    assert.deepEqual(walsall.nameVariants, ['Walsall Council', 'walsall council']);
    assert.deepEqual(walsall.estimatedValueByCurrency.GBP, { total: 20_000_000, disclosedNoticeCount: 2, maxNoticeValue: 10_000_000 });
    assert.deepEqual(walsall.sources, ['uk_fts']);
    assert.deepEqual(walsall.countries, ['GBR']);
    assert.equal(walsall.earlyPipelineCount, 2);
    assert.deepEqual(buyer(rollups, 'gmina dobrzany').countries, ['POL']);
    assert.deepEqual(rollups.totals.sources, { eu_ted: 3, uk_fts: 5 });
    assert.deepEqual(rollups.totals.countries, { DEU: 1, GBR: 5, POL: 2 });
    assert.equal(buyer(rollups, 'verbandsgemeinde ransbach-baumbach').earliestDeadline, '2027-01-21T10:00:00+01:00');
});

test('collector dedupes by key, keeps only rollup fields and truncates very long buyer lists', () => {
    const collector = createRollupCollector();
    const a = rec({ description: 'x'.repeat(10_000) });
    collector.add(a);
    collector.add(a);
    collector.addAll([rec({ buyerName: 'Other' })]);
    assert.equal(collector.size, 2);
    const built = collector.build({ now: NOW, deltaMode: true });
    assert.equal(built.deltaMode, true);
    assert.match(built.scope, /delta mode/);
    assert.ok(!JSON.stringify(built).includes('xxxx'));

    const many = buildBuyerRollups(Array.from({ length: 30 }, (_, i) => rec({ buyerName: `Buyer ${i}` })), { now: NOW, maxBuyers: 10 });
    assert.equal(many.buyerCount, 30);
    assert.equal(many.buyers.length, 10);
    assert.equal(many.truncated, true);
});
