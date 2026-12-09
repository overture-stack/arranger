import {
	canonicalRecordNarrowing,
	type CategoryName,
	type Enforcement,
	type HeldResource,
	type RecordNarrowingDescription,
} from '@overture-stack/usher-types';

import { CATEGORY_CONDITIONS, CONFIGURED_RESOURCES, EVERY_RECORD, RESOURCE_FIELD } from './catalogue.js';
import type { DenialKind, DenyReason, ResultRow } from './types.js';

/**
 * The fixtures are enforcement results, not payloads, since the Bridge hands over results alone. Each row
 * is what the Bridge would hand over for one principal and this catalogue's category conditions. A row
 * citing a number is that case of Usher's case table, and its entry in `principals.json` holds the same.
 * The narrow filters are rendered in the canonical form `@overture-stack/usher-types` defines, so a row
 * and the Bridge's rendering of its case are compared by the records each returns, never by structure.
 */

type Resource = (typeof CONFIGURED_RESOURCES)[number];

/**
 * A resource held with record view: the global categories held on it, and whether its staged records are
 * held, as only an owner's are.
 */
const held = (resource: Resource, heldCategories: readonly CategoryName[], unmarkedHeld: boolean): HeldResource => ({
	heldCategories,
	resource,
	resourceCategories: {},
	unmarkedHeld,
});

const narrowing = (
	heldResources: [HeldResource, ...HeldResource[]],
	globalCategories: RecordNarrowingDescription['globalCategories'] = CATEGORY_CONDITIONS,
): Enforcement => ({
	kind: 'narrow',
	sqon: canonicalRecordNarrowing({
		globalCategories,
		heldResources,
		knownResources: [...CONFIGURED_RESOURCES],
		resourceFieldName: RESOURCE_FIELD,
	}),
});

const row = (description: string, caseName: string, result: Enforcement, visible: readonly string[]): ResultRow =>
	Object.freeze({ case: caseName, description, result, visible });

const NO_GRANTS: Enforcement = { kind: 'deny', reason: 'no-grants' };

const ANYONE: CategoryName = 'global.anyone';

/**
 * Every reason the Bridge denies a catalogue with, each described, so a reason the Bridge adds fails to
 * compile here until a suite covers it.
 */
export const DENY_REASONS: Readonly<Record<DenyReason, string>> = {
	'filter-limit': "grants beyond what the catalogue's filter can express",
	'no-grants': 'no grants',
	'rendering-mismatch': 'a filter saying other than the payload it was rendered from',
	'unknown-resource': 'a catalogue registering no resources',
	'unmapped-category': 'a global category the catalogue neither defines nor declares absent',
};

/**
 * The GraphQL router's denial kind each deny reason is thrown as: the principal's own lack of access, grants
 * more than the catalogue's filter can express, and the operator's configuration or the system's fault.
 */
export const DENIAL_KINDS: Readonly<Record<DenyReason, DenialKind>> = {
	'filter-limit': 'access-too-broad',
	'no-grants': 'no-access',
	'rendering-mismatch': 'misconfigured',
	'unknown-resource': 'misconfigured',
	'unmapped-category': 'misconfigured',
};

/** The rows for the catalogue registered as `records`, which defines every category. */
export const ROWS = {
	anonymousBaselineOff: row('anonymous, baseline off', '1', NO_GRANTS, []),
	anonymousBaselineOn: row(
		'anonymous, baseline on',
		'2',
		narrowing([
			held('HEART_STUDY', [ANYONE], false),
			held('LUNG_COHORT', [ANYONE], false),
			held('REEF_ARCHIVE', [ANYONE], false),
		]),
		['h2', 'l1', 'r3'],
	),
	everyGrant: row(
		'every grant',
		'parity',
		narrowing([
			held('HEART_STUDY', [ANYONE, 'global.controlled', 'global.signed_in'], false),
			held('LUNG_COHORT', [ANYONE, 'global.signed_in'], false),
			held('REEF_ARCHIVE', [ANYONE, 'global.community-governed', 'global.controlled', 'global.signed_in'], false),
		]),
		EVERY_RECORD.filter((name) => name !== 'h4' && name !== 'x1'),
	),
	heartByGrantUnheld: row(
		'HEART_STUDY by grant, and no grant held on it',
		'19',
		narrowing([held('LUNG_COHORT', [ANYONE], false), held('REEF_ARCHIVE', [ANYONE], false)]),
		['l1', 'r3'],
	),
	heartControlledGrant: row(
		"a grant on HEART_STUDY's controlled",
		'5',
		narrowing([
			held('HEART_STUDY', [ANYONE, 'global.controlled'], false),
			held('LUNG_COHORT', [ANYONE], false),
			held('REEF_ARCHIVE', [ANYONE], false),
		]),
		['h1', 'h2', 'l1', 'r3'],
	),
	heartOwner: row(
		'an owner of HEART_STUDY, reaching its staged records',
		'36',
		narrowing([
			held('HEART_STUDY', [ANYONE], true),
			held('LUNG_COHORT', [ANYONE], false),
			held('REEF_ARCHIVE', [ANYONE], false),
		]),
		['h2', 'h4', 'l1', 'r3'],
	),
	open: row('a catalogue open by configuration', 'none', { kind: 'allow' }, EVERY_RECORD),
	otherCataloguesOnly: row(
		'grants only in another catalogue, this one having registered its resource list',
		'bridge',
		NO_GRANTS,
		[],
	),
	predicatesFallAway: row('a narrowing whose predicates fall away', 'bridge', NO_GRANTS, []),
	reefControlledAlone: row(
		'controlled alone on REEF_ARCHIVE',
		'9',
		narrowing([
			held('HEART_STUDY', [ANYONE], false),
			held('LUNG_COHORT', [ANYONE], false),
			held('REEF_ARCHIVE', [ANYONE, 'global.controlled'], false),
		]),
		['r1', 'h2', 'l1', 'r3'],
	),
	unknownResource: row(
		'a catalogue registering an empty resource list',
		'config',
		{ kind: 'deny', reason: 'unknown-resource' },
		[],
	),
	unmappedCategoryOnly: row('every grant on a category unmapped here', 'bridge', NO_GRANTS, []),
} as const;

/**
 * `artifactCreate` beside a row's view result: a viewer grant creates from its category alone, never
 * from what a rule such as the baseline reaches.
 */
export const ARTIFACT_CREATE = {
	heartControlledGrant: narrowing([held('HEART_STUDY', ['global.controlled'], false)]),
} as const;

/**
 * The anonymous row for the catalogue registered again as `controlledOnly`, defining every category but
 * `community-governed`, where the anyone records of HEART_STUDY and LUNG_COHORT are reached and
 * REEF_ARCHIVE, which offers `community-governed`, is withheld whole.
 */
export const CONTROLLED_ONLY_ANONYMOUS: ResultRow = row(
	'anonymous, baseline on, in a catalogue defining every category but community-governed',
	'bridge',
	narrowing([held('HEART_STUDY', [ANYONE], false), held('LUNG_COHORT', [ANYONE], false)], {
		'global.anyone': CATEGORY_CONDITIONS['global.anyone'],
		'global.controlled': CATEGORY_CONDITIONS['global.controlled'],
		'global.signed_in': CATEGORY_CONDITIONS['global.signed_in'],
	}),
	['h2', 'l1'],
);

/**
 * The row for the catalogue registered again as `absentCategories`, which defines no category and
 * declares every one absent, so every record is staged. Its narrowing is then a test on the resource
 * field alone, and an owner of the held resources reaches every record of theirs.
 */
export const ABSENT_CATEGORIES_OWNER: ResultRow = row(
	'an owner of HEART_STUDY and LUNG_COHORT, in a catalogue declaring every category absent',
	'config',
	narrowing([held('HEART_STUDY', [], true), held('LUNG_COHORT', [], true)], {}),
	['h1', 'h2', 'h4', 'l1'],
);
