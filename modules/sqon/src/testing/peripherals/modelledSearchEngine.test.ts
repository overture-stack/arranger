import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { evaluate } from './modelledSearchEngine.js';
import type { ModelledDocument, ModelledFieldValues, ModelledNode, ModelledScope } from './modelledSearchEngine.js';

// A document of baskets: a root `status`, and nested `items`, each holding nested `parts`
const scope = (values: ModelledFieldValues, nested: Record<string, readonly ModelledScope[]> = {}): ModelledScope => ({
	nested,
	values,
});
const basket = (status: string, items: readonly ModelledScope[]): ModelledDocument => scope({ status }, { items });
const item = (values: ModelledFieldValues, parts: readonly ModelledScope[] = []): ModelledScope =>
	scope(values, { parts });

const is = (fieldName: string, value: string, op = 'in'): ModelledNode => ({
	content: { fieldName, value: [value] },
	op,
});
const and = (content: ModelledNode[], pivot?: string): ModelledNode => ({ content, op: 'and', pivot });
const or = (content: ModelledNode[], pivot?: string): ModelledNode => ({ content, op: 'or', pivot });
const not = (content: ModelledNode[], pivot?: string): ModelledNode => ({ content, op: 'not', pivot });

const red = is('items.color', 'red');
const large = is('items.size', 'L');
const open = is('status', 'open');

const matches = (sqon: ModelledNode, document: ModelledDocument): boolean => evaluate(sqon, document);

suite('modelled search engine', () => {
	suite('a pivoted and', () => {
		test('requires its conditions on the path to be met by the same item', () => {
			// Given a pivoted and of two conditions on the path
			const sqon = and([red, large], 'items');

			// When it reads a basket whose items meet them separately, and one whose one item meets both
			// Then only the second matches
			assert.equal(
				matches(sqon, basket('open', [item({ color: 'red', size: 'M' }), item({ color: 'blue', size: 'L' })])),
				false,
			);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red', size: 'L' })])), true);
		});

		test('reads a condition off the path on the document as a whole', () => {
			// Given a pivoted and of a condition on the path and one off it
			const sqon = and([red, open], 'items');

			// When it reads baskets with a red item, open and closed
			// Then the condition off the path decides
			assert.equal(matches(sqon, basket('open', [item({ color: 'red' })])), true);
			assert.equal(matches(sqon, basket('closed', [item({ color: 'red' })])), false);
		});

		test('requires a condition on the path inside a child group to be met by the same item', () => {
			// Given a pivoted and of a condition on the path and an or of two more
			const sqon = and([red, or([large, is('items.size', 'XL')])], 'items');

			// When it reads a basket whose items meet them separately, and one whose one item meets both
			// Then only the second matches
			assert.equal(
				matches(sqon, basket('open', [item({ color: 'red', size: 'S' }), item({ color: 'blue', size: 'L' })])),
				false,
			);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red', size: 'XL' })])), true);
		});

		test('is tested once with no item where the path holds none, its conditions on the path unmet', () => {
			// Given a pivoted and over a not of a condition on the path
			const sqon = and([not([red])], 'items');

			// When it reads a basket with no items, one whose only item is red, and one with a red and a blue item
			// Then the first matches, as its condition reads no values, the second does not, and the third does
			assert.equal(matches(sqon, basket('open', [])), true);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red' })])), false);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red' }), item({ color: 'blue' })])), true);
		});

		test('requires an item where every way of meeting it needs a condition on the path', () => {
			// Given a pivoted and of a condition on the path and one off it
			const sqon = and([red, open], 'items');

			// When it reads an open basket with no items
			// Then it does not match
			assert.equal(matches(sqon, basket('open', [])), false);
		});

		test("requires an all's values to be held by the same item under the all's own pivot", () => {
			// Given an all of two tags, with a pivot on its path and without one
			const tagged = { content: { fieldName: 'items.tags', value: ['x', 'y'] }, op: 'all' };
			const document = basket('open', [item({ tags: ['x'] }), item({ tags: ['y'] })]);

			// When each reads a basket whose items hold the tags separately
			// Then only the unpivoted one matches
			assert.equal(matches({ ...tagged, pivot: 'items' }, document), false);
			assert.equal(matches(tagged, document), true);
		});
	});

	suite('a pivoted or', () => {
		test('matches when one item under test meets a node, or a node off the path holds', () => {
			// Given a pivoted or of a condition on the path and one off it
			const sqon = or([red, open], 'items');

			// When it reads baskets with and without a red item, open and closed
			// Then either node is enough, and the one off the path needs no item
			assert.equal(matches(sqon, basket('open', [])), true);
			assert.equal(matches(sqon, basket('closed', [])), false);
			assert.equal(matches(sqon, basket('closed', [item({ color: 'red' })])), true);
		});

		test('reads a child group mixing conditions on and off the path with no item, where the path holds none', () => {
			// Given a pivoted or over an or of a condition on the path and one off it
			const sqon = or([or([red, open])], 'items');

			// When it reads an open basket with no items
			// Then it matches, through the condition off the path
			assert.equal(matches(sqon, basket('open', [])), true);
		});
	});

	suite('a pivoted not', () => {
		test('excludes a document only when one item under test meets all of its nodes on the path', () => {
			// Given a pivoted not of two conditions on the path
			const sqon = not([red, large], 'items');

			// When it reads a basket whose items meet them separately, and one whose one item meets both
			// Then only the second is excluded
			assert.equal(
				matches(sqon, basket('open', [item({ color: 'red', size: 'M' }), item({ color: 'blue', size: 'L' })])),
				true,
			);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red', size: 'L' })])), false);
		});

		test('negates each node off the path on its own', () => {
			// Given a pivoted not of a condition on the path and one off it
			const sqon = not([red, open], 'items');

			// When it reads baskets with a blue item, open and closed, and a closed basket with a red item
			// Then either condition alone excludes
			assert.equal(matches(sqon, basket('open', [item({ color: 'blue' })])), false);
			assert.equal(matches(sqon, basket('closed', [item({ color: 'blue' })])), true);
			assert.equal(matches(sqon, basket('closed', [item({ color: 'red' })])), false);
		});

		test('counts a child group holding a condition on the path among its nodes on the path', () => {
			// Given a pivoted not of a condition on the path and an or of one on the path and one off it
			const sqon = not([red, or([large, open])], 'items');

			// When it reads an open basket with a red medium item, an open one with a blue large item, and an open
			// one with no items
			// Then only the first is excluded: its item meets the condition, and the or through the condition off it
			assert.equal(matches(sqon, basket('open', [item({ color: 'red', size: 'M' })])), false);
			assert.equal(matches(sqon, basket('open', [item({ color: 'blue', size: 'L' })])), true);
			assert.equal(matches(sqon, basket('open', [])), true);
		});

		test('tests its nodes on the path once with no item where the path holds none', () => {
			// Given a pivoted not over a not of a condition on the path
			const sqon = not([not([red])], 'items');

			// When it reads a basket with no items, one whose only item is red, and one with a red and a blue item
			// Then the first is excluded, as with no item the inner not is met, the second is not, and the third is
			assert.equal(matches(sqon, basket('open', [])), false);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red' })])), true);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red' }), item({ color: 'blue' })])), false);
		});

		test('matches a document where no item meets its condition, as its own pivot reads it', () => {
			// Given a pivoted not of one condition on the path
			const sqon = not([red], 'items');

			// When it reads baskets with no items, a blue item, and a red and a blue item
			// Then it matches only where no item is red
			assert.equal(matches(sqon, basket('open', [])), true);
			assert.equal(matches(sqon, basket('open', [item({ color: 'blue' })])), true);
			assert.equal(matches(sqon, basket('open', [item({ color: 'red' }), item({ color: 'blue' })])), false);
		});
	});

	suite('nested pivots', () => {
		const bolt = is('items.parts.kind', 'bolt');
		const sizeFive = is('items.parts.size', '5');

		test('ranges a pivot inside a path under test over the items inside the item under test, or none', () => {
			// Given a pivoted and of a condition on items and a pivoted and of two on parts
			const sqon = and([red, and([bolt, sizeFive], 'items.parts')], 'items');

			// When it reads baskets whose red item's parts meet the two separately, whose red item holds one part
			// meeting both, and whose red item holds no parts while a blue item's part meets both
			// Then only the second matches
			assert.equal(
				matches(
					sqon,
					basket('open', [
						item({ color: 'red' }, [scope({ kind: 'bolt', size: '3' }), scope({ kind: 'nut', size: '5' })]),
					]),
				),
				false,
			);
			assert.equal(
				matches(sqon, basket('open', [item({ color: 'red' }, [scope({ kind: 'bolt', size: '5' })])])),
				true,
			);
			assert.equal(
				matches(
					sqon,
					basket('open', [
						item({ color: 'red' }),
						item({ color: 'blue' }, [scope({ kind: 'bolt', size: '5' })]),
					]),
				),
				false,
			);
		});

		test('tests its own path only, leaving conditions on a path inside it free to meet different inner items', () => {
			// Given a pivoted and on items of two conditions on parts
			const sqon = and([bolt, sizeFive], 'items');

			// When it reads a basket whose one item holds a bolt and a size-five part separately
			// Then it matches, as the pivot tests one item at a time, not one part
			assert.equal(
				matches(
					sqon,
					basket('open', [item({}, [scope({ kind: 'bolt', size: '3' }), scope({ kind: 'nut', size: '5' })])]),
				),
				true,
			);
		});

		test('keeps the item under test for a pivot naming a path already under test', () => {
			// Given a pivoted and holding another pivoted on the same path
			const sqon = and([red, and([large], 'items')], 'items');

			// When it reads a basket whose items meet the two separately
			// Then it does not match
			assert.equal(
				matches(sqon, basket('open', [item({ color: 'red', size: 'M' }), item({ color: 'blue', size: 'L' })])),
				false,
			);
		});
	});

	suite('some-not-in', () => {
		const notRed = is('items.color', 'red', 'some-not-in');

		test('reads every item of its path, under any pivot', () => {
			// Given a pivoted and of a condition on the path and a some-not-in on the path
			const sqon = and([large, notRed], 'items');

			// When it reads a basket whose large item is blue while another item is red, and one with only the blue
			// large item
			// Then the red item elsewhere fails the first, as some-not-in is not held to the item under test
			assert.equal(
				matches(sqon, basket('open', [item({ color: 'blue', size: 'L' }), item({ color: 'red', size: 'M' })])),
				false,
			);
			assert.equal(matches(sqon, basket('open', [item({ color: 'blue', size: 'L' })])), true);
		});

		test('counts as off the path for a pivoted not, negated on its own', () => {
			// Given a pivoted not of a condition on the path and a some-not-in on the path
			const sqon = not([red, is('items.size', 'L', 'some-not-in')], 'items');

			// When it reads a basket with a blue medium item, and one with a blue large item
			// Then the first is excluded by the some-not-in alone, and the second by neither
			assert.equal(matches(sqon, basket('open', [item({ color: 'blue', size: 'M' })])), false);
			assert.equal(matches(sqon, basket('open', [item({ color: 'blue', size: 'L' })])), true);
		});

		test('gives a pivot over no other condition on its path no effect', () => {
			// Given a some-not-in under a pivoted and, and the same unpivoted
			const pivoted = and([notRed], 'items');
			const unpivoted = and([notRed]);

			// When each reads baskets with no items, a red item, and a blue item
			// Then they agree
			[
				basket('open', []),
				basket('open', [item({ color: 'red' })]),
				basket('open', [item({ color: 'blue' })]),
			].forEach((document) => assert.equal(matches(pivoted, document), matches(unpivoted, document)));
		});
	});

	suite('empty groups', () => {
		test('match every document, whatever their operator or pivot', () => {
			// Given empty groups of each operator, pivoted and not
			const groups = [and([]), or([]), not([]), and([], 'items'), or([], 'items'), not([], 'items')];

			// When each reads a basket with no items and one with an item
			// Then each matches
			groups.forEach((sqon) => {
				assert.equal(matches(sqon, basket('open', [])), true);
				assert.equal(matches(sqon, basket('closed', [item({ color: 'red' })])), true);
			});
		});

		test('hold among the nodes of a pivoted group, with an item under test or none', () => {
			// Given a pivoted or of a condition on the path and an empty and, and a pivoted not of the same
			const pivotedOr = or([red, and([])], 'items');
			const pivotedNot = not([red, and([])], 'items');

			// When each reads a basket with no items
			// Then the or matches through the empty group, and the not is excluded by it, negated on its own
			assert.equal(matches(pivotedOr, basket('open', [])), true);
			assert.equal(matches(pivotedNot, basket('open', [])), false);
		});
	});
});
