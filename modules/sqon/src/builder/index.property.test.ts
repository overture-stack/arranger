import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { SqonBuilder } from '#builder/index.js';
import type { SqonBuilderHandle } from '#builder/index.js';
import { SqonReadError } from '#reader/errors.js';
import { SqonSchema } from '#schema/index.js';
import type { SqonNode } from '#schema/index.js';

/**
 * Generated builder calls, each with arguments drawn from values SqonSchema accepts and values it refuses: empty
 * or missing field names, `null`, `NaN`, infinite numbers, objects, valid and invalid `Date`s, empty lists and
 * patterns, ops outside SQON's field operators, pivots that are not strings, and nodes SqonSchema refuses.
 */

/** One call on a builder, and a label for it in a counterexample. */
type BuilderCall = Readonly<{ apply: (handle: SqonBuilderHandle) => SqonBuilderHandle; label: string }>;

const LIST_METHODS = ['all', 'in', 'notIn', 'someNotIn'] as const;
const RANGE_METHODS = ['gt', 'gte', 'lt', 'lte'] as const;
const FIELD_OPS = ['all', 'between', 'gt', 'gte', 'in', 'lt', 'lte', 'not-in', 'some-not-in'] as const;

const fieldName = fastCheck.oneof(
	{ weight: 6, arbitrary: fastCheck.constantFrom('a', 'p.x', 'p.q.y') },
	{ weight: 1, arbitrary: fastCheck.constantFrom<unknown>('', null, undefined, 5) },
);

const scalar = fastCheck.oneof(
	fastCheck.constantFrom('1', '2', '2024-01-01'),
	fastCheck.integer({ max: 4, min: -1 }),
	fastCheck.boolean(),
);

const anyValue = fastCheck.oneof(
	{ weight: 6, arbitrary: scalar },
	{
		weight: 1,
		arbitrary: fastCheck.constantFrom<unknown>(
			'',
			null,
			undefined,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			{},
			new Date('2024-01-01T00:00:00.000Z'),
			new Date('not a date'),
		),
	},
);

const valueOrList = fastCheck.oneof(anyValue, fastCheck.array(anyValue, { maxLength: 3 }));

const pivot = fastCheck.constantFrom<unknown>(undefined, undefined, 'p', 'p.q', '', null, 5);

const validLeaf: fastCheck.Arbitrary<SqonNode> = fastCheck.oneof(
	fastCheck.record({
		content: fastCheck.record({
			fieldName: fastCheck.constantFrom('a', 'p.x'),
			value: fastCheck.array(scalar, { maxLength: 2 }),
		}),
		op: fastCheck.constantFrom('in' as const, 'not-in' as const, 'some-not-in' as const),
	}),
	fastCheck.record({
		content: fastCheck.record({
			fieldName: fastCheck.constantFrom('a', 'p.x'),
			value: fastCheck.array(scalar, { maxLength: 2, minLength: 1 }),
		}),
		op: fastCheck.constant('all' as const),
		pivot: fastCheck.option(fastCheck.constant('p'), { nil: undefined }),
	}),
	fastCheck.record({
		content: fastCheck.record({ fieldName: fastCheck.constantFrom('a', 'p.x'), value: fastCheck.integer() }),
		op: fastCheck.constantFrom('gt' as const, 'gte' as const, 'lt' as const, 'lte' as const),
	}),
	fastCheck.record({
		content: fastCheck.record({
			fieldNames: fastCheck.constant<string[]>(['a', 'p.x']),
			value: fastCheck.constant('x*'),
		}),
		op: fastCheck.constant('wildcard' as const),
	}),
);

const validNode: fastCheck.Arbitrary<SqonNode> = fastCheck.letrec<{ group: SqonNode; node: SqonNode }>((tie) => ({
	group: fastCheck.record({
		content: fastCheck.array(tie('node'), { maxLength: 3 }),
		op: fastCheck.constantFrom('and' as const, 'not' as const, 'or' as const),
		pivot: fastCheck.option(fastCheck.constantFrom('p', 'p.q'), { nil: undefined }),
	}),
	node: fastCheck.oneof({ depthSize: 'small' }, validLeaf, tie('group')),
})).node;

const refusedNode = fastCheck.constantFrom<unknown>(
	{ content: { fieldName: 'a', value: [] }, op: 'all' },
	{ content: { field: 'a', value: ['1'] }, op: 'in' },
	{ content: { fieldName: 'a', value: [null] }, op: 'in' },
	{ content: [], op: 'xor' },
	null,
);

const content = fastCheck.oneof(
	{ weight: 4, arbitrary: validNode },
	{ weight: 2, arbitrary: fastCheck.array(validNode, { maxLength: 3 }) },
	{ weight: 1, arbitrary: refusedNode },
	{ weight: 1, arbitrary: fastCheck.tuple(validNode, refusedNode) },
);

const listCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(fastCheck.constantFrom(...LIST_METHODS), fieldName, valueOrList)
	.map(([method, name, value]) => ({
		apply: (handle) => handle[method](name as never, value as never),
		label: `${method}(${String(name)}, ${String(value)})`,
	}));

const rangeCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(fastCheck.constantFrom(...RANGE_METHODS), fieldName, valueOrList)
	.map(([method, name, value]) => ({
		apply: (handle) => handle[method](name as never, value as never),
		label: `${method}(${String(name)}, ${String(value)})`,
	}));

const betweenCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(fieldName, fastCheck.oneof(fastCheck.tuple(anyValue, anyValue), valueOrList))
	.map(([name, value]) => ({
		apply: (handle) => handle.between(name as never, value as never),
		label: `between(${String(name)}, ${String(value)})`,
	}));

const wildcardCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(
		fastCheck.oneof(fieldName, fastCheck.array(fieldName, { maxLength: 2 })),
		fastCheck.constantFrom<unknown>('x*', 'jo', '', null),
	)
	.map(([names, value]) => ({
		apply: (handle) => handle.wildcard(names as never, value as never),
		label: `wildcard(${String(names)}, ${String(value)})`,
	}));

const combinationCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(fastCheck.constantFrom('and' as const, 'not' as const, 'or' as const), content, pivot)
	.map(([method, nodes, nodePivot]) => ({
		apply: (handle) => handle[method](nodes as never, nodePivot as never),
		label: `${method}(${JSON.stringify(nodes)}, ${String(nodePivot)})`,
	}));

const setFilterCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(fieldName, fastCheck.constantFrom<unknown>(...FIELD_OPS, 'wildcard', 'bogus'), valueOrList)
	.map(([name, op, value]) => ({
		apply: (handle) => handle.setFilter(name as never, op as never, value as never),
		label: `setFilter(${String(name)}, ${String(op)}, ${String(value)})`,
	}));

const removeFilterCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.tuple(
		fieldName,
		fastCheck.constantFrom<unknown>(undefined, ...FIELD_OPS),
		fastCheck.option(valueOrList, { nil: undefined }),
	)
	.map(([name, op, value]) => ({
		apply: (handle) => handle.removeFilter(name as never, op as never, value as never),
		label: `removeFilter(${String(name)}, ${String(op)}, ${String(value)})`,
	}));

const removeExactFilterCall: fastCheck.Arbitrary<BuilderCall> = fastCheck
	.oneof(validLeaf, refusedNode)
	.map((filter) => ({
		apply: (handle) => handle.removeExactFilter(filter as never),
		label: `removeExactFilter(${JSON.stringify(filter)})`,
	}));

const builderCall = fastCheck.oneof(
	listCall,
	rangeCall,
	betweenCall,
	wildcardCall,
	combinationCall,
	setFilterCall,
	removeFilterCall,
	removeExactFilterCall,
);

const ENGINE_ERROR = /^Cannot |is not (a function|iterable|defined)|undefined|of null/;

/** Whether `error` is one of the builder's own refusals, naming the rule broken, rather than a crash. */
const isRefusal = (error: unknown): boolean =>
	(error instanceof TypeError || error instanceof RangeError || error instanceof SqonReadError) &&
	error.message.length > 0 &&
	!ENGINE_ERROR.test(error.message);

/** The handle after `call`, or the handle before it when the call is refused. */
const applyOrRefuse = (handle: SqonBuilderHandle, call: BuilderCall): SqonBuilderHandle => {
	try {
		return call.apply(handle);
	} catch (error) {
		assert.ok(isRefusal(error), `${call.label} threw something other than a refusal: ${String(error)}`);
		return handle;
	}
};

suite('SqonBuilder (property-based)', () => {
	test('every builder call returns SQON that SqonSchema accepts, or throws a refusal naming the rule', () => {
		fastCheck.assert(
			fastCheck.property(
				fastCheck.oneof(fastCheck.constant(undefined), validNode),
				fastCheck.array(builderCall, { maxLength: 6, minLength: 1 }),
				(start, calls) => {
					// Given a builder, empty or holding a valid SQON
					const initial = start === undefined ? SqonBuilder.empty() : SqonBuilder.from(start);

					// When each call is made in turn, on the builder the last successful call returned
					calls.reduce((handle, call) => {
						const next = applyOrRefuse(handle, call);

						// Then every value a call returns is SQON that SqonSchema accepts
						assert.equal(SqonSchema.safeParse(next.toValue()).success, true, call.label);
						return next;
					}, initial);
				},
			),
			{ numRuns: 2000 },
		);
	});
});
