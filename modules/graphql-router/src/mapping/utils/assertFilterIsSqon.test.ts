import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { SQON_MAX_DEPTH, SqonReadError } from '@overture-stack/sqon';

import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';

import { assertApplicableFilterIsSqon, assertFilterIsSqon } from './assertFilterIsSqon.js';

/** A value no rule's message may repeat, since a refusal is shown to whoever sent the filter. */
const PRIVATE_VALUE = 'participant-7731';
const PRIVATE_FIELD_NAME = 'donors.private_note';

const leaf = (op: string, content: unknown): { content: unknown; op: string } => ({ content, op });

const deepFreeze = <Value>(value: Value): Value => {
	if (typeof value === 'object' && value !== null) {
		Object.values(value).forEach(deepFreeze);
		Object.freeze(value);
	}

	return value;
};

/** `depth` groups, each holding the next, around one leaf. */
const nestedGroups = (depth: number): unknown =>
	Array.from({ length: depth }).reduce<unknown>(
		(inner) => ({ content: [inner], op: 'and' }),
		leaf('in', { fieldName: 'study', value: ['A'] }),
	);

/** The refusal `act` throws, failing the test when it throws nothing. */
const refusalOf = (act: () => void): unknown => {
	try {
		act();
	} catch (error) {
		return error;
	}

	return assert.fail('expected the filter to be refused');
};

const assertRefusedWith = (refusal: unknown, problem: SqonReadError['problem']): void => {
	assert.ok(refusal instanceof InvalidFilterError, `expected an InvalidFilterError, got ${String(refusal)}`);
	assert.ok(refusal.cause instanceof SqonReadError, 'expected the SqonReadError as its cause');
	assert.equal(refusal.cause.problem, problem);
	assert.equal(refusal.message, refusal.cause.message);
	assert.ok(!refusal.message.includes(PRIVATE_VALUE), `the message repeated a value: ${refusal.message}`);
	assert.ok(!refusal.message.includes(PRIVATE_FIELD_NAME), `the message repeated a field name: ${refusal.message}`);
};

/** Filters a client might send that SQON's schema refuses, each with the problem the refusal names. */
const REFUSED_FILTERS: [string, unknown, SqonReadError['problem']][] = [
	['an all with no values', leaf('all', { fieldName: PRIVATE_FIELD_NAME, value: [] }), 'leaf'],
	['a between with one value', leaf('between', { fieldName: PRIVATE_FIELD_NAME, value: [5] }), 'leaf'],
	['a between with three values', leaf('between', { fieldName: PRIVATE_FIELD_NAME, value: [1, 9, 4] }), 'leaf'],
	['a null value', leaf('in', { fieldName: PRIVATE_FIELD_NAME, value: null }), 'leaf'],
	['null in a value list', leaf('in', { fieldName: PRIVATE_FIELD_NAME, value: [PRIVATE_VALUE, null] }), 'leaf'],
	['an empty fieldName', leaf('in', { fieldName: '', value: [PRIVATE_VALUE] }), 'leaf'],
	['field in place of fieldName', leaf('in', { field: PRIVATE_FIELD_NAME, value: [PRIVATE_VALUE] }), 'leaf'],
	['a null range bound', leaf('gte', { fieldName: PRIVATE_FIELD_NAME, value: null }), 'leaf'],
	['a null range bound beside a number', leaf('gte', { fieldName: PRIVATE_FIELD_NAME, value: [null, 5] }), 'leaf'],
	['a between with a null bound', leaf('between', { fieldName: PRIVATE_FIELD_NAME, value: [null, 50] }), 'leaf'],
	['a leaf whose content is text', leaf('in', PRIVATE_VALUE), 'leaf'],
	['a group whose content is text', leaf('and', PRIVATE_VALUE), 'content'],
	['a wildcard naming no fieldNames', leaf('wildcard', { value: `${PRIVATE_VALUE}*` }), 'leaf'],
	[
		'an unknown operator',
		leaf('nand', [leaf('in', { fieldName: PRIVATE_FIELD_NAME, value: [PRIVATE_VALUE] })]),
		'operator',
	],
	['an operator in capitals', leaf('AND', []), 'operator'],
	['a null child of a group', { content: [null], op: 'and' }, 'node'],
	['a pivot that is a number', { content: [], op: 'and', pivot: 7 }, 'pivot'],
	['a group nested past the depth limit', nestedGroups(SQON_MAX_DEPTH), 'depth'],
];

/** Filters a client sends that SQON's schema accepts. */
const ACCEPTED_FILTERS: [string, unknown][] = [
	['a lone condition at the root', leaf('in', { fieldName: 'study', value: ['A'] })],
	['a lone range at the root', leaf('gte', { fieldName: 'age', value: 40 })],
	['a condition with an alias', leaf('=', { fieldName: 'study', value: 'A' })],
	['the empty filter', { content: [], op: 'and' }],
	[
		'an empty group under or',
		{ content: [leaf('in', { fieldName: 'study', value: ['A'] }), { content: [], op: 'or' }], op: 'or' },
	],
	[
		'a pivoted group holding a negation',
		{
			content: [
				leaf('in', { fieldName: 'donors.sex', value: ['female'] }),
				{ content: [leaf('between', { fieldName: 'donors.age', value: [20, 30] })], op: 'not' },
			],
			op: 'and',
			pivot: 'donors',
		},
	],
	['a wildcard over two fields', leaf('wildcard', { fieldNames: ['name', 'alias'], value: 'mo*' })],
	['an in with no values', leaf('in', { fieldName: 'study', value: [] })],
];

suite("assertFilterIsSqon refuses, as the sender's mistake, a filter SQON's schema refuses", () => {
	for (const [description, filter, problem] of REFUSED_FILTERS) {
		test(`refuses ${description}, naming the rule broken and never a value`, () => {
			// Given a filter holding the shape the title names
			// When it is checked
			const refusal = refusalOf(() => assertFilterIsSqon(filter));

			// Then it is refused as the sender's mistake, with the reader's rule
			assertRefusedWith(refusal, problem);
		});
	}

	test('refuses a filter that is not an object at all', () => {
		// Given values a client could send as a filter that are no SQON node
		const values: unknown[] = [
			null,
			undefined,
			PRIVATE_VALUE,
			42,
			[leaf('in', { fieldName: 'study', value: ['A'] })],
		];

		// When each is checked
		const refusals = values.map((value) => refusalOf(() => assertFilterIsSqon(value)));

		// Then each is refused as a node that is not an object
		refusals.forEach((refusal) => assertRefusedWith(refusal, 'node'));
	});

	test('says where the broken rule sits in a group', () => {
		// Given an and whose second child is a between with one value
		const filter = {
			content: [
				leaf('in', { fieldName: 'study', value: ['A'] }),
				leaf('between', { fieldName: 'age', value: [5] }),
			],
			op: 'and',
		};

		// When it is checked
		const refusal = refusalOf(() => assertFilterIsSqon(filter));

		// Then the refusal names the second child and the value at fault
		assert.ok(refusal instanceof InvalidFilterError);
		assert.ok(refusal.cause instanceof SqonReadError);
		assert.deepEqual(refusal.cause.location, ['content', 1, 'content', 'value']);
		assert.match(refusal.message, /content\[1\]/);
	});

	for (const [description, filter] of ACCEPTED_FILTERS) {
		test(`accepts ${description}`, () => {
			// Given a filter of the shape the title names
			// When it is checked
			// Then nothing is refused
			assert.doesNotThrow(() => assertFilterIsSqon(filter));
		});
	}

	test('leaves the filter as it was', () => {
		// Given a frozen filter
		const filter = deepFreeze({
			content: [leaf('=', { fieldName: 'study', value: 'A' }), { content: [], op: 'or' }],
			op: 'and',
		});
		const copy = structuredClone(filter);

		// When it is checked
		assertFilterIsSqon(filter);

		// Then it is unchanged
		assert.deepEqual(filter, copy);
	});
});

suite('assertApplicableFilterIsSqon follows the one rule every read path applies to a client filter', () => {
	test("refuses a filter naming an operator when SQON's schema refuses it", () => {
		// Given a client filter holding an all with no values
		const clientSideFilter = { content: [leaf('all', { fieldName: 'study', value: [] })], op: 'and' };

		// When it is checked with client filters enabled
		const refusal = refusalOf(() => assertApplicableFilterIsSqon({ clientSideFilter }));

		// Then it is refused as the client's mistake
		assertRefusedWith(refusal, 'leaf');
	});

	test('accepts a lone condition at the root', () => {
		// Given a client filter that is one condition, with no group around it
		const clientSideFilter = leaf('in', { fieldName: 'study', value: ['A'] });

		// When it is checked
		// Then nothing is refused
		assert.doesNotThrow(() => assertApplicableFilterIsSqon({ clientSideFilter }));
	});

	test('refuses none of null, an absent filter and {}, which mean no filter', () => {
		// Given the values a client sends for no filter, {} built with and without a prototype
		const values: unknown[] = [undefined, null, {}, Object.create(null)];

		// When each is checked
		// Then nothing is refused
		values.forEach((clientSideFilter) =>
			assert.doesNotThrow(
				() => assertApplicableFilterIsSqon({ clientSideFilter }),
				JSON.stringify(clientSideFilter),
			),
		);
	});

	test('refuses an object with keys but no operator, naming the operator rule', () => {
		// Given objects a client might send with content, or an empty op, but no operator SQON defines
		const values: unknown[] = [
			{ content: [leaf('in', { fieldName: 'study', value: [PRIVATE_VALUE] })] },
			{ content: [] },
			{ content: [], op: '' },
		];

		// When each is checked
		const refusals = values.map((clientSideFilter) =>
			refusalOf(() => assertApplicableFilterIsSqon({ clientSideFilter })),
		);

		// Then each is refused as the client's mistake, for its operator
		refusals.forEach((refusal) => assertRefusedWith(refusal, 'operator'));
	});

	test('refuses every other value that is not a SQON node, an empty list or text included', () => {
		// Given values that are neither a SQON node nor one of the values meaning no filter
		const values: unknown[] = [[], '', PRIVATE_VALUE, 0, false];

		// When each is checked
		const refusals = values.map((clientSideFilter) =>
			refusalOf(() => assertApplicableFilterIsSqon({ clientSideFilter })),
		);

		// Then each is refused as a node that is not an object
		refusals.forEach((refusal) => assertRefusedWith(refusal, 'node'));
	});

	test('checks nothing where client filters are disabled, since no query applies one', () => {
		// Given values SQON's schema refuses, on a deployment that ignores clients' filters
		const values: unknown[] = [
			leaf('between', { fieldName: 'age', value: [5] }),
			{ content: [leaf('in', { fieldName: 'study', value: ['A'] })] },
			PRIVATE_VALUE,
		];

		// When each is checked
		// Then nothing is refused
		values.forEach((clientSideFilter) =>
			assert.doesNotThrow(
				() => assertApplicableFilterIsSqon({ clientSideFilter, disableClientFilters: true }),
				JSON.stringify(clientSideFilter),
			),
		);
	});
});
