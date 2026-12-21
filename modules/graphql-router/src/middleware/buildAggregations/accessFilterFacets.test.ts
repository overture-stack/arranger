import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { isAccessControlError } from '#accessControl/AccessControlError.js';
import includeEverything from '#accessControl/includeEverything.js';
import buildAggregations, { composeWithServerFilter } from '#middleware/buildAggregations/index.js';
import buildQuery from '#middleware/buildQuery/index.js';
import { AGGS_WRAPPER_FILTERED, AGGS_WRAPPER_GLOBAL } from '#middleware/constants.js';

type EsNode = Record<string, any>;

const clause = (op: string, fieldName: string, value: unknown[]) => ({ content: { fieldName, value }, op });
const group = (op: string, content: unknown[]) => ({ content, op });

/**
 * Every resource granted, resource A's categorized records through a second branch as well: the bare
 * resource test is the only alternative reaching a record with no category.
 */
const SERVER_SIDE_QUERY = buildQuery({
	filters: group('or', [
		group('and', [clause('in', 'resource', ['A']), clause('in', 'category', ['x', 'y', 'z'])]),
		clause('in', 'resource', ['A', 'B', 'C']),
	]),
});

const RESOURCE_FACET = { resource: { buckets: { doc_count: {}, key: {} } } };

const resourceFacetFor = (clientSideFilter: object | null): EsNode =>
	buildAggregations({
		aggregationsFilterThemselves: false,
		graphqlFields: RESOURCE_FACET,
		nestedFieldNames: [],
		serverSideQuery: SERVER_SIDE_QUERY,
		sqon: clientSideFilter,
	});

/** The field names tested by every terms or range query in `node`, wherever it sits. */
const fieldNamesIn = (node: unknown): string[] => {
	if (Array.isArray(node)) {
		return node.flatMap(fieldNamesIn);
	}
	if (typeof node !== 'object' || node === null) {
		return [];
	}
	const own = ['range', 'terms'].flatMap((kind) =>
		kind in node ? Object.keys((node as EsNode)[kind]).filter((key) => key !== 'boost') : [],
	);
	return [...own, ...Object.values(node).flatMap(fieldNamesIn)];
};

suite('a facet that does not filter itself, under an access filter naming its field', () => {
	test('counts within the search query when only the access filter names the field, so the access filter applies whole', () => {
		// Given no client filter, and an access filter whose bare resource test is one alternative of an `or`
		// When the resource facet is built
		const aggregations = resourceFacetFor(null);

		// Then it is not rebuilt apart from the search query, where the access filter applies as written
		assert.equal(
			Object.hasOwn(aggregations, `resource:${AGGS_WRAPPER_GLOBAL}`),
			false,
			JSON.stringify(aggregations),
		);
	});

	test("restates the access filter whole beside the client's filter less the facet's field", () => {
		// Given a client filter on the facet's field and another, and the same access filter
		// When the resource facet is built
		const aggregations = resourceFacetFor(
			group('and', [clause('in', 'resource', ['A']), clause('in', 'category', ['y'])]),
		);

		// Then its rebuilt filter is the client's category clause beside the access filter, unchanged
		const filter =
			aggregations[`resource:${AGGS_WRAPPER_GLOBAL}`]?.aggs?.[`resource:${AGGS_WRAPPER_FILTERED}`]?.filter;
		const [clientPart, serverPart] = filter?.bool?.must ?? [];
		assert.deepEqual(serverPart, SERVER_SIDE_QUERY);
		assert.deepEqual(fieldNamesIn(clientPart), ['category']);
	});
});

/** `value`, with every object in it frozen, so any write to it throws. */
const deepFreeze = <Value>(value: Value): Value => {
	if (typeof value === 'object' && value !== null) {
		Object.values(value).forEach(deepFreeze);
		Object.freeze(value);
	}

	return value;
};

suite('every facet counted apart from the search query restates the access query whole', () => {
	test('holds a frozen access query, unchanged, beside the client filter less each facet field', () => {
		// Given a deep-frozen access query, and a client filter naming each facet's field beside another field
		const frozenAccessQuery = deepFreeze(structuredClone(SERVER_SIDE_QUERY));
		const aggregations: EsNode = buildAggregations({
			aggregationsFilterThemselves: false,
			graphqlFields: { ...RESOURCE_FACET, category: { buckets: { doc_count: {}, key: {} } } },
			nestedFieldNames: [],
			serverSideQuery: frozenAccessQuery,
			sqon: group('and', [
				clause('in', 'resource', ['A']),
				clause('in', 'category', ['y']),
				clause('in', 'name', ['p1']),
			]),
		});

		// When each facet's filter is read
		for (const fieldName of ['category', 'resource']) {
			const filter =
				aggregations[`${fieldName}:${AGGS_WRAPPER_GLOBAL}`]?.aggs?.[`${fieldName}:${AGGS_WRAPPER_FILTERED}`]
					?.filter;
			const [clientPart, serverPart] = filter?.bool?.must ?? [];

			// Then it is counted apart, the access query beside the client conjuncts not naming its own field
			assert.deepEqual(serverPart, SERVER_SIDE_QUERY, fieldName);
			assert.deepEqual(
				fieldNamesIn(clientPart).sort(),
				[fieldName === 'resource' ? 'category' : 'resource', 'name'].sort(),
				fieldName,
			);
		}
	});
});

suite('facets require the access-control query', () => {
	for (const [description, serverSideQuery] of [
		['absent', undefined],
		['null', null],
		['empty', {}],
	] as const) {
		test(`refuses to build a facet counted apart from the search query when the access query is ${description}`, () => {
			// Given a client filter on the facet's own field, so the facet would be counted apart, and no access query
			// When the facet is built
			// Then it is refused as an access-control failure, rather than counted over every document
			assert.throws(
				() =>
					buildAggregations({
						aggregationsFilterThemselves: false,
						graphqlFields: RESOURCE_FACET,
						nestedFieldNames: [],
						// Deliberately outside the declared type: the refusal is what is under test.
						serverSideQuery: serverSideQuery as object,
						sqon: clause('in', 'resource', ['A']),
					}),
				isAccessControlError,
			);
		});

		test(`refuses to build a facet counted within the search query when the access query is ${description}`, () => {
			// Given no client filter, and no access query
			// When the facet is built
			// Then it is refused too, so no caller can omit the access query by the shape of its request
			assert.throws(
				() =>
					buildAggregations({
						aggregationsFilterThemselves: true,
						graphqlFields: RESOURCE_FACET,
						nestedFieldNames: [],
						// Deliberately outside the declared type: the refusal is what is under test.
						serverSideQuery: serverSideQuery as object,
						sqon: null,
					}),
				isAccessControlError,
			);
		});

		test(`refuses to compose a facet filter when the access query is ${description}`, () => {
			// Given a client query, and no access query
			// When the two are composed for a facet counted apart
			// Then the composition is refused, rather than the client query returned alone
			assert.throws(
				() =>
					composeWithServerFilter({
						cleanedQuery: buildQuery({ filters: clause('in', 'category', ['y']) }),
						// Deliberately outside the declared type: the refusal is what is under test.
						serverSideQuery: serverSideQuery as object,
					}),
				isAccessControlError,
			);
		});
	}

	test('builds the facets of a catalogue without access control from the compiled allow-all sentinel', () => {
		// Given the compiled includeEverything filter as the access query
		const allowEverythingQuery = buildQuery({ filters: includeEverything({}) });

		// When a facet counted apart is built
		const aggregations: EsNode = buildAggregations({
			aggregationsFilterThemselves: false,
			graphqlFields: RESOURCE_FACET,
			nestedFieldNames: [],
			serverSideQuery: allowEverythingQuery,
			sqon: clause('in', 'resource', ['A']),
		});

		// Then the sentinel is its whole filter
		assert.deepEqual(
			aggregations[`resource:${AGGS_WRAPPER_GLOBAL}`]?.aggs?.[`resource:${AGGS_WRAPPER_FILTERED}`]?.filter,
			allowEverythingQuery,
		);
	});
});
