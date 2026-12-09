import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import path from 'path';

import { SqonBuilder, type SqonNode } from '@overture-stack/sqon';
import { createUsherMiddleware } from '@overture-stack/usher-bridge--express';
import {
	canonicalRecordNarrowing,
	type Enforcement,
	type HeldResource,
	isCategoryName,
	type RecordKeyRegistration,
	type RecordNarrowingDescription,
	validateRegistration,
} from '@overture-stack/usher-types';
import dotenv from 'dotenv';
import express from 'express';

import arrangerRouter from '../../../modules/graphql-router/src/index.js';
import { type CatalogueIndex, createUsherAccessControl } from '../../../modules/usher-adapter/src/index.js';
import { createFakeBridge, type FakeBridge } from '../../../modules/usher-adapter/src/testing/createFakeBridge.js';
import { createRecordingLogger } from '../../../modules/usher-adapter/src/testing/index.js';
import {
	type Catalogue,
	type CatalogueRecord,
	type Grants,
	isVisible,
	resourcesOf,
	UNMARKED_CATEGORY,
	visibleRecords,
} from '../harness/categoryChecker.js';
import {
	CATEGORY_ID_FIELD,
	CATEGORY_INDEX_MAPPING,
	CATEGORY_PRINCIPALS,
	CATEGORY_RECORDS,
	CATEGORY_REGISTRATION,
	CATEGORY_SERVED_RESOURCES,
	STUDY_A,
	STUDY_B,
} from '../harness/categoryFixture.js';
import {
	asUisSend,
	bulkSeedIndex,
	clause,
	dropIndices,
	type Facets,
	type Hits,
	readersFor,
	type SavedSet,
	searchClientFromEnv,
	serve,
	type Served,
	startRouter,
	type Target,
} from '../harness/parity.js';

/**
 * Usher's category model stated twice, held against itself: each principal's grants rendered by usher-types as the
 * access filter, compiled by the GraphQL router and run by the engine, against the category checker's reading of the
 * same grants over the same records.
 */

dotenv.config({ path: path.resolve('../../.env.test') });

const esClient = await searchClientFromEnv();

const ENGINE = process.env.SEARCH_ENGINE || 'elasticsearch';

const DOCUMENT_TYPE = 'record';

const CATALOGUE: Catalogue = { mapping: CATEGORY_INDEX_MAPPING, registration: CATEGORY_REGISTRATION };

const RESOURCE_FIELD = CATEGORY_REGISTRATION.resourceFieldName;

const TIER_FIELD = 'access_tier';

const NESTED_FACET = 'files__file_type';

const NUMERIC_FIELD = 'file_count';

/** The bucket the router gives the records a facet's field is missing from. */
const MISSING_BUCKET = '__missing__';

const STATS_QUERY = `query ($filters: JSON) { ${DOCUMENT_TYPE} { aggregations(filters: $filters) { ${NUMERIC_FIELD} { stats { count max min sum } } } } }`;

type PrincipalName = keyof typeof CATEGORY_PRINCIPALS;

const isPrincipalName = (name: string): name is PrincipalName => Object.hasOwn(CATEGORY_PRINCIPALS, name);

const PRINCIPAL_NAMES = Object.keys(CATEGORY_PRINCIPALS).filter(isPrincipalName);

/** What each principal holds, as its tests are named. */
const PRINCIPAL_DESCRIPTIONS: Readonly<Record<PrincipalName, string>> = {
	communityOnStudyA: `a principal holding community and unmarked records on ${STUDY_A} alone`,
	controlledOnStudyA: `a principal holding controlled and unmarked records on ${STUDY_A}, and unmarked records alone on ${STUDY_B}`,
	controlledWithoutUnmarked: `a principal holding controlled on both studies and bulk on ${STUDY_B}, and neither study's unmarked records`,
	everything: 'a principal holding every category on both listed studies and on two unlisted ones',
	nobody: 'a principal holding nothing, whom the bridge denies,',
	unmarkedOnly: 'a principal holding the unmarked records alone of both studies',
	unmarkedWithBulkOnStudyB: `a principal holding unmarked records on both studies and bulk on ${STUDY_B}`,
};

const { facetsOf, graphql, hitsOf, readSet, recordsFor, saveSet } = readersFor({
	documentType: DOCUMENT_TYPE,
	facets: [RESOURCE_FIELD, TIER_FIELD, NESTED_FACET],
	idField: CATEGORY_ID_FIELD,
});

/** The fixture's registration as Usher reads it, typed by the validation it passed. */
const usherRegistrationOf = (registration: unknown): RecordKeyRegistration => {
	const validation = validateRegistration(registration);

	switch (validation.success) {
		case true: {
			if (validation.registration.kind === 'record') {
				return validation.registration;
			}

			throw new Error(`Usher reads the category fixture's registration as a ${validation.registration.kind} key`);
		}
		case false: {
			throw new Error(
				`Usher refuses the category fixture's registration: ${JSON.stringify(validation.problems)}`,
			);
		}
	}
};

const USHER_REGISTRATION = usherRegistrationOf(CATEGORY_REGISTRATION);

/**
 * The narrowing description for a principal holding `grants`, or `undefined` when it holds no resource, which the
 * Bridge answers with a deny rather than a narrowing. The known resources are the ones the audience serves together
 * with the registration's list; the held resources are the granted ones, every one of them served. Each holds its grants other than
 * `global.unmarked` as its categories, its unmarked records when it holds `global.unmarked`, and the registration's
 * own categories for it. The global categories are every one the registration defines, held or not.
 */
const descriptionFor = (grants: Grants): RecordNarrowingDescription | undefined => {
	const knownResources = [...new Set([...CATEGORY_SERVED_RESOURCES, ...(USHER_REGISTRATION.resources ?? [])])];
	const [firstHeld, ...otherHeld] = Object.entries(grants)
		.filter(([resource]) => knownResources.includes(resource))
		.map(
			([resource, held]): HeldResource => ({
				heldCategories: held.filter(isCategoryName).filter((name) => name !== UNMARKED_CATEGORY),
				resource,
				resourceCategories: USHER_REGISTRATION.categories.resource?.[resource] ?? {},
				unmarkedHeld: held.includes(UNMARKED_CATEGORY),
			}),
		);

	return firstHeld
		? {
				globalCategories: USHER_REGISTRATION.categories.global,
				heldResources: [firstHeld, ...otherHeld],
				knownResources: [...knownResources],
				resourceFieldName: USHER_REGISTRATION.resourceFieldName,
			}
		: undefined;
};

/**
 * The access filter a principal holding `grants` is served under: its narrowing rendered by usher-types, or, holding
 * no resource, a filter matching nothing on the resource field, standing for the Bridge's deny, which the adapter
 * answers with a denial of the catalogue instead.
 */
const accessFilterFor = (grants: Grants): SqonNode => {
	const description = descriptionFor(grants);

	return description
		? canonicalRecordNarrowing(description)
		: SqonBuilder.matchNothing(USHER_REGISTRATION.resourceFieldName).toValue();
};

/** The Bridge's result for a principal holding a known resource: its rendered narrowing. */
const narrowingFor = (principal: PrincipalName): Enforcement => {
	const description = descriptionFor(CATEGORY_PRINCIPALS[principal]);

	if (description) {
		return { kind: 'narrow', sqon: canonicalRecordNarrowing(description) };
	}

	throw new Error(`${principal} holds no listed study, so the bridge would deny it rather than narrow`);
};

const idOf = (record: CatalogueRecord): string => String(record[CATEGORY_ID_FIELD]);

const recordOf = (recordId: string): CatalogueRecord => {
	const record = CATEGORY_RECORDS.find((candidate) => idOf(candidate) === recordId);

	if (record) {
		return record;
	}

	throw new Error(`The category fixture holds no record "${recordId}"`);
};

const seed = (esIndex: string, records: readonly CatalogueRecord[]): Promise<void> =>
	bulkSeedIndex({
		esClient,
		esIndex,
		idField: CATEGORY_ID_FIELD,
		mappings: { mappings: { properties: structuredClone(CATEGORY_INDEX_MAPPING) } },
		records: records.map((record) => structuredClone(record)),
	});

/**
 * Asserts that `hits`, read over a page holding every record, serve exactly the records the checker shows
 * `principal`, naming each record served by one side alone.
 */
const assertServesExactly = ({
	hits,
	principal,
	shownIds,
}: {
	hits: Hits;
	principal: PrincipalName;
	shownIds: readonly string[];
}): void => {
	const servedByEngineAlone = hits.ids.filter((recordId) => !shownIds.includes(recordId)).toSorted();
	const servedByCheckerAlone = shownIds.filter((recordId) => !hits.ids.includes(recordId)).toSorted();

	assert.deepEqual(
		{ servedByCheckerAlone, servedByEngineAlone },
		{ servedByCheckerAlone: [], servedByEngineAlone: [] },
		`On ${ENGINE}, ${principal} is served ${JSON.stringify(servedByEngineAlone)} by the engine alone and ${JSON.stringify(servedByCheckerAlone)} by the checker alone`,
	);
	assert.equal(hits.total, shownIds.length, `On ${ENGINE}, the hits total for ${principal}`);
};

/** How many of `records` hold each study, a record holding several counted once under each. */
const studyCountsOf = (records: readonly CatalogueRecord[]): Record<string, number> => {
	const studies = records.flatMap((record) => resourcesOf({ catalogue: CATALOGUE, record }));

	return Object.fromEntries(
		[...new Set(studies)].map((study) => [study, studies.filter((each) => each === study).length]),
	);
};

const bucketCountsOf = (facets: Facets, facet: string): Record<string, number> =>
	Object.fromEntries((facets[facet] ?? []).map(({ doc_count, key }) => [key, doc_count]));

/** The values a record holds in `fieldName`, a missing, null or nested null value passed over. */
const valuesOf = (record: CatalogueRecord, fieldName: string): unknown[] =>
	[record[fieldName]].flat(Infinity).filter((value) => value !== null && value !== undefined);

/** How many of `values` each distinct value accounts for, keyed by it. */
const countBy = (values: readonly string[]): Record<string, number> =>
	Object.fromEntries([...new Set(values)].map((value) => [value, values.filter((each) => each === value).length]));

const shownRecordsOf = (principal: PrincipalName): CatalogueRecord[] =>
	visibleRecords({
		catalogue: CATALOGUE,
		grants: CATEGORY_PRINCIPALS[principal],
		records: CATEGORY_RECORDS,
		servedResources: CATEGORY_SERVED_RESOURCES,
	});

/**
 * The access_tier buckets the checker expects over `shown`. A facet filtering itself keeps only the records holding the
 * client's tier filter in its own count; a facet ignoring its own field counts every shown record. Each record counts
 * once per tier it holds, and a record holding no tier counts under the router's missing bucket.
 */
const expectedTierCounts = (
	shown: readonly CatalogueRecord[],
	tierFilter: string | undefined,
	filterThemselves: boolean,
): Record<string, number> => {
	const kept =
		tierFilter === undefined || !filterThemselves
			? shown
			: shown.filter((record) => valuesOf(record, TIER_FIELD).includes(tierFilter));

	return countBy(
		kept.flatMap((record) => {
			const tiers = [...new Set(valuesOf(record, TIER_FIELD).map(String))];

			return tiers.length > 0 ? tiers : [MISSING_BUCKET];
		}),
	);
};

/** The file types a record holds, each once however many of its nested items carry it. */
const nestedTypesOf = (record: CatalogueRecord): string[] => [
	...new Set((Array.isArray(record.files) ? record.files : []).map((item: { file_type: string }) => item.file_type)),
];

/** The numbers a record holds in the numeric field, each value counted. */
const numbersOf = (record: CatalogueRecord): number[] =>
	valuesOf(record, NUMERIC_FIELD).filter((value): value is number => typeof value === 'number');

suite('each principal through the GraphQL router, against the category checker', { concurrency: false }, () => {
	const esIndex = 'testing-category-parity';
	const setsIndexOf = (principal: PrincipalName): string => `${esIndex}-sets-${principal.toLowerCase()}`;
	let routers: Readonly<Record<string, Served>> = {};

	before(async () => {
		await seed(esIndex, CATEGORY_RECORDS);
		routers = Object.fromEntries(
			await Promise.all(
				PRINCIPAL_NAMES.map(async (principal) => {
					const accessFilter = accessFilterFor(CATEGORY_PRINCIPALS[principal]);
					const served = await startRouter({
						documentType: DOCUMENT_TYPE,
						esClient,
						esIndex,
						getServerSideFilter: () => accessFilter,
						setsIndex: setsIndexOf(principal),
					});

					return [principal, served];
				}),
			),
		);
	});

	after(async () => {
		await Promise.all(Object.values(routers).map((served) => served.close()));
		await dropIndices(esClient, esIndex, ...PRINCIPAL_NAMES.map(setsIndexOf));
	});

	for (const principal of PRINCIPAL_NAMES) {
		test(`${PRINCIPAL_DESCRIPTIONS[principal]} sees exactly the records the checker shows it`, async () => {
			// Given the records the checker shows the principal, and how many of them hold each study. A terms
			// aggregation counts a record holding both studies in each study's bucket, so the checker's count for a
			// study is the number of shown records holding it, a record holding several counted once per study
			const shown = visibleRecords({
				catalogue: CATALOGUE,
				grants: CATEGORY_PRINCIPALS[principal],
				records: CATEGORY_RECORDS,
				servedResources: CATEGORY_SERVED_RESOURCES,
			});
			const target: Target = routers[principal];

			// When the principal's GraphQL router answers hits over a page holding every record, and the study
			// facet both filtering itself and not
			const [hits, facetsFiltered, facetsUnfiltered] = await Promise.all([
				hitsOf(target, null, { first: CATEGORY_RECORDS.length }),
				facetsOf(target, null, true),
				facetsOf(target, null, false),
			]);

			// Then the engine serves exactly the shown records, and counts each study's as the checker does
			assertServesExactly({ hits, principal, shownIds: shown.map(idOf) });
			const expectedCounts = studyCountsOf(shown);
			const counted = {
				filtered: bucketCountsOf(facetsFiltered, RESOURCE_FIELD),
				unfiltered: bucketCountsOf(facetsUnfiltered, RESOURCE_FIELD),
			};
			assert.deepEqual(
				counted,
				{ filtered: expectedCounts, unfiltered: expectedCounts },
				`On ${ENGINE}, ${principal}'s study counts are ${JSON.stringify(counted)} where the checker counts ${JSON.stringify(expectedCounts)}`,
			);
		});
	}

	for (const principal of PRINCIPAL_NAMES) {
		test(`${PRINCIPAL_DESCRIPTIONS[principal]} pages, saves and exports exactly the records the checker shows it`, async () => {
			// Given the records the checker shows the principal
			const shownIds = shownRecordsOf(principal).map(idOf);
			const count = shownIds.length;

			// When the principal's router answers two pages of two, a saved set over every record, and an export
			const { exported, pages, savedSet } = await recordsFor(routers[principal], null);
			const pagedIds = pages.flatMap(({ ids }) => ids);

			// Then each page holds the records it should, and the saved set and the export hold exactly the shown records
			assert.deepEqual(
				pages.map(({ ids }) => ids.length),
				[Math.min(2, count), Math.min(2, Math.max(0, count - 2))],
				`On ${ENGINE}, the page sizes for ${principal}`,
			);
			assert.ok(
				pagedIds.every((recordId) => shownIds.includes(recordId)) && new Set(pagedIds).size === pagedIds.length,
				`On ${ENGINE}, the pages for ${principal} hold ${JSON.stringify(pagedIds)} where the checker shows ${JSON.stringify(shownIds)}`,
			);
			assert.deepEqual(
				savedSet.ids.toSorted(),
				shownIds.toSorted(),
				`On ${ENGINE}, the saved set for ${principal}`,
			);
			assert.equal(savedSet.size, count, `On ${ENGINE}, the saved set's size for ${principal}`);
			assert.deepEqual(
				exported.rows.toSorted(),
				shownIds.toSorted(),
				`On ${ENGINE}, the export for ${principal}`,
			);
		});

		for (const [description, tierFilter] of [
			['no client filter', undefined],
			['a client filter keeping the community tier', 'community'],
		] as const) {
			test(`${PRINCIPAL_DESCRIPTIONS[principal]} counts access_tier exactly as the checker does, given ${description}`, async () => {
				// Given the records the checker shows the principal, and the tier counts it expects with the facet filtering
				// itself and not
				const shown = shownRecordsOf(principal);
				const filters = tierFilter === undefined ? null : asUisSend(clause('in', TIER_FIELD, [tierFilter]));

				// When the access_tier facet is requested filtering itself, and not
				const [filteringItself, notFilteringItself] = await Promise.all([
					facetsOf(routers[principal], filters, true),
					facetsOf(routers[principal], filters, false),
				]);

				// Then each side counts the tiers the checker counts
				assert.deepEqual(
					{
						filteringItself: bucketCountsOf(filteringItself, TIER_FIELD),
						notFilteringItself: bucketCountsOf(notFilteringItself, TIER_FIELD),
					},
					{
						filteringItself: expectedTierCounts(shown, tierFilter, true),
						notFilteringItself: expectedTierCounts(shown, tierFilter, false),
					},
					`On ${ENGINE}, the access_tier counts for ${principal}`,
				);
			});
		}

		test(`${PRINCIPAL_DESCRIPTIONS[principal]} counts, per nested file type, exactly the records the checker shows it holding that type`, async () => {
			// Given the file types the checker's shown records hold, each record once per type
			const expected = countBy(shownRecordsOf(principal).flatMap((record) => nestedTypesOf(record)));

			// When the nested facet is requested
			const facets = await facetsOf(routers[principal], null, false);

			// Then it counts, per file type, the records holding it
			assert.deepEqual(
				bucketCountsOf(facets, NESTED_FACET),
				expected,
				`On ${ENGINE}, the nested file type counts for ${principal}`,
			);
		});

		test(`${PRINCIPAL_DESCRIPTIONS[principal]} has numeric statistics over exactly the values the checker shows it`, async () => {
			// Given the numbers the checker's shown records hold in the numeric field
			const values = shownRecordsOf(principal).flatMap((record) => numbersOf(record));

			// When the numeric facet's statistics are requested
			const data = await graphql(routers[principal], STATS_QUERY, { filters: null });
			const { count, max, min, sum } = data[DOCUMENT_TYPE].aggregations[NUMERIC_FIELD].stats;

			// Then they count, bound and sum exactly those values
			assert.deepEqual(
				{ count, max, min, sum },
				{
					count: values.length,
					max: values.length > 0 ? Math.max(...values) : null,
					min: values.length > 0 ? Math.min(...values) : null,
					sum: values.reduce((total, value) => total + value, 0),
				},
				`On ${ENGINE}, the ${NUMERIC_FIELD} statistics for ${principal}`,
			);
		});
	}

	suite('a set saved by one principal, read by each principal', () => {
		const SAVERS: readonly PrincipalName[] = ['everything', 'unmarkedOnly'];
		const sharedSetsIndex = `${esIndex}-shared-sets`;
		let sharedRouters: Readonly<Record<string, Served>> = {};
		let saved: Readonly<Record<string, SavedSet>> = {};

		before(async () => {
			sharedRouters = Object.fromEntries(
				await Promise.all(
					PRINCIPAL_NAMES.map(async (principal) => {
						const accessFilter = accessFilterFor(CATEGORY_PRINCIPALS[principal]);
						const served = await startRouter({
							documentType: DOCUMENT_TYPE,
							esClient,
							esIndex,
							getServerSideFilter: () => accessFilter,
							setsIndex: sharedSetsIndex,
						});

						return [principal, served];
					}),
				),
			);
			saved = Object.fromEntries(
				await Promise.all(
					SAVERS.map(async (saver) => {
						const savedSet = await saveSet(sharedRouters[saver], null);
						const shownIds = shownRecordsOf(saver).map(idOf);

						assert.deepEqual(
							savedSet.ids.toSorted(),
							shownIds.toSorted(),
							`On ${ENGINE}, the ids saved by ${saver}`,
						);
						assert.equal(savedSet.size, shownIds.length, `On ${ENGINE}, the size saved by ${saver}`);

						return [saver, savedSet];
					}),
				),
			);
		});

		after(async () => {
			await Promise.all(Object.values(sharedRouters).map((served) => served.close()));
			await dropIndices(esClient, sharedSetsIndex);
		});

		for (const saver of SAVERS) {
			for (const reader of PRINCIPAL_NAMES) {
				test(`${PRINCIPAL_DESCRIPTIONS[reader]} reads the set saved by ${saver} as the records it reaches, in stored order, and whole when it reaches all of them`, async () => {
					// Given the set the saver holds, with its membership and size from the checker and its order from the
					// stored set, and the records the checker shows the reader
					const savedSet = saved[saver];
					const saverShownIds = new Set(shownRecordsOf(saver).map(idOf));
					const reachedIds = new Set(shownRecordsOf(reader).map(idOf));
					const expectedIds = savedSet.ids.filter(
						(recordId) => saverShownIds.has(recordId) && reachedIds.has(recordId),
					);

					// When the reader reads the set by its id
					const read = await readSet(sharedRouters[reader], savedSet.setId);

					// Then it holds the records the reader reaches, in stored order, and a size equal to the count of those
					// records: the checker's count for the saver when the reader reaches all of them, zero when it reaches none
					assert.ok(read, `On ${ENGINE}, ${reader} is given no set for ${savedSet.setId}`);
					assert.deepEqual(
						read.ids,
						expectedIds,
						`On ${ENGINE}, the ids of the set saved by ${saver} for ${reader}`,
					);
					assert.equal(
						read.size,
						expectedIds.length,
						`On ${ENGINE}, the size of the set saved by ${saver} for ${reader}`,
					);
				});
			}
		}
	});

	suite('records holding several studies', () => {
		/** A principal, a record holding several studies, and whether the model serves that record to that principal. */
		type Decision = readonly [principal: PrincipalName, recordId: string, served: boolean];

		const RULES: readonly (readonly [rule: string, decisions: readonly Decision[]])[] = [
			[
				'withholds a record holding a study the principal does not hold',
				[
					['communityOnStudyA', 'ab-unmarked', false],
					['communityOnStudyA', 'ab-bulk', false],
				],
			],
			[
				'withholds a record holding both studies when either lacks a category the record carries there, and serves it when each holds them',
				[
					['controlledOnStudyA', 'ab-controlled', false],
					['controlledWithoutUnmarked', 'ab-controlled', true],
					['unmarkedOnly', 'ab-bulk', false],
					['unmarkedWithBulkOnStudyB', 'ab-bulk', true],
				],
			],
			[
				"withholds a record holding both studies when a study lacks its unmarked records and the record carries none of that study's categories",
				[
					['controlledWithoutUnmarked', 'ab-unmarked', false],
					['controlledWithoutUnmarked', 'ab-bulk', false],
					['unmarkedOnly', 'ab-unmarked', true],
				],
			],
			// The complement withholds only the resources the registration lists or the payload serves.
			[
				'serves a record holding a held study beside one neither served nor listed, deciding it by the held study alone',
				[
					['controlledWithoutUnmarked', 'a-and-unserved', false],
					['unmarkedOnly', 'a-and-unserved', true],
				],
			],
			[
				'withholds a record holding a held study beside one served but not held, listed or not',
				[
					['unmarkedOnly', 'a-and-unlisted', false],
					['everything', 'a-and-unlisted', true],
				],
			],
			[
				'serves a record holding only unlisted studies the audience serves to a principal granted them',
				[['everything', 'unlisted-pair', true]],
			],
		];

		for (const [rule, decisions] of RULES) {
			test(rule, async () => {
				// Given each principal and record, and whether the model serves that record to that principal
				// When the principal's GraphQL router answers hits, and the checker decides the record
				const decided = await Promise.all(
					decisions.map(async ([principal, recordId, served]) => {
						const { ids } = await hitsOf(routers[principal], null, { first: CATEGORY_RECORDS.length });
						const shown = isVisible({
							catalogue: CATALOGUE,
							grants: CATEGORY_PRINCIPALS[principal],
							record: recordOf(recordId),
							servedResources: CATEGORY_SERVED_RESOURCES,
						});

						return { checker: shown, engine: ids.includes(recordId), principal, recordId, served };
					}),
				);

				// Then the engine and the checker each decide every record as the rule does
				assert.deepEqual(
					decided.map(({ checker, engine, principal, recordId }) => ({
						checker,
						engine,
						principal,
						recordId,
					})),
					decided.map(({ principal, recordId, served }) => ({
						checker: served,
						engine: served,
						principal,
						recordId,
					})),
					`On ${ENGINE}, each side's decisions: ${JSON.stringify(decided)}`,
				);
			});
		}
	});
});

suite("the category fixture's records of one study each, through the Usher adapter", { concurrency: false }, () => {
	const esIndex = 'testing-category-parity-single-valued';
	const setsIndex = `${esIndex}-sets`;
	const CATALOGUE_ID = 'categories';
	const PRINCIPALS: readonly PrincipalName[] = [
		'communityOnStudyA',
		'controlledWithoutUnmarked',
		'everything',
		'unmarkedWithBulkOnStudyB',
	];
	const RECORDS = CATEGORY_RECORDS.filter((record) => resourcesOf({ catalogue: CATALOGUE, record }).length === 1);
	let bridge: FakeBridge;
	let served: Served;
	let verification: string;

	const targetFor = (principal: PrincipalName): Target => ({
		base: served.base,
		headers: { authorization: `Bearer ${principal}` },
	});

	before(async () => {
		await seed(esIndex, RECORDS);
		bridge = createFakeBridge({
			anonymous: {},
			principals: Object.fromEntries(
				PRINCIPALS.map((principal) => [
					principal,
					{ results: { [CATALOGUE_ID]: narrowingFor(principal) }, subject: `subject-${principal}` },
				]),
			),
		});
		const accessControl = createUsherAccessControl({
			bridge: bridge.core,
			catalogues: { [CATALOGUE_ID]: USHER_REGISTRATION },
			logger: createRecordingLogger().logger,
		});
		const { promise: handedOver, resolve } = Promise.withResolvers<CatalogueIndex>();
		const router = await arrangerRouter({
			configs: { documentType: DOCUMENT_TYPE, enableSets: true, esIndex, sets: { index: setsIndex } },
			esClient,
			getServerSideFilter: accessControl.filterFor(CATALOGUE_ID),
			onIndexMapping: (mapping, probe) => resolve({ mapping, probe }),
		});
		verification = await accessControl.verify({ [CATALOGUE_ID]: await handedOver }).then(
			() => 'passed',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		served = await serve(express().use([createUsherMiddleware(bridge.core), router]));
	});

	after(async () => {
		await served?.close();
		await dropIndices(esClient, esIndex, setsIndex);
		assert.deepEqual(bridge?.unexpected ?? [], [], 'a principal outside the fake bridge table was asked for');
	});

	test('passes the startup verification against its own index, and registers the catalogue', () => {
		assert.equal(verification, 'passed');
		assert.deepEqual(bridge.registered, [{ [CATALOGUE_ID]: USHER_REGISTRATION }]);
	});

	for (const principal of PRINCIPALS) {
		test(`${PRINCIPAL_DESCRIPTIONS[principal]} sees exactly the records of one study each the checker shows it`, async () => {
			// Given the records the checker shows the principal among those holding one study each
			const shownIds = visibleRecords({
				catalogue: CATALOGUE,
				grants: CATEGORY_PRINCIPALS[principal],
				records: RECORDS,
				servedResources: CATEGORY_SERVED_RESOURCES,
			}).map(idOf);

			// When the principal reads hits through the Bridge's layer and the adapter
			const hits = await hitsOf(targetFor(principal), null, { first: RECORDS.length });

			// Then the engine serves exactly those records
			assertServesExactly({ hits, principal, shownIds });
		});
	}
});
