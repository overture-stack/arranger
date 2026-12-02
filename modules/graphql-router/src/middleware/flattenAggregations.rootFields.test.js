import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import flattenAggregations from './flattenAggregations.js';

suite('flattenAggregations drops unlisted root fields from a top_hits bucket', () => {
	test('Given a top_hits source holding an unlisted root field, When flattened, Then its value does not appear', () => {
		const input = {
			bmi: {
				buckets: [
					{
						key: 'normal',
						doc_count: 1,
						'bmi.hits': {
							hits: {
								hits: [
									{ _source: { data: { bmi: 22.5 }, systemId: 'S-1', organization: 'SECRETORG' } },
								],
							},
						},
					},
				],
			},
		};

		const output = flattenAggregations({
			aggregations: input,
			nestingPrefix: 'data',
			rootFieldNames: ['systemId'],
			unlistedRootFieldNames: ['organization'],
		});

		assert.equal(JSON.stringify(output).includes('SECRETORG'), false);
	});
});
