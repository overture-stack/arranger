import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { asCombination } from '#builder/asCombination.js';
import type { SqonNode } from '#schema/index.js';

suite('asCombination', () => {
	test('wraps a leaf node in an and combination by default', () => {
		const leaf = { op: 'in', content: { fieldName: 'status', value: ['active'] } };

		const result = asCombination(leaf);

		assert.deepEqual(result, { op: 'and', content: [leaf] });
	});

	test('wraps a leaf node in the requested combination op', () => {
		const leaf = { op: 'in', content: { fieldName: 'status', value: ['active'] } };

		const result = asCombination(leaf, 'or');

		assert.deepEqual(result, { op: 'or', content: [leaf] });
	});

	test('returns an already-combination node unchanged', () => {
		const group = { op: 'and', content: [{ op: 'in', content: { fieldName: 'status', value: ['active'] } }] };

		const result = asCombination(group);

		assert.deepEqual(result, group);
	});

	test('ignores the requested op when the node is already a combination', () => {
		const group = { op: 'or', content: [{ op: 'in', content: { fieldName: 'status', value: ['active'] } }] };

		const result = asCombination(group, 'and');

		assert.equal(result.op, 'or');
	});

	test('content is always an array, unlike SqonBuilder, which would collapse a lone child back out', () => {
		const leaf = { op: 'in', content: { fieldName: 'status', value: ['active'] } };

		const result = asCombination(leaf);

		assert.ok(Array.isArray(result.content));
		assert.equal(result.content.length, 1);
	});

	test('does not mutate the input node', () => {
		const leaf = { op: 'in', content: { fieldName: 'status', value: ['active'] } };
		asCombination(leaf);

		assert.deepEqual(leaf, { op: 'in', content: { fieldName: 'status', value: ['active'] } });
	});

	suite('the op it wraps with', () => {
		const status: SqonNode = { content: { fieldName: 'status', value: ['active'] }, op: 'in' };
		const study: SqonNode = { content: { fieldName: 'study', value: ['A'] }, op: 'in' };
		const rootShapes: readonly (readonly [string, SqonNode])[] = [
			['an and without a pivot', { content: [status, study], op: 'and' }],
			['an or', { content: [status, study], op: 'or' }],
			['a not', { content: [status], op: 'not' }],
			['a pivoted group', { content: [status], op: 'and', pivot: 'donors' }],
			['a leaf', status],
		];

		for (const [shape, node] of rootShapes) {
			test(`refuses not as the op for ${shape}, with a TypeError naming the rule`, () => {
				// Given a node of this shape
				// When it is wrapped with not, passed from code the type checker does not see
				const wrap = (): SqonNode => asCombination(node, 'not' as never);

				// Then the call is refused, naming the ops it takes
				assert.throws(wrap, { message: /and or or/, name: 'TypeError' });
			});
		}

		test('writes op first in the group it wraps a leaf in', () => {
			// Given a leaf
			// When it is wrapped and written as text
			const result = JSON.stringify(asCombination(status, 'or'));

			// Then the group starts with its op, then its content
			assert.equal(
				result,
				'{"op":"or","content":[{"content":{"fieldName":"status","value":["active"]},"op":"in"}]}',
			);
		});

		test('takes no not in its type', () => {
			// Given a leaf
			// When it is wrapped with not, from code the type checker sees
			// @ts-expect-error: asCombination's op is and or or
			const wrap = (): SqonNode => asCombination(status, 'not');

			// Then the type checker refuses the call, and so does the function
			assert.throws(wrap, TypeError);
		});

		test('refuses an op that is not a combination op', () => {
			// Given a leaf
			// When it is wrapped with an op SQON does not define
			const wrap = (): SqonNode => asCombination(status, 'xor' as never);

			// Then the call is refused
			assert.throws(wrap, TypeError);
		});

		for (const op of ['and', 'or'] as const) {
			test(`wraps a leaf in ${op}, and returns each group unchanged`, () => {
				// Given a node of each shape
				// When each is wrapped with this op
				const results = rootShapes.map(([, node]) => asCombination(node, op));

				// Then the leaf sits alone in a group of this op, and every group is returned as it was
				assert.deepEqual(results, [
					...rootShapes.slice(0, -1).map(([, node]) => node),
					{ content: [status], op },
				]);
			});
		}
	});
});
