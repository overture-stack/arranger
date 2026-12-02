import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';

import { applyNestingPrefix, applyNestingPrefixToSqon, assertListedRootFields, unwrapSource } from './nestingPrefix.js';

const isPlainResolutionError = (error: unknown) =>
	error instanceof Error &&
	!(error instanceof InvalidFilterError) &&
	error.name !== 'InvalidFilterError' &&
	/does not list in rootFields/.test(error.message);

suite('applyNestingPrefix with listed and unlisted root fields', () => {
	test('Given a listed root field, When resolved under a prefix, Then it resolves to its raw name with no prefix', () => {
		// Given a catalogue that lists systemId and not organization
		// When the client's name _systemId is resolved
		const resolved = applyNestingPrefix('_systemId', 'data', ['systemId'], ['organization']);

		// Then it resolves to the root field
		assert.equal(resolved, 'systemId');
	});

	test('Given an unlisted root field, When resolved under a prefix, Then it throws a plain Error naming the field', () => {
		// Given organization is a root field the catalogue does not list
		// When _organization is resolved
		// Then the fail-closed backstop throws a plain Error, never a prefixed data._organization path
		assert.throws(
			() => applyNestingPrefix('_organization', 'data', ['systemId'], ['organization']),
			(error: unknown) =>
				isPlainResolutionError(error) && String((error as Error).message).includes('organization'),
		);
	});

	test('Given an unlisted root field and an empty list of listed ones, When resolved, Then it throws a plain Error', () => {
		assert.throws(
			() => applyNestingPrefix('_systemId', 'data', [], ['systemId']),
			(error: unknown) => isPlainResolutionError(error),
		);
	});

	test('Given a name that is no root field at all, When resolved under a prefix, Then it keeps the envelope prefix', () => {
		assert.equal(applyNestingPrefix('_unknown', 'data', ['systemId'], ['organization']), 'data._unknown');
	});
});

suite('applyNestingPrefixToSqon with an unlisted root field in a server-side filter', () => {
	test('Given a server-side filter on an unlisted root field, When prefixed, Then it throws a plain Error', () => {
		// Given a filter with no client part, as the server side builds it
		const serverSideFilter = { op: 'in', content: { fieldName: '_organization', value: ['x'] } };

		assert.throws(
			() => applyNestingPrefixToSqon(serverSideFilter, 'data', ['systemId'], ['organization']),
			(error: unknown) => isPlainResolutionError(error),
		);
	});
});

suite('assertListedRootFields', () => {
	test('Given a client filter on an unlisted root field at depth, When checked, Then it throws InvalidFilterError naming the field', () => {
		// Given a nested client filter whose leaf names an unlisted root field
		const clientFilter = {
			op: 'and',
			content: [{ op: 'and', content: [{ op: 'in', content: { fieldName: '_organization', value: ['x'] } }] }],
		};

		assert.throws(
			() =>
				assertListedRootFields({
					sqon: clientFilter,
					nestingPrefix: 'data',
					unlistedRootFieldNames: ['organization'],
				}),
			(error: unknown) =>
				error instanceof InvalidFilterError &&
				error.message.includes('_organization') &&
				error.message.includes('not a listed root field'),
		);
	});

	test('Given an unlisted root field in fieldNames, When checked, Then it throws InvalidFilterError', () => {
		assert.throws(
			() =>
				assertListedRootFields({
					sqon: { op: 'filter', content: { fieldNames: ['_systemId', '_organization'], value: 'x' } },
					nestingPrefix: 'data',
					unlistedRootFieldNames: ['organization'],
				}),
			(error: unknown) => error instanceof InvalidFilterError && error.message.includes('_organization'),
		);
	});

	test('Given an unlisted root field as a pivot, When checked, Then it throws InvalidFilterError', () => {
		assert.throws(
			() =>
				assertListedRootFields({
					sqon: { op: 'and', pivot: '_organization.name', content: [] },
					nestingPrefix: 'data',
					unlistedRootFieldNames: ['organization'],
				}),
			(error: unknown) => error instanceof InvalidFilterError && error.message.includes('_organization'),
		);
	});

	test('Given a sort or export field list naming an unlisted root field, When checked, Then it throws InvalidFilterError', () => {
		assert.throws(
			() =>
				assertListedRootFields({
					fieldNames: ['_organization'],
					nestingPrefix: 'data',
					unlistedRootFieldNames: ['organization'],
				}),
			(error: unknown) => error instanceof InvalidFilterError && error.message.includes('_organization'),
		);
	});

	test('Given only listed root fields and plain fields, When checked, Then it passes', () => {
		assert.doesNotThrow(() =>
			assertListedRootFields({
				sqon: { op: 'in', content: { fieldName: '_systemId', value: ['x'] } },
				fieldNames: ['age', '_id'],
				nestingPrefix: 'data',
				unlistedRootFieldNames: ['organization'],
			}),
		);
	});

	test('Given no nestingPrefix, When checked, Then it passes whatever the names', () => {
		assert.doesNotThrow(() =>
			assertListedRootFields({
				fieldNames: ['_organization'],
				nestingPrefix: undefined,
				unlistedRootFieldNames: ['organization'],
			}),
		);
	});
});

suite('unwrapSource with listed root fields', () => {
	test('Given a source holding an unlisted root field, When unwrapped, Then only the listed root field gains its _name alias', () => {
		const source = { data: { age: 40 }, systemId: 'S-1', organization: 'OICR' };

		const unwrapped = unwrapSource(source, 'data', ['systemId']);

		assert.equal(unwrapped?._systemId, 'S-1');
		assert.equal(Object.hasOwn(unwrapped ?? {}, '_organization'), false);
	});
});

suite('unwrapSource drops the top-level keys of unlisted root fields', () => {
	test('Given a source holding an unlisted root field, When unwrapped with that field as unlisted, Then no trace of its value remains', () => {
		const source = { data: { age: 40 }, systemId: 'S-1', organization: 'SECRETORG' };

		const unwrapped = unwrapSource(source, 'data', ['systemId'], ['organization']);

		assert.equal(Object.hasOwn(unwrapped ?? {}, 'organization'), false);
		assert.equal(JSON.stringify(unwrapped).includes('SECRETORG'), false);
	});

	test('Given the same source, When unwrapped, Then the envelope, its fields and the listed root field remain', () => {
		const source = { data: { age: 40 }, systemId: 'S-1', organization: 'SECRETORG' };

		const unwrapped = unwrapSource(source, 'data', ['systemId'], ['organization']);

		assert.deepEqual(unwrapped, { data: { age: 40 }, systemId: 'S-1', age: 40, _systemId: 'S-1' });
	});
});
