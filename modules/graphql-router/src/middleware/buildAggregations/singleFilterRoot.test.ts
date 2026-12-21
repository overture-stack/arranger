import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import includeEverything from '#accessControl/includeEverything.js';
import buildAggregations from '#middleware/buildAggregations/index.js';
import buildQuery from '#middleware/buildQuery/index.js';

type EsNode = Record<string, any>;

const ALLOW_EVERYTHING_QUERY = buildQuery({ filters: includeEverything({}) });

const condition = (fieldName: string, value: string[]) => ({ content: { fieldName, value }, op: 'in' });
const inAnd = (node: object) => ({ content: [node], op: 'and' });

const facetsFor = ({
	aggregationsFilterThemselves,
	graphqlFields,
	nestedFieldNames,
	sqon,
}: {
	aggregationsFilterThemselves: boolean;
	graphqlFields: object;
	nestedFieldNames: string[];
	sqon: object;
}): EsNode =>
	buildAggregations({
		aggregationsFilterThemselves,
		graphqlFields,
		nestedFieldNames,
		serverSideQuery: ALLOW_EVERYTHING_QUERY,
		sqon,
	});

const FLAT_FACETS = { kind: { buckets: { key: {} } }, name: { buckets: { key: {} } } };
const DONOR_FACET = { donors__donor_id: { buckets: { key: {} } } };

suite('a SQON whose root is a single condition builds facets as the same condition in an and does', () => {
	for (const aggregationsFilterThemselves of [false, true]) {
		test(`builds the same flat facets, filtering themselves ${aggregationsFilterThemselves}`, () => {
			// Given a condition on one of two flat facets' fields, bare and inside an and
			const kindA = condition('kind', ['a']);

			// When the facets are built from each
			const shapes = [kindA, inAnd(kindA)].map((sqon) =>
				facetsFor({ aggregationsFilterThemselves, graphqlFields: FLAT_FACETS, nestedFieldNames: [], sqon }),
			);

			// Then both build, and build the same facets
			assert.deepEqual(shapes[0], shapes[1]);
		});
	}

	test('builds the same nested facet, counted apart, for a condition on its own field it does not filter by', () => {
		// Given a condition on the nested facet's own field, bare and inside an and
		const donorD1 = condition('donors.donor_id', ['D1']);

		// When the facet, not filtering itself, is built from each
		const shapes = [donorD1, inAnd(donorD1)].map((sqon) =>
			facetsFor({
				aggregationsFilterThemselves: false,
				graphqlFields: DONOR_FACET,
				nestedFieldNames: ['donors'],
				sqon,
			}),
		);

		// Then both build the same facet, counted apart under the access query alone
		assert.deepEqual(shapes[0], shapes[1]);
		assert.ok(Object.hasOwn(shapes[0] ?? {}, 'donors.donor_id:global'), JSON.stringify(shapes[0]));
	});

	test("filters a nested facet's level by a bare root condition as it does by that condition in an and", () => {
		// Given a condition on another field of the donors, bare and inside an and
		const female = condition('donors.sex', ['female']);

		// When the donor facet is built from each
		const [bare, wrapped] = [female, inAnd(female)].map(
			(sqon) =>
				facetsFor({
					aggregationsFilterThemselves: true,
					graphqlFields: DONOR_FACET,
					nestedFieldNames: ['donors'],
					sqon,
				})['donors.donor_id:nested']?.aggs?.['donors:filtered']?.filter,
		);

		// Then each filters every donor by the same condition, the and around it compiling as one more bool
		const femaleTerms = { terms: { boost: 0, 'donors.sex': ['female'] } };
		assert.deepEqual(bare, femaleTerms);
		assert.deepEqual(wrapped, { bool: { must: [femaleTerms] } });
	});
});
