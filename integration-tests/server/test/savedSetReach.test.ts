import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import path from 'path';

import axios from 'axios';
import dotenv from 'dotenv';

import {
	bulkSeedIndex,
	clause,
	dropIndices,
	type Filter,
	searchClientFromEnv,
	type SearchClient,
	type Served,
	startRouter,
} from '../harness/parity.js';

/**
 * A saved set of 25,000 records read through the GraphQL router over a real engine: how many searches a read runs,
 * what a partly reached reader is given, and what an engine that cannot count a chunk answers.
 */

dotenv.config({ path: path.resolve('../../.env.test') });

const esClient = await searchClientFromEnv();

const DOCUMENT_TYPE = 'record';
const esIndex = 'testing-saved-set-reach';
const setsIndex = 'testing-saved-set-reach-sets';
const CATALOGUE_ID = 'testing-saved-set-reach';
const SET_ID = 'a3a1c0de-0000-4000-8000-0000000000cc';
const RECORD_COUNT = 25_000;
const CATEGORY = clause('in', 'category', ['x']);
const MAPPINGS = {
	mappings: {
		properties: {
			category: { type: 'keyword' },
			name: { type: 'keyword' },
			resource: { type: 'keyword' },
		},
	},
};

/** A fifth of the records are resource A, so a reader granted resource A alone reaches a fifth of the set. */
const recordsOf = () =>
	Array.from({ length: RECORD_COUNT }, (_, index) => ({
		category: 'x',
		name: `r${String(index).padStart(5, '0')}`,
		resource: index % 5 === 0 ? 'A' : 'B',
	}));

// Stored in reverse of the engine's key order, which is also its terms-aggregation order for ties, so a read that
// returned the engine's order instead of the stored one would not match.
const storedIds = recordsOf()
	.map(({ name }) => name)
	.reverse();
const RESOURCE_A_ONLY: Filter = () => clause('in', 'resource', ['A']);
const EVERY_RESOURCE: Filter = () => clause('in', 'resource', ['A', 'B']);

type Recorded = { body: Record<string, unknown>; kind: 'count' | 'fetch' | 'lookup' };

/**
 * A value fetch: an aggregation of the set's values among the records a reader may see, which reads a chunk's
 * values.
 */
const isValueFetch = (request: Record<string, unknown>): boolean =>
	Boolean((request.body as { aggs?: { values?: unknown } } | undefined)?.aggs?.values);

/**
 * Wraps the search client so each search is recorded: a search of the sets index is a lookup, one with `size: 0` a
 * count, and any other a fetch of records. The count with the number `failCountAt` (from 1) is refused, as an engine
 * that cannot count a chunk answers.
 */
const recordingClient = (
	client: SearchClient,
	{ failCountAt }: { failCountAt?: number } = {},
): { client: SearchClient; searches: Recorded[] } => {
	const searches: Recorded[] = [];
	const search = async (request: Record<string, unknown>) => {
		if (request.index === setsIndex) {
			searches.push({ body: request, kind: 'lookup' });
		} else if (request.size === 0 && !isValueFetch(request)) {
			searches.push({ body: request, kind: 'count' });

			if (searches.filter(({ kind }) => kind === 'count').length === failCountAt) {
				throw new Error('the engine refused the count of this chunk');
			}
		} else {
			searches.push({ body: request, kind: 'fetch' });
		}

		return client.search(request as never);
	};

	const proxied = new Proxy(client, {
		get: (target, property) => (property === 'search' ? search : Reflect.get(target, property)),
	});

	return { client: proxied as SearchClient, searches };
};

const as = (served: Served) => ({ base: served.base, headers: {} });

const readSet = async (target: { base: string; headers: Record<string, string> }) => {
	const query = `query ($filters: JSON) { sets { hits(filters: $filters) { edges { node { ids size sqon } } } } }`;
	const { data } = await axios.post(
		`${target.base}/graphql`,
		{ query, variables: { filters: clause('in', 'setId', [SET_ID]) } },
		{ headers: target.headers },
	);

	return data;
};

suite('a saved set of 25,000 records, read by its reach', { concurrency: false }, () => {
	const served: Record<string, Served> = {};

	before(async () => {
		await bulkSeedIndex({ esClient, esIndex, idField: 'name', mappings: MAPPINGS, records: recordsOf() });
		// A router creates the sets index with the mapping saved sets need, so the set is indexed into that one
		const bootstrap = await startRouter({
			catalogueId: CATALOGUE_ID,
			documentType: DOCUMENT_TYPE,
			esClient,
			esIndex,
			setsIndex,
		});
		await bootstrap.close();
		await esClient.index({
			body: {
				catalogue: CATALOGUE_ID,
				ids: storedIds,
				path: 'name',
				setId: SET_ID,
				size: storedIds.length,
				sqon: CATEGORY,
				type: DOCUMENT_TYPE,
			},
			id: SET_ID,
			index: setsIndex,
			refresh: true,
		});
	});

	after(async () => {
		await Promise.all(Object.values(served).map(({ close }) => close()));
		await dropIndices(esClient, esIndex, setsIndex);
	});

	test('reads whole to a reader reaching all of it, with three counts and no fetch', async () => {
		// Given a reader whose access reaches every record of the set
		const recorder = recordingClient(esClient);
		served.whole = await startRouter({
			catalogueId: CATALOGUE_ID,
			documentType: DOCUMENT_TYPE,
			esClient: recorder.client,
			esIndex,
			getServerSideFilter: EVERY_RESOURCE,
			setsIndex,
		});

		// When the reader reads the set, Then it holds every stored id, with three counts and no value fetch
		const { data } = await readSet(as(served.whole));
		const node = data.sets.hits.edges[0].node;

		assert.equal(node.size, RECORD_COUNT);
		assert.deepEqual(node.ids, storedIds);
		assert.equal(recorder.searches.filter(({ kind }) => kind === 'count').length, 3);
		assert.equal(recorder.searches.filter(({ kind }) => kind === 'fetch').length, 0);
	});

	test('reads narrowed, in stored order, to a reader reaching a fifth of it, with three counts and three fetches', async () => {
		// Given a reader reaching a fifth of the set
		const recorder = recordingClient(esClient);
		served.fifth = await startRouter({
			catalogueId: CATALOGUE_ID,
			documentType: DOCUMENT_TYPE,
			esClient: recorder.client,
			esIndex,
			getServerSideFilter: RESOURCE_A_ONLY,
			setsIndex,
		});

		// When the reader reads the set, Then it holds the reached ids in stored order, with the searches it runs
		const { data } = await readSet(as(served.fifth));
		const node = data.sets.hits.edges[0].node;
		const expected = storedIds.filter((name) => Number(name.slice(1)) % 5 === 0);

		assert.equal(node.size, node.ids.length);
		assert.deepEqual(node.ids, expected);
		assert.equal(recorder.searches.filter(({ kind }) => kind === 'count').length, 3);
		assert.equal(recorder.searches.filter(({ kind }) => kind === 'fetch').length, 3);
		assert.equal(node.sqon, null);
	});

	test('answers an error and no ids when the engine cannot count a chunk', async () => {
		// Given an engine that refuses the second chunk's count
		const recorder = recordingClient(esClient, { failCountAt: 2 });
		const failing = await startRouter({
			catalogueId: CATALOGUE_ID,
			documentType: DOCUMENT_TYPE,
			esClient: recorder.client,
			esIndex,
			getServerSideFilter: RESOURCE_A_ONLY,
			setsIndex,
		});

		try {
			// When the reader reads the set, Then the read answers an error and no ids
			const { data, errors } = (await readSet(as(failing))) as { data: unknown; errors?: unknown[] };
			const node = (data as { sets: { hits: { edges: { node: { ids: unknown } }[] } } })?.sets?.hits?.edges?.[0]
				?.node;

			assert.ok(errors && errors.length > 0, 'expected a GraphQL error');
			assert.ok(!node || node.ids === null, JSON.stringify(node));
		} finally {
			await failing.close();
		}
	});

	test('answers a partial read with no error or extension naming what was withheld', async () => {
		// Given a reader reaching a fifth of the set, on a router of its own so this test runs alone
		const partial = await startRouter({
			catalogueId: CATALOGUE_ID,
			documentType: DOCUMENT_TYPE,
			esClient,
			esIndex,
			getServerSideFilter: RESOURCE_A_ONLY,
			setsIndex,
		});

		try {
			// When the reader reads the set, Then the read carries no error or extension naming what was withheld
			const { data, errors, extensions } = (await readSet(as(partial))) as {
				data: unknown;
				errors?: unknown[];
				extensions?: unknown;
			};
			const serialized = JSON.stringify({ errors, extensions });

			assert.equal(errors, undefined);
			assert.equal(extensions, undefined);
			assert.doesNotMatch(serialized, /withh|hidden|omitted|redact/i);
			const node = (data as { sets: { hits: { edges: { node: { size: number } }[] } } }).sets.hits.edges[0]?.node;

			// And the node holds the fifth, so the read was partial
			assert.equal(node?.size, RECORD_COUNT / 5);
		} finally {
			await partial.close();
		}
	});
});
