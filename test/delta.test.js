import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DELTA_STATE_SCHEMA, DeltaStateError, TRACKED_FIELDS, canonicalValue, createDeltaTracker, fieldHash, fingerprint, layoutId,
} from '../src/delta.js';
import { normalizeTed, normalizeUk } from '../src/normalize.js';
import { FETCHED_AT, NOW, tedCompetition, ukPipeline } from './fixtures.js';

const ted = (patch = {}) => normalizeTed({ ...tedCompetition(), ...patch }, { fetchedAt: FETCHED_AT });
const uk = (patch = {}) => normalizeUk({ ...ukPipeline(), ...patch }, { fetchedAt: FETCHED_AT });
const at = (iso) => () => Date.parse(iso);

test('fingerprints are deterministic and ignore untracked fields', () => {
    const a = ted();
    const b = { ...ted(), description: 'other', fetchedAt: '2030-01-01T00:00:00Z', noticeUrl: null, languages: [] };
    assert.equal(fingerprint(a), fingerprint(b));
    assert.equal(fingerprint(a).length, TRACKED_FIELDS.length * 6);
    assert.match(fingerprint(a), /^[0-9a-f]+$/);
    assert.notEqual(fingerprint(a), fingerprint({ ...a, deadlineAt: '2027-02-01T12:00:00+01:00' }));
});

test('canonical values: same instant, CPV order, whitespace and money rounding are not changes', () => {
    assert.equal(canonicalValue('deadlineAt', '2027-01-21T10:00:00+01:00'), canonicalValue('deadlineAt', '2027-01-21T09:00:00Z'));
    assert.equal(canonicalValue('deadlineAt', '2027-01-21'), '2027-01-21');
    assert.equal(canonicalValue('cpvCodes', ['45231100', '45000000', '45000000']), canonicalValue('cpvCodes', ['45000000', '45231100']));
    assert.equal(canonicalValue('title', ' Hochbehälter  Los 2 '), 'Hochbehälter Los 2');
    assert.equal(canonicalValue('estimatedValue', 557385.001), canonicalValue('estimatedValue', 557385));
    assert.equal(canonicalValue('currency', 'eur'), 'EUR');
    assert.equal(canonicalValue('estimatedValue', null), '');
    // Accented text is compared as-is (NFC), never folded.
    assert.equal(canonicalValue('title', 'Région'), 'Région');
    assert.notEqual(canonicalValue('title', 'Région'), canonicalValue('title', 'Region'));
});

test('classify: new, unchanged, amended with exact changed fields; classify never commits', () => {
    const tracker = createDeltaTracker(null, { now: at('2026-12-08T00:00:00Z') });
    assert.equal(tracker.firstRun, true);
    const record = ted();
    assert.deepEqual(tracker.classify(record), { changeType: 'new', changedFields: [] });
    assert.deepEqual(tracker.classify(record), { changeType: 'new', changedFields: [] }, 'not recorded until committed');
    tracker.commit(record);
    assert.deepEqual(tracker.classify(record), { changeType: 'unchanged', changedFields: [] });
    const amended = { ...record, estimatedValue: 600000, currency: 'GBP', noticeStage: 'award', cpvCodes: ['45000000'] };
    assert.deepEqual(tracker.classify(amended), {
        changeType: 'amended', changedFields: ['noticeStage', 'estimatedValue', 'currency', 'cpvCodes'],
    });
    assert.deepEqual(tracker.classify(record).changeType, 'unchanged', 'classifying an amendment does not commit it');
});

test('keys are canonical source + notice id: the same id in TED and UK are separate notices', () => {
    const tracker = createDeltaTracker(null);
    tracker.commit(ted());
    assert.equal(tracker.classify({ ...ted(), source: 'uk_fts' }).changeType, 'new');
    tracker.commit(uk());
    assert.equal(tracker.size, 2);
});

test('serialize/load round trip is deterministic and keeps per-field comparison', () => {
    const tracker = createDeltaTracker(null, { now: at('2026-12-08T10:00:00Z') });
    tracker.commit(uk());
    tracker.commit(ted());
    const saved = tracker.serialize({ runId: 'R1' });
    assert.equal(saved.schema, DELTA_STATE_SCHEMA);
    assert.equal(saved.version, 1);
    assert.equal(saved.keyCount, 2);
    assert.deepEqual(Object.keys(saved.keys), ['eu_ted:853846-2026', 'uk_fts:116349-2026']);
    assert.match(saved.keys['eu_ted:853846-2026'], /^20261208:[0-9a-f]{4}:[0-9a-f]{66}$/);
    assert.deepEqual(saved.layouts, { [layoutId(TRACKED_FIELDS)]: [...TRACKED_FIELDS] });
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved, 'plain JSON');

    const again = createDeltaTracker(structuredClone(saved), { now: at('2026-12-08T10:00:00Z') });
    assert.equal(again.firstRun, false);
    assert.equal(again.loadedKeys, 2);
    assert.deepEqual(again.serialize({ runId: 'R1' }).keys, saved.keys, 'same input, same bytes');
    assert.deepEqual(again.classify({ ...uk(), deadlineAt: '2027-05-01T12:00:00Z' }), { changeType: 'amended', changedFields: ['deadlineAt'] });
});

test('unchanged notices refresh their last-seen day; oldest-seen notices are pruned first', () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const tracker = createDeltaTracker(null, { now: () => now, maxKeys: 3 });
    const recs = [1, 2, 3, 4].map((n) => ({ ...ted(), noticeId: `${n}-2026` }));
    tracker.commit(recs[0]);
    now += 86_400_000;
    tracker.commit(recs[1]);
    tracker.commit(recs[2]);
    now += 86_400_000;
    assert.equal(tracker.classify(recs[0]).changeType, 'unchanged'); // refreshed to the newest day
    tracker.commit(recs[3]);
    const saved = tracker.serialize();
    assert.equal(tracker.pruned, 1);
    assert.deepEqual(Object.keys(saved.keys), ['eu_ted:1-2026', 'eu_ted:3-2026', 'eu_ted:4-2026']);
});

test('mergeDelivered re-commits dataset rows (JSON round trip) and reports only real changes', () => {
    const tracker = createDeltaTracker(null);
    const rows = [JSON.parse(JSON.stringify(ted())), JSON.parse(JSON.stringify(uk())), { junk: true }];
    assert.equal(tracker.mergeDelivered(rows), 2);
    assert.equal(tracker.mergeDelivered(rows), 0);
    assert.equal(tracker.classify(ted()).changeType, 'unchanged');
    assert.equal(tracker.classify(uk()).changeType, 'unchanged');
});

test('an older field layout is compared field by field: new fields never fake an amendment', () => {
    const oldFields = ['title', 'deadlineAt'];
    const oldLayout = layoutId(oldFields);
    const record = ted();
    const raw = {
        schema: DELTA_STATE_SCHEMA,
        version: 1,
        layouts: { [oldLayout]: oldFields },
        keys: { 'eu_ted:853846-2026': `20261201:${oldLayout}:${fieldHash('title', record.title)}${fieldHash('deadlineAt', record.deadlineAt)}` },
    };
    const tracker = createDeltaTracker(raw, { now: () => NOW.getTime() });
    assert.equal(tracker.classify(record).changeType, 'unchanged');
    assert.deepEqual(tracker.classify({ ...record, deadlineAt: '2027-06-01' }), { changeType: 'amended', changedFields: ['deadlineAt'] });
    // Touched entries are upgraded to the current layout on save.
    assert.ok(tracker.serialize().keys['eu_ted:853846-2026'].includes(`:${layoutId(TRACKED_FIELDS)}:`));
});

test('damaged state: foreign records and unknown versions throw, bad entries are skipped and counted', () => {
    assert.throws(() => createDeltaTracker({ foo: 1 }), DeltaStateError);
    assert.throws(() => createDeltaTracker([]), DeltaStateError);
    assert.throws(() => createDeltaTracker({ schema: DELTA_STATE_SCHEMA, version: 2, keys: {}, layouts: {} }), DeltaStateError);
    assert.throws(() => createDeltaTracker({ schema: DELTA_STATE_SCHEMA, version: 1, keys: [], layouts: {} }), DeltaStateError);
    const good = createDeltaTracker(null);
    good.commit(ted());
    const saved = good.serialize();
    saved.keys['eu_ted:1-2026'] = 'garbage';
    saved.keys['../../etc'] = saved.keys['eu_ted:853846-2026'];
    saved.keys['eu_ted:2-2026'] = 42;
    const loaded = createDeltaTracker(saved);
    assert.equal(loaded.invalidEntries, 3);
    assert.equal(loaded.size, 1);
});
