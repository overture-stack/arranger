import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { classifyCatalogueFailureReason, catalogueErrorCodes } from './classifyCatalogueFailureReason.js';
import { resolveRootFields } from './fetchMapping.js';

// The envelope under "data" holds age; systemId and organization sit beside it at the top level.
const mappingWithRoots = () => ({
	data: { properties: { age: { type: 'integer' } } },
	systemId: { type: 'keyword' },
	organization: { type: 'keyword' },
});

const refusalOf = (action: () => unknown) => {
	try {
		action();
	} catch (error) {
		return error;
	}
	assert.fail('expected a refusal');
};

suite('resolveRootFields pairing of nestingPrefix and rootFields', () => {
	test('Given nestingPrefix without rootFields, When resolved, Then it refuses naming the rule that both must be set together', () => {
		// Given a prefix and no rootFields
		const error = refusalOf(() => resolveRootFields(mappingWithRoots(), 'data', { catalogue: 'donor' }));

		// Then the refusal is classified by the rule, and its message states it
		const detail = classifyCatalogueFailureReason(error);
		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /nestingPrefix/);
		assert.match(detail.message, /rootFields/);
		assert.match(detail.message, /set together/);
	});

	test('Given rootFields without nestingPrefix, When resolved, Then it refuses naming the same rule', () => {
		const error = refusalOf(() =>
			resolveRootFields(mappingWithRoots(), undefined, { catalogue: 'donor', rootFields: ['systemId'] }),
		);

		const detail = classifyCatalogueFailureReason(error);
		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /set together/);
	});

	test('Given neither setting, When resolved, Then it returns no root fields, listed or unlisted', () => {
		const result = resolveRootFields(mappingWithRoots(), undefined, {});

		assert.deepEqual(result.rootFieldNames, []);
		assert.deepEqual(result.unlistedRootFieldNames, []);
	});
});

suite('resolveRootFields listed names', () => {
	test('Given a listed name absent from the mapping, When resolved, Then it refuses as root_fields_invalid', () => {
		const error = refusalOf(() =>
			resolveRootFields(mappingWithRoots(), 'data', { catalogue: 'donor', rootFields: ['missing'] }),
		);

		const detail = classifyCatalogueFailureReason(error);
		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /missing/);
		assert.match(detail.message, /not a top-level/);
	});

	test('Given the envelope key listed, When resolved, Then it refuses as root_fields_invalid', () => {
		const error = refusalOf(() =>
			resolveRootFields(mappingWithRoots(), 'data', { catalogue: 'donor', rootFields: ['data'] }),
		);

		assert.equal(classifyCatalogueFailureReason(error).code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
	});

	test('Given a name listed twice, When resolved, Then it refuses as root_fields_invalid as a duplicate', () => {
		const error = refusalOf(() =>
			resolveRootFields(mappingWithRoots(), 'data', { catalogue: 'donor', rootFields: ['systemId', 'systemId'] }),
		);

		const detail = classifyCatalogueFailureReason(error);
		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /duplicate/);
	});

	test('Given a listed name starting with a digit, When resolved, Then it refuses under the existing name checks', () => {
		const mapping = { ...mappingWithRoots(), '1x': { type: 'keyword' } };

		const error = refusalOf(() => resolveRootFields(mapping, 'data', { catalogue: 'donor', rootFields: ['1x'] }));

		assert.equal(classifyCatalogueFailureReason(error).code, catalogueErrorCodes.ROOT_FIELD_NAME_CONFLICT);
	});

	test('Given an unlisted name starting with a digit, When resolved, Then it is not refused by the listed-name checks', () => {
		const mapping = { ...mappingWithRoots(), '1x': { type: 'keyword' } };

		const result = resolveRootFields(mapping, 'data', { catalogue: 'donor', rootFields: ['systemId'] });

		assert.deepEqual(result.rootFieldNames, ['systemId']);
		assert.ok(result.unlistedRootFieldNames.includes('1x'));
	});
});

suite('resolveRootFields exposes only listed root fields', () => {
	test('Given systemId listed and organization not, When resolved, Then only _systemId is in the schema fields', () => {
		const result = resolveRootFields(mappingWithRoots(), 'data', { catalogue: 'donor', rootFields: ['systemId'] });

		assert.deepEqual(result.rootFieldNames, ['systemId']);
		assert.deepEqual(result.unlistedRootFieldNames, ['organization']);
		assert.ok(Object.hasOwn(result.fields, '_systemId'));
		assert.equal(Object.hasOwn(result.fields, '_organization'), false);
	});

	test('Given an empty rootFields list, When resolved, Then no underscore root field is exposed', () => {
		const result = resolveRootFields(mappingWithRoots(), 'data', { catalogue: 'donor', rootFields: [] });

		assert.deepEqual(result.rootFieldNames, []);
		assert.deepEqual(result.unlistedRootFieldNames, ['systemId', 'organization']);
		assert.equal(
			Object.keys(result.fields).some((key) => key.startsWith('_')),
			false,
		);
	});
});

suite('resolveRootFields collision check covers unlisted root fields', () => {
	test('Given an envelope field _organization beside an unlisted root organization, When resolved, Then it refuses at startup', () => {
		const mapping = {
			data: { properties: { age: { type: 'integer' }, _organization: { type: 'keyword' } } },
			systemId: { type: 'keyword' },
			organization: { type: 'keyword' },
		};

		const error = refusalOf(() =>
			resolveRootFields(mapping, 'data', { catalogue: 'donor', rootFields: ['systemId'] }),
		);

		const detail = classifyCatalogueFailureReason(error);
		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELD_NAME_CONFLICT);
		assert.match(detail.message, /_organization/);
	});
});

suite('resolveRootFields rejects a rootFields value of the wrong type', () => {
	const refusalCodeOf = (rootFields: unknown, nestingPrefix?: string) =>
		classifyCatalogueFailureReason(
			refusalOf(() =>
				resolveRootFields(mappingWithRoots(), nestingPrefix, {
					catalogue: 'donor',
					rootFields: rootFields as string[],
				}),
			),
		);

	test('Given rootFields as a string, When resolved, Then it refuses as root_fields_invalid naming the array rule', () => {
		const detail = refusalCodeOf('systemId', 'data');

		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /rootFields must be an array of field names/);
	});

	test('Given rootFields as null, When resolved, Then it refuses as root_fields_invalid naming the array rule', () => {
		const detail = refusalCodeOf(null, 'data');

		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /rootFields must be an array of field names/);
	});

	test('Given an array holding a non-string, When resolved, Then it refuses as root_fields_invalid naming the array rule', () => {
		const detail = refusalCodeOf(['systemId', 3], 'data');

		assert.equal(detail.code, catalogueErrorCodes.ROOT_FIELDS_INVALID);
		assert.match(detail.message, /rootFields must be an array of field names/);
	});
});

suite('resolveRootFields refusal wording with or without a catalogue label', () => {
	test('Given no catalogue label, When the pairing is refused, Then the message reads as a sentence about this catalogue', () => {
		const error = refusalOf(() => resolveRootFields(mappingWithRoots(), 'data', {}));

		assert.match((error as Error).message, /^This catalogue sets nestingPrefix without rootFields\./);
	});
});
