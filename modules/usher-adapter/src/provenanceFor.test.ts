import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import type { SqonNode } from '@overture-stack/sqon';
import type { KeyRegistration } from '@overture-stack/usher-bridge--express';
import { CONDITION_RULES, RECORD_NARROWING_RULES, UsherContractError } from '@overture-stack/usher-types';

import {
	ABSENT_CATEGORIES_REGISTRATION,
	categoryCondition,
	CONTROLLED_ONLY_REGISTRATION,
	createRecordingLogger,
	createRegisterRecorder,
	OPEN_REGISTRATION,
	RECORDS_REGISTRATION,
	RESOURCE_CATEGORY_REGISTRATION,
	RESOURCE_FIELD,
} from './testing/index.js';

import { createUsherAccessControl } from './index.js';

/** The access control over `catalogues`, unverified: provenance is read from the registrations alone. */
const accessControlFor = (catalogues: Readonly<Record<string, KeyRegistration>>) => {
	const { bridge } = createRegisterRecorder();
	const { logger } = createRecordingLogger();
	return createUsherAccessControl({ bridge, catalogues, logger });
};

/** The clause matching a record that lacks `fieldName`, as narrowing counts a missing field toward a category. */
const missingOn = (fieldName: string): SqonNode => ({
	content: { fieldName, value: ['__missing__'] },
	op: 'in',
});

/** A category's test as the rule states it: its condition, or a record lacking any field the condition reads. */
const testOver = (condition: SqonNode, ...fieldNames: string[]): SqonNode => ({
	content: [condition, ...fieldNames.map((fieldName) => missingOn(fieldName))],
	op: 'or',
});

/** A condition reading sample_type, then data_category, then sample_type again: not in field-name order. */
const CONDITION_READING_TWO_FIELDS: SqonNode = {
	content: [
		{ content: { fieldName: 'sample_type', value: ['blood'] }, op: 'in' },
		{
			content: [
				{ content: { fieldName: 'data_category', value: ['controlled'] }, op: 'in' },
				{ content: { fieldName: 'sample_type', value: ['saliva'] }, op: 'in' },
			],
			op: 'or',
		},
	],
	op: 'and',
};

/** A condition the grammar refuses for holding `all`, whose values must not reach an error. */
const REFUSED_CONDITION = {
	content: { fieldName: 'data_category', value: ['secret-refused-value'] },
	op: 'all',
} as unknown as SqonNode;

/** A condition reading the resource field, whose value must not reach an error. */
const RESOURCE_READING_CONDITION: SqonNode = {
	content: { fieldName: RESOURCE_FIELD, value: ['secret-study-value'] },
	op: 'in',
};

suite('provenanceFor', () => {
	test("gives a record-key catalogue's resource field as the field provenance reads", () => {
		// Given a record-key catalogue
		const accessControl = accessControlFor({ records: RECORDS_REGISTRATION });

		// When its provenance is read
		const provenance = accessControl.provenanceFor('records');

		// Then the field is the registration's resource field
		assert.ok(provenance);
		assert.equal(provenance.fieldName, RESOURCE_FIELD);
	});

	test("gives each global category's test and each resource category's test with its resource, by full name", () => {
		// Given a catalogue defining every global category and one category of REEF_ARCHIVE's own
		const accessControl = accessControlFor({ records: RESOURCE_CATEGORY_REGISTRATION });

		// When its provenance is read
		const provenance = accessControl.provenanceFor('records');

		// Then each global category is listed by its full name, and the resource category under its resource
		assert.deepStrictEqual(provenance?.categories, [
			{ filter: testOver(categoryCondition('general'), 'data_category'), name: 'global.anyone' },
			{
				filter: testOver(categoryCondition('community-governed'), 'data_category'),
				name: 'global.community-governed',
			},
			{ filter: testOver(categoryCondition('controlled'), 'data_category'), name: 'global.controlled' },
			{ filter: testOver(categoryCondition('registered'), 'data_category'), name: 'global.signed_in' },
			{
				filter: testOver(categoryCondition('reef-elders'), 'data_category'),
				name: 'resource.reef-elders',
				resourceId: 'REEF_ARCHIVE',
			},
		]);
	});

	test('skips categories declared absent', () => {
		// Given a catalogue declaring community-governed absent, and one declaring every global category absent
		const partlyAbsent = accessControlFor({
			records: { ...CONTROLLED_ONLY_REGISTRATION, absentCategories: ['global.community-governed'] },
		});
		const allAbsent = accessControlFor({ records: ABSENT_CATEGORIES_REGISTRATION });

		// When each one's provenance is read
		const partlyAbsentProvenance = partlyAbsent.provenanceFor('records');
		const allAbsentProvenance = allAbsent.provenanceFor('records');

		// Then the absent category is listed nowhere, and a catalogue with none defined lists no category
		assert.deepStrictEqual(
			partlyAbsentProvenance?.categories.map(({ name }) => name),
			['global.anyone', 'global.controlled', 'global.signed_in'],
		);
		assert.deepStrictEqual(allAbsentProvenance?.categories, []);
	});

	test("builds each category's test as its condition or a missing marker on each field the condition reads, in field-name order", () => {
		// Given a catalogue whose one global category reads sample_type and data_category, sample_type twice
		const accessControl = accessControlFor({
			records: {
				...RECORDS_REGISTRATION,
				categories: { global: { 'global.controlled': CONDITION_READING_TWO_FIELDS } },
			},
		});

		// When its provenance is read
		const provenance = accessControl.provenanceFor('records');

		// Then the test is the condition or a missing marker on each distinct field, sorted by name
		assert.deepStrictEqual(provenance?.categories, [
			{
				filter: testOver(CONDITION_READING_TWO_FIELDS, 'data_category', 'sample_type'),
				name: 'global.controlled',
			},
		]);
	});

	test('names global.unmarked as the category recorded for records matching none', () => {
		// Given a record-key catalogue
		const accessControl = accessControlFor({ records: RECORDS_REGISTRATION });

		// When its provenance is read
		const provenance = accessControl.provenanceFor('records');

		// Then records matching none of the categories are recorded as global.unmarked
		assert.equal(provenance?.unmatched, 'global.unmarked');
	});

	test('gives no provenance for a catalogue open by configuration', () => {
		// Given a catalogue open by configuration
		const accessControl = accessControlFor({ open: OPEN_REGISTRATION });

		// When its provenance is read
		const provenance = accessControl.provenanceFor('open');

		// Then there is none
		assert.equal(provenance, undefined);
	});

	test('throws UsherContractError for a condition narrowing would refuse, naming the rule and holding none of its values', () => {
		// Given a catalogue whose category's condition the grammar refuses
		const accessControl = accessControlFor({
			records: { ...RECORDS_REGISTRATION, categories: { global: { 'global.controlled': REFUSED_CONDITION } } },
		});

		// When its provenance is read, Then the error names the rule and holds none of the condition's values
		assert.throws(
			() => accessControl.provenanceFor('records'),
			(error: unknown) => {
				assert.ok(error instanceof UsherContractError);
				assert.equal(error.message, CONDITION_RULES.all);
				assert.ok(
					!JSON.stringify({ message: error.message, problems: error.problems }).includes(
						'secret-refused-value',
					),
				);

				return true;
			},
		);
	});

	test('throws UsherContractError for a global category reading the resource field, naming the catalogue and the category and never the condition', () => {
		// Given a catalogue whose global category's condition reads the resource field
		const accessControl = accessControlFor({
			records: {
				...RECORDS_REGISTRATION,
				categories: { global: { 'global.controlled': RESOURCE_READING_CONDITION } },
			},
		});

		// When its provenance is read, Then the error names the rule, the catalogue and the category, and no value
		assert.throws(
			() => accessControl.provenanceFor('records'),
			(error: unknown) => {
				assert.ok(error instanceof UsherContractError);
				assert.equal(error.message, RECORD_NARROWING_RULES.resourceFieldUnread);
				assert.deepEqual(
					error.problems.map(({ position }) => position),
					['catalogue "records", category "global.controlled"'],
				);
				assert.ok(!JSON.stringify(error.problems).includes('secret-study-value'));

				return true;
			},
		);
	});

	test('throws UsherContractError for a resource category reading the resource field, naming its resource and category and never the condition', () => {
		// Given a catalogue whose REEF_ARCHIVE category's condition reads the resource field
		const accessControl = accessControlFor({
			records: {
				...RECORDS_REGISTRATION,
				categories: {
					global: {},
					resource: { REEF_ARCHIVE: { 'resource.reef-elders': RESOURCE_READING_CONDITION } },
				},
			},
		});

		// When its provenance is read, Then the error names the catalogue, the resource and the category, and no value
		assert.throws(
			() => accessControl.provenanceFor('records'),
			(error: unknown) => {
				assert.ok(error instanceof UsherContractError);
				assert.equal(error.message, RECORD_NARROWING_RULES.resourceFieldUnread);
				assert.deepEqual(
					error.problems.map(({ position }) => position),
					['catalogue "records", resource "REEF_ARCHIVE", category "resource.reef-elders"'],
				);
				assert.ok(!JSON.stringify(error.problems).includes('secret-study-value'));

				return true;
			},
		);
	});

	test('throws for a catalogue it does not know, as filterFor does', () => {
		// Given an access control holding one catalogue, and the error for an unknown one
		const accessControl = accessControlFor({ records: RECORDS_REGISTRATION });
		const message = 'The Usher adapter has no registration for catalogue "unknown".';

		// When provenance is read for an unknown catalogue, and a filter is built for it
		// Then both throw the same error, naming the catalogue
		assert.throws(() => accessControl.provenanceFor('unknown'), { message });
		assert.throws(() => accessControl.filterFor('unknown'), { message });
	});
});
