import type { SqonNode } from '@overture-stack/sqon';
import type { OpenKeyRegistration, RecordKeyRegistration } from '@overture-stack/usher-bridge--express';

import type { CatalogueRecord } from './types.js';

/**
 * The synthetic catalogue the suites run on, configured as Usher's case table configures it. A record's
 * value in the category field places it at a level: `general` at the anyone level, which
 * `global.anyone` selects, `registered` at the signed-in level, which `global.signed_in` selects and no
 * record holds, and `controlled` or `community-governed` at that category. Each resource holds
 * records at the anyone level; HEART_STUDY also holds `controlled` ones, and REEF_ARCHIVE `controlled`
 * and `community-governed` ones. A record holding a blank value is at no level, so it is staged: only
 * its resource's owners reach it, and its curators where the resource allows them. A record lacking a
 * field a condition reads counts as carrying the category. Its resource and category fields are flat
 * keywords.
 * The other fields carry no access meaning; they give the shared spread of client queries what it needs.
 */

export const RESOURCE_FIELD = 'study_id';
export const CATEGORY_FIELD = 'data_category';

/** The resources the catalogue is configured to hold. x1's resource is configured nowhere. */
export const CONFIGURED_RESOURCES = ['HEART_STUDY', 'LUNG_COHORT', 'REEF_ARCHIVE'] as const;

/** The value placing a record at the anyone level. */
export const ANYONE_VALUE = 'general';

/** A blank value, which places a record at no level, so the record is staged. */
export const STAGED_VALUE = '';

/** The condition a record meets to carry a category: holding `value` in the category field. */
export const categoryCondition = (value: string): SqonNode => ({
	content: { fieldName: CATEGORY_FIELD, value: [value] },
	op: 'in',
});

/** Each category the catalogue defines, both levels among them, as the condition its records meet. */
export const CATEGORY_CONDITIONS = {
	'global.anyone': categoryCondition(ANYONE_VALUE),
	'global.community-governed': categoryCondition('community-governed'),
	'global.controlled': categoryCondition('controlled'),
	'global.signed_in': categoryCondition('registered'),
} as const;

/** The index's field properties, as the GraphQL router fetches them and hands its mapping hook. */
export const INDEX_MAPPING = {
	data_category: { type: 'keyword' },
	files: { properties: { file_type: { type: 'keyword' } }, type: 'nested' },
	name: { type: 'keyword' },
	sample_type: { type: 'keyword' },
	study_id: { type: 'keyword' },
} as const;

/**
 * The records, one per fixture row. h4 is staged. Beyond access, `sample_type` is a keyword missing on r2,
 * and l1 holds two files, each meeting one of the pivot's two conditions and neither meeting both, which
 * is the case a lost pivot would let through.
 */
export const RECORDS: readonly CatalogueRecord[] = [
	{
		data_category: 'controlled',
		files: [{ file_type: 'bam' }],
		name: 'h1',
		sample_type: 'blood',
		study_id: 'HEART_STUDY',
	},
	{
		data_category: ANYONE_VALUE,
		files: [{ file_type: 'vcf' }],
		name: 'h2',
		sample_type: 'saliva',
		study_id: 'HEART_STUDY',
	},
	{
		data_category: STAGED_VALUE,
		files: [{ file_type: 'vcf' }],
		name: 'h4',
		sample_type: 'saliva',
		study_id: 'HEART_STUDY',
	},
	{
		data_category: ANYONE_VALUE,
		files: [{ file_type: 'bam' }, { file_type: 'cram' }],
		name: 'l1',
		sample_type: 'tissue',
		study_id: 'LUNG_COHORT',
	},
	{ data_category: 'controlled', files: [], name: 'r1', sample_type: 'blood', study_id: 'REEF_ARCHIVE' },
	{ data_category: 'community-governed', files: [{ file_type: 'vcf' }], name: 'r2', study_id: 'REEF_ARCHIVE' },
	{
		data_category: ANYONE_VALUE,
		files: [{ file_type: 'cram' }],
		name: 'r3',
		sample_type: 'saliva',
		study_id: 'REEF_ARCHIVE',
	},
	{
		data_category: ANYONE_VALUE,
		files: [{ file_type: 'bam' }],
		name: 'x1',
		sample_type: 'tissue',
		study_id: 'TIDE_POOL',
	},
];

/** Every record's name, x1 included. */
export const EVERY_RECORD: readonly string[] = RECORDS.map(({ name }) => name);

/** The catalogue as its configuration names it, defining every category. */
export const RECORDS_REGISTRATION: RecordKeyRegistration = {
	categories: { global: CATEGORY_CONDITIONS },
	kind: 'record',
	resourceFieldName: RESOURCE_FIELD,
	resources: [...CONFIGURED_RESOURCES],
};

/** The same catalogue registered again under a second key, defining every category but `community-governed`. */
export const CONTROLLED_ONLY_REGISTRATION: RecordKeyRegistration = {
	categories: {
		global: {
			'global.anyone': CATEGORY_CONDITIONS['global.anyone'],
			'global.controlled': CATEGORY_CONDITIONS['global.controlled'],
			'global.signed_in': CATEGORY_CONDITIONS['global.signed_in'],
		},
	},
	kind: 'record',
	resourceFieldName: RESOURCE_FIELD,
	resources: [...CONFIGURED_RESOURCES],
};

/** A catalogue defining no category and declaring every one absent, so every record is staged. */
export const ABSENT_CATEGORIES_REGISTRATION: RecordKeyRegistration = {
	absentCategories: ['global.anyone', 'global.community-governed', 'global.controlled', 'global.signed_in'],
	categories: { global: {} },
	kind: 'record',
	resourceFieldName: RESOURCE_FIELD,
	resources: [...CONFIGURED_RESOURCES],
};

/** A catalogue defining a category of REEF_ARCHIVE's own beside the global ones. */
export const RESOURCE_CATEGORY_REGISTRATION: RecordKeyRegistration = {
	categories: {
		global: CATEGORY_CONDITIONS,
		resource: { REEF_ARCHIVE: { 'resource.reef-elders': categoryCondition('reef-elders') } },
	},
	kind: 'record',
	resourceFieldName: RESOURCE_FIELD,
	resources: [...CONFIGURED_RESOURCES],
};

/** A catalogue registering an empty resource list, which denies every request with `unknown-resource`. */
export const EMPTY_LIST_REGISTRATION: RecordKeyRegistration = { ...RECORDS_REGISTRATION, resources: [] };

/** A catalogue open by configuration. */
export const OPEN_REGISTRATION: OpenKeyRegistration = { kind: 'open' };
