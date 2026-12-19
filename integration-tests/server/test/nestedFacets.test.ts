import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, suite, test } from 'node:test';
import path from 'path';

import axios from 'axios';
import dotenv from 'dotenv';
import express from 'express';

import arrangerRouter, { buildSearchClient } from '../../../modules/graphql-router/src/index.js';

dotenv.config({ path: path.resolve('../../.env.test') });

const esHost = process.env.ES_HOST || 'http://127.0.0.1:9200';
const esPass = process.env.ES_PASS;
const esUser = process.env.ES_USER;

const esClient = await buildSearchClient({
	client: process.env.SEARCH_ENGINE || 'elasticsearch',
	node: esHost,
	...(esPass && esUser && { password: esPass, username: esUser }),
});

type Sqon = Record<string, unknown>;

const DOCUMENT_TYPE = 'record';
const FIELDS = {
	donors: {
		properties: {
			donor_id: { type: 'keyword' },
			sex: { type: 'keyword' },
			specimens: { properties: { tissue: { type: 'keyword' } }, type: 'nested' },
		},
		type: 'nested',
	},
	donorsX: { properties: { y: { type: 'keyword' } } },
	name: { type: 'keyword' },
};

const donor = (donor_id: string, sex: string, ...tissues: string[]) => ({
	donor_id,
	sex,
	specimens: tissues.map((tissue) => ({ tissue })),
});

/**
 * f5 holds a donor whose specimens are all Solid beside one with a Blood specimen, so the two levels give different
 * answers. f1 alone holds `donorsX`, a path sharing its first characters with `donors` but outside it.
 */
const RECORDS = [
	{ donors: [donor('D1', 'female', 'Solid')], donorsX: { y: 'a' }, name: 'f1' },
	{ donors: [donor('D2', 'male', 'Blood')], name: 'f2' },
	{ donors: [donor('D1', 'female', 'Blood', 'Solid'), donor('D3', 'male', 'Blood')], name: 'f3' },
	{ donors: [donor('D4', 'female', 'Solid')], name: 'f4' },
	{ donors: [donor('D5', 'male', 'Solid'), donor('D6', 'female', 'Blood')], name: 'f5' },
];

/** One index stores the records at the top level, the other under a prefix the router is told to strip. */
const LAYOUTS = [
	{
		description: 'an index with no nesting prefix',
		document: (record: object) => record,
		esIndex: 'testing-nested-facets',
		mappings: { mappings: { properties: FIELDS } },
		nestingPrefix: undefined,
	},
	{
		description: 'an index whose documents sit under a nesting prefix',
		document: (record: object) => ({ data: record }),
		esIndex: 'testing-nested-facets-prefixed',
		mappings: { mappings: { properties: { data: { properties: FIELDS } } } },
		nestingPrefix: 'data',
	},
];

const condition = (op: string, fieldName: string, value: string[]): Sqon => ({ content: { fieldName, value }, op });
const group = (op: string, content: Sqon[]): Sqon => ({ content, op });
const clause = (op: string, fieldName: string, value: string[]): Sqon =>
	group('and', [condition(op, fieldName, value)]);

const FACETS = ['donors__donor_id', 'donors__specimens__tissue'];

/** The records a filter matches, and each facet's buckets as `key:count`, failing on any GraphQL error. */
const answerTo = async (url: string, filters: Sqon, filterThemselves: boolean) => {
	const selection = FACETS.map((facet) => `${facet} { buckets { key doc_count } }`).join(' ');
	const { data } = await axios.post(url, {
		query: `query ($filters: JSON, $themselves: Boolean) { ${DOCUMENT_TYPE} { hits(first: 100, filters: $filters) { edges { node { name } } } aggregations(filters: $filters, aggregations_filter_themselves: $themselves) { ${selection} } } }`,
		variables: { filters, themselves: filterThemselves },
	});

	assert.equal(data.errors, undefined, JSON.stringify(data.errors));

	const { aggregations, hits } = data.data[DOCUMENT_TYPE];
	const bucketsOf = (facet: string) =>
		aggregations[facet].buckets
			.map(({ doc_count, key }: { doc_count: number; key: string }) => `${key}:${doc_count}`)
			.sort();

	return {
		donors: bucketsOf('donors__donor_id'),
		hits: hits.edges.map(({ node }: { node: { name: string } }) => node.name).sort(),
		tissues: bucketsOf('donors__specimens__tissue'),
	};
};

/** The answers a case checks, by name; a case leaves out a facet its filter says nothing about. */
type Expected = Partial<Awaited<ReturnType<typeof answerTo>>>;

/**
 * Each case: a filter, and what hits and the facets answer to it, read off the records. A facet on a nested level
 * counts, per key, the records holding an item at that level that the filter selects there: an item meeting any of
 * several unpivoted conditions on its level, and every item of a matching record where no condition applies at its
 * level. A facet not filtering itself first drops the root conjuncts naming only its own field.
 */
const CASES: [string, Sqon, (filterThemselves: boolean) => Expected][] = [
	[
		'an in on the specimens counts the donors holding a matching specimen',
		clause('in', 'donors.specimens.tissue', ['Solid']),
		() => ({ donors: ['D1:2', 'D4:1', 'D5:1'], hits: ['f1', 'f3', 'f4', 'f5'] }),
	],
	[
		'a not-in on the specimens counts the donors holding a specimen outside the list',
		clause('not-in', 'donors.specimens.tissue', ['Solid']),
		() => ({ donors: ['D1:1', 'D2:1', 'D3:1', 'D6:1'], hits: ['f2', 'f3', 'f5'] }),
	],
	[
		'a clause on the donors themselves counts the donors meeting it',
		clause('in', 'donors.sex', ['female']),
		() => ({ donors: ['D1:2', 'D4:1', 'D6:1'], hits: ['f1', 'f3', 'f4', 'f5'] }),
	],
	[
		'a clause outside the donors counts every donor of the matching records',
		clause('in', 'name', ['f3']),
		() => ({ donors: ['D1:1', 'D3:1'], hits: ['f3'] }),
	],
	[
		'a facet on the specimens counts the matching specimens, or every specimen when the facet ignores its own field',
		clause('in', 'donors.specimens.tissue', ['Solid']),
		(filterThemselves) => ({
			hits: ['f1', 'f3', 'f4', 'f5'],
			tissues: filterThemselves ? ['Solid:4'] : ['Blood:3', 'Solid:4'],
		}),
	],
	[
		'a not around a clause on the donors counts the donors outside it, and their specimens',
		group('and', [group('not', [condition('in', 'donors.sex', ['female'])])]),
		() => ({ donors: ['D2:1'], hits: ['f2'], tissues: ['Blood:1'] }),
	],
	[
		'a not around a clause on the specimens counts the donors with no such specimen, and the specimens outside it',
		group('and', [group('not', [condition('in', 'donors.specimens.tissue', ['Solid'])])]),
		(filterThemselves) => ({
			donors: ['D2:1'],
			hits: ['f2'],
			tissues: filterThemselves ? ['Blood:1'] : ['Blood:3', 'Solid:4'],
		}),
	],
	[
		'an or of two clauses on the donors counts a donor meeting either one',
		group('or', [condition('in', 'donors.donor_id', ['D1']), condition('in', 'donors.sex', ['female'])]),
		() => ({ donors: ['D1:2', 'D4:1', 'D6:1'], hits: ['f1', 'f3', 'f4', 'f5'] }),
	],
	[
		'an or met through a clause outside the donors counts every donor of the records it matches',
		group('and', [group('or', [condition('in', 'donors.sex', ['female']), condition('in', 'name', ['f2'])])]),
		() => ({ donors: ['D1:2', 'D2:1', 'D3:1', 'D4:1', 'D5:1', 'D6:1'], hits: ['f1', 'f2', 'f3', 'f4', 'f5'] }),
	],
	[
		'two clauses on the donors met by different donors count each donor meeting one of them',
		group('and', [condition('in', 'donors.donor_id', ['D5']), condition('in', 'donors.sex', ['female'])]),
		(filterThemselves) => ({
			donors: filterThemselves ? ['D5:1', 'D6:1'] : ['D1:2', 'D4:1', 'D6:1'],
			hits: ['f5'],
		}),
	],
	[
		'two clauses on the donors met by one donor count that donor',
		group('and', [condition('in', 'donors.donor_id', ['D1']), condition('in', 'donors.sex', ['female'])]),
		(filterThemselves) => ({
			donors: filterThemselves ? ['D1:2'] : ['D1:2', 'D4:1', 'D6:1'],
			hits: ['f1', 'f3'],
		}),
	],
	[
		'two clauses on the specimens count each specimen and each donor meeting one of them',
		group('and', [
			condition('in', 'donors.specimens.tissue', ['Solid']),
			condition('in', 'donors.specimens.tissue', ['Blood']),
		]),
		(filterThemselves) => ({
			donors: ['D1:1', 'D3:1', 'D5:1', 'D6:1'],
			hits: ['f3', 'f5'],
			tissues: filterThemselves ? ['Blood:2', 'Solid:2'] : ['Blood:3', 'Solid:4'],
		}),
	],
	[
		'a clause on a path sharing the first characters of the donors counts every donor of the matching records',
		clause('in', 'donorsX.y', ['a']),
		() => ({ donors: ['D1:1'], hits: ['f1'] }),
	],
];

/** The lone member of an `and` holding exactly one, or `undefined` for any other filter. */
const loneMemberOf = (filter: Sqon): Sqon | undefined =>
	filter.op === 'and' && Array.isArray(filter.content) && filter.content.length === 1 ? filter.content[0] : undefined;

/** Every case, and every case whose filter is one node in an `and` again with that node as the whole filter. */
const CASES_WITH_BARE_ROOTS = CASES.flatMap(([description, filters, expectedFor]) => {
	const loneMember = loneMemberOf(filters);

	return [
		[description, filters, expectedFor] as const,
		...(loneMember ? [[`${description}, sent as a bare root`, loneMember, expectedFor] as const] : []),
	];
});

for (const layout of LAYOUTS) {
	suite(
		`a facet on a nested field applies each clause at its own level, on ${layout.description}`,
		{ concurrency: false },
		() => {
			let server: Server;
			let url: string;

			before(async () => {
				await esClient.indices.delete({ index: layout.esIndex }).catch(() => undefined);
				await esClient.indices.create({ body: layout.mappings, index: layout.esIndex });
				await Promise.all(
					RECORDS.map((record) =>
						esClient.index({
							body: layout.document(record),
							id: record.name,
							index: layout.esIndex,
							refresh: 'wait_for',
						}),
					),
				);

				const router = await arrangerRouter({
					configs: {
						documentType: DOCUMENT_TYPE,
						esIndex: layout.esIndex,
						...(layout.nestingPrefix && { nestingPrefix: layout.nestingPrefix, rootFields: [] }),
					},
					esClient,
				});
				server = express().use(router).listen(0, '127.0.0.1');
				await new Promise((resolve) => server.once('listening', resolve));
				url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
			});

			after(async () => {
				server?.close();
				await esClient.indices.delete({ index: layout.esIndex }).catch(() => undefined);
			});

			for (const [description, filters, expectedFor] of CASES_WITH_BARE_ROOTS) {
				for (const filterThemselves of [false, true]) {
					test(`${description}, filtering themselves ${filterThemselves}`, async () => {
						// Given records whose donors and specimens fall on both sides of the filter
						// When hits and the facets answer it
						const answer = await answerTo(url, filters, filterThemselves);

						// Then each facet counts what the filter selects at the facet's own level
						const expected = expectedFor(filterThemselves);
						const checked = Object.keys(expected) as (keyof typeof answer)[];
						assert.deepEqual(Object.fromEntries(checked.map((name) => [name, answer[name]])), expected);
					});
				}
			}
		},
	);
}

/** A filter on the donors' own level, written into the query document, for a bucket's filter_by_term. */
const INLINE_FEMALE_FILTER =
	'{ op: "and", content: [{ op: "in", content: { fieldName: "donors.sex", value: ["female"] } }] }';

/** The same filter, written into the query document rather than sent as a variable. */
const INLINE_SOLID_FILTER =
	'{ op: "and", content: [{ op: "in", content: { fieldName: "donors.specimens.tissue", value: ["Solid"] } }] }';

for (const layout of LAYOUTS) {
	suite(
		`with client filters disabled, a filter written into the query narrows no facet, on ${layout.description}`,
		{ concurrency: false },
		() => {
			const esIndex = `${layout.esIndex}-filters-disabled`;
			let server: Server;
			let url: string;

			before(async () => {
				await esClient.indices.delete({ index: esIndex }).catch(() => undefined);
				await esClient.indices.create({ body: layout.mappings, index: esIndex });
				await Promise.all(
					RECORDS.map((record) =>
						esClient.index({
							body: layout.document(record),
							id: record.name,
							index: esIndex,
							refresh: 'wait_for',
						}),
					),
				);

				const router = await arrangerRouter({
					configs: {
						disableFilters: true,
						documentType: DOCUMENT_TYPE,
						esIndex,
						...(layout.nestingPrefix && { nestingPrefix: layout.nestingPrefix, rootFields: [] }),
					},
					esClient,
				});
				server = express().use(router).listen(0, '127.0.0.1');
				await new Promise((resolve) => server.once('listening', resolve));
				url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
			});

			after(async () => {
				server?.close();
				await esClient.indices.delete({ index: esIndex }).catch(() => undefined);
			});

			test("no bucket counts within a client filter: each bucket's filter_by_term answers null", async () => {
				// Given a client asking each donor bucket for its count within a filter it wrote into the query
				const { data } = await axios.post(url, {
					query: `{ ${DOCUMENT_TYPE} { aggregations { donors__donor_id { buckets { key filter_by_term(filter: ${INLINE_FEMALE_FILTER}) } } } } }`,
				});

				// Then every bucket is answered, and none with a count within that filter
				assert.equal(data.errors, undefined, JSON.stringify(data.errors));
				const buckets = data.data[DOCUMENT_TYPE].aggregations.donors__donor_id.buckets;
				assert.equal(buckets.length, 6, JSON.stringify(buckets));
				assert.deepEqual(
					buckets.map(({ filter_by_term }: { filter_by_term: unknown }) => filter_by_term),
					buckets.map(() => null),
				);
			});

			for (const filterThemselves of [false, true]) {
				test(`hits and both facets count every record, filtering themselves ${filterThemselves}`, async () => {
					// Given a catalogue whose client filters are disabled, and a client writing a filter into the query text
					const selection = FACETS.map((facet) => `${facet} { buckets { key doc_count } }`).join(' ');
					const { data } = await axios.post(url, {
						query: `{ ${DOCUMENT_TYPE} { hits(first: 100, filters: ${INLINE_SOLID_FILTER}) { edges { node { name } } } aggregations(filters: ${INLINE_SOLID_FILTER}, aggregations_filter_themselves: ${filterThemselves}) { ${selection} } } }`,
					});

					// When hits and the facets answer it, Then each answers as though no filter were sent
					assert.equal(data.errors, undefined, JSON.stringify(data.errors));
					const { aggregations, hits } = data.data[DOCUMENT_TYPE];
					const bucketsOf = (facet: string) =>
						aggregations[facet].buckets
							.map(({ doc_count, key }: { doc_count: number; key: string }) => `${key}:${doc_count}`)
							.sort();
					assert.deepEqual(
						{
							donors: bucketsOf('donors__donor_id'),
							hits: hits.edges.map(({ node }: { node: { name: string } }) => node.name).sort(),
							tissues: bucketsOf('donors__specimens__tissue'),
						},
						{
							donors: ['D1:2', 'D2:1', 'D3:1', 'D4:1', 'D5:1', 'D6:1'],
							hits: ['f1', 'f2', 'f3', 'f4', 'f5'],
							tissues: ['Blood:3', 'Solid:4'],
						},
					);
				});
			}
		},
	);
}
