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
	donors: { properties: { donor_id: { type: 'keyword' }, sex: { type: 'keyword' } }, type: 'nested' },
	files: { properties: { file_type: { type: 'keyword' }, size: { type: 'keyword' } }, type: 'nested' },
	name: { type: 'keyword' },
};

const donor = (donor_id: string, sex: string) => ({ donor_id, sex });
const file = (file_type: string, size: string) => ({ file_type, size });

/**
 * f1's files each meet one of the two file conditions, and f2's single file meets both. f5's donor meets both donor
 * conditions, while f6's donors each meet one of them.
 */
const RECORDS = [
	{ donors: [donor('D1', 'male')], files: [file('bam', 'small'), file('vcf', 'big')], name: 'f1' },
	{ donors: [donor('D2', 'male')], files: [file('bam', 'big')], name: 'f2' },
	{ donors: [donor('D3', 'male')], files: [file('vcf', 'small')], name: 'f3' },
	{ donors: [donor('D4', 'female')], files: [file('cram', 'small')], name: 'f4' },
	{ donors: [donor('D5', 'female')], files: [file('vcf', 'small')], name: 'f5' },
	{ donors: [donor('D5', 'male'), donor('D6', 'female')], files: [file('cram', 'small')], name: 'f6' },
];

/** One index stores the records at the top level, the other under a prefix the GraphQL router is told to strip. */
const LAYOUTS = [
	{
		description: 'an index with no nesting prefix',
		document: (record: object) => record,
		esIndex: 'testing-pivoted-not',
		mappings: { mappings: { properties: FIELDS } },
		nestingPrefix: undefined,
	},
	{
		description: 'an index whose documents sit under a nesting prefix',
		document: (record: object) => ({ data: record }),
		esIndex: 'testing-pivoted-not-prefixed',
		mappings: { mappings: { properties: { data: { properties: FIELDS } } } },
		nestingPrefix: 'data',
	},
];

const condition = (fieldName: string, value: string[]): Sqon => ({ content: { fieldName, value }, op: 'in' });
const group = (op: string, content: Sqon[], pivot?: string): Sqon => ({ content, op, ...(pivot && { pivot }) });

/**
 * Excludes a record where one donor meets both donor conditions, and a record where any file meets either file
 * condition: the file conditions lie outside the pivot's path, so each is negated on its own.
 */
const PIVOTED_NOT = group(
	'not',
	[
		condition('donors.sex', ['female']),
		condition('donors.donor_id', ['D5']),
		condition('files.file_type', ['bam']),
		condition('files.size', ['big']),
	],
	'donors',
);

const FACETS = ['donors__donor_id', 'files__file_type', 'files__size'];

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
		fileTypes: bucketsOf('files__file_type'),
		hits: hits.edges.map(({ node }: { node: { name: string } }) => node.name).sort(),
		sizes: bucketsOf('files__size'),
	};
};

/**
 * Each case: a filter, and what hits and the facets answer to it, read off the records. The donor facet counts the
 * donors of matching records that do not meet both donor conditions; each file facet counts every file of the matching
 * records, and a facet not filtering itself first drops the root conjuncts naming only its own field.
 */
const CASES: [string, Sqon, (filterThemselves: boolean) => Awaited<ReturnType<typeof answerTo>>][] = [
	[
		'hits and facets count only the records with no file meeting either file condition',
		PIVOTED_NOT,
		() => ({
			donors: ['D3:1', 'D4:1', 'D5:1', 'D6:1'],
			fileTypes: ['cram:2', 'vcf:1'],
			hits: ['f3', 'f4', 'f6'],
			sizes: ['small:3'],
		}),
	],
	[
		'hits and facets count only the records with no file meeting either file condition, inside an and',
		group('and', [PIVOTED_NOT]),
		() => ({
			donors: ['D3:1', 'D4:1', 'D5:1', 'D6:1'],
			fileTypes: ['cram:2', 'vcf:1'],
			hits: ['f3', 'f4', 'f6'],
			sizes: ['small:3'],
		}),
	],
	[
		'a facet lifting its own field counts the records the pivoted not matches by the same rule',
		group('and', [condition('files.file_type', ['cram']), PIVOTED_NOT]),
		(filterThemselves) => ({
			donors: ['D4:1', 'D5:1', 'D6:1'],
			fileTypes: filterThemselves ? ['cram:2'] : ['cram:2', 'vcf:1'],
			hits: ['f4', 'f6'],
			sizes: ['small:2'],
		}),
	],
];

for (const layout of LAYOUTS) {
	suite(
		`a pivoted not negates on its own each condition on a nested path other than the pivot's, in hits and facets, on ${layout.description}`,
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
				await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
				await esClient.indices.delete({ index: layout.esIndex }).catch(() => undefined);
			});

			for (const [description, filters, expectedFor] of CASES) {
				for (const filterThemselves of [false, true]) {
					test(`${description}, filtering themselves ${filterThemselves}`, async () => {
						// Given records whose files meet the file conditions apart and together, and whose donors meet
						// the donor conditions apart and together
						// When hits and the facets answer the filter
						const answer = await answerTo(url, filters, filterThemselves);

						// Then hits and every facet answer by the rule
						assert.deepEqual(answer, expectedFor(filterThemselves));
					});
				}
			}
		},
	);
}
