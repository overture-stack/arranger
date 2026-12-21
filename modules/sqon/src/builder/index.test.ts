import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { SqonBuilder } from '#builder/index.js';
import type { SqonBuilderHandle } from '#builder/index.js';
import { reduceSqon } from '#builder/reduce.js';
import { isGroupNode } from '#builder/utils.js';
import type { SqonFieldFilter } from '#builder/utils.js';
import { SqonReadError } from '#reader/errors.js';
import { checkSqonDepth } from '#schema/depth.js';
import { SqonSchema } from '#schema/index.js';
import type { SqonNode } from '#schema/index.js';
import { evaluate } from '#testing/peripherals/modelledSearchEngine.js';
import type { ModelledDocument, ModelledNode } from '#testing/peripherals/modelledSearchEngine.js';

suite('SQON builder', () => {
	suite('SqonBuilder.empty()', () => {
		test('produces an empty and-combination', () => {
			const result = SqonBuilder.empty().toValue();
			assert.deepEqual(result, { op: 'and', content: [] });
		});
	});

	suite('SqonBuilder.matchNothing()', () => {
		test('produces an in filter with an empty value list', () => {
			const result = SqonBuilder.matchNothing('study').toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'study', value: [] } });
		});

		test('validates against SqonSchema', () => {
			const result = SqonBuilder.matchNothing('study').toValue();
			assert.equal(SqonSchema.safeParse(result).success, true);
		});

		test('survives a round-trip through SqonBuilder.from().toValue() unchanged', () => {
			const original = SqonBuilder.matchNothing('study').toValue();
			const roundTripped = SqonBuilder.from(original).toValue();
			assert.deepEqual(roundTripped, original);
		});

		test('survives composition with another filter via .and()', () => {
			const other = { op: 'in', content: { fieldName: 'gender', value: ['male'] } };
			const result = SqonBuilder.matchNothing('study').and(other).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [{ op: 'in', content: { fieldName: 'study', value: [] } }, other],
			});
		});

		test('is not erased by an and-composed filter on the same field', () => {
			const other = { op: 'in', content: { fieldName: 'study', value: ['x'] } };
			const result = SqonBuilder.matchNothing('study').and(other).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [{ op: 'in', content: { fieldName: 'study', value: [] } }, other],
			});
		});

		test('is not erased regardless of which side of the composition it is on', () => {
			const other = { op: 'in', content: { fieldName: 'study', value: ['x'] } };
			const result = SqonBuilder.in('study', ['x']).and(SqonBuilder.matchNothing('study').toValue()).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [other, { op: 'in', content: { fieldName: 'study', value: [] } }],
			});
		});
	});

	suite('SqonBuilder.from()', () => {
		test('parses a valid SQON object', () => {
			const input = { op: 'in', content: { fieldName: 'status', value: ['active'] } };
			const result = SqonBuilder.from(input).toValue();
			assert.deepEqual(result, input);
		});

		test('parses a valid SQON JSON string', () => {
			const input = { op: 'in', content: { fieldName: 'status', value: ['active'] } };
			const result = SqonBuilder.from(JSON.stringify(input)).toValue();
			assert.deepEqual(result, input);
		});

		test('throws on an invalid SQON object', () => {
			assert.throws(() => SqonBuilder.from({ op: 'unknown', content: {} }));
		});

		test('throws on a null input', () => {
			assert.throws(() => SqonBuilder.from(null));
		});

		test('normalizes an operator alias to its canonical form', () => {
			const result = SqonBuilder.from({ op: '=', content: { fieldName: 'status', value: ['active'] } }).toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active'] } });
		});

		test('normalizes an aliased leaf nested inside a combination', () => {
			const result = SqonBuilder.from({
				op: 'and',
				content: [
					{ op: '>=', content: { fieldName: 'age', value: 18 } },
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
				],
			}).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'gte', content: { fieldName: 'age', value: 18 } },
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
				],
			});
		});
	});

	suite('toString()', () => {
		test('returns a JSON string of the SQON value', () => {
			const result = SqonBuilder.in('status', ['active']).toString();
			assert.equal(result, JSON.stringify({ op: 'in', content: { fieldName: 'status', value: ['active'] } }));
		});

		test('writes op first in every node, groups and pivoted groups included', () => {
			// Given a builder holding a filter, with a wildcard and a pivoted filter added
			// When it is written as text
			const result = SqonBuilder.in('status', ['active'])
				.wildcard('name', 'jo*')
				.and(SqonBuilder.gt('donors.age', 18).toValue(), 'donors')
				.toString();

			// Then each node starts with its op, then its content, then any pivot
			assert.equal(
				result,
				'{"op":"and","content":[{"op":"in","content":{"fieldName":"status","value":["active"]}},' +
					'{"op":"wildcard","content":{"fieldNames":["name"],"value":"jo*"}},' +
					'{"op":"and","content":[{"op":"gt","content":{"fieldName":"donors.age","value":18}}],"pivot":"donors"}]}',
			);
		});
	});

	suite('toValue()', () => {
		test('returns the underlying SqonNode', () => {
			const result = SqonBuilder.in('status', ['active']).toValue();
			assert.equal(typeof result, 'object');
			assert.equal(result.op, 'in');
		});

		test('returned node has no builder methods attached', () => {
			const result = SqonBuilder.in('status', ['active']).toValue();
			assert.equal('toValue' in result, false);
			assert.equal('and' in result, false);
		});
	});

	suite('leaf filter methods', () => {
		suite('in()', () => {
			test('builds an in filter with a single value normalized to array', () => {
				const result = SqonBuilder.in('status', 'active').toValue();
				assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active'] } });
			});

			test('builds an in filter with an array value', () => {
				const result = SqonBuilder.in('status', ['active', 'pending']).toValue();
				assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active', 'pending'] } });
			});

			test('accepts boolean values', () => {
				const result = SqonBuilder.in('flagged', true).toValue();
				assert.deepEqual(result, { op: 'in', content: { fieldName: 'flagged', value: [true] } });
			});

			test('accepts numeric values', () => {
				const result = SqonBuilder.in('count', [1, 2, 3]).toValue();
				assert.deepEqual(result, { op: 'in', content: { fieldName: 'count', value: [1, 2, 3] } });
			});
		});

		suite('notIn()', () => {
			test('builds a not-in filter with a single value normalized to array', () => {
				const result = SqonBuilder.notIn('status', 'deleted').toValue();
				assert.deepEqual(result, { op: 'not-in', content: { fieldName: 'status', value: ['deleted'] } });
			});

			test('builds a not-in filter with an array value', () => {
				const result = SqonBuilder.notIn('status', ['deleted', 'archived']).toValue();
				assert.deepEqual(result, {
					op: 'not-in',
					content: { fieldName: 'status', value: ['deleted', 'archived'] },
				});
			});
		});

		suite('someNotIn()', () => {
			test('builds a some-not-in filter', () => {
				const result = SqonBuilder.someNotIn('tags', ['a', 'b']).toValue();
				assert.deepEqual(result, { op: 'some-not-in', content: { fieldName: 'tags', value: ['a', 'b'] } });
			});
		});

		suite('all()', () => {
			test('builds an all filter', () => {
				const result = SqonBuilder.all('tags', ['required', 'critical']).toValue();
				assert.deepEqual(result, {
					op: 'all',
					content: { fieldName: 'tags', value: ['required', 'critical'] },
				});
			});
		});

		suite('gt()', () => {
			test('builds a gt filter', () => {
				const result = SqonBuilder.gt('age', 18).toValue();
				assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 18 } });
			});
		});

		suite('gte()', () => {
			test('builds a gte filter', () => {
				const result = SqonBuilder.gte('age', 18).toValue();
				assert.deepEqual(result, { op: 'gte', content: { fieldName: 'age', value: 18 } });
			});
		});

		suite('lt()', () => {
			test('builds an lt filter', () => {
				const result = SqonBuilder.lt('age', 65).toValue();
				assert.deepEqual(result, { op: 'lt', content: { fieldName: 'age', value: 65 } });
			});
		});

		suite('lte()', () => {
			test('builds an lte filter', () => {
				const result = SqonBuilder.lte('age', 65).toValue();
				assert.deepEqual(result, { op: 'lte', content: { fieldName: 'age', value: 65 } });
			});
		});

		suite('between()', () => {
			test('builds a between filter with an exact two-element tuple', () => {
				const result = SqonBuilder.between('age', [18, 65]).toValue();
				assert.deepEqual(result, { op: 'between', content: { fieldName: 'age', value: [18, 65] } });
			});

			test('keeps both bounds when min and max are equal, rather than deduplicating to one element', () => {
				const result = SqonBuilder.between('age', [30, 30]).toValue();
				assert.deepEqual(result, { op: 'between', content: { fieldName: 'age', value: [30, 30] } });
			});
		});

		// A range compares against a finite number, a non-empty string such as a date, or a valid Date. Null,
		// and the non-finite numbers that serialize to null, would reach a search engine as no bound at all;
		// an empty string or a boolean, as a value that a numeric or date field rejects.
		suite('range bounds', () => {
			const notBounds = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, '', true];

			test('every range method refuses a value that is not a bound', () => {
				for (const method of ['gt', 'gte', 'lt', 'lte'] as const) {
					for (const value of notBounds) {
						assert.throws(() => SqonBuilder[method]('age', value as never), RangeError);
						assert.throws(() => SqonBuilder.in('study', ['a'])[method]('age', value as never), RangeError);
					}
				}
			});

			test('between refuses anything but exactly two bounds', () => {
				for (const value of [
					[],
					[5],
					[5, 10, 15],
					[null, null],
					[Number.NaN, 10],
					[0, Number.POSITIVE_INFINITY],
					['', 5],
					[true, 5],
				]) {
					assert.throws(() => SqonBuilder.between('age', value as never), RangeError);
				}
			});

			test('setFilter refuses a range value that is not a bound, alone or in a list', () => {
				assert.throws(() => SqonBuilder.setFilter('age', 'gt', Number.POSITIVE_INFINITY), RangeError);
				assert.throws(() => SqonBuilder.setFilter('age', 'gt', null as never), RangeError);
				assert.throws(() => SqonBuilder.setFilter('age', 'gte', [] as never), RangeError);
				assert.throws(() => SqonBuilder.in('study', ['a']).setFilter('age', 'lte', Number.NaN), RangeError);
			});

			test('accepts finite numbers, non-empty strings and valid dates as bounds', () => {
				assert.doesNotThrow(() => SqonBuilder.gt('age', 0).lte('age', -5.5).between('weight', [1, 2]));
				assert.doesNotThrow(() => SqonBuilder.gte('diagnosed', '2024-01-01').lt('released', 'now-6M'));
				assert.doesNotThrow(() => SqonBuilder.gt('diagnosed', new Date('2024-01-01') as never));
			});
		});

		suite('wildcard()', () => {
			test('builds a wildcard op node from a single field name', () => {
				const result = SqonBuilder.wildcard('donor.name', 'jo*').toValue();
				assert.deepEqual(result, {
					op: 'wildcard',
					content: { fieldNames: ['donor.name'], value: 'jo*' },
				});
			});

			test('builds a wildcard op node from an array of field names', () => {
				const result = SqonBuilder.wildcard(['donor.name', 'donor.alias'], 'jo*').toValue();
				assert.deepEqual(result, {
					op: 'wildcard',
					content: { fieldNames: ['donor.name', 'donor.alias'], value: 'jo*' },
				});
			});

			test('op is "wildcard"', () => {
				const result = SqonBuilder.wildcard('name', 'jo*').toValue();
				assert.equal(result.op, 'wildcard');
			});
		});
	});

	suite('combination methods', () => {
		suite('and()', () => {
			test('wraps two filters in an and-combination', () => {
				const result = SqonBuilder.and([
					SqonBuilder.in('status', ['active']).toValue(),
					SqonBuilder.gt('age', 18).toValue(),
				]).toValue();
				assert.deepEqual(result, {
					op: 'and',
					content: [
						{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
						{ op: 'gt', content: { fieldName: 'age', value: 18 } },
					],
				});
			});

			test('chains a new filter onto an existing builder', () => {
				const result = SqonBuilder.in('status', ['active']).and(SqonBuilder.gt('age', 18).toValue()).toValue();
				assert.deepEqual(result, {
					op: 'and',
					content: [
						{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
						{ op: 'gt', content: { fieldName: 'age', value: 18 } },
					],
				});
			});

			test('flattens nested and-combinations at the same pivot', () => {
				const result = SqonBuilder.in('a', [1])
					.and(SqonBuilder.in('b', [2]).toValue())
					.and(SqonBuilder.in('c', [3]).toValue())
					.toValue();
				assert.equal(result.op, 'and');
				assert.equal((result as { content: unknown[] }).content.length, 3);
			});
		});

		suite('or()', () => {
			test('wraps filters in an or-combination', () => {
				const result = SqonBuilder.or([
					SqonBuilder.in('status', ['active']).toValue(),
					SqonBuilder.gt('age', 18).toValue(),
				]).toValue();
				assert.deepEqual(result, {
					op: 'or',
					content: [
						{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
						{ op: 'gt', content: { fieldName: 'age', value: 18 } },
					],
				});
			});

			test('merges in filters on the same field under or (same as under and)', () => {
				const result = SqonBuilder.or([
					SqonBuilder.in('status', ['active']).toValue(),
					SqonBuilder.in('status', ['pending']).toValue(),
				]).toValue();
				assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active', 'pending'] } });
			});
		});

		suite('not()', () => {
			test('wraps a filter in a not-combination', () => {
				const result = SqonBuilder.not(SqonBuilder.in('status', ['deleted']).toValue()).toValue();
				assert.deepEqual(result, {
					op: 'not',
					content: [{ op: 'in', content: { fieldName: 'status', value: ['deleted'] } }],
				});
			});

			test('wraps an array of filters in a not-combination', () => {
				const result = SqonBuilder.not([
					SqonBuilder.in('status', ['deleted']).toValue(),
					SqonBuilder.in('status', ['archived']).toValue(),
				]).toValue();
				assert.equal(result.op, 'not');
			});

			test('chains not onto an existing builder under an implicit and', () => {
				const result = SqonBuilder.in('status', ['active'])
					.not(SqonBuilder.in('type', ['internal']).toValue())
					.toValue();
				assert.deepEqual(result, {
					op: 'and',
					content: [
						{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
						{ op: 'not', content: [{ op: 'in', content: { fieldName: 'type', value: ['internal'] } }] },
					],
				});
			});
		});

		test('leaf builder methods add via implicit and', () => {
			const result = SqonBuilder.in('status', ['active']).gt('age', 18).lte('score', 100).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
					{ op: 'gt', content: { fieldName: 'age', value: 18 } },
					{ op: 'lte', content: { fieldName: 'score', value: 100 } },
				],
			});
		});
	});

	suite('pivot', () => {
		test('and() preserves a pivot on the combination', () => {
			const result = SqonBuilder.and([SqonBuilder.in('nested.field', ['x']).toValue()], 'nested').toValue();
			assert.deepEqual(result, {
				op: 'and',
				pivot: 'nested',
				content: [{ op: 'in', content: { fieldName: 'nested.field', value: ['x'] } }],
			});
		});

		test('does not add pivot key when not specified', () => {
			const result = SqonBuilder.in('a', [1]).toValue();
			assert.equal('pivot' in result, false);
		});

		test('or() preserves a pivot on the combination', () => {
			const result = SqonBuilder.or([SqonBuilder.in('nested.field', ['x']).toValue()], 'nested').toValue();
			assert.deepEqual(result, {
				op: 'or',
				pivot: 'nested',
				content: [{ op: 'in', content: { fieldName: 'nested.field', value: ['x'] } }],
			});
		});
	});

	suite('a pivot given to and() or or() on a builder holding conditions', () => {
		const leafOf = (fieldName: string, value: (number | string)[]): SqonNode => ({
			content: { fieldName, value },
			op: 'in',
		});
		const status = leafOf('status', ['active']);
		const sex = leafOf('donors.sex', ['F']);
		const age = leafOf('donors.age', [10]);
		const incoming = leafOf('donors.age', [20]);
		const scopedAs = (op: 'and' | 'or', content: SqonNode[]): SqonNode => ({ content, op, pivot: 'donors' });

		const rootShapes: readonly (readonly [string, SqonNode])[] = [
			['an and without a pivot', { content: [status, sex], op: 'and' }],
			['an or', { content: [status, sex], op: 'or' }],
			['a not', { content: [status], op: 'not' }],
			['a pivoted and', { content: [age], op: 'and', pivot: 'donors' }],
			['a pivoted or', { content: [age], op: 'or', pivot: 'donors' }],
			['a leaf', status],
		];

		for (const op of ['and', 'or'] as const) {
			for (const [shape, root] of rootShapes) {
				test(`${op}() keeps a pivot on the incoming content only, beside ${shape}`, () => {
					// Given a builder holding a root of this shape
					const handle = SqonBuilder.from(root);

					// When content is added under this op, with a pivot
					const result = handle[op](incoming, 'donors').toValue();

					// Then the pivot scopes the incoming content alone, and the root's conditions sit beside it
					const isSameUnpivotedOp = isGroupNode(root) && root.op === op && root.pivot === undefined;
					assert.deepEqual(result, {
						content: [...(isSameUnpivotedOp ? root.content : [root]), scopedAs(op, [incoming])],
						op,
					});
				});
			}

			test(`${op}() keeps a pivot on every incoming node together`, () => {
				// Given a builder holding one filter
				// When two nodes are added under this op, with a pivot
				const result = SqonBuilder.from(status)[op]([sex, incoming], 'donors').toValue();

				// Then both sit in one group under the pivot, beside the filter
				assert.deepEqual(result, { content: [status, scopedAs(op, [sex, incoming])], op });
			});

			test(`${op}() with a pivot on an empty builder gives the pivoted group alone`, () => {
				// Given a builder holding no condition
				// When content is added under this op, with a pivot
				const result = SqonBuilder.empty()[op](incoming, 'donors').toValue();

				// Then the result is the pivoted group, as the static method builds it
				assert.deepEqual(result, scopedAs(op, [incoming]));
				assert.deepEqual(result, SqonBuilder[op]([incoming], 'donors').toValue());
			});

			test(`${op}() with a pivot and no content leaves the builder as it was`, () => {
				// Given a builder holding one filter
				// When no content is added under this op, with a pivot
				const result = SqonBuilder.from(status)[op]([], 'donors').toValue();

				// Then the builder holds the filter alone
				assert.deepEqual(result, status);
			});
		}

		test('and() with a pivot never holds the conditions already present to the same item', () => {
			// Given a builder requiring a female donor, and a record whose female donor is 10 and whose male donor is 20
			const handle = SqonBuilder.from(sex);
			const document: ModelledDocument = {
				nested: {
					donors: [
						{ nested: {}, values: { age: 10, sex: 'F' } },
						{ nested: {}, values: { age: 20, sex: 'M' } },
					],
				},
				values: {},
			};

			// When a donor aged 20 is required, under a pivot on donors
			const result = handle.and(incoming, 'donors').toValue();

			// Then the record matches: the female donor and the donor aged 20 may be different donors
			assert.equal(evaluate(result as ModelledNode, document), true);
		});
	});

	suite('reduceSqon (deduplication)', () => {
		test('does not merge same-field filters carrying different pivots', () => {
			const scoped = { op: 'some-not-in', content: { fieldName: 'donors.age', value: [10] }, pivot: 'donors' };
			const unscoped = { op: 'some-not-in', content: { fieldName: 'donors.age', value: [20] } };
			const result = SqonBuilder.from({ op: 'and', content: [scoped, unscoped] }).toValue();
			assert.deepEqual(result, { op: 'and', content: [scoped, unscoped] });
		});

		test('merges same-field some-not-in filters that share a pivot', () => {
			const a = { op: 'some-not-in', content: { fieldName: 'donors.age', value: [10] }, pivot: 'donors' };
			const b = { op: 'some-not-in', content: { fieldName: 'donors.age', value: [20] }, pivot: 'donors' };
			const result = SqonBuilder.from({ op: 'and', content: [a, b] }).toValue();
			assert.deepEqual(result, {
				op: 'some-not-in',
				content: { fieldName: 'donors.age', value: [10, 20] },
				pivot: 'donors',
			});
		});

		test('does not merge duplicate in filters on the same field under and (needs intersection, not union)', () => {
			const result = SqonBuilder.in('status', ['active']).in('status', ['pending']).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
					{ op: 'in', content: { fieldName: 'status', value: ['pending'] } },
				],
			});
		});

		test('an empty in filter is left as its own clause under and, not merged away', () => {
			const result = SqonBuilder.in('status', [])
				.and(SqonBuilder.in('status', ['active']).toValue())
				.toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'status', value: [] } },
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
				],
			});
		});

		test('an empty some-not-in filter merges with another on the same field under and', () => {
			const result = SqonBuilder.someNotIn('s', [])
				.and(SqonBuilder.someNotIn('s', ['x']).toValue())
				.toValue();
			assert.deepEqual(result, { op: 'some-not-in', content: { fieldName: 's', value: ['x'] } });
		});

		test('an empty in filter still unions normally under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.in('status', []).toValue(),
				SqonBuilder.in('status', ['active']).toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active'] } });
		});

		test('merges duplicate in filters on the same field under or (OR just widens the set)', () => {
			const result = SqonBuilder.or([
				SqonBuilder.in('status', ['active']).toValue(),
				SqonBuilder.in('status', ['pending']).toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active', 'pending'] } });
		});

		test('keeps not-in filters on the same field as separate clauses under and', () => {
			// Given two not-in filters on one field, chained under and
			// When the builder reduces them
			const result = SqonBuilder.notIn('status', ['deleted']).notIn('status', ['archived']).toValue();

			// Then both remain: on a nested field each needs its own item outside its list
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'not-in', content: { fieldName: 'status', value: ['deleted'] } },
					{ op: 'not-in', content: { fieldName: 'status', value: ['archived'] } },
				],
			});
		});

		test('merges some-not-in filters on the same field under and', () => {
			const result = SqonBuilder.someNotIn('status', ['deleted']).someNotIn('status', ['archived']).toValue();
			assert.deepEqual(result, {
				op: 'some-not-in',
				content: { fieldName: 'status', value: ['deleted', 'archived'] },
			});
		});

		test('keeps not-in filters on the same field separate under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.notIn('status', ['deleted']).toValue(),
				SqonBuilder.notIn('status', ['archived']).toValue(),
			]).toValue();
			assert.deepEqual(result, {
				op: 'or',
				content: [
					{ op: 'not-in', content: { fieldName: 'status', value: ['deleted'] } },
					{ op: 'not-in', content: { fieldName: 'status', value: ['archived'] } },
				],
			});
		});

		test('merges all filters on the same field under and', () => {
			const result = SqonBuilder.all('tags', ['urgent']).all('tags', ['reviewed']).toValue();
			assert.deepEqual(result, { op: 'all', content: { fieldName: 'tags', value: ['urgent', 'reviewed'] } });
		});

		test('keeps all filters on the same field separate under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.all('tags', ['urgent']).toValue(),
				SqonBuilder.all('tags', ['reviewed']).toValue(),
			]).toValue();
			assert.deepEqual(result, {
				op: 'or',
				content: [
					{ op: 'all', content: { fieldName: 'tags', value: ['urgent'] } },
					{ op: 'all', content: { fieldName: 'tags', value: ['reviewed'] } },
				],
			});
		});

		test('keeps the greater gt value under and', () => {
			const a = SqonBuilder.gt('age', 10);
			const b = SqonBuilder.gt('age', 20);
			const result = a.and(b.toValue()).toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 20 } });
		});

		test('keeps the lesser gt value under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.gt('age', 20).toValue(),
				SqonBuilder.gt('age', 10).toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 10 } });
		});

		test('keeps the greater gte value under and', () => {
			const result = SqonBuilder.gte('age', 10).and(SqonBuilder.gte('age', 20).toValue()).toValue();
			assert.deepEqual(result, { op: 'gte', content: { fieldName: 'age', value: 20 } });
		});

		test('keeps the lesser lt value under and', () => {
			const result = SqonBuilder.lt('age', 100).and(SqonBuilder.lt('age', 65).toValue()).toValue();
			assert.deepEqual(result, { op: 'lt', content: { fieldName: 'age', value: 65 } });
		});

		test('keeps the greater lt value under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.lt('age', 65).toValue(),
				SqonBuilder.lt('age', 100).toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'lt', content: { fieldName: 'age', value: 100 } });
		});

		test('keeps the lesser lte value under and', () => {
			const result = SqonBuilder.lte('age', 100).and(SqonBuilder.lte('age', 65).toValue()).toValue();
			assert.deepEqual(result, { op: 'lte', content: { fieldName: 'age', value: 65 } });
		});

		// Date bounds are the ordinary shape of a range filter on a `date` field. Two YYYY-MM-DD bounds
		// compare by text, which is their date order, rather than by numeric coercion, which would
		// corrupt a non-numeric bound.
		test('keeps the later gt date under and', () => {
			const result = SqonBuilder.gt('diagnosed', '2020-01-01')
				.and(SqonBuilder.gt('diagnosed', '2021-06-15').toValue())
				.toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'diagnosed', value: '2021-06-15' } });
		});

		test('keeps the earlier gt date under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.gt('diagnosed', '2021-06-15').toValue(),
				SqonBuilder.gt('diagnosed', '2020-01-01').toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'diagnosed', value: '2020-01-01' } });
		});

		test('keeps the earlier lte date under and', () => {
			const result = SqonBuilder.lte('diagnosed', '2021-01-01')
				.and(SqonBuilder.lte('diagnosed', '2020-01-01').toValue())
				.toValue();
			assert.deepEqual(result, { op: 'lte', content: { fieldName: 'diagnosed', value: '2020-01-01' } });
		});

		test('keeps the later lte date under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.lte('diagnosed', '2020-01-01').toValue(),
				SqonBuilder.lte('diagnosed', '2021-01-01').toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'lte', content: { fieldName: 'diagnosed', value: '2021-01-01' } });
		});

		test('merges date bounds a client supplied directly, not only builder-composed ones', () => {
			const result = SqonBuilder.from({
				op: 'and',
				content: [
					{ op: 'lte', content: { fieldName: 'diagnosed', value: '2021-01-01' } },
					{ op: 'lte', content: { fieldName: 'diagnosed', value: '2020-01-01' } },
				],
			}).toValue();
			assert.deepEqual(result, { op: 'lte', content: { fieldName: 'diagnosed', value: '2020-01-01' } });
		});

		// On the numeric and date fields range ops apply to, only identical bounds, two numbers or two
		// YYYY-MM-DD dates have an order the search engine is certain to share. Any other pair sorts by
		// the field's mapping, which the reducer cannot see, so both clauses are kept: that is always
		// correct, since the engine applies each one.
		test('keeps both range filters for date strings in a format other than YYYY-MM-DD', () => {
			const result = SqonBuilder.gt('diagnosed', '12/31/2020')
				.and(SqonBuilder.gt('diagnosed', '01/02/2021').toValue())
				.toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'gt', content: { fieldName: 'diagnosed', value: '12/31/2020' } },
					{ op: 'gt', content: { fieldName: 'diagnosed', value: '01/02/2021' } },
				],
			});
		});

		test('keeps both range filters for string bounds that are not dates', () => {
			const result = SqonBuilder.gt('label', 'alpha').and(SqonBuilder.gt('label', 'beta').toValue()).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'gt', content: { fieldName: 'label', value: 'alpha' } },
					{ op: 'gt', content: { fieldName: 'label', value: 'beta' } },
				],
			});
		});

		test('keeps both range filters when numbers are written as strings', () => {
			const result = SqonBuilder.gte('age', '18').and(SqonBuilder.gte('age', '5').toValue()).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'gte', content: { fieldName: 'age', value: '18' } },
					{ op: 'gte', content: { fieldName: 'age', value: '5' } },
				],
			});
		});

		test('keeps both range filters for numbers written as strings under or', () => {
			const result = SqonBuilder.or([
				SqonBuilder.gt('age', '13').toValue(),
				SqonBuilder.gt('age', '5').toValue(),
			]).toValue();
			assert.deepEqual(result, {
				op: 'or',
				content: [
					{ op: 'gt', content: { fieldName: 'age', value: '13' } },
					{ op: 'gt', content: { fieldName: 'age', value: '5' } },
				],
			});
		});

		test('keeps both range filters when one bound is a number and the other a quoted number', () => {
			// A slider sends a number while a filter restored from a URL sends the same kind of bound as text.
			const result = SqonBuilder.gte('age', 18).and(SqonBuilder.gte('age', '5').toValue()).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'gte', content: { fieldName: 'age', value: 18 } },
					{ op: 'gte', content: { fieldName: 'age', value: '5' } },
				],
			});
		});

		test('merges two identical range bounds whatever their form', () => {
			const result = SqonBuilder.lte('released', 'now-6M')
				.and(SqonBuilder.lte('released', 'now-6M').toValue())
				.toValue();
			assert.deepEqual(result, { op: 'lte', content: { fieldName: 'released', value: 'now-6M' } });
		});

		test('keeps both range filters for date math', () => {
			const result = SqonBuilder.lte('released', 'now-6M')
				.and(SqonBuilder.lte('released', 'now-1d').toValue())
				.toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'lte', content: { fieldName: 'released', value: 'now-6M' } },
					{ op: 'lte', content: { fieldName: 'released', value: 'now-1d' } },
				],
			});
		});

		test('keeps both range filters for datetimes, whose text order need not match their time order', () => {
			// 12:00 at +05:00 is 07:00 UTC, earlier than 10:00 UTC, though it sorts later as text.
			const result = SqonBuilder.lte('released', '2024-01-01T12:00:00+05:00')
				.and(SqonBuilder.lte('released', '2024-01-01T10:00:00Z').toValue())
				.toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'lte', content: { fieldName: 'released', value: '2024-01-01T12:00:00+05:00' } },
					{ op: 'lte', content: { fieldName: 'released', value: '2024-01-01T10:00:00Z' } },
				],
			});
		});

		test('keeps both range filters when a YYYY-MM-DD bound names a day that does not exist', () => {
			// Under or a merge keeps the looser bound, so a wrong one would silently drop the invalid day.
			const result = SqonBuilder.or([
				SqonBuilder.gt('diagnosed', '2024-02-30').toValue(),
				SqonBuilder.gt('diagnosed', '2024-01-01').toValue(),
			]).toValue();
			assert.deepEqual(result, {
				op: 'or',
				content: [
					{ op: 'gt', content: { fieldName: 'diagnosed', value: '2024-02-30' } },
					{ op: 'gt', content: { fieldName: 'diagnosed', value: '2024-01-01' } },
				],
			});
		});

		test('keeps both range filters when the two bounds cannot be ordered against each other', () => {
			const result = SqonBuilder.gt('age', 30).and(SqonBuilder.gt('age', '2020-01-01').toValue()).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'gt', content: { fieldName: 'age', value: 30 } },
					{ op: 'gt', content: { fieldName: 'age', value: '2020-01-01' } },
				],
			});
		});

		test('unwraps a single-item and-combination to the item itself', () => {
			const inner = SqonBuilder.in('status', ['active']).toValue();
			const result = SqonBuilder.and([inner]).toValue();
			assert.deepEqual(result, inner);
		});

		test('keeps both between filters on the same field (non-reducible)', () => {
			const result = SqonBuilder.between('age', [18, 40])
				.and(SqonBuilder.between('age', [30, 65]).toValue())
				.toValue();
			const content = (result as { content: unknown[] }).content;
			assert.equal(result.op, 'and');
			assert.equal(content.length, 2);
		});

		test('removes empty inner combinations', () => {
			const result = SqonBuilder.and([
				SqonBuilder.empty().toValue(),
				SqonBuilder.in('status', ['active']).toValue(),
			]).toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active'] } });
		});

		test('a match-none leaf survives alongside an empty combination that gets pruned', () => {
			// Only the empty *combination* is pruned; a leaf, match-none or otherwise, never is.
			const denyLeaf = { op: 'in', content: { fieldName: 'study', value: [] } };
			const result = SqonBuilder.and([SqonBuilder.empty().toValue(), denyLeaf]).toValue();
			assert.deepEqual(result, denyLeaf);
		});

		test('merges a same-field filter nested inside a single-item wrapper, in one pass', () => {
			const a = { op: 'and', content: [{ op: 'some-not-in', content: { fieldName: 'a', value: ['1'] } }] };
			const b = { op: 'and', content: [{ op: 'some-not-in', content: { fieldName: 'a', value: ['2'] } }] };
			const result = SqonBuilder.from({ op: 'and', content: [a, b] }).toValue();
			assert.deepEqual(result, { op: 'some-not-in', content: { fieldName: 'a', value: ['1', '2'] } });
		});

		test('SqonBuilder.from(a).and(b) merges a same-field filter regardless of nesting', () => {
			const a = { op: 'and', content: [{ op: 'some-not-in', content: { fieldName: 'a', value: ['1'] } }] };
			const b = { op: 'and', content: [{ op: 'some-not-in', content: { fieldName: 'a', value: ['2'] } }] };
			const result = SqonBuilder.from(a).and(b).toValue();
			assert.deepEqual(result, { op: 'some-not-in', content: { fieldName: 'a', value: ['1', '2'] } });
		});

		test('reduceSqon is idempotent: a second pass changes nothing a first pass already reduced', () => {
			const nested = {
				op: 'and',
				content: [
					{ op: 'and', content: [{ op: 'some-not-in', content: { fieldName: 'a', value: ['1'] } }] },
					{ op: 'and', content: [{ op: 'some-not-in', content: { fieldName: 'a', value: ['2'] } }] },
				],
			};
			const once = SqonBuilder.from(nested).toValue();
			const twice = reduceSqon(once);
			assert.deepEqual(twice, once);
		});

		test('merges a same-field filter across a sibling that only becomes a leaf via its own internal merge', () => {
			// A child collapsing to a leaf via its own merge must still be offered to the parent's
			// same-field merge check, not folded in unmerged.
			const nested = {
				op: 'and',
				content: [
					{
						op: 'and',
						content: [
							{ op: 'some-not-in', content: { fieldName: 's', value: ['x'] } },
							{ op: 'some-not-in', content: { fieldName: 's', value: ['y'] } },
						],
					},
					{ op: 'some-not-in', content: { fieldName: 's', value: ['z'] } },
				],
			};
			const once = SqonBuilder.from(nested).toValue();
			assert.deepEqual(once, { op: 'some-not-in', content: { fieldName: 's', value: ['x', 'y', 'z'] } });
			assert.deepEqual(reduceSqon(once), once);
		});

		test('preserves the pivot on a single-item pivoted group nested inside another combination', () => {
			const pivoted = {
				op: 'and',
				content: [{ op: 'in', content: { fieldName: 'a', value: ['1'] } }],
				pivot: 'donors',
			};
			const result = SqonBuilder.from({
				op: 'and',
				content: [pivoted, { op: 'in', content: { fieldName: 'b', value: ['2'] } }],
			}).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [pivoted, { op: 'in', content: { fieldName: 'b', value: ['2'] } }],
			});
		});

		test('deduplicates a merged value array that stays part of a combination', () => {
			// A merge result promoted to a bare leaf gets deduplicated by reduceSqon's leaf branch; one
			// that stays inside a combination (kept alive here by a third clause on a different field)
			// bypasses that branch, so mergeIntoExisting's result must already be deduplicated.
			const nested = {
				op: 'and',
				content: [
					{ op: 'some-not-in', content: { fieldName: 'a', value: ['1', '2'] } },
					{ op: 'some-not-in', content: { fieldName: 'a', value: ['2'] } },
					{ op: 'in', content: { fieldName: 'b', value: ['x'] } },
				],
			};
			const once = SqonBuilder.from(nested).toValue();
			assert.deepEqual(once, {
				op: 'and',
				content: [
					{ op: 'some-not-in', content: { fieldName: 'a', value: ['1', '2'] } },
					{ op: 'in', content: { fieldName: 'b', value: ['x'] } },
				],
			});
			assert.deepEqual(reduceSqon(once), once);
		});

		test('does not merge same-field filters under not, of any op', () => {
			// A `not`'s children are each negated independently (De Morgan): merging them like an
			// `and`'s children solves a different query. Two `not-in` clauses would need to become an
			// `in` of their *intersection*, not a `not-in` of their union, a flip none of the merge
			// rules perform, so refusing to merge here is the only correct behaviour.
			const notIn = {
				op: 'not',
				content: [
					{ op: 'not-in', content: { fieldName: 'a', value: ['2', '3'] } },
					{ op: 'not-in', content: { fieldName: 'a', value: ['1'] } },
				],
			};
			assert.deepEqual(SqonBuilder.from(notIn).toValue(), notIn);

			const inOp = {
				op: 'not',
				content: [
					{ op: 'in', content: { fieldName: 'a', value: ['1'] } },
					{ op: 'in', content: { fieldName: 'a', value: ['2'] } },
				],
			};
			assert.deepEqual(SqonBuilder.from(inOp).toValue(), inOp);

			const gt = {
				op: 'not',
				content: [
					{ op: 'gt', content: { fieldName: 'age', value: 10 } },
					{ op: 'gt', content: { fieldName: 'age', value: 20 } },
				],
			};
			assert.deepEqual(SqonBuilder.from(gt).toValue(), gt);
		});

		test('deduplicates values within an in filter', () => {
			const result = SqonBuilder.in('status', ['active', 'active', 'pending']).toValue();
			// Duplicates within a single filter's value array are removed
			const content = (result as { content: { value: unknown[] } }).content;
			assert.equal(content.value.filter((v) => v === 'active').length, 1);
		});
	});

	// An empty group means every document, wherever it sits and whatever its pivot. Removing one
	// leaves the meaning unchanged only directly under and, so that is the one place it goes.
	suite('empty groups', () => {
		const study = { op: 'in', content: { fieldName: 'study', value: ['a'] } } as const;
		const site = { op: 'in', content: { fieldName: 'site', value: ['b'] } } as const;
		const emptyGroup = (op: 'and' | 'not' | 'or', pivot?: string) => ({
			op,
			content: [],
			...(pivot !== undefined && { pivot }),
		});

		test('removes an empty and directly under and, since and with everything changes nothing', () => {
			assert.deepEqual(reduceSqon({ op: 'and', content: [study, emptyGroup('and')] }), study);
		});

		test('removes a pivoted empty and directly under and, since a pivot on an empty group has no effect', () => {
			assert.deepEqual(reduceSqon({ op: 'and', content: [study, emptyGroup('and', 'donors')] }), study);
		});

		test('keeps an empty or under or, since or with everything matches everything', () => {
			const sqon = { op: 'or', content: [study, emptyGroup('or')] };
			assert.deepEqual(reduceSqon(sqon), sqon);
		});

		test('keeps an empty and or not under or', () => {
			for (const op of ['and', 'not'] as const) {
				const sqon = { op: 'or', content: [study, emptyGroup(op)] };
				assert.deepEqual(reduceSqon(sqon), sqon);
			}
		});

		test('keeps an empty or or not under and', () => {
			for (const op of ['or', 'not'] as const) {
				const sqon = { op: 'and', content: [study, emptyGroup(op)] };
				assert.deepEqual(reduceSqon(sqon), sqon);
			}
		});

		test('keeps every empty group under not, since not of everything matches nothing', () => {
			for (const op of ['and', 'or', 'not'] as const) {
				const beside = { op: 'not', content: [study, emptyGroup(op)] };
				const alone = { op: 'not', content: [emptyGroup(op)] };
				assert.deepEqual(reduceSqon(beside), beside);
				assert.deepEqual(reduceSqon(alone), alone);
			}
		});

		test('keeps an empty group inside a not that sits under and', () => {
			const sqon = { op: 'and', content: [study, { op: 'not', content: [emptyGroup('or')] }] };
			assert.deepEqual(reduceSqon(sqon), sqon);
		});

		test('keeps an empty group at the root as it is', () => {
			for (const op of ['and', 'or', 'not'] as const) {
				assert.deepEqual(reduceSqon(emptyGroup(op)), emptyGroup(op));
			}
		});

		test('the same filter given to from() keeps an empty or under or', () => {
			const sqon = { op: 'or', content: [study, emptyGroup('or')] };
			assert.deepEqual(SqonBuilder.from(sqon).toValue(), sqon);
		});

		test('or() builds on no clause from the empty start', () => {
			assert.deepEqual(SqonBuilder.or([study, site]).toValue(), { op: 'or', content: [study, site] });
			assert.deepEqual(SqonBuilder.empty().or(study).toValue(), study);
		});

		test('an empty group given to from() is no filter yet, whatever its op or pivot, so or() builds on no clause', () => {
			for (const op of ['and', 'or', 'not'] as const) {
				for (const pivot of [undefined, 'donors']) {
					assert.deepEqual(SqonBuilder.from(emptyGroup(op, pivot)).or(study).toValue(), study);
				}
			}
		});

		test('a builder emptied by removing its only filter builds on no clause again', () => {
			assert.deepEqual(SqonBuilder.in('study', ['a']).removeFilter('study').or(site).toValue(), site);
		});

		test('removing the last clause of an unpivoted and or or leaves no clause to build on', () => {
			for (const op of ['and', 'or'] as const) {
				// Given a group of this op without a pivot, holding one filter, which the builder reduces to that filter
				const group = { op, content: [study] };

				// When that filter is removed, by each removal method, and another is added under or
				// Then the other filter is the whole result
				assert.deepEqual(SqonBuilder.from(group).removeFilter('study').or(site).toValue(), site);
				assert.deepEqual(SqonBuilder.from(group).removeFilter('study', 'in', ['a']).or(site).toValue(), site);
				assert.deepEqual(SqonBuilder.from(group).removeExactFilter(study).or(site).toValue(), site);
			}
		});
	});

	suite('setFilter()', () => {
		test('replaces an existing filter with the same field and op', () => {
			const result = SqonBuilder.in('status', ['active']).setFilter('status', 'in', ['pending']).toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['pending'] } });
		});

		test('adds a new filter when no match exists', () => {
			const result = SqonBuilder.in('status', ['active']).setFilter('type', 'in', ['sample']).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
					{ op: 'in', content: { fieldName: 'type', value: ['sample'] } },
				],
			});
		});

		test('replaces a matching filter inside a group', () => {
			const initial = SqonBuilder.in('status', ['active']).gt('age', 18);
			const result = initial.setFilter('age', 'gt', 25).toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'status', value: ['active'] } },
					{ op: 'gt', content: { fieldName: 'age', value: 25 } },
				],
			});
		});

		test('sets a between filter', () => {
			const result = SqonBuilder.setFilter('age', 'between', [18, 65]).toValue();
			assert.deepEqual(result, { op: 'between', content: { fieldName: 'age', value: [18, 65] } });
		});

		test('does not replace a pivoted filter on the same field and op, adds a sibling instead', () => {
			const pivoted = { op: 'in', content: { fieldName: 'donors.age', value: [10] }, pivot: 'donors' };
			const result = SqonBuilder.from({ op: 'and', content: [pivoted] })
				.setFilter('donors.age', 'in', [20])
				.toValue();
			assert.deepEqual(result, {
				op: 'and',
				content: [pivoted, { op: 'in', content: { fieldName: 'donors.age', value: [20] } }],
			});
		});

		suite('a null pivot is no pivot', () => {
			test('replaces the only filter of an and root whose pivot is null', () => {
				// Given an and root with a null pivot, holding gender F alone
				const sqon = {
					content: [{ content: { fieldName: 'gender', value: ['F'] }, op: 'in' }],
					op: 'and',
					pivot: null,
				};

				// When gender is set to F or M
				const result = SqonBuilder.from(sqon).setFilter('gender', 'in', ['F', 'M']).toValue();

				// Then one condition remains, on gender, matching either value: F alone no longer has to hold
				const conditionsOf = (node: SqonNode): SqonNode[] =>
					isGroupNode(node) ? node.content.flatMap(conditionsOf) : [node];
				assert.deepEqual(
					conditionsOf(result).map(({ content, op }) => ({ content, op })),
					[{ content: { fieldName: 'gender', value: ['F', 'M'] }, op: 'in' }],
				);
			});

			test('replaces the filter on the field inside an and root whose pivot is null', () => {
				// Given an and root with a null pivot, holding gender F and study A
				const sqon = {
					content: [
						{ content: { fieldName: 'gender', value: ['F'] }, op: 'in' },
						{ content: { fieldName: 'study', value: ['A'] }, op: 'in' },
					],
					op: 'and',
					pivot: null,
				};

				// When gender is set to F or M
				const result = SqonBuilder.from(sqon).setFilter('gender', 'in', ['F', 'M']).toValue();

				// Then the gender filter is replaced in place, so either value matches
				assert.deepEqual(result, {
					content: [
						{ content: { fieldName: 'gender', value: ['F', 'M'] }, op: 'in' },
						{ content: { fieldName: 'study', value: ['A'] }, op: 'in' },
					],
					op: 'and',
					pivot: null,
				});
			});

			test('replaces a filter whose own pivot is null inside an and root', () => {
				// Given an and root holding a gender F filter with a null pivot, and study A
				const sqon = {
					content: [
						{ content: { fieldName: 'gender', value: ['F'] }, op: 'in', pivot: null },
						{ content: { fieldName: 'study', value: ['A'] }, op: 'in' },
					],
					op: 'and',
				};

				// When gender is set to F or M
				const result = SqonBuilder.from(sqon).setFilter('gender', 'in', ['F', 'M']).toValue();

				// Then that filter is the one replaced, rather than kept beside the new one
				assert.deepEqual(result, {
					content: [
						{ content: { fieldName: 'gender', value: ['F', 'M'] }, op: 'in' },
						{ content: { fieldName: 'study', value: ['A'] }, op: 'in' },
					],
					op: 'and',
				});
			});

			test('replaces a root filter whose pivot is null', () => {
				// Given a root that is one gender F filter with a null pivot
				const sqon = { content: { fieldName: 'gender', value: ['F'] }, op: 'in', pivot: null };

				// When gender is set to F or M
				const result = SqonBuilder.from(sqon).setFilter('gender', 'in', ['F', 'M']).toValue();

				// Then the root is the new filter alone
				assert.deepEqual(result, { content: { fieldName: 'gender', value: ['F', 'M'] }, op: 'in' });
			});
		});

		suite('a root other than an unpivoted and is one condition beside the new filter', () => {
			const leaf = (fieldName: string, value: (number | string)[]) => ({
				op: 'in',
				content: { fieldName, value },
			});
			const studyOrTier = { op: 'or', content: [leaf('study', ['A']), leaf('tier', ['1'])] };
			const notStudy = { op: 'not', content: [leaf('study', ['A'])] };

			test('narrows a top-level or, requiring the new filter as well', () => {
				// Given a root matching study A or tier 1
				// When a filter on another field is set
				const result = SqonBuilder.from(studyOrTier).setFilter('sex', 'in', ['F']).toValue();

				// Then both the or and the new filter must hold
				assert.deepEqual(result, { op: 'and', content: [studyOrTier, leaf('sex', ['F'])] });
			});

			test('keeps a same-field filter inside a top-level or, and requires the new value beside it', () => {
				// Given a root whose or holds a study filter
				// When the study filter is set
				const result = SqonBuilder.from(studyOrTier).setFilter('study', 'in', ['B']).toValue();

				// Then the or is kept whole, and study B must hold as well
				assert.deepEqual(result, { op: 'and', content: [studyOrTier, leaf('study', ['B'])] });
			});

			test('narrows the or a one-group and reduces to', () => {
				// Given a filter holding one or group and nothing else, which the builder reduces to an or root
				const handle = SqonBuilder.from({ op: 'and', content: [studyOrTier] });

				// When a filter on another field is set
				const result = handle.setFilter('sex', 'in', ['F']).toValue();

				// Then both the or and the new filter must hold
				assert.deepEqual(result, { op: 'and', content: [studyOrTier, leaf('sex', ['F'])] });
			});

			test('narrows a top-level not, keeping its negation', () => {
				// Given a root excluding study A
				// When a filter on another field is set
				const result = SqonBuilder.from(notStudy).setFilter('sex', 'in', ['F']).toValue();

				// Then the exclusion and the new filter must both hold
				assert.deepEqual(result, { op: 'and', content: [notStudy, leaf('sex', ['F'])] });
			});

			test('keeps a same-field filter inside a top-level not negated, and requires the new value beside it', () => {
				// Given a root excluding study A
				// When the study filter is set
				const result = SqonBuilder.from(notStudy).setFilter('study', 'in', ['B']).toValue();

				// Then study A stays excluded, and study B must hold
				assert.deepEqual(result, { op: 'and', content: [notStudy, leaf('study', ['B'])] });
			});

			test('keeps a pivoted and whole, adding the new filter outside its nested scope', () => {
				// Given a root that is an and pivoted on donors
				const pivotedAnd = {
					op: 'and',
					pivot: 'donors',
					content: [leaf('donors.age', [10]), leaf('donors.sex', ['F'])],
				};

				// When a filter on a field inside it is set
				const result = SqonBuilder.from(pivotedAnd).setFilter('donors.age', 'in', [20]).toValue();

				// Then the pivoted and is kept whole, and the new filter sits beside it, unpivoted
				assert.deepEqual(result, { op: 'and', content: [pivotedAnd, leaf('donors.age', [20])] });
			});

			test('gives just the new filter for an or with no clauses', () => {
				// Given an or root whose clauses were all removed
				// When a filter is set
				const result = SqonBuilder.from({ op: 'or', content: [] }).setFilter('sex', 'in', ['F']).toValue();

				// Then the filter is the whole result
				assert.deepEqual(result, leaf('sex', ['F']));
			});
		});
	});

	suite('removeFilter()', () => {
		test('removes all filters on a field when only fieldName is given', () => {
			const result = SqonBuilder.in('status', ['active']).gt('age', 18).removeFilter('status').toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 18 } });
		});

		test('removes a filter matching fieldName and op', () => {
			const result = SqonBuilder.in('status', ['active']).gt('age', 18).removeFilter('age', 'gt').toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active'] } });
		});

		test('removes specific values from an in filter, keeping the rest', () => {
			const result = SqonBuilder.in('status', ['active', 'pending', 'closed'])
				.removeFilter('status', 'in', ['closed'])
				.toValue();
			assert.deepEqual(result, { op: 'in', content: { fieldName: 'status', value: ['active', 'pending'] } });
		});

		test('removes the entire filter when all values are removed', () => {
			const result = SqonBuilder.in('status', ['active'])
				.gt('age', 18)
				.removeFilter('status', 'in', ['active'])
				.toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 18 } });
		});

		test('returns an empty sqon when the only filter is removed', () => {
			const result = SqonBuilder.in('status', ['active']).removeFilter('status').toValue();
			assert.deepEqual(result, { op: 'and', content: [] });
		});

		test('is a no-op when fieldName does not match', () => {
			const before = SqonBuilder.in('status', ['active']).toValue();
			const result = SqonBuilder.in('status', ['active']).removeFilter('type').toValue();
			assert.deepEqual(result, before);
		});

		suite('removes only root conjuncts', () => {
			const status: SqonNode = { content: { fieldName: 'status', value: ['active', 'pending'] }, op: 'in' };
			const sex: SqonNode = { content: { fieldName: 'donors.sex', value: ['F'] }, op: 'in' };
			const removals = [
				['removeFilter(fieldName)', (handle: SqonBuilderHandle) => handle.removeFilter('status')],
				['removeFilter(fieldName, op)', (handle: SqonBuilderHandle) => handle.removeFilter('status', 'in')],
				[
					'removeFilter(fieldName, op, value)',
					(handle: SqonBuilderHandle) => handle.removeFilter('status', 'in', ['active', 'pending']),
				],
				[
					'removeExactFilter(filter)',
					(handle: SqonBuilderHandle) => handle.removeExactFilter(status as SqonFieldFilter),
				],
			] as const;
			const wholeRoots: readonly (readonly [string, SqonNode])[] = [
				['an or', { content: [status, sex], op: 'or' }],
				['a not', { content: [status], op: 'not' }],
				['a pivoted and', { content: [status, sex], op: 'and', pivot: 'donors' }],
				['a pivoted or', { content: [status, sex], op: 'or', pivot: 'donors' }],
			];

			for (const [method, remove] of removals) {
				test(`${method} removes a matching conjunct of an and without a pivot`, () => {
					// Given a root and, without a pivot, holding the filter and another
					const handle = SqonBuilder.from({ content: [status, sex], op: 'and' });

					// When the filter is removed
					const result = remove(handle).toValue();

					// Then the other conjunct remains alone
					assert.deepEqual(result, sex);
				});

				test(`${method} removes a matching root leaf, leaving no filter`, () => {
					// Given a root that is the filter itself
					// When the filter is removed
					const result = remove(SqonBuilder.from(status)).toValue();

					// Then no filter remains
					assert.deepEqual(result, { content: [], op: 'and' });
				});

				for (const [shape, root] of wholeRoots) {
					test(`${method} leaves ${shape} at the root whole`, () => {
						// Given a root of this shape, holding the filter
						const handle = SqonBuilder.from(root);

						// When the filter is removed
						const result = remove(handle).toValue();

						// Then the root is unchanged
						assert.deepEqual(result, root);
					});
				}
			}

			test('removeFilter leaves a matching filter nested in a conjunct of the root and', () => {
				// Given a root and holding an or that holds the filter
				const root: SqonNode = { content: [sex, { content: [status, sex], op: 'or' }], op: 'and' };

				// When the filter is removed
				const result = SqonBuilder.from(root).removeFilter('status').toValue();

				// Then the root is unchanged
				assert.deepEqual(result, root);
			});
		});

		suite('removing values', () => {
			const deny: SqonNode = { content: { fieldName: 'study', value: [] }, op: 'in' };
			const sex: SqonNode = { content: { fieldName: 'sex', value: ['F'] }, op: 'in' };

			test('removes a filter when the call names every value it holds, and more', () => {
				// Given an in filter on status holding active and pending, beside another filter
				const handle = SqonBuilder.in('status', ['active', 'pending']).and(sex);

				// When active, pending and closed are removed from it
				const result = handle.removeFilter('status', 'in', ['active', 'pending', 'closed']).toValue();

				// Then the filter is gone, and the other filter remains alone
				assert.deepEqual(result, sex);
			});

			test('removes a root filter when the call names every value it holds, and more', () => {
				// Given a root all filter holding a and b
				// When a, b and c are removed from it
				const result = SqonBuilder.all('tags', ['a', 'b'])
					.removeFilter('tags', 'all', ['a', 'b', 'c'])
					.toValue();

				// Then no filter remains
				assert.deepEqual(result, { content: [], op: 'and' });
			});

			test('keeps the values of an all filter that the call does not name', () => {
				// Given an all filter holding a and b
				// When a is removed from it
				const result = SqonBuilder.all('tags', ['a', 'b']).removeFilter('tags', 'all', ['a']).toValue();

				// Then it requires b alone
				assert.deepEqual(result, { content: { fieldName: 'tags', value: ['b'] }, op: 'all' });
			});

			test('removes a range filter when the call names its bound, and keeps it otherwise', () => {
				// Given a gt filter on age and a between filter on weight
				const handle = SqonBuilder.gt('age', 18).between('weight', [1, 5]);

				// When the gt bound is named, and one bound of the between
				const result = handle
					.removeFilter('age', 'gt', [18, 30])
					.removeFilter('weight', 'between', [1])
					.toValue();

				// Then the gt filter is gone, and the between keeps both its bounds
				assert.deepEqual(result, { content: { fieldName: 'weight', value: [1, 5] }, op: 'between' });
			});

			const valueLists: string[][] = [['x'], []];

			for (const values of valueLists) {
				test(`never removes a match-none filter by naming values, here ${JSON.stringify(values)}`, () => {
					// Given a match-none filter on study, at the root and beside another filter
					// When values are removed from it
					const atRoot = SqonBuilder.from(deny).removeFilter('study', 'in', values).toValue();
					const besideAnother = SqonBuilder.from(deny).and(sex).removeFilter('study', 'in', values).toValue();

					// Then it stays, still matching nothing
					assert.deepEqual(atRoot, deny);
					assert.deepEqual(besideAnother, { content: [deny, sex], op: 'and' });
				});
			}

			test('removes a match-none filter when the call names its field, with or without its op', () => {
				// Given a match-none filter on study beside another filter
				const handle = SqonBuilder.from(deny).and(sex);

				// When the filter on study is removed by field, and by field and op
				// Then the other filter remains alone
				assert.deepEqual(handle.removeFilter('study').toValue(), sex);
				assert.deepEqual(handle.removeFilter('study', 'in').toValue(), sex);
			});

			test('leaves a filter unchanged when the call names none of its values', () => {
				// Given an in filter on status
				// When a value it does not hold is removed
				const result = SqonBuilder.in('status', ['active']).removeFilter('status', 'in', ['closed']).toValue();

				// Then the filter is unchanged
				assert.deepEqual(result, { content: { fieldName: 'status', value: ['active'] }, op: 'in' });
			});
		});
	});

	suite('removeExactFilter()', () => {
		test('removes a filter that exactly matches op, fieldName, and value', () => {
			const filter = { op: 'in' as const, content: { fieldName: 'status', value: ['active'] } };
			const result = SqonBuilder.in('status', ['active']).gt('age', 18).removeExactFilter(filter).toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 18 } });
		});

		test('is a no-op when the filter value does not match (order-independent)', () => {
			const filter = { op: 'in' as const, content: { fieldName: 'status', value: ['pending'] } };
			const before = SqonBuilder.in('status', ['active']).toValue();
			const result = SqonBuilder.in('status', ['active']).removeExactFilter(filter).toValue();
			assert.deepEqual(result, before);
		});

		test('matches array values regardless of order', () => {
			const filter = { op: 'in' as const, content: { fieldName: 'status', value: ['b', 'a'] } };
			const result = SqonBuilder.in('status', ['a', 'b']).gt('age', 18).removeExactFilter(filter).toValue();
			assert.deepEqual(result, { op: 'gt', content: { fieldName: 'age', value: 18 } });
		});

		test('returns an empty sqon when the only node matches', () => {
			const filter = { op: 'in' as const, content: { fieldName: 'status', value: ['active'] } };
			const result = SqonBuilder.in('status', ['active']).removeExactFilter(filter).toValue();
			assert.deepEqual(result, { op: 'and', content: [] });
		});

		test('refuses a filter that is not a field filter, with a TypeError naming the rule', () => {
			// Given a builder holding one filter
			const handle = SqonBuilder.in('status', ['active']);

			// When asked to remove a wildcard filter, or nothing
			const removeWildcard = () =>
				handle.removeExactFilter(SqonBuilder.wildcard('name', 'jo*').toValue() as never);
			const removeNothing = () => handle.removeExactFilter(undefined as never);

			// Then each call is refused
			assert.throws(removeWildcard, { message: /fieldName/, name: 'TypeError' });
			assert.throws(removeNothing, { message: /fieldName/, name: 'TypeError' });
		});
	});

	suite('refusals', () => {
		const LIST_METHODS = ['in', 'notIn', 'someNotIn', 'all'] as const;
		const RANGE_METHODS = ['gt', 'gte', 'lt', 'lte'] as const;

		test('all refuses an empty value list, with a RangeError naming the rule', () => {
			// Given no values
			// When an all filter is built from them, directly or through setFilter
			// Then each call is refused
			assert.throws(() => SqonBuilder.all('tags', []), { message: /at least one value/, name: 'RangeError' });
			assert.throws(() => SqonBuilder.setFilter('tags', 'all', []), RangeError);
		});

		test('every list method refuses a value that is not a string, a finite number or a boolean', () => {
			for (const method of LIST_METHODS) {
				for (const value of [
					null,
					undefined,
					Number.NaN,
					Number.POSITIVE_INFINITY,
					{},
					new Date('2024-01-01'),
				]) {
					// Given a value SqonSchema refuses
					// When a filter is built holding it
					// Then the call is refused
					assert.throws(() => SqonBuilder[method]('study', [value] as never), {
						message: /string, a finite number or a boolean/,
						name: 'TypeError',
					});
				}
			}
		});

		test('every leaf method refuses a fieldName that is not a non-empty string', () => {
			for (const fieldName of ['', null, undefined, 5]) {
				// Given a fieldName SqonSchema refuses
				const calls = [
					...LIST_METHODS.map((method) => () => SqonBuilder[method](fieldName as never, ['a'])),
					...RANGE_METHODS.map((method) => () => SqonBuilder[method](fieldName as never, 1)),
					() => SqonBuilder.between(fieldName as never, [1, 2]),
					() => SqonBuilder.setFilter(fieldName as never, 'in', ['a']),
					() => SqonBuilder.matchNothing(fieldName as never),
				];

				// When a filter is built on it
				// Then every call is refused
				for (const call of calls) {
					assert.throws(call, { message: /fieldName must be a non-empty string/, name: 'TypeError' });
				}
			}
		});

		test('wildcard refuses a filter with no field, an empty field name or an empty pattern', () => {
			// Given field names and patterns SqonSchema refuses, or a pattern that matches nothing useful
			// When a wildcard filter is built from them
			// Then each call is refused
			assert.throws(() => SqonBuilder.wildcard([], 'jo*'), { message: /fieldNames/, name: 'TypeError' });
			assert.throws(() => SqonBuilder.wildcard('', 'jo*'), { message: /fieldNames/, name: 'TypeError' });
			assert.throws(() => SqonBuilder.wildcard(['name', ''], 'jo*'), TypeError);
			assert.throws(() => SqonBuilder.wildcard('name', ''), { message: /pattern/, name: 'TypeError' });
			assert.throws(() => SqonBuilder.wildcard('name', null as never), { message: /pattern/, name: 'TypeError' });
		});

		test('setFilter refuses an op that is not a field operator it builds', () => {
			for (const op of ['wildcard', 'and', 'bogus']) {
				// Given an op setFilter does not build
				// When a filter is set with it
				// Then the call is refused
				assert.throws(() => SqonBuilder.setFilter('study', op as 'in', ['a']), {
					message: /setFilter's op/,
					name: 'TypeError',
				});
			}
		});

		test('and(), or() and not() refuse content SqonSchema refuses, naming the rule', () => {
			const refused = [
				{ content: { fieldName: 'tags', value: [] }, op: 'all' },
				{ content: { field: 'study', value: ['a'] }, op: 'in' },
				{ content: {}, op: 'unknown' },
				null,
			];

			for (const method of ['and', 'or', 'not'] as const) {
				for (const content of refused) {
					// Given a node SqonSchema refuses
					// When it is combined into a builder, alone or beside a valid node
					// Then the call is refused with a SqonReadError naming the rule
					assert.throws(() => SqonBuilder.in('study', ['a'])[method](content as never), SqonReadError);
					assert.throws(
						() => SqonBuilder.empty()[method]([SqonBuilder.in('site', ['b']).toValue(), content as never]),
						SqonReadError,
					);
				}
			}
		});

		test('and(), or() and not() refuse a pivot that is neither a string nor null', () => {
			for (const method of ['and', 'or', 'not'] as const) {
				// Given a pivot SqonSchema refuses
				// When content is combined under it
				// Then the call is refused
				assert.throws(
					() => SqonBuilder.in('study', ['a'])[method](SqonBuilder.in('site', ['b']).toValue(), 5 as never),
					{
						message: /pivot/,
					},
				);
			}
		});

		test('refuses a combination nesting deeper than SqonSchema allows, naming the limit', () => {
			// Given the deepest chain of nots SqonSchema accepts
			const nest = (node: SqonNode): SqonNode => ({ content: [node], op: 'not' });
			const deepest = (node: SqonNode): SqonNode => (checkSqonDepth(nest(node)) ? deepest(nest(node)) : node);
			const deep = deepest({ content: { fieldName: 'study', value: ['a'] }, op: 'in' });

			// When it is combined beside another filter, which nests it one group deeper
			const combine = () => SqonBuilder.in('site', ['b']).and(deep);

			// Then the call is refused, naming the limit
			assert.equal(SqonSchema.safeParse(deep).success, true);
			assert.throws(combine, { message: /at most 128 JSON levels/, name: 'RangeError' });
		});
	});

	suite('range bounds given as a Date', () => {
		const date = new Date('2024-01-02T03:04:05.006Z');

		test('every range method builds a valid Date as its ISO 8601 string', () => {
			for (const method of ['gt', 'gte', 'lt', 'lte'] as const) {
				// Given a valid Date
				// When a range filter is built on it
				const result = SqonBuilder[method]('diagnosed', date).toValue();

				// Then the bound is the date's ISO 8601 string, which SqonSchema accepts
				assert.deepEqual(result, {
					content: { fieldName: 'diagnosed', value: '2024-01-02T03:04:05.006Z' },
					op: method,
				});
				assert.equal(SqonSchema.safeParse(result).success, true);
			}
		});

		test('between and setFilter build valid Dates as ISO 8601 strings', () => {
			// Given two valid Dates
			const later = new Date('2025-01-01T00:00:00.000Z');

			// When a between filter is built on them, and a gte filter set on one
			const between = SqonBuilder.between('diagnosed', [date, later]).toValue();
			const set = SqonBuilder.setFilter('diagnosed', 'gte', date).toValue();

			// Then each bound is the date's ISO 8601 string
			assert.deepEqual(between, {
				content: { fieldName: 'diagnosed', value: ['2024-01-02T03:04:05.006Z', '2025-01-01T00:00:00.000Z'] },
				op: 'between',
			});
			assert.deepEqual(set, {
				content: { fieldName: 'diagnosed', value: '2024-01-02T03:04:05.006Z' },
				op: 'gte',
			});
		});

		test('refuses an invalid Date as a range bound', () => {
			// Given a Date holding no time
			const invalid = new Date('not a date');

			// When a range filter is built on it
			// Then the call is refused
			assert.throws(() => SqonBuilder.gt('diagnosed', invalid), RangeError);
			assert.throws(() => SqonBuilder.between('diagnosed', [invalid, date]), RangeError);
		});
	});

	suite('SqonBuilderHandle type', () => {
		test('can be used to type a variable holding a builder instance', () => {
			const b: SqonBuilderHandle = SqonBuilder.in('status', ['active']);
			assert.ok(b.toValue());
		});
	});
});
