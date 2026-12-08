import assert from 'node:assert/strict';
import { mock, suite, test } from 'node:test';

import type { ExtendedConfigs } from '@overture-stack/arranger-types/configs';

import type { EffectiveExtendedConfigs } from './effectiveConfigs.js';
import {
	extendColumns,
	extendFacets,
	extendFields,
	warnOfIgnoredExtendedDeclarations,
	warnOfIgnoredSortDeclarations,
} from './extendMapping.js';
import type { FieldFromMapping } from './types.js';

suite('extendFacets', () => {
	/** Fixtures carry only the keys each case reads, narrowed here once rather than at every call. */
	const effectiveFields = (entries: Pick<EffectiveExtendedConfigs, 'displayName' | 'displayType' | 'fieldName'>[]) =>
		entries as EffectiveExtendedConfigs[];

	test('matches a facets.json entry against extended fields by its raw dotted path', () => {
		const result = extendFacets(
			{ aggregations: [{ fieldName: 'biomarker.ca19-9_level' }] },
			effectiveFields([
				{ displayName: 'CA19-9 Level', displayType: 'keyword', fieldName: 'biomarker.ca19-9_level' },
			]),
		);

		assert.equal(result.aggregations?.[0]?.displayName, 'CA19-9 Level');
	});

	test('still matches a facets.json entry written in the legacy __-escaped form', () => {
		const result = extendFacets(
			{ aggregations: [{ fieldName: 'biomarker__ca19-9_level' }] },
			effectiveFields([
				{ displayName: 'CA19-9 Level', displayType: 'keyword', fieldName: 'biomarker.ca19-9_level' },
			]),
		);

		assert.equal(result.aggregations?.[0]?.displayName, 'CA19-9 Level');
	});

	test('sanitizes hyphens (not just dots) in the auto-generated default aggregations fieldName', () => {
		const result = extendFacets(
			{ aggregations: [] },
			effectiveFields([
				{ displayName: 'CA19-9 Level', displayType: 'keyword', fieldName: 'biomarker.ca19-9_level' },
			]),
		);

		assert.equal(result.aggregations?.[0]?.fieldName, 'biomarker__ca19_9_level');
	});
});

/**
 * A column's own `isArray` decides how the table renders it, and left out it follows the field's `isArray` in
 * `extended`, `null` included: an undeclared field is not a confirmed single value.
 */
suite("extendColumns, a column's isArray", () => {
	/** Fixtures carry only the keys each case reads, narrowed here once rather than at every call. */
	const effectiveFields = (entries: Pick<EffectiveExtendedConfigs, 'fieldName' | 'isArray'>[]) =>
		entries as EffectiveExtendedConfigs[];

	const isArrayOfColumn = (columnIsArray: boolean | undefined, extendedIsArray: boolean | null) => {
		const providedColumn = columnIsArray === undefined ? {} : { isArray: columnIsArray };

		return extendColumns(
			{ columns: [{ fieldName: 'genes', ...providedColumn }] },
			effectiveFields([{ fieldName: 'genes', isArray: extendedIsArray }]),
		).columns[0]?.isArray;
	};

	test('is honoured over an extended null when true', () => {
		assert.equal(isArrayOfColumn(true, null), true);
	});

	test('is honoured over an extended true when false', () => {
		assert.equal(isArrayOfColumn(false, true), false);
	});

	test('keeps an extended null when the column gives none', () => {
		assert.equal(isArrayOfColumn(undefined, null), null);
	});

	test('follows an extended true when the column gives none', () => {
		assert.equal(isArrayOfColumn(undefined, true), true);
	});
});

/**
 * A field's `type` is the index mapping's to state. Elasticsearch decides storage from it, and
 * `nested` in particular changes how a filter has to be compiled, so a configuration file cannot be
 * allowed to contradict it. `extendFields` already takes `type` from the mapping and never from the
 * file; these pin that and add the warning that tells an operator their declaration does nothing.
 */
suite('extendFields', () => {
	/**
	 * Fixtures carry only the properties each case is about, and a file entry declaring a `type` is
	 * deliberately invalid: that declaration is the input under test. Narrowed here once rather than
	 * at every call.
	 */
	const mappingFields = (entries: { fieldName: string; type: string }[]) => entries as unknown as FieldFromMapping[];
	const fileEntries = (entries: Record<string, unknown>[]) => entries as unknown as ExtendedConfigs[];

	test('takes `type` from the mapping', () => {
		const [field] = extendFields(mappingFields([{ fieldName: 'participants', type: 'nested' }]), []);

		assert.equal(field?.type, 'nested');
	});

	test('ignores a `type` declared in the extended config file, keeping the mapping value', () => {
		const [field] = extendFields(
			mappingFields([{ fieldName: 'participants', type: 'nested' }]),
			fileEntries([{ fieldName: 'participants', type: 'keyword' }]),
		);

		assert.equal(
			field?.type,
			'nested',
			'a file-declared type must not override the mapping, or a nested field compiles as flat',
		);
	});

	test('still applies the display properties from a file entry that also declares a type', () => {
		const [field] = extendFields(
			mappingFields([{ fieldName: 'participants', type: 'nested' }]),
			fileEntries([{ displayName: 'Participants', fieldName: 'participants', type: 'keyword' }]),
		);

		assert.equal(field?.displayName, 'Participants', 'an ignored type must not discard the rest of the entry');
	});

	/** Runs `work` with `process.emitWarning` stubbed, and returns each warning it emitted. */
	const warningsFrom = (work: () => void): { message: string; options: unknown }[] => {
		const emitWarning = mock.method(process, 'emitWarning', () => undefined);

		try {
			work();
			return emitWarning.mock.calls.map((call) => ({
				message: String(call.arguments[0]),
				options: call.arguments[1],
			}));
		} finally {
			emitWarning.mock.restore();
		}
	};

	test('warns that a file-declared type is ignored, naming the field', () => {
		const warnings = warningsFrom(() =>
			warnOfIgnoredExtendedDeclarations(
				mappingFields([{ fieldName: 'participants', type: 'nested' }]),
				fileEntries([{ fieldName: 'participants', type: 'keyword' }]),
			),
		);

		assert.ok(
			warnings.some(({ message }) => message.includes('participants')),
			`expected a warning naming the field, got: ${JSON.stringify(warnings)}`,
		);
	});

	test('warns as a deprecation with its own code, linking the section on keys that have no effect', () => {
		const [warning] = warningsFrom(() =>
			warnOfIgnoredExtendedDeclarations(
				mappingFields([{ fieldName: 'participants', type: 'nested' }]),
				fileEntries([{ fieldName: 'participants', type: 'keyword' }]),
			),
		);

		assert.deepEqual(warning?.options, { code: 'ARRANGER_CONFIG_NO_EFFECT', type: 'DeprecationWarning' });
		assert.match(warning?.message ?? '', /#deprecated-config-keys$/);
	});

	test('reports once for the catalogue, naming every field, rather than once per field', () => {
		const warnings = warningsFrom(() =>
			warnOfIgnoredExtendedDeclarations(
				mappingFields([
					{ fieldName: 'participants', type: 'nested' },
					{ fieldName: 'donors', type: 'nested' },
				]),
				fileEntries([
					{ fieldName: 'participants', type: 'keyword' },
					{ fieldName: 'donors', type: 'keyword' },
				]),
			),
		);

		assert.equal(
			warnings.length,
			1,
			'the fix is one edit to one file, so a per-field warning multiplies noise without adding an action',
		);
		assert.match(warnings[0]?.message ?? '', /participants/);
		assert.match(warnings[0]?.message ?? '', /donors/);
	});

	test('stays silent when no file entry declares a type', () => {
		const warnings = warningsFrom(() =>
			warnOfIgnoredExtendedDeclarations(
				mappingFields([{ fieldName: 'participants', type: 'nested' }]),
				fileEntries([{ displayName: 'Participants', fieldName: 'participants' }]),
			),
		);

		assert.equal(warnings.length, 0, 'the ordinary case must not train operators to ignore warnings');
	});

	test('writes no warning from extendFields, even when a file entry declares a type', () => {
		// Given a file entry that declares a type the mapping already owns, When the fields are extended
		const warnings = warningsFrom(() =>
			extendFields(
				mappingFields([{ fieldName: 'participants', type: 'nested' }]),
				fileEntries([{ fieldName: 'participants', type: 'keyword' }]),
			),
		);

		// Then nothing is written: the warning belongs to warnOfIgnoredExtendedDeclarations, reported once per catalogue
		assert.equal(warnings.length, 0, 'extendFields must stay silent so the warning is not repeated');
	});

	test('warns that a file-declared isActive is ignored, naming the field, as a type is', () => {
		const [warning, ...others] = warningsFrom(() =>
			warnOfIgnoredExtendedDeclarations(
				mappingFields([{ fieldName: 'participants', type: 'nested' }]),
				fileEntries([{ fieldName: 'participants', isActive: true }]),
			),
		);

		assert.equal(others.length, 0);
		assert.match(warning?.message ?? '', /"isActive"/);
		assert.match(warning?.message ?? '', /participants/);
		assert.match(warning?.message ?? '', /#deprecated-config-keys$/);
		assert.deepEqual(warning?.options, { code: 'ARRANGER_CONFIG_NO_EFFECT', type: 'DeprecationWarning' });
	});

	test('warns once for each key the catalogue declares, naming only the fields declaring it', () => {
		const warnings = warningsFrom(() =>
			warnOfIgnoredExtendedDeclarations(
				mappingFields([
					{ fieldName: 'participants', type: 'nested' },
					{ fieldName: 'donors', type: 'nested' },
				]),
				fileEntries([
					{ fieldName: 'participants', isActive: false, type: 'keyword' },
					{ fieldName: 'donors', isActive: true },
				]),
			),
		);

		const typeWarnings = warnings.filter(({ message }) => message.includes('"type"'));
		const isActiveWarnings = warnings.filter(({ message }) => message.includes('"isActive"'));

		assert.equal(warnings.length, 2);
		assert.equal(typeWarnings.length, 1);
		assert.match(typeWarnings[0]?.message ?? '', /participants/);
		assert.doesNotMatch(typeWarnings[0]?.message ?? '', /donors/);
		assert.equal(isActiveWarnings.length, 1);
		assert.match(isActiveWarnings[0]?.message ?? '', /participants, donors/);
	});

	test('warns that an isActive in the default sort is ignored, naming only the sort fields declaring it', () => {
		const [warning, ...others] = warningsFrom(() =>
			warnOfIgnoredSortDeclarations({
				defaultSorting: [
					{ fieldName: 'donor_age', isActive: true },
					{ desc: true, fieldName: 'study' },
				],
			}),
		);

		assert.equal(others.length, 0);
		assert.match(warning?.message ?? '', /"isActive"/);
		assert.match(warning?.message ?? '', /donor_age/);
		assert.doesNotMatch(warning?.message ?? '', /study/);
		assert.match(warning?.message ?? '', /#deprecated-config-keys$/);
		assert.deepEqual(warning?.options, { code: 'ARRANGER_CONFIG_NO_EFFECT', type: 'DeprecationWarning' });
	});

	test('stays silent when no sort declares isActive, or no table config is provided', () => {
		const warnings = warningsFrom(() => {
			warnOfIgnoredSortDeclarations({ defaultSorting: [{ desc: true, fieldName: 'study' }] });
			warnOfIgnoredSortDeclarations(undefined);
		});

		assert.equal(warnings.length, 0);
	});
});
