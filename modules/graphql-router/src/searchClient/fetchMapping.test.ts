import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import {
	NESTING_PREFIX_NOT_FOUND_ERROR_NAME,
	ROOT_FIELD_NAME_CONFLICT_ERROR_NAME,
} from './classifyCatalogueFailureReason.js';
import { getIndexMapping, getIndexMappingWithRootFields, resolveRootFields, unwrapMapping } from './fetchMapping.js';
import type { SearchClient } from './types.js';

suite('unwrapMapping', () => {
	test('returns the mapping unchanged when no nestingPrefix is configured', () => {
		const mapping = { bmi: { type: 'float' } };

		assert.equal(unwrapMapping(mapping), mapping);
	});

	test('returns undefined unchanged when there is no mapping to unwrap', () => {
		assert.equal(unwrapMapping(undefined, 'data'), undefined);
	});

	test('unwraps a single-level nesting prefix, promoting its properties to the top level', () => {
		const mapping = {
			data: {
				type: 'object',
				properties: {
					bmi: { type: 'float' },
					submitter_donor_id: { type: 'keyword' },
				},
			},
		};

		const result = unwrapMapping(mapping, 'data');

		assert.deepEqual(result, {
			bmi: { type: 'float' },
			submitter_donor_id: { type: 'keyword' },
		});
	});

	test('walks down through a dotted, multi-level nesting prefix', () => {
		const mapping = {
			envelope: {
				properties: {
					payload: {
						properties: {
							bmi: { type: 'float' },
						},
					},
				},
			},
		};

		const result = unwrapMapping(mapping, 'envelope.payload');

		assert.deepEqual(result, { bmi: { type: 'float' } });
	});

	test('throws a NestingPrefixNotFoundError when the configured prefix is not found', () => {
		const mapping = { bmi: { type: 'float' } };

		assert.throws(
			() => unwrapMapping(mapping, 'data'),
			(error: unknown) => error instanceof Error && error.name === NESTING_PREFIX_NOT_FOUND_ERROR_NAME,
		);
	});
});

suite('getIndexMapping', () => {
	const buildSearchClient = (mappingProperties: Record<string, unknown>): SearchClient =>
		({
			cat: {
				aliases: async () => ({ body: [] }),
			},
			indices: {
				getMapping: async () => ({
					body: { donor: { mappings: { properties: mappingProperties } } },
				}),
			},
		}) as unknown as SearchClient;

	test('unwraps a nested mapping when nestingPrefix is configured', async () => {
		const searchClient = buildSearchClient({
			data: { properties: { bmi: { type: 'float' } } },
		});

		const mapping = await getIndexMapping({ nestingPrefix: 'data', searchClient, esIndex: 'donor' });

		assert.deepEqual(mapping, { bmi: { type: 'float' } });
	});

	test('leaves an already-flat mapping unchanged when no nestingPrefix is configured', async () => {
		const searchClient = buildSearchClient({ bmi: { type: 'float' } });

		const mapping = await getIndexMapping({ searchClient, esIndex: 'donor' });

		assert.deepEqual(mapping, { bmi: { type: 'float' } });
	});

	test('still drops the reserved "id" field after unwrapping a nested mapping', async () => {
		const searchClient = buildSearchClient({
			data: { properties: { id: { type: 'keyword' }, bmi: { type: 'float' } } },
		});

		const mapping = await getIndexMapping({ nestingPrefix: 'data', searchClient, esIndex: 'donor' });

		assert.deepEqual(mapping, { bmi: { type: 'float' } });
	});

	test('propagates a NestingPrefixNotFoundError when the configured prefix does not match the real mapping', async () => {
		const searchClient = buildSearchClient({ bmi: { type: 'float' } });

		await assert.rejects(
			getIndexMapping({ nestingPrefix: 'data', searchClient, esIndex: 'donor' }),
			(error: unknown) => error instanceof Error && error.name === NESTING_PREFIX_NOT_FOUND_ERROR_NAME,
		);
	});
});

/** Every top-level field beside the envelope, listed: the catalogue exposes all of them, as before `rootFields` existed. */
const rootsOf = (mapping: Record<string, unknown>) => Object.keys(mapping).filter((name) => name !== 'data');

suite('resolveRootFields', () => {
	const rejectsWith = (fn: () => unknown, pattern: RegExp) =>
		assert.throws(fn, (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error.name, ROOT_FIELD_NAME_CONFLICT_ERROR_NAME);
			assert.match(error.message, pattern);
			return true;
		});

	test('lists every root field it is given, each a top-level property beside the envelope', () => {
		// Given a record with an envelope data and root fields systemId and organization
		const mapping = {
			data: { properties: { bmi: { type: 'float' } } },
			organization: { type: 'keyword' },
			systemId: { type: 'keyword' },
		};

		// When the root fields are resolved under the data prefix
		// Then they are systemId and organization, in mapping order
		assert.deepEqual(resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }).rootFieldNames, [
			'organization',
			'systemId',
		]);
	});

	test('adds each root field to the unwrapped fields under its _name, beside the envelope fields', () => {
		// Given the same record
		const mapping = {
			data: { properties: { bmi: { type: 'float' } } },
			systemId: { type: 'keyword' },
		};

		// When the root fields are resolved
		// Then the fields hold bmi and _systemId, so the schema exposes _systemId
		assert.deepEqual(resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }).fields, {
			bmi: { type: 'float' },
			_systemId: { type: 'keyword' },
		});
	});

	test('adds each root object field under its _name with its sub-fields intact', () => {
		// Given a root field organization that is an object
		const mapping = {
			data: { properties: { bmi: { type: 'float' } } },
			organization: { properties: { name: { type: 'keyword' } } },
		};

		// When the root fields are resolved
		// Then _organization carries its sub-fields
		assert.deepEqual(resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }).fields._organization, {
			properties: { name: { type: 'keyword' } },
		});
	});

	test('refuses a root field that starts with an underscore, naming the field', () => {
		// Given a root field _systemId, which would expose a name reserved by GraphQL
		const mapping = { data: { properties: {} }, _systemId: { type: 'keyword' } };

		// When the root fields are resolved
		// Then the catalogue is refused, naming the field
		rejectsWith(() => resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }), /_systemId/);
	});

	test('refuses a root field that starts with a digit, naming the field', () => {
		// Given a root field 1x, which would collide with the rule that turns envelope field 1x into _1x
		const mapping = { data: { properties: {} }, '1x': { type: 'keyword' } };

		// When the root fields are resolved
		// Then the catalogue is refused, naming the field
		rejectsWith(() => resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }), /1x/);
	});

	test('refuses a root field whose exposed name is an engine metadata field, such as id becoming _id', () => {
		// Given a root field id, which would expose _id, the engine's own id
		const mapping = { data: { properties: {} }, id: { type: 'keyword' } };

		// When the root fields are resolved
		// Then the catalogue is refused, naming the field and the metadata field it would shadow
		rejectsWith(() => resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }), /"id".*_id|_id.*"id"/s);
	});

	test('refuses a root field whose exposed name an envelope field already has', () => {
		// Given an envelope field _systemId beside a root field systemId
		const mapping = {
			data: { properties: { _systemId: { type: 'keyword' } } },
			systemId: { type: 'keyword' },
		};

		// When the root fields are resolved
		// Then the catalogue is refused, naming the field
		rejectsWith(() => resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }), /systemId/);
	});
});

suite('getIndexMappingWithRootFields', () => {
	const buildSearchClient = (properties: Record<string, unknown>) =>
		({
			cat: { aliases: async () => ({ body: [] }) },
			indices: {
				getMapping: async ({ index }: { index: string }) => ({
					body: { [index]: { mappings: { properties } } },
				}),
			},
		}) as unknown as SearchClient;

	test('returns the root field names alongside the unwrapped mapping that exposes them', async () => {
		// Given an enveloped index with a root field systemId
		const searchClient = buildSearchClient({
			data: { properties: { bmi: { type: 'float' } } },
			systemId: { type: 'keyword' },
		});

		// When the mapping is fetched with the data prefix
		const { mapping, rootFieldNames } = await getIndexMappingWithRootFields({
			nestingPrefix: 'data',
			rootFields: ['systemId'],
			searchClient,
			esIndex: 'donor',
		});

		// Then the root field is named and exposed as _systemId
		assert.deepEqual(rootFieldNames, ['systemId']);
		assert.deepEqual(mapping, { bmi: { type: 'float' }, _systemId: { type: 'keyword' } });
	});
});

suite('resolveRootFields: copy_to, sanitized collisions and reserved id', () => {
	test('drops copy_to from a root field exposed beside an envelope', () => {
		// Given a root field file_id that copies to a root field, beside an envelope
		const mapping = {
			data: { properties: { bmi: { type: 'float' } } },
			file_autocomplete: { type: 'keyword' },
			file_id: { type: 'keyword', copy_to: ['file_autocomplete'] },
		};

		// When the root fields are resolved under the data prefix
		const { fields } = resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) });

		// Then the exposed _file_id carries no copy_to
		assert.deepEqual(fields._file_id, { type: 'keyword' });
	});

	test('refuses, under a prefix, a root field whose GraphQL name sanitizes onto an envelope field', () => {
		// Given an envelope field _a_b beside a root field a-b, whose exposed name sanitizes to _a_b
		const mapping = {
			data: { properties: { _a_b: { type: 'keyword' } } },
			'a-b': { type: 'keyword' },
		};

		// When the root fields are resolved under the data prefix
		// Then the catalogue is refused, naming the field, rather than failing the schema build
		assert.throws(
			() => resolveRootFields(mapping, 'data', { rootFields: rootsOf(mapping) }),
			(error: unknown) =>
				error instanceof Error &&
				error.name === ROOT_FIELD_NAME_CONFLICT_ERROR_NAME &&
				/"a-b"/.test(error.message),
		);
	});
});

suite('a catalogue without a nestingPrefix', () => {
	test('exposes no underscore names: the mapping comes back unchanged, copy_to and all', () => {
		// Given a flat mapping with a copy_to field and a numeric field
		const mapping = {
			bmi: { type: 'float' },
			file_id: { type: 'keyword', copy_to: ['file_autocomplete'] },
			file_autocomplete: { type: 'keyword' },
		};

		// When the root fields are resolved without a prefix
		// Then there are no root fields, and the fields are the mapping as it was
		assert.deepEqual(resolveRootFields(mapping, undefined), {
			rootFieldNames: [],
			unlistedRootFieldNames: [],
			fields: mapping,
		});
	});

	test('fetches the mapping with no root fields, dropping only the reserved id as before', async () => {
		// Given a flat index with a reserved id and a systemId
		const searchClient = {
			cat: { aliases: async () => ({ body: [] }) },
			indices: {
				getMapping: async ({ index }: { index: string }) => ({
					body: {
						[index]: {
							mappings: {
								properties: {
									bmi: { type: 'float' },
									id: { type: 'keyword' },
									systemId: { type: 'keyword' },
								},
							},
						},
					},
				}),
			},
		} as unknown as SearchClient;

		// When the mapping is fetched with no prefix
		const { mapping, rootFieldNames } = await getIndexMappingWithRootFields({
			searchClient,
			esIndex: 'correlation',
		});

		// Then no root fields are named, and the mapping is the flat one without id
		assert.deepEqual(rootFieldNames, []);
		assert.deepEqual(mapping, { bmi: { type: 'float' }, systemId: { type: 'keyword' } });
	});
});
