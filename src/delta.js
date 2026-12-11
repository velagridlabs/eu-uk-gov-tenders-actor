/**
 * Stateful change tracking ("delta mode"): only notices that are new, or whose tracked procurement
 * fields changed since an earlier run, are delivered and billed.
 *
 * State lives in a user-named key-value store (record DELTA_STATE) and maps the canonical key
 * `source:noticeId` to a compact, deterministic fingerprint: one short SHA-256 prefix per tracked
 * field, so a later run can say exactly which fields changed without storing the notice itself.
 *
 * Crash-safety contract (works with T-036's RUN_STATE write-ahead protocol):
 *  - a fingerprint is recorded only for a notice whose row reached the dataset (commit() is called
 *    after the write, never before), so a crash can never mark an undelivered notice as "seen";
 *  - on resume, every row already in this run's dataset is re-committed from the row itself
 *    (mergeDelivered), so a row that landed just before a kill is tracked even though the kill
 *    happened before DELTA_STATE was saved;
 *  - notices already delivered in this run are skipped by the pipeline's `delivered` map before
 *    they are classified, so a resurrect never re-delivers or re-bills them.
 */
import { createHash } from 'node:crypto';

export const DELTA_STATE_KEY = 'DELTA_STATE';
export const DELTA_STATE_SCHEMA = 'velagrid/eu-uk-gov-tenders/delta-state';
export const DELTA_STATE_VERSION = 1;

/** Procurement fields whose change makes a previously delivered notice "amended". */
export const TRACKED_FIELDS = Object.freeze([
    'title',
    'noticeStage',
    'noticeTypeCode',
    'tenderStatus',
    'deadlineAt',
    'estimatedValue',
    'currency',
    'valueBasis',
    'primaryCpv',
    'cpvCodes',
    'buyerName',
]);

/** Most recently seen notices kept; older ones are pruned (keeps DELTA_STATE well under 9 MB). */
export const MAX_TRACKED_KEYS = 50_000;
const FIELD_HASH_LENGTH = 6;
const ENTRY_RE = /^(\d{8}):([0-9a-f]{4}):([0-9a-f]+)$/;

export class DeltaStateError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DeltaStateError';
    }
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Layout id: which fields, in which order, an entry's hashes describe. */
export const layoutId = (fields) => sha256(fields.join(',')).slice(0, 4);
const CURRENT_LAYOUT = layoutId(TRACKED_FIELDS);

const collapse = (text) => String(text).normalize('NFC').replace(/\s+/g, ' ').trim();

/**
 * Canonical text of one field, so cosmetic differences (whitespace, CPV order, the same instant in
 * another UTC offset, 1e5 vs 100000.00) never count as an amendment.
 */
export function canonicalValue(field, value) {
    if (value === null || value === undefined || value === '') return '';
    if (Array.isArray(value)) return [...new Set(value.map(collapse).filter(Boolean))].sort().join('|');
    if (typeof value === 'number') return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '';
    if (field === 'deadlineAt') {
        const text = collapse(value);
        const time = text.includes('T') ? Date.parse(text) : NaN;
        return Number.isFinite(time) ? new Date(time).toISOString() : text;
    }
    if (field === 'currency') return collapse(value).toUpperCase();
    return collapse(value);
}

export const fieldHash = (field, value) => sha256(`${field}\u0000${canonicalValue(field, value)}`).slice(0, FIELD_HASH_LENGTH);

/** Concatenated per-field hashes of a record (or of a dataset row: same fields, same result). */
export const fingerprint = (record) => TRACKED_FIELDS.map((field) => fieldHash(field, record[field])).join('');

export const deltaKey = (record) => `${record.source}:${record.noticeId}`;

const dayStamp = (time) => new Date(time).toISOString().slice(0, 10).replaceAll('-', '');

function parseState(raw, storeName) {
    const empty = { layouts: { [CURRENT_LAYOUT]: [...TRACKED_FIELDS] }, keys: new Map(), invalidEntries: 0, firstRun: true };
    if (raw === null || raw === undefined) return empty;
    const where = `"${DELTA_STATE_KEY}" in key-value store "${storeName}"`;
    if (typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== DELTA_STATE_SCHEMA) {
        throw new DeltaStateError(`${where} is not an EU/UK tenders delta state. Choose another "stateStoreName" or delete the record.`);
    }
    if (raw.version !== DELTA_STATE_VERSION) {
        throw new DeltaStateError(`${where} has unsupported version ${String(raw.version).slice(0, 10)}.`);
    }
    if (!raw.keys || typeof raw.keys !== 'object' || Array.isArray(raw.keys)
        || !raw.layouts || typeof raw.layouts !== 'object' || Array.isArray(raw.layouts)) {
        throw new DeltaStateError(`${where} is damaged (missing keys or layouts).`);
    }
    const layouts = { [CURRENT_LAYOUT]: [...TRACKED_FIELDS] };
    for (const [id, fields] of Object.entries(raw.layouts)) {
        if (/^[0-9a-f]{4}$/.test(id) && Array.isArray(fields) && fields.every((f) => typeof f === 'string')) {
            layouts[id] = fields;
        }
    }
    const keys = new Map();
    let invalidEntries = 0;
    for (const [key, value] of Object.entries(raw.keys)) {
        const match = typeof value === 'string' ? ENTRY_RE.exec(value) : null;
        const fields = match && layouts[match[2]];
        if (!match || !fields || match[3].length !== fields.length * FIELD_HASH_LENGTH || !/^[a-z_]+:\S+$/.test(key)) {
            invalidEntries += 1;
            continue;
        }
        keys.set(key, { day: match[1], layout: match[2], hashes: match[3] });
    }
    return { layouts, keys, invalidEntries, firstRun: false };
}

/**
 * @param raw the stored DELTA_STATE value (or null on the first run)
 * @returns tracker with classify / commit / mergeDelivered / serialize
 */
export function createDeltaTracker(raw, { storeName = 'delta', now = Date.now, maxKeys = MAX_TRACKED_KEYS } = {}) {
    const { layouts, keys, invalidEntries, firstRun } = parseState(raw, storeName);
    const loadedKeys = keys.size;
    let dirty = false;
    let committed = 0;
    let pruned = 0;
    const today = () => dayStamp(now());

    /** Tracked fields whose hash differs from the stored entry (fields unknown to its layout are ignored). */
    function changedFields(entry, record) {
        const fields = layouts[entry.layout];
        const changed = [];
        TRACKED_FIELDS.forEach((field) => {
            const index = fields.indexOf(field);
            if (index < 0) return;
            const stored = entry.hashes.slice(index * FIELD_HASH_LENGTH, (index + 1) * FIELD_HASH_LENGTH);
            if (stored !== fieldHash(field, record[field])) changed.push(field);
        });
        return changed;
    }

    const encode = (record) => ({ day: today(), layout: CURRENT_LAYOUT, hashes: fingerprint(record) });

    return {
        firstRun,
        loadedKeys,
        invalidEntries,
        get size() { return keys.size; },
        get committed() { return committed; },
        get pruned() { return pruned; },
        get dirty() { return dirty; },
        /** A save failed: the next save must be attempted even if nothing else changes. */
        markDirty() { dirty = true; },

        /**
         * "new" (never delivered before), "amended" (tracked fields changed) or "unchanged".
         * Classifying never records the notice as delivered; an unchanged notice only gets its
         * last-seen day refreshed (and its entry upgraded to the current layout).
         */
        classify(record) {
            const entry = keys.get(deltaKey(record));
            if (!entry) return { changeType: 'new', changedFields: [] };
            const changed = changedFields(entry, record);
            if (changed.length) return { changeType: 'amended', changedFields: changed };
            const fresh = encode(record);
            if (entry.day !== fresh.day || entry.layout !== fresh.layout) {
                keys.set(deltaKey(record), fresh);
                dirty = true;
            }
            return { changeType: 'unchanged', changedFields: [] };
        },

        /** Call only once the notice's row is in the dataset. */
        commit(record) {
            keys.set(deltaKey(record), encode(record));
            committed += 1;
            dirty = true;
        },

        /** Re-commit rows that reached this run's dataset (e.g. before a kill), from the rows themselves. */
        mergeDelivered(rows) {
            let merged = 0;
            for (const row of rows) {
                if (typeof row?.source !== 'string' || typeof row?.noticeId !== 'string') continue;
                const key = deltaKey(row);
                const fresh = encode(row);
                const entry = keys.get(key);
                if (!entry || entry.hashes !== fresh.hashes || entry.layout !== fresh.layout || entry.day !== fresh.day) {
                    keys.set(key, fresh);
                    dirty = true;
                    merged += 1;
                }
            }
            return merged;
        },

        /** Deterministic JSON for the store: keys sorted, oldest-seen entries pruned beyond maxKeys. */
        serialize({ runId = null } = {}) {
            if (keys.size > maxKeys) {
                const oldestFirst = [...keys.entries()]
                    .sort(([ka, a], [kb, b]) => (a.day === b.day ? (ka < kb ? -1 : 1) : (a.day < b.day ? -1 : 1)));
                for (const [key] of oldestFirst.slice(0, keys.size - maxKeys)) {
                    keys.delete(key);
                    pruned += 1;
                }
            }
            const used = new Set();
            const out = {};
            for (const key of [...keys.keys()].sort()) {
                const entry = keys.get(key);
                used.add(entry.layout);
                out[key] = `${entry.day}:${entry.layout}:${entry.hashes}`;
            }
            dirty = false;
            return {
                schema: DELTA_STATE_SCHEMA,
                version: DELTA_STATE_VERSION,
                actor: 'velagrid/eu-uk-gov-tenders',
                updatedAt: new Date(now()).toISOString(),
                lastRunId: runId,
                trackedFields: [...TRACKED_FIELDS],
                layouts: Object.fromEntries(Object.entries(layouts).filter(([id]) => used.has(id) || id === CURRENT_LAYOUT)),
                keyCount: keys.size,
                keys: out,
            };
        },
    };
}
