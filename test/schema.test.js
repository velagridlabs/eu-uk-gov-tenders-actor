// Store-facing contracts: dataset views for MCP clients, output schema wiring, input schema bounds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    DEFAULT_STATE_STORE_NAME, MAX_RELEVANCE_TERMS, MAX_RELEVANCE_TERM_LENGTH, STATE_STORE_NAME_MAX_LENGTH,
    STATE_STORE_NAME_MIN_LENGTH, STATE_STORE_NAME_PATTERN,
} from '../src/input.js';
import { normalizeTed, normalizeUk } from '../src/normalize.js';
import { FETCHED_AT, tedCompetition, tedPin, ukEngagement, ukPipeline } from './fixtures.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));

test('actor.json registers the input, output and dataset schemas', async () => {
    const actor = await readJson('.actor/actor.json');
    assert.equal(actor.name, 'eu-uk-gov-tenders');
    assert.equal(actor.input, './input_schema.json');
    assert.equal(actor.output, './output_schema.json');
    assert.equal(actor.storages.dataset, './dataset_schema.json');
});

test('output schema v1 exposes the dataset views and the OUTPUT summary', async () => {
    const output = await readJson('.actor/output_schema.json');
    assert.equal(output.actorOutputSchemaVersion, 1);
    const templates = Object.values(output.properties).map((p) => p.template);
    for (const view of ['overview', 'early_pipeline', 'high_value_tenders', 'delta_changes']) {
        assert.ok(templates.includes(`{{links.apiDefaultDatasetUrl}}/items?view=${view}`), view);
    }
    assert.ok(templates.includes('{{links.apiDefaultKeyValueStoreUrl}}/records/OUTPUT'));
    assert.ok(templates.includes('{{links.apiDefaultKeyValueStoreUrl}}/records/BUYER_ROLLUPS'));
    const { views } = await readJson('.actor/dataset_schema.json');
    for (const template of templates) {
        const view = /view=(\w+)/.exec(template)?.[1];
        if (view) assert.ok(views[view], `output schema points at missing view ${view}`);
    }
});

const REQUIRED_VIEW_FIELDS = {
    overview: ['buyerName', 'title', 'buyerCountry', 'primaryCpv', 'deadlineAt', 'estimatedValue', 'source', 'noticeUrl'],
    early_pipeline: ['isEarlyPipeline', 'noticeTypeCode', 'buyerName', 'title', 'deadlineAt', 'noticeUrl'],
    high_value_tenders: ['estimatedValue', 'currency', 'valueBasis', 'buyerName', 'deadlineAt', 'primaryCpv', 'noticeUrl'],
    delta_changes: ['changeType', 'changedFields', 'buyerName', 'title', 'deadlineAt', 'estimatedValue', 'currency', 'noticeStage', 'noticeUrl'],
};

test('dataset views overview, early_pipeline, high_value_tenders and delta_changes are well formed', async () => {
    const schema = await readJson('.actor/dataset_schema.json');
    assert.equal(schema.actorSpecification, 1);
    const known = Object.keys(schema.fields.properties);
    assert.deepEqual(Object.keys(schema.views).sort(), Object.keys(REQUIRED_VIEW_FIELDS).sort());
    for (const [name, required] of Object.entries(REQUIRED_VIEW_FIELDS)) {
        const view = schema.views[name];
        assert.ok(view.title && view.description, name);
        const { fields } = view.transformation;
        for (const field of required) assert.ok(fields.includes(field), `${name} lacks ${field}`);
        for (const field of fields) assert.ok(known.includes(field), `${name} uses unknown field ${field}`);
        assert.equal(view.display.component, 'table');
        assert.deepEqual(Object.keys(view.display.properties), fields, `${name} display matches its fields`);
        assert.equal(view.display.properties.noticeUrl.format, 'link');
    }
    assert.match(schema.views.early_pipeline.description, /UK1.*UK2.*UK3.*PIN.*PMC/s);
});

test('every normalized record (EU TED and UK) carries the dataset schema fields', async () => {
    const schema = await readJson('.actor/dataset_schema.json');
    const fields = Object.keys(schema.fields.properties);
    const records = [
        normalizeTed(tedCompetition(), { fetchedAt: FETCHED_AT }),
        normalizeTed(tedPin(), { fetchedAt: FETCHED_AT }),
        normalizeUk(ukPipeline(), { fetchedAt: FETCHED_AT }),
        normalizeUk(ukEngagement(), { fetchedAt: FETCHED_AT }),
    ];
    for (const record of records) assert.deepEqual(Object.keys(record).sort(), [...fields].sort());
});

test('input schema declares bounded buyerKeywords and excludeKeywords matching the validator', async () => {
    const { properties } = await readJson('.actor/input_schema.json');
    for (const name of ['buyerKeywords', 'excludeKeywords']) {
        const field = properties[name];
        assert.equal(field.type, 'array', name);
        assert.equal(field.editor, 'stringList');
        assert.equal(field.maxItems, MAX_RELEVANCE_TERMS);
        assert.equal(field.items.maxLength, MAX_RELEVANCE_TERM_LENGTH);
        assert.equal(field.default, undefined, 'optional, no default');
        assert.match(field.description, /never charged/);
    }
});

test('input schema declares deltaMode, stateStoreName and includeBuyerRollups matching the validator', async () => {
    const { properties } = await readJson('.actor/input_schema.json');
    assert.equal(properties.deltaMode.type, 'boolean');
    assert.equal(properties.deltaMode.default, false, 'opt-in: backward compatible');
    assert.match(properties.deltaMode.description, /never charged/);
    assert.equal(properties.includeBuyerRollups.type, 'boolean');
    assert.equal(properties.includeBuyerRollups.default, true);
    assert.match(properties.includeBuyerRollups.description, /no extra charge/);
    const store = properties.stateStoreName;
    assert.equal(store.type, 'string');
    assert.equal(store.default, DEFAULT_STATE_STORE_NAME);
    assert.equal(store.pattern, STATE_STORE_NAME_PATTERN);
    assert.equal(store.minLength, STATE_STORE_NAME_MIN_LENGTH);
    assert.equal(store.maxLength, STATE_STORE_NAME_MAX_LENGTH);
});

test('dataset schema documents the change-tracking columns', async () => {
    const { fields } = await readJson('.actor/dataset_schema.json');
    assert.deepEqual(fields.properties.changeType.enum, ['new', 'amended', 'snapshot']);
    assert.equal(fields.properties.changedFields.type, 'array');
    assert.deepEqual(fields.properties.tenderStatus.type, ['string', 'null']);
});

test('no apify-default-dataset-item event and only tender-extracted priced in the deploy spec', async () => {
    const spec = await readJson('docs/APIFY_DEPLOY_SPEC.json');
    assert.deepEqual(Object.keys(spec.ppe_event), ['tender-extracted']);
    assert.equal(spec.ppe_event['tender-extracted'].eventPriceUsd, 0.003);
    assert.equal(spec.github_repo, 'velagridlabs/eu-uk-gov-tenders-actor');
});

test('README carries pricing, both sample sources, the MCP snippet and canonical links', async () => {
    const readme = await readFile(path.join(root, 'README.md'), 'utf8');
    for (const text of [
        '$0.003 per tender',
        'https://mcp.apify.com/?actors=velagrid/eu-uk-gov-tenders',
        'https://apify.com/velagrid/eu-uk-gov-tenders',
        'https://github.com/velagridlabs/eu-uk-gov-tenders-actor',
        'https://velagridlabs.com',
        '"source": "eu_ted"',
        '"source": "uk_fts"',
        'buyerKeywords',
        'excludeKeywords',
        'high_value_tenders',
        'delta_changes',
        'deltaMode',
        'stateStoreName',
        'changedFields',
        'deltaSkippedUnchanged',
        'BUYER_ROLLUPS',
        'includeBuyerRollups',
    ]) assert.ok(readme.includes(text), text);
    const sample = /## Output[\s\S]*?```json\n([\s\S]*?)```/.exec(readme)[1];
    assert.equal(JSON.parse(sample).length, 2);
    const mcp = /## Use with AI agents[\s\S]*?```json\n([\s\S]*?)```/.exec(readme)[1];
    assert.equal(JSON.parse(mcp).mcpServers.apify.url, 'https://mcp.apify.com/?actors=velagrid/eu-uk-gov-tenders');
    assert.doesNotMatch(readme, /apify-default-dataset-item/);
});

test('store copy leads with monitoring and delta, and carries no banned wrapper phrasing or foreign links', async () => {
    const readme = await readFile(path.join(root, 'README.md'), 'utf8');
    const spec = await readJson('docs/APIFY_DEPLOY_SPEC.json');
    const actor = await readJson('.actor/actor.json');
    const hero = readme.split('\n').find((line) => line.startsWith('**'));
    assert.match(hero, /Zero-maintenance/);
    assert.match(hero, /new or amended/);
    for (const text of [spec.description, spec.seoDescription, actor.description]) assert.match(text, /delta|new (or|&) amended/i);
    const all = [readme, JSON.stringify(spec), JSON.stringify(actor), await readFile(path.join(root, '.actor/input_schema.json'), 'utf8')].join('\n');
    for (const banned of [/free (and )?(official )?open api/i, /reads live/i, /no browser/i, /no prox/i, /wrapper/i, /Kkordik\//, /deckme\.io/i]) {
        assert.doesNotMatch(all, banned);
    }
});
