import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { readSqon, SqonBuilder, SqonReadError } from '@overture-stack/sqon';

import { SCHEMA_REFUSED_FILTERS, schemaRefusalOf } from '#sqonSchemaRefusals.fixture.js';

import { AccessControlError } from './AccessControlError.js';
import includeEverything from './includeEverything.js';
import { type BroadPart, broadPartOf, requireServerSideFilter } from './requireServerSideFilter.js';

/** The refusal `requireServerSideFilter` throws for `filter`, failing the test on any other outcome. */
const refusalOf = (filter: unknown): AccessControlError => {
	try {
		requireServerSideFilter(filter);
	} catch (error) {
		return error instanceof AccessControlError ? error : assert.fail(`threw ${String(error)}`);
	}

	return assert.fail('requireServerSideFilter accepted the filter');
};

/** The `SqonReadError` a refusal carries as its cause, failing the test where it carries none. */
const schemaCauseOf = (refusal: AccessControlError): SqonReadError =>
	refusal.cause instanceof SqonReadError ? refusal.cause : assert.fail(`no SqonReadError cause: ${refusal.message}`);

suite("requireServerSideFilter holds a server-side filter to SQON's schema", () => {
	for (const [description, filter] of SCHEMA_REFUSED_FILTERS) {
		test(`refuses ${description} as an access-control failure, naming the rule it broke and where`, () => {
			// Given a server-side filter holding the shape the title names, and the schema's refusal of it
			const schemaRefusal = schemaRefusalOf(filter);

			// When the filter is required
			const refusal = refusalOf(filter);

			// Then the refusal states the schema's rule and where it was broken, with the schema's refusal as its cause
			assert.ok(refusal.message.includes(schemaRefusal.message), refusal.message);
			assert.deepEqual(
				{ location: schemaCauseOf(refusal).location, problem: schemaCauseOf(refusal).problem },
				{ location: schemaRefusal.location, problem: schemaRefusal.problem },
			);
		});
	}

	test('tells the callback how to deny and how to allow a request, beside the rule its filter broke', () => {
		// Given a server-side filter holding null in a value list
		const filter = { content: { fieldName: 'study', value: [null] }, op: 'in' };

		// When it is refused
		const { message } = refusalOf(filter);

		// Then the refusal advises a filter that matches nothing for a denial, and includeEverything(context) to allow
		assert.match(message, /matches nothing/);
		assert.match(message, /includeEverything\(context\)/);
	});

	test("names none of the filter's fields or values", () => {
		// Given a server-side filter whose range bound is null, beside a clause naming a field and value of its own
		const filter = {
			content: [
				{ content: { fieldName: 'consent_tier', value: ['CONTROLLED-7'] }, op: 'in' },
				{ content: { fieldName: 'enrolment_age', value: null }, op: 'gte' },
			],
			op: 'and',
		};

		// When it is refused
		const { message } = refusalOf(filter);

		// Then the message places the problem without repeating anything the filter holds
		assert.match(message, /content\[1\]/);
		assert.doesNotMatch(message, /consent_tier|CONTROLLED-7|enrolment_age/);
	});

	for (const [description, absent] of [
		['undefined', undefined],
		['null', null],
	] as const) {
		test(`refuses ${description} as no filter at all, with the schema's refusal as its cause`, () => {
			// Given a callback that returned nothing
			// When its result is required
			const refusal = refusalOf(absent);

			// Then the refusal says a filter is required for every request, its cause the schema's refusal of the root
			assert.match(refusal.message, /server-side filter is required/);
			assert.equal(schemaCauseOf(refusal).problem, 'node');
		});
	}
});

suite('requireServerSideFilter applies the filters a callback returns to allow or deny a request', () => {
	const ALLOW_AND_DENY: [string, unknown][] = [
		['includeEverything', includeEverything(undefined)],
		['matchNothing', SqonBuilder.matchNothing('study').toValue()],
	];

	for (const [description, filter] of ALLOW_AND_DENY) {
		test(`${description}'s filter follows SQON's schema`, () => {
			// Given the filter
			// When the schema reads it, Then it is accepted
			assert.doesNotThrow(() => readSqon(filter));
		});

		test(`returns ${description}'s filter as given`, () => {
			// Given the filter
			// When it is required, Then the same value is returned
			assert.equal(requireServerSideFilter(filter), filter);
		});
	}
});

suite('requireServerSideFilter refuses parts the schema accepts that would match broadly', () => {
	for (const [description, filter, refusalPattern] of [
		["an empty 'and' at the root", { content: [], op: 'and' }, /empty 'and' combination at the root/],
		[
			"an empty 'or' beside a clause",
			{
				content: [
					{ content: { fieldName: 'study', value: ['A'] }, op: 'in' },
					{ content: [], op: 'or' },
				],
				op: 'and',
			},
			/empty 'or' combination at content\[1\]/,
		],
		[
			'a range with an empty value list',
			{ content: { fieldName: 'age', value: [] }, op: 'gte' },
			/no bound at the root/,
		],
	] as const) {
		test(`refuses ${description}`, () => {
			// Given a filter the schema accepts, holding the part the title names
			assert.doesNotThrow(() => readSqon(filter));

			// When it is required
			const refusal = refusalOf(filter);

			// Then it is refused for the part, with no schema refusal as its cause
			assert.match(refusal.message, refusalPattern);
			assert.equal(refusal.cause, undefined);
		});
	}
});

suite(
	'broadPartOf names the kind and position of each part that would match broadly, whatever the schema accepts',
	() => {
		const STUDY_A = { content: { fieldName: 'study', value: ['A'] }, op: 'in' };
		const listLike = { length: 0, map: () => [], reduce: (_reducer: unknown, initial: unknown) => initial };

		const CASES: [string, unknown, BroadPart][] = [
			['a root that is not a SQON node', undefined, { kind: 'node', operator: undefined, position: 'the root' }],
			[
				'a null entry beside a clause',
				{ content: [STUDY_A, null], op: 'and' },
				{ kind: 'node', operator: undefined, position: 'content[1]' },
			],
			[
				'a hole in a combination',
				{ content: [STUDY_A, ,], op: 'or' },
				{ kind: 'node', operator: undefined, position: 'content[1]' },
			],
			[
				'a combination whose content is not a list',
				{ content: [STUDY_A, { content: listLike, op: 'and' }], op: 'and' },
				{ kind: 'node', operator: 'and', position: 'content[1]' },
			],
			[
				'a clause keyed by field rather than fieldName',
				{ content: [STUDY_A, { content: { field: 'study', value: ['A'] }, op: 'in' }], op: 'and' },
				{ kind: 'field', operator: 'in', position: 'content[1]', usesField: true },
			],
			[
				'a clause naming no field at all',
				{ content: { value: ['A'] }, op: 'in' },
				{ kind: 'field', operator: 'in', position: 'the root', usesField: false },
			],
			[
				'a not-in with no value list',
				{ content: [STUDY_A, { content: { fieldName: 'study' }, op: 'not-in' }], op: 'and' },
				{ kind: 'value', operator: 'not-in', position: 'content[1]' },
			],
			[
				'a some-not-in whose value is null',
				{ content: { fieldName: 'study', value: null }, op: 'some-not-in' },
				{ kind: 'value', operator: 'some-not-in', position: 'the root' },
			],
			[
				'an all with no values',
				{ content: [STUDY_A, { content: { fieldName: 'study', value: [] }, op: 'all' }], op: 'and' },
				{ kind: 'all', operator: 'all', position: 'content[1]' },
			],
			[
				'a range with an empty value list',
				{ content: [STUDY_A, { content: { fieldName: 'age', value: [] }, op: 'gte' }], op: 'and' },
				{ kind: 'range', operator: 'gte', position: 'content[1]' },
			],
			[
				'a range whose bound is a Date that is not a valid date',
				{ content: { fieldName: 'collected', value: new Date('not a date') }, op: 'lt' },
				{ kind: 'range', operator: 'lt', position: 'the root' },
			],
			[
				'a between whose value is one bare bound',
				{ content: { fieldName: 'age', value: 5 }, op: 'between' },
				{ kind: 'range', operator: 'between', position: 'the root' },
			],
			[
				"an empty 'or' two levels down",
				{ content: [STUDY_A, { content: [STUDY_A, { content: [], op: 'or' }], op: 'and' }], op: 'and' },
				{ kind: 'combination', operator: 'or', position: 'content[1].content[1]' },
			],
			[
				"an empty 'and' at the root",
				{ content: [], op: 'and' },
				{ kind: 'combination', operator: 'and', position: 'the root' },
			],
		];

		for (const [description, filter, expected] of CASES) {
			test(`names ${description} by its kind, operator and position`, () => {
				// Given a filter holding the part the title names
				// When its broad part is found
				const found = broadPartOf(filter);

				// Then it is named by its kind, its operator and where it sits
				assert.deepEqual(found, expected);
			});
		}

		test('counts a valid Date as a range bound', () => {
			// Given a range whose bound is a valid Date
			const filter = { content: { fieldName: 'collected', value: new Date('2024-01-01') }, op: 'gte' };

			// When its broad part is sought, Then there is none
			assert.equal(broadPartOf(filter), undefined);
		});

		test('finds nothing in the filters a callback returns to allow, deny or restrict a request', () => {
			// Given includeEverything's filter, matchNothing's, and a restricting clause
			for (const filter of [includeEverything(undefined), SqonBuilder.matchNothing('study').toValue(), STUDY_A]) {
				// When each one's broad part is sought, Then there is none
				assert.equal(broadPartOf(filter), undefined, JSON.stringify(filter));
			}
		});
	},
);
