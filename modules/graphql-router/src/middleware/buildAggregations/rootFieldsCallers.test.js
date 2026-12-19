import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import includeEverything from '#accessControl/includeEverything.js';
import buildAggregations from '#middleware/buildAggregations/index.js';
import createFieldAggregation from '#middleware/buildAggregations/createFieldAggregation.js';
import buildQuery from '#middleware/buildQuery/index.js';
import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';

const ALLOW_EVERYTHING_QUERY = buildQuery({ filters: includeEverything({}) });

const topHitsOn = (path) => ({
	buckets: { top_hits: { __arguments: [{ _source: { value: [path] } }, { size: { value: 1 } }] } },
});
const isBadUserInput = (error) => error instanceof InvalidFilterError;
const isPlainFailClosed = (error) =>
	error instanceof Error &&
	!(error instanceof InvalidFilterError) &&
	/does not list in rootFields/.test(error.message);
const base = { nestingPrefix: 'data', rootFieldNames: ['systemId'], unlistedRootFieldNames: ['organization'] };

suite('createFieldAggregation checks the client top_hits _source list against unlisted root fields', () => {
	test('Given a top_hits _source naming an unlisted root field, When built, Then it refuses with InvalidFilterError', () => {
		assert.throws(
			() =>
				createFieldAggregation({
					esFieldName: 'age',
					fieldName: 'age',
					graphqlField: topHitsOn('_organization'),
					...base,
				}),
			isBadUserInput,
		);
	});

	test('Given a top_hits _source naming a listed root field, When built, Then it is not refused', () => {
		assert.doesNotThrow(() =>
			createFieldAggregation({
				esFieldName: 'age',
				fieldName: 'age',
				graphqlField: topHitsOn('_systemId'),
				...base,
			}),
		);
	});
});

suite('buildAggregations passes the unlisted root names down to field aggregations', () => {
	test('Given a client top_hits _source naming an unlisted root field, When built, Then it refuses with InvalidFilterError', () => {
		assert.throws(
			() =>
				buildAggregations({
					graphqlFields: { age: topHitsOn('_organization') },
					serverSideQuery: ALLOW_EVERYTHING_QUERY,
					sqon: undefined,
					...base,
				}),
			isBadUserInput,
		);
	});
});

suite('buildAggregations resolves each facet field before filtering its nested levels', () => {
	test('Given a facet on an unlisted root field beside a nested client filter, When built, Then it fails closed with a plain Error', () => {
		// Given a facet on a root field the catalogue does not list, and a client filter on a nested field
		const build = () =>
			buildAggregations({
				aggregationsFilterThemselves: true,
				graphqlFields: { _organization: { buckets: { key: {} } } },
				nestedFieldNames: ['biomarker'],
				serverSideQuery: ALLOW_EVERYTHING_QUERY,
				sqon: { content: [{ content: { fieldName: 'biomarker.alc', value: ['x'] }, op: 'in' }], op: 'and' },
				...base,
			});

		// When it is built, Then it fails closed as a deployment fault, not as the client's mistake
		assert.throws(build, isPlainFailClosed);
	});
});

suite('createFieldAggregation restricts top_hits and checks filter_by_term', () => {
	const topHitsWithoutSource = { buckets: { top_hits: { __arguments: [{}, { size: { value: 1 } }] } } };
	const termFilterOn = (fieldName) => ({
		buckets: {
			filter_by_term: {
				__arguments: [
					{ filter: { value: { op: 'and', content: [{ op: 'in', content: { fieldName, value: ['x'] } }] } } },
				],
			},
		},
	});

	test('Given top_hits with no client _source, When built under a prefix, Then the hit returns only the envelope and listed root fields', () => {
		const result = createFieldAggregation({
			esFieldName: 'age',
			fieldName: 'age',
			graphqlField: topHitsWithoutSource,
			...base,
		});

		assert.ok(JSON.stringify(result).includes('"_source":["data","systemId"]'), JSON.stringify(result));
	});

	test('Given filter_by_term naming an unlisted root field, When built, Then it refuses with InvalidFilterError', () => {
		assert.throws(
			() =>
				createFieldAggregation({
					esFieldName: 'age',
					fieldName: 'age',
					graphqlField: termFilterOn('_organization'),
					...base,
				}),
			isBadUserInput,
		);
	});

	test('Given filter_by_term naming an envelope field, When built under a prefix, Then the field is prefixed to its envelope path', () => {
		const result = createFieldAggregation({
			esFieldName: 'age',
			fieldName: 'age',
			graphqlField: termFilterOn('bmi'),
			...base,
		});

		assert.ok(JSON.stringify(result).includes('"data.bmi"'), JSON.stringify(result));
	});
});
