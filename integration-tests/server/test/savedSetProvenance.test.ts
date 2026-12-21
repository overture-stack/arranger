import assert from 'node:assert/strict';
import { after, suite, test } from 'node:test';
import path from 'path';

import { createUsherMiddleware } from '@overture-stack/usher-bridge--express';
import { CATEGORY_TEST_SEMANTICS, canonicalRecordNarrowing, type Enforcement } from '@overture-stack/usher-types';
import axios from 'axios';
import dotenv from 'dotenv';
import express from 'express';

import arrangerRouter from '../../../modules/graphql-router/src/index.js';
import { type CatalogueIndex, createUsherAccessControl } from '../../../modules/usher-adapter/src/index.js';
import { createFakeBridge, type FakeBridge } from '../../../modules/usher-adapter/src/testing/createFakeBridge.js';
import { createRecordingLogger } from '../../../modules/usher-adapter/src/testing/index.js';
import {
	type Catalogue,
	type CatalogueRecord,
	carriedBy,
	type Grants,
	resourcesOf,
	UNMARKED_CATEGORY,
	visibleRecords,
} from '../harness/categoryChecker.js';
import {
	CATEGORY_ID_FIELD,
	CATEGORY_INDEX_MAPPING,
	CATEGORY_PRINCIPALS,
	CATEGORY_RECORDS,
	CATEGORY_REGISTRATION,
	CATEGORY_SERVED_RESOURCES,
} from '../harness/categoryFixture.js';
import { descriptionFor, USHER_REGISTRATION } from '../harness/categoryNarrowing.js';
import {
	bulkSeedIndex,
	clause,
	dropIndices,
	readersFor,
	searchClientFromEnv,
	serve,
	type Served,
	type Target,
} from '../harness/parity.js';

dotenv.config({ path: path.resolve('../../.env.test') });

const esClient = await searchClientFromEnv();

const DOCUMENT_TYPE = 'record';

const CATALOGUE_ID = 'categories-provenance';

const CATALOGUE: Catalogue = { mapping: CATEGORY_INDEX_MAPPING, registration: CATEGORY_REGISTRATION };

const ES_INDEX = 'testing-saved-set-provenance';

const SETS_INDEX = `${ES_INDEX}-sets`;

const LEGACY_SETS_INDEX = `${ES_INDEX}-legacy-sets`;

/**
 * A sets index as the router created it before `provenance` and `provenanceSemantics` existed: every other field of this
 * version's mapping.
 */
const LEGACY_SETS_MAPPING = {
	properties: {
		attribution: { type: 'keyword' },
		catalogue: { type: 'keyword' },
		createdAt: { type: 'date' },
		ids: { type: 'keyword' },
		path: { type: 'keyword' },
		setId: { type: 'keyword' },
		size: { type: 'long' },
		sqon: { enabled: false, type: 'object' },
		type: { type: 'keyword' },
		userId: { type: 'keyword' },
	},
};

type PrincipalName = keyof typeof CATEGORY_PRINCIPALS;

const isPrincipalName = (name: string): name is PrincipalName => Object.hasOwn(CATEGORY_PRINCIPALS, name);

const PRINCIPAL_NAMES = Object.keys(CATEGORY_PRINCIPALS).filter(isPrincipalName);

/** The principals holding a listed study. The Bridge denies the one holding none rather than narrowing it, so no save reaches it. */
const NARROWED_PRINCIPALS = PRINCIPAL_NAMES.filter(
	(principal) => descriptionFor(CATEGORY_PRINCIPALS[principal]) !== undefined,
);

/** The Bridge's answer for a holder of `grants`: its narrowing, or a deny where it holds no listed study. */
const narrowingOf = (holder: string, grants: Grants): Enforcement => {
	const description = descriptionFor(grants);

	if (description) {
		return { kind: 'narrow', sqon: canonicalRecordNarrowing(description) };
	}

	throw new Error(`${holder} holds no listed study, so the bridge would deny it rather than narrow`);
};

/** The fixture's records holding one study each, the only shape an enforced catalogue's resource field may hold. */
const ONE_STUDY_RECORDS = CATEGORY_RECORDS.filter(
	(record) => resourcesOf({ catalogue: CATALOGUE, record }).length === 1,
);

const idOf = (record: CatalogueRecord): string => String(record[CATEGORY_ID_FIELD]);

/**
 * The entries one record records, under each resource it holds, as the category checker finds its categories: the
 * resource itself, then each category the record carries, global or of that resource, named with the resource before a
 * colon. A record carrying none of them under a resource records the unmatched name under that resource.
 */
const entriesOf = (record: CatalogueRecord): string[] => {
	const carried = carriedBy(CATALOGUE, record);

	return [...carried.resource].flatMap(([resourceId, own]) => {
		const categories = [...carried.global, ...own];

		return [
			resourceId,
			...categories.map((category) => `${resourceId}:${category}`),
			...(categories.length === 0 ? [`${resourceId}:${UNMARKED_CATEGORY}`] : []),
		];
	});
};

/** The provenance a set of `records` records: the distinct entries of its records, sorted by code unit. */
const provenanceOf = (records: readonly CatalogueRecord[]): string[] =>
	[...new Set(records.flatMap(entriesOf))].toSorted();

/** The records the checker shows a holder of `grants`. */
const shownBy = (grants: Grants): CatalogueRecord[] =>
	visibleRecords({
		catalogue: CATALOGUE,
		grants,
		records: ONE_STUDY_RECORDS,
		servedResources: CATEGORY_SERVED_RESOURCES,
	});

/** The provenance a sets index stores for the saved set `setId`, as the engine holds it. */
const storedProvenanceOf = async (index: string, setId: string): Promise<unknown> => {
	const { body } = await esClient.get({ id: setId, index });

	return (body as { _source: { provenance?: unknown } })._source.provenance;
};

/** The semantics a sets index stores beside the provenance of the saved set `setId`, as the engine holds them. */
const storedSemanticsOf = async (index: string, setId: string): Promise<unknown> => {
	const { body } = await esClient.get({ id: setId, index });

	return (body as { _source: { provenanceSemantics?: unknown } })._source.provenanceSemantics;
};

/** The fields a sets index stores for each saved set's provenance, which no read serves. */
const PROVENANCE_FIELDS = ['provenance', 'provenanceSemantics'];

/** Sends a GraphQL request, answering its body whether or not the request failed. */
const graphqlOf = async (target: Target, query: string, variables: Record<string, unknown> = {}): Promise<any> => {
	const { data } = await axios.post(
		`${target.base}/graphql`,
		{ query, variables },
		{ headers: target.headers, validateStatus: () => true },
	);

	return data;
};

const messagesOf = (data: { errors?: { message: string }[] }): string[] =>
	(data.errors ?? []).map(({ message }) => message);

const { saveSet } = readersFor({ documentType: DOCUMENT_TYPE, facets: [], idField: CATEGORY_ID_FIELD });

await dropIndices(esClient, ES_INDEX, SETS_INDEX, LEGACY_SETS_INDEX);
await bulkSeedIndex({
	esClient,
	esIndex: ES_INDEX,
	idField: CATEGORY_ID_FIELD,
	mappings: { mappings: { properties: structuredClone(CATEGORY_INDEX_MAPPING) } },
	records: ONE_STUDY_RECORDS.map((record) => structuredClone(record)),
});

const bridge: FakeBridge = createFakeBridge({
	anonymous: {
		[CATALOGUE_ID]: narrowingOf('the anonymous requester', CATEGORY_PRINCIPALS.unmarkedWithBulkOnStudyB),
	},
	principals: Object.fromEntries(
		NARROWED_PRINCIPALS.map((principal) => [
			principal,
			{
				results: { [CATALOGUE_ID]: narrowingOf(principal, CATEGORY_PRINCIPALS[principal]) },
				subject: `subject-${principal}`,
			},
		]),
	),
});

const accessControl = createUsherAccessControl({
	bridge: bridge.core,
	catalogues: { [CATALOGUE_ID]: USHER_REGISTRATION },
	logger: createRecordingLogger().logger,
});
const { promise: handedOver, resolve } = Promise.withResolvers<CatalogueIndex>();
const router = await arrangerRouter({
	configs: {
		documentType: DOCUMENT_TYPE,
		enableSets: true,
		esIndex: ES_INDEX,
		sets: { index: SETS_INDEX },
	},
	esClient,
	getServerSideFilter: accessControl.filterFor(CATALOGUE_ID),
	onIndexMapping: (mapping, probe) => resolve({ mapping, probe }),
	provenance: () => accessControl.provenanceFor(CATALOGUE_ID),
});

await accessControl.verify({ [CATALOGUE_ID]: await handedOver });
const served: Served = await serve(express().use([createUsherMiddleware(bridge.core), router]));

await esClient.indices.create({ body: { mappings: LEGACY_SETS_MAPPING }, index: LEGACY_SETS_INDEX });
const { body: beforeStart } = await esClient.indices.getMapping({ index: LEGACY_SETS_INDEX });
for (const field of PROVENANCE_FIELDS) {
	assert.equal(
		(Object.values(beforeStart)[0] as { mappings: { properties: Record<string, unknown> } }).mappings.properties[
			field
		],
		undefined,
		`the legacy sets index holds ${field} before the router starts`,
	);
}

const legacyRouter = await arrangerRouter({
	configs: {
		documentType: DOCUMENT_TYPE,
		enableSets: true,
		esIndex: ES_INDEX,
		sets: { index: LEGACY_SETS_INDEX },
	},
	esClient,
	getServerSideFilter: accessControl.filterFor(CATALOGUE_ID),
	provenance: () => accessControl.provenanceFor(CATALOGUE_ID),
});
const legacy: Served = await serve(express().use([createUsherMiddleware(bridge.core), legacyRouter]));

const targetFor = (principal: PrincipalName): Target => ({
	base: served.base,
	headers: { authorization: `Bearer ${principal}` },
});

const legacyTargetFor = (principal: PrincipalName): Target => ({
	base: legacy.base,
	headers: { authorization: `Bearer ${principal}` },
});

suite(
	"a saved set's provenance, through the Usher adapter, against the category checker",
	{ concurrency: false },
	() => {
		after(async () => {
			await Promise.all([served.close(), legacy.close()]);
			await dropIndices(esClient, ES_INDEX, SETS_INDEX, LEGACY_SETS_INDEX);
		});

		for (const principal of NARROWED_PRINCIPALS) {
			test(`the principal ${principal} saves a set whose stored provenance is the one the category checker finds in its records`, async () => {
				// Given the records the checker shows the principal, and the provenance they hold as the checker finds it
				const shown = shownBy(CATEGORY_PRINCIPALS[principal]);
				const expected = provenanceOf(shown);

				// When the principal saves a set over every record it may see
				const saved = await saveSet(targetFor(principal), null);

				// Then the set holds the records the checker shows, and the index stores the checker's provenance for them
				assert.deepEqual(saved.ids.toSorted(), shown.map(idOf).toSorted(), `the saved ids for ${principal}`);
				assert.deepEqual(
					await storedProvenanceOf(SETS_INDEX, saved.setId),
					expected,
					`the stored provenance for ${principal}`,
				);
			});
		}

		test('an anonymous save stores the provenance the category checker finds in the records the anonymous requester may see', async () => {
			// Given the records the checker shows the anonymous requester, whose grants are those of one principal
			const expected = provenanceOf(shownBy(CATEGORY_PRINCIPALS.unmarkedWithBulkOnStudyB));

			// When an anonymous requester saves a set over every record it may see
			const saved = await saveSet({ base: served.base }, null);

			// Then the index stores the checker's provenance for those records
			assert.deepEqual(await storedProvenanceOf(SETS_INDEX, saved.setId), expected);
		});

		test("a saved set stores usher-types' CATEGORY_TEST_SEMANTICS beside its provenance", async () => {
			// When a principal saves a set
			const saved = await saveSet(targetFor('everything'), null);

			// Then the index stores the semantics of the tests the adapter built beside the set's provenance
			assert.ok(Array.isArray(await storedProvenanceOf(SETS_INDEX, saved.setId)), 'the index stores provenance');
			assert.equal(await storedSemanticsOf(SETS_INDEX, saved.setId), CATEGORY_TEST_SEMANTICS);
		});

		for (const field of PROVENANCE_FIELDS) {
			test(`a saved set's answer offers no ${field} field`, async () => {
				// When a saved set's answer asks for the field
				const data = await graphqlOf(
					targetFor('everything'),
					`mutation ($sqon: JSON!) { saveSet(type: ${DOCUMENT_TYPE}, sqon: $sqon, path: "${CATEGORY_ID_FIELD}") { ids ${field} } }`,
					{ sqon: {} },
				);

				// Then the schema refuses the field, and no set is answered
				assert.ok(
					messagesOf(data).some((message) => message.startsWith(`Cannot query field "${field}"`)),
					JSON.stringify(data),
				);
				assert.equal(data.data?.saveSet, undefined);
			});
		}

		test("the sets connection answers a saved set's provenance and provenanceSemantics as null, so no read serves them", async () => {
			// Given a saved set whose index stores provenance and their semantics
			const saved = await saveSet(targetFor('everything'), null);
			assert.ok(Array.isArray(await storedProvenanceOf(SETS_INDEX, saved.setId)), 'the index stores provenance');
			assert.equal(await storedSemanticsOf(SETS_INDEX, saved.setId), CATEGORY_TEST_SEMANTICS);

			// When the sets connection answers that set with both
			const data = await graphqlOf(
				targetFor('everything'),
				'query ($filters: JSON) { sets { hits(filters: $filters) { edges { node { setId provenance provenanceSemantics } } } } }',
				{ filters: clause('in', 'setId', [saved.setId]) },
			);

			// Then the connection answers the set, with each as null
			assert.deepEqual(data.errors, undefined, JSON.stringify(data));
			assert.deepEqual(data.data.sets.hits.edges, [
				{ node: { provenance: null, provenanceSemantics: null, setId: saved.setId } },
			]);
		});

		for (const field of PROVENANCE_FIELDS) {
			test(`a filter on ${field} is refused as a field the sets connection cannot filter by`, async () => {
				// When the sets connection is filtered by the field
				const data = await graphqlOf(
					targetFor('everything'),
					'query ($filters: JSON) { sets { hits(filters: $filters) { edges { node { setId } } } } }',
					{ filters: clause('in', field, ['A']) },
				);

				// Then the request is refused as a bad input, naming the fields the connection can be filtered by
				assert.equal(data.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT', JSON.stringify(data));
				assert.match(data.errors[0].message, /can be filtered only by/);
			});

			test(`a sort on ${field} is refused as a field the sets connection cannot sort by`, async () => {
				// When the sets connection is sorted by the field
				const data = await graphqlOf(
					targetFor('everything'),
					'query ($sort: [Sort]) { sets { hits(sort: $sort) { edges { node { setId } } } } }',
					{ sort: [{ fieldName: field, order: 'asc' }] },
				);

				// Then the request is refused as a bad input, naming the fields the connection can be sorted by
				assert.equal(data.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT', JSON.stringify(data));
				assert.match(data.errors[0].message, /can be sorted only by/);
			});
		}

		for (const field of ['userId', ...PROVENANCE_FIELDS]) {
			test(`a bucket's filter_by_term on ${field} is refused as a field the sets connection cannot filter by`, async () => {
				// Given a saved set, so the sets connection has a bucket to filter
				await saveSet(targetFor('everything'), null);

				// When a sets aggregation's buckets are filtered by the field
				const data = await graphqlOf(
					targetFor('everything'),
					'query ($filter: JSON) { sets { aggregations { path { buckets { key filter_by_term(filter: $filter) } } } } }',
					{ filter: clause('in', field, ['A']) },
				);

				// Then the request is refused as a bad input, naming the fields the connection can be filtered by
				assert.equal(data.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT', JSON.stringify(data));
				assert.match(data.errors[0].message, /can be filtered only by/);
			});
		}

		test('a sets aggregation refuses top hits, so no stored field of a set reaches a caller through them', async () => {
			// Given a saved set, and a request for the top hit of each path bucket naming each withheld field, and one naming no source
			await saveSet(targetFor('everything'), null);
			const requests = [
				...['userId', ...PROVENANCE_FIELDS].map(
					(field) =>
						`query { sets { aggregations { path { buckets { top_hits(_source: ["${field}"], size: 1) } } } } }`,
				),
				'query { sets { aggregations { path { buckets { top_hits(size: 1) } } } } }',
			];

			// When each is answered
			const answers = await Promise.all(requests.map((query) => graphqlOf(targetFor('everything'), query)));

			// Then each is refused as a bad input, naming top_hits, and none carries a bucket
			for (const data of answers) {
				assert.equal(data.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT', JSON.stringify(data));
				assert.match(data.errors[0].message, /top_hits/);
				assert.equal(data.data?.sets?.aggregations ?? null, null, JSON.stringify(data));
			}
		});

		test('a sets index created before provenance is recorded gains provenance and provenanceSemantics when the router starts', async () => {
			// When the sets index's mapping is read after the router that records provenance started on it
			const { body } = await esClient.indices.getMapping({ index: LEGACY_SETS_INDEX });
			const { properties } = (
				Object.values(body)[0] as { mappings: { properties: Record<string, { type?: string }> } }
			).mappings;

			// Then the mapping holds each as a keyword
			assert.equal(properties.provenance?.type, 'keyword');
			assert.equal(properties.provenanceSemantics?.type, 'keyword');
		});

		test('a save on a sets index that gained the fields stores the provenance the category checker finds, beside its semantics', async () => {
			// Given the records the checker shows the principal whose saves the legacy router serves
			const expected = provenanceOf(shownBy(CATEGORY_PRINCIPALS.everything));

			// When the principal saves a set through the router started on that index
			const saved = await saveSet(legacyTargetFor('everything'), null);

			// Then the index stores the checker's provenance for those records, beside usher-types' semantics for its tests
			assert.deepEqual(await storedProvenanceOf(LEGACY_SETS_INDEX, saved.setId), expected);
			assert.equal(await storedSemanticsOf(LEGACY_SETS_INDEX, saved.setId), CATEGORY_TEST_SEMANTICS);
		});

		test('the fake bridge is asked only for the principals its table holds', () => {
			// Then no request named a principal outside the table
			assert.deepEqual(bridge.unexpected, [], 'a principal outside the fake bridge table was asked for');
		});
	},
);
