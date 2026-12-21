import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import createFieldAggregation from '#middleware/buildAggregations/createFieldAggregation.js';

/*
 * A bucket's filter_by_term counts the records of each bucket that match the filter. The tests below compile the
 * aggregation, then answer it over a handful of records the way a search engine does for `bool` and `terms`
 * clauses, so each expectation is the count read off the records, never a copy of the compiled query.
 *
 *   record  kind  study  consent
 *   r1      x     A      general
 *   r2      x     B      general
 *   r3      x     C      restricted
 *   r4      y     A      restricted
 *   r5      y     B      restricted
 *   r6      y     C      general
 */

const RECORDS = [
	{ consent: 'general', kind: 'x', study: 'A' },
	{ consent: 'general', kind: 'x', study: 'B' },
	{ consent: 'restricted', kind: 'x', study: 'C' },
	{ consent: 'restricted', kind: 'y', study: 'A' },
	{ consent: 'restricted', kind: 'y', study: 'B' },
	{ consent: 'general', kind: 'y', study: 'C' },
];

/** The records as the engine stores them under a nesting prefix: every field below the envelope. */
const ENVELOPED_RECORDS = RECORDS.map((record) =>
	Object.fromEntries(Object.entries(record).map(([fieldName, value]) => [`data.${fieldName}`, value])),
);

const clausesOf = (clauses) => (clauses === undefined ? [] : [].concat(clauses));

/**
 * Whether `record` meets `clause`, for the `bool` and `terms` clauses a flat keyword filter compiles to. Any other
 * clause throws, so an unexpected query fails the test rather than matching everything.
 */
const recordMatches = (clause, record) => {
	const [kind] = Object.keys(clause);
	const body = clause[kind];

	if (kind === 'bool') {
		const required = [...clausesOf(body.must), ...clausesOf(body.filter)];
		const optional = clausesOf(body.should);
		const needsAnOptional = required.length === 0 && optional.length > 0;

		return (
			required.every((each) => recordMatches(each, record)) &&
			!clausesOf(body.must_not).some((each) => recordMatches(each, record)) &&
			(!needsAnOptional || optional.some((each) => recordMatches(each, record)))
		);
	}

	if (kind === 'terms') {
		const [fieldName] = Object.keys(body).filter((key) => key !== 'boost');

		return body[fieldName].includes(record[fieldName]);
	}

	throw new Error(`the stub search engine cannot evaluate a "${kind}" clause: ${JSON.stringify(clause)}`);
};

/** How many records each bucket of `fieldName` counts within the compiled `term_filters` aggregation. */
const bucketCounts = ({ aggregation, esFieldName, fieldName, records }) => {
	const termFilter = aggregation[fieldName].aggs.term_filters.filter;
	const keys = [...new Set(records.map((record) => record[esFieldName]))].sort();

	return Object.fromEntries(
		keys.map((key) => [
			key,
			records.filter((record) => record[esFieldName] === key && recordMatches(termFilter, record)).length,
		]),
	);
};

/** The aggregation for the buckets of `kind`, each counted within `filter`, as graphql-fields hands it over. */
const aggregationFor = (filter, options = {}) =>
	createFieldAggregation({
		esFieldName: 'kind',
		fieldName: 'kind',
		graphqlField: {
			buckets: { filter_by_term: { __arguments: [{ filter: { kind: 'Variable', value: filter } }] } },
		},
		...options,
	});

const studyIn = (...values) => ({ content: { fieldName: 'study', value: values }, op: 'in' });
const consentIn = (...values) => ({ content: { fieldName: 'consent', value: values }, op: 'in' });

/** The count each bucket of `kind` gets within `filter`. */
const countsWithin = (filter) =>
	bucketCounts({ aggregation: aggregationFor(filter), esFieldName: 'kind', fieldName: 'kind', records: RECORDS });

suite("a bucket's filter_by_term counts the records matching its whole filter", () => {
	test('counts the records matching a single condition at the root', () => {
		// Given a filter that is one condition, with no group around it: study A
		const filter = studyIn('A');

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then each bucket counts its own study A record: r1 for x and r4 for y
		assert.deepEqual(counts, { x: 1, y: 1 });
	});

	test('counts the records matching any child of an or at the root', () => {
		// Given an or at the root of study A or study B, which no record matches both of
		const filter = { content: [studyIn('A'), studyIn('B')], op: 'or' };

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then each bucket counts both branches: r1 and r2 for x, r4 and r5 for y
		assert.deepEqual(counts, { x: 2, y: 2 });
	});

	test('counts the records matching every condition of an and at the root', () => {
		// Given an and at the root of study A and general consent
		const filter = { content: [studyIn('A'), consentIn('general')], op: 'and' };

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then only r1 matches both, so x counts it and y counts nothing
		assert.deepEqual(counts, { x: 1, y: 0 });
	});

	test('counts the records matching none of the children of a not at the root', () => {
		// Given a not at the root of study A and general consent
		const filter = { content: [studyIn('A'), consentIn('general')], op: 'not' };

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then only the records in neither study A nor general consent count: r3 for x and r5 for y
		assert.deepEqual(counts, { x: 1, y: 1 });
	});

	test('counts a not at the root around a single condition as the records outside it', () => {
		// Given a not at the root of study A alone
		const filter = { content: [studyIn('A')], op: 'not' };

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then every record outside study A counts: r2 and r3 for x, r5 and r6 for y
		assert.deepEqual(counts, { x: 2, y: 2 });
	});

	test('reads an aliased operator at the root as the operator it stands for', () => {
		// Given a single condition at the root whose operator is the alias != , meaning not in, on study A
		const filter = { content: { fieldName: 'study', value: ['A'] }, op: '!=' };

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then every record outside study A counts: r2 and r3 for x, r5 and r6 for y
		assert.deepEqual(counts, { x: 2, y: 2 });
	});

	test('reads aliased operators inside an or at the root', () => {
		// Given an or at the root of two conditions written with the alias = , meaning in
		const filter = {
			content: [
				{ content: { fieldName: 'study', value: ['A'] }, op: '=' },
				{ content: { fieldName: 'consent', value: ['general'] }, op: '==' },
			],
			op: 'or',
		};

		// When each bucket is counted within it
		const counts = countsWithin(filter);

		// Then a record counts if it is in study A or has general consent: r1, r2 for x, and r4, r6 for y
		assert.deepEqual(counts, { x: 2, y: 2 });
	});

	test('counts every record of each bucket for a filter naming nothing: null, {} or none at all', () => {
		// Given the filters meaning no filter
		const noFilters = [null, {}, undefined];

		for (const filter of noFilters) {
			// When each bucket is counted within it
			const counts = countsWithin(filter);

			// Then each bucket counts all three of its records
			assert.deepEqual(counts, { x: 3, y: 3 });
		}
	});
});

suite("a bucket's filter_by_term under a nesting prefix", () => {
	const nestingPrefix = 'data';
	const prefixed = { nestingPrefix, rootFieldNames: [], unlistedRootFieldNames: [] };

	/** The count each bucket of `kind` gets within `filter`, with every field living below the `data` envelope. */
	const countsUnderPrefix = (filter) =>
		bucketCounts({
			aggregation: aggregationFor(filter, { esFieldName: 'data.kind', ...prefixed }),
			esFieldName: 'data.kind',
			fieldName: 'kind',
			records: ENVELOPED_RECORDS,
		});

	test('counts a single condition at the root against the prefixed field', () => {
		// Given a filter on the study field as the client names it, without the prefix
		const filter = studyIn('A');

		// When each bucket is counted within it
		const counts = countsUnderPrefix(filter);

		// Then it matched the enveloped study field: r1 for x and r4 for y
		assert.deepEqual(counts, { x: 1, y: 1 });
	});

	test('counts any child of an or at the root against the prefixed fields', () => {
		// Given an or at the root of study A or general consent, both named without the prefix
		const filter = { content: [studyIn('A'), consentIn('general')], op: 'or' };

		// When each bucket is counted within it
		const counts = countsUnderPrefix(filter);

		// Then a record counts if it is in study A or has general consent: r1, r2 for x, and r4, r6 for y
		assert.deepEqual(counts, { x: 2, y: 2 });
	});

	test('compiles every field of the filter to its prefixed engine path', () => {
		// Given a filter whose conditions name two fields without the prefix
		const filter = { content: [studyIn('A'), { content: [consentIn('general')], op: 'not' }], op: 'and' };

		// When the aggregation is built
		const compiled = JSON.stringify(aggregationFor(filter, { esFieldName: 'data.kind', ...prefixed }));

		// Then each field is named by its envelope path, and none by its bare name
		assert.ok(compiled.includes('"data.study"'), compiled);
		assert.ok(compiled.includes('"data.consent"'), compiled);
		assert.equal(compiled.includes('"study"'), false, compiled);
		assert.equal(compiled.includes('"consent"'), false, compiled);
	});
});
