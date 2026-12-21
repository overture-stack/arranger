import { configOptionalProperties } from '@overture-stack/arranger-types/configs/constants';
import { get, isEmpty, uniq } from 'lodash-es';
import { v4 as uuid } from 'uuid';

import {
	AccessControlDeniedError,
	AccessControlError,
	AccessControlUnavailableError,
} from '#accessControl/AccessControlError.js';
import { evaluateFilterCallback } from '#accessControl/filterCallback.js';
import includeEverything, { isIncludeEverythingFilter } from '#accessControl/includeEverything.js';
import { buildQuery } from '#middleware/index.js';
import {
	applyNestingPrefix,
	assertListedPath,
	assertListedRootFields,
	NESTING_ROOT_FIELD_NAMES,
	NESTING_UNLISTED_ROOT_FIELD_NAMES,
	restrictedSourceOf,
	unwrapHits,
} from '#middleware/utils/nestingPrefix.js';
import { setFilterResolverFor } from '#sets/resolveSetFilters.js';
import { requesterOf, savedAttributionFor } from '#sets/setsAccess.js';
import { SetsDisabledError } from '#sets/SetsDisabledError.js';
import { exactAnswerOf, SET_CHECK_CHUNK_SIZE } from '#sets/narrowSet.js';
import { describeMalformedSetProvenance, provenancePlanOf, recordedProvenanceOf } from '#sets/setProvenance.js';
import { recordsAttribution, recordsCatalogue, recordsProvenance } from '#sets/setsIndexMapping.js';
import { chunksOf, setValuesFieldOf, setValuesTermsOf } from '#sets/setValues.js';
import { logEvent } from '#utils/logEvent.js';
import { MIGRATION_GUIDE_URL } from '#utils/migrationGuide.js';

import { assertApplicableFilterIsSqon } from './utils/assertFilterIsSqon.js';
import compileFilter from './utils/compileFilter.js';
import { catalogueSearch } from './utils/esSearch.js';

const retrieveSetIds = async ({
	index, // searchIndex
	searchCatalogue,
	query,
	path,
	sort,
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
	BULK_SIZE = 1000,
	trackTotalHits = true,
}) => {
	// Documents sharing every sort value have no fixed order between requests, so a sort not ending in `_id`
	// could skip or repeat them across pages.
	const engineSort = sort.at(-1)?.fieldName === '_id' ? sort : [...sort, { fieldName: '_id', order: 'asc' }];
	const sourcePath = `_source.${path.split('__').join('.')}`;

	const search = async ({ searchAfter } = {}) => {
		// Under a prefix the engine returns only the envelope and listed root fields (see restrictedSourceOf).
		const source = restrictedSourceOf(nestingPrefix, rootFieldNames);
		const body = {
			...(!isEmpty(query) && { query }),
			...(searchAfter && {
				search_after: searchAfter,
			}),
		};

		const response = await searchCatalogue({
			index,
			// `applyNestingPrefix` passes the engine's `_id` through unchanged, so the default sort's `_id` is never
			// prefixed, even when the catalogue's real fields live under a nestingPrefix envelope.
			sort: engineSort.map(
				({ fieldName, order }) =>
					`${applyNestingPrefix(fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames)}:${order || 'asc'}`,
			),
			size: BULK_SIZE,
			track_total_hits: trackTotalHits,
			...(source && { _source: source }),
			body,
		});

		const hits =
			unwrapHits(response?.body?.hits, nestingPrefix, rootFieldNames, unlistedRootFieldNames)?.hits ?? [];
		// A hit lacking the path saves its `_id` as its value, and is reported apart so a check can match it by `_id`.
		const pathlessHits = hits.filter((hit) => get(hit, sourcePath) === undefined);

		return {
			ids: hits.map((hit) => get(hit, sourcePath, hit._id || '')),
			isLastPage: hits.length < BULK_SIZE,
			pathValues: hits.map((hit) => get(hit, sourcePath)).filter((value) => value !== undefined),
			pathlessIds: pathlessHits.map((hit) => hit._id).filter(Boolean),
			searchAfter: hits.at(-1)?.sort,
		};
	};
	const collect = async ({ pathlessIds = [], pathValues = [], searchAfter, ids = [] }) => {
		const page = await search({ searchAfter });
		const collected = [...ids, ...page.ids];
		const collectedPathValues = [...pathValues, ...page.pathValues];
		const collectedPathlessIds = [...pathlessIds, ...page.pathlessIds];
		if (page.isLastPage) {
			return {
				ids: uniq(collected),
				pathlessIds: uniq(collectedPathlessIds),
				pathValues: uniq(collectedPathValues),
			};
		}

		return collect({
			pathlessIds: collectedPathlessIds,
			pathValues: collectedPathValues,
			searchAfter: page.searchAfter,
			ids: collected,
		});
	};
	return collect({});
};

/**
 * The searches that check a set's records against the artifact-create filter, one per chunk of at most `chunkSize`
 * values: the records whose saved path holds a chunk's values, and those whose `_id` is a chunk of the path-less ids.
 * Each search counts under the view filter with the create filter negated, and is answered exactly or refused.
 * Chunks run one after another and stop at the first chunk holding a record outside the filter.
 *
 * @param {object} args
 * @returns {Promise<boolean>} whether any record of the selection falls outside the create filter.
 * @throws {Error} when a search is not answered exactly, or the create filter cannot be compiled against the set
 *   (for example it names a saved set that was not resolved), so the save is refused rather than checked short.
 */
const anyRecordOutsideCreateFilter = async ({
	catalogue,
	chunkSize,
	createFilter,
	enableSets,
	esClient,
	index,
	legacyDateFieldNames,
	nestedFieldNames,
	nestingPrefix,
	path,
	pathlessIds,
	pathValues,
	resolvedSets,
	rootFieldNames,
	serverSideFilter,
	setsIndex,
	unlistedRootFieldNames,
}) => {
	const fieldName = path.split('__').join('.');

	if (nestedFieldNames.some((nested) => fieldName === nested || fieldName.startsWith(`${nested}.`))) {
		throw new AccessControlError(
			`The saved path "${path}" lies inside a nested field, which the artifact-create check cannot count per record.`,
		);
	}

	const viewAndNotCreate = compileFilter({
		clientSideFilter: undefined,
		disableClientFilters: false,
		serverSideFilter: { content: [serverSideFilter, { content: [createFilter], op: 'not' }], op: 'and' },
	});
	const serverQuery = buildQuery({
		caller: 'resolveSets',
		enableSets,
		legacyDateFieldNames,
		nestedFieldNames,
		nestingPrefix,
		rootFieldNames,
		unlistedRootFieldNames,
		filters: viewAndNotCreate,
		resolvedSets,
		setsIndex,
	});
	const search = catalogueSearch({ catalogue, esClient, readPath: 'sets', serverSideFilter });

	const holdsOutside = async (valuesClause) => {
		const response = await search({
			allow_partial_search_results: false,
			body: { query: { bool: { filter: [valuesClause, serverQuery] } }, track_total_hits: true },
			index,
			size: 0,
		});

		return exactAnswerOf(response.body, catalogue).total > 0;
	};

	const anyChunkHolds = async (chunks, valuesClauseOf) => {
		if (chunks.length === 0) {
			return false;
		}
		const [first, ...rest] = chunks;

		return (await holdsOutside(valuesClauseOf(first))) || anyChunkHolds(rest, valuesClauseOf);
	};

	const pathValueChunks = chunksOf(pathValues, chunkSize);
	const pathlessChunks = chunksOf(pathlessIds, chunkSize);

	return (
		(await anyChunkHolds(pathValueChunks, (values) =>
			setValuesTermsOf({ fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames, values }),
		)) || anyChunkHolds(pathlessChunks, (values) => setValuesTermsOf({ fieldName: '_id', nestingPrefix, values }))
	);
};

/**
 * The option a save records by, as the router's `provenance` function answers it for this save, checked as the router
 * checks an option at construction. Undefined where the function answers none.
 *
 * @param {Function} provenance the router's `provenance` function, called once.
 * @returns {object | undefined}
 * @throws {TypeError} when the function answers an option that cannot be recorded.
 */
const optionFor = (provenance) => {
	const option = provenance();
	const problem = option === undefined ? undefined : describeMalformedSetProvenance(option);

	if (problem) {
		throw new TypeError(`The provenance option answered for this save is malformed: ${problem}.`);
	}

	return option;
};

/** The name and message of a failed save's error, the only parts of it a provenance failure's log line holds. */
const failureFieldsOf = (error) =>
	error instanceof Error ? { message: error.message, name: error.name } : { name: typeof error };

/**
 * The option a save records by, read from the router's `provenance` function once for the save, before any record is
 * read. A failure is logged as `sets.provenance_failed`, with the failure's name and message only, and rethrown.
 *
 * @param {object} args
 * @returns {object | undefined} the option, or undefined where the function answers none.
 * @throws {TypeError} when the function answers an option that cannot be recorded, or throws.
 */
const provenanceOptionOf = ({ catalogue, path, provenance }) => {
	try {
		return optionFor(provenance);
	} catch (error) {
		logEvent('error', 'sets.provenance_failed', { catalogue, path, ...failureFieldsOf(error) });
		throw error;
	}
};

/**
 * The provenance of a set's records: which resource each holds, and which categories it draws on, as `provenancePlanOf`
 * plans and `recordedProvenanceOf` reads, under the option the save records by. The records are chunked as the
 * artifact-create check chunks them, and each chunk is one search, counted under the saver's view filter. Chunks run
 * one after another. Nothing is recorded short: a search not answered exactly, or a record holding no resource value,
 * refuses the set.
 *
 * @param {object} args
 * @returns {Promise<string[]>} the distinct entries, sorted by code unit; empty for a set with no records.
 * @throws {AccessControlError} when the saved path or the resource field lies inside a nested field, which cannot be
 *   counted per record.
 * @throws {Error} when a search is not answered exactly, or the resource count is not answered.
 */
const provenanceOfRecords = async ({
	catalogue,
	chunkSize,
	enableSets,
	esClient,
	index,
	legacyDateFieldNames,
	nestedFieldNames,
	nestingPrefix,
	option,
	path,
	pathlessIds,
	pathValues,
	resolvedSets,
	rootFieldNames,
	serverSideFilter,
	setsIndex,
	unlistedRootFieldNames,
}) => {
	const fieldName = path.split('__').join('.');
	const isNested = (name) => nestedFieldNames.some((nested) => name === nested || name.startsWith(`${nested}.`));

	if (isNested(fieldName) || isNested(option.fieldName)) {
		throw new AccessControlError(
			`The saved path "${path}" or the resource field "${option.fieldName}" lies inside a nested field, which the provenance check cannot count per record.`,
		);
	}

	const compile = (filter) =>
		buildQuery({
			caller: 'resolveSets',
			enableSets,
			filters: compileFilter({
				clientSideFilter: undefined,
				disableClientFilters: false,
				serverSideFilter: filter,
			}),
			legacyDateFieldNames,
			nestedFieldNames,
			nestingPrefix,
			resolvedSets,
			rootFieldNames,
			setsIndex,
			unlistedRootFieldNames,
		});
	const plan = provenancePlanOf({
		compile,
		engineField: setValuesFieldOf({
			fieldName: option.fieldName,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
		}),
		option,
	});
	const viewQuery = compile(serverSideFilter);
	const search = catalogueSearch({ catalogue, esClient, readPath: 'sets', serverSideFilter });

	const recordedInChunk = async (valuesClause) => {
		const response = await search({
			allow_partial_search_results: false,
			body: {
				aggs: plan.aggregations,
				query: { bool: { filter: [valuesClause, viewQuery] } },
				track_total_hits: true,
			},
			index,
			size: 0,
		});

		return recordedProvenanceOf({
			aggregations: exactAnswerOf(response.body, catalogue).aggregations,
			plan,
			unmatched: option.unmatched,
		});
	};

	const clauses = [
		...chunksOf(pathValues, chunkSize).map((values) =>
			setValuesTermsOf({ fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames, values }),
		),
		...chunksOf(pathlessIds, chunkSize).map((values) =>
			setValuesTermsOf({ fieldName: '_id', nestingPrefix, values }),
		),
	];
	const entries = await clauses.reduce(
		async (previous, clause) => [...(await previous), ...(await recordedInChunk(clause))],
		Promise.resolve([]),
	);

	return [...new Set(entries)].sort();
};

/**
 * The saveSet mutation's resolver. Each set records how it was saved, as its `attribution`: with the host's
 * `getRequester`, by the principal it names, whatever `userId` the client sends, or anonymously, and a suspended
 * principal saves nothing; without it, unattributed, keeping the `userId` the client sends as data. The saved set
 * is returned without its `userId`, which no reader is given. Where the sets index does not map `attribution` as a
 * keyword at the time of the save, a set is saved without the mark only when sets have no owners, since a set with no
 * mark is read as unattributed, and nothing is written into a field the index does not map.
 *
 * @param {object} args
 * @param {boolean} [args.enableSets] whether saved sets are enabled; a save is refused before anything is read when they are not.
 * @param {Function} [args.getRequester] the host's answer to who made a request.
 * @param {Function} args.getServerSideFilter the filter callback the saved records are selected under.
 * @param {number} [args.artifactCreateChunkSize] the most saved values one artifact-create check search names; a test may
 *   lower it. Defaults to `SET_CHECK_CHUNK_SIZE`.
 * @param {Function} [args.getArtifactCreateFilter] the records the requester may create an artifact from. Absent, no
 *   creation check runs; given, the set is refused when any of its records falls outside it.
 * @param {Function} [args.provenance] the router's `provenance` function, called on each save, which answers the
 *   `SetProvenanceOption` the set records its provenance by, or undefined to record none. The set stores the option's
 *   `testSemantics` in `provenanceSemantics` beside its `provenance`, and neither is ever stored without the other. Absent,
 *   the set records none, and no provenance is read or written.
 * @param {string} [args.setsIndex] the catalogue's own sets index, absent while saved sets are not enabled.
 * @param {object} [args.setsScope] the catalogue the saved set is recorded as belonging to, and scoped by under `getRequester`.
 * @param {Array} args.types the catalogue's types.
 * @throws {SetsDisabledError} while saved sets are not enabled, before any engine call.
 * @throws {AccessControlUnavailableError} for a suspended principal, before anything is read or stored.
 * @throws {AccessControlError} where sets have owners and the sets index cannot record the mark, before any record
 *   is read or anything stored.
 * @throws {AccessControlDeniedError} of kind `no-artifact-create` when a record the set would hold falls outside the
 *   artifact-create filter, before anything is stored; the set is saved whole or not at all.
 * @throws {AccessControlError} where the provenance function answers an option and the sets index does not map both
 *   `provenance` and `provenanceSemantics` as keywords, before any record is read or anything stored.
 * @throws {Error} where the provenance function throws, or a `TypeError` where it answers a malformed option, before
 *   any record is read or anything stored; logged as `sets.provenance_failed`.
 */
export const saveSet =
	({
		artifactCreateChunkSize = SET_CHECK_CHUNK_SIZE,
		enableSets,
		getArtifactCreateFilter,
		getRequester,
		getServerSideFilter,
		provenance,
		setsIndex,
		setsScope,
		types,
	}) =>
	async (obj, { type, userId, sqon, path, sort, refresh = 'WAIT_FOR' }, context) => {
		if (!enableSets) {
			throw new SetsDisabledError();
		}

		// The host's callbacks answer first, so a refusal they make is logged by the host, with its own detail.
		const serverSideFilter = evaluateFilterCallback({ context, getServerSideFilter, readPath: 'sets' });
		const artifactCreateFilter = getArtifactCreateFilter
			? evaluateFilterCallback({ context, getServerSideFilter: getArtifactCreateFilter, readPath: 'sets' })
			: includeEverything(context);
		const requester = getRequester ? requesterOf({ context, getRequester }) : undefined;

		// A backstop for a host whose callbacks serve a suspended principal: a set cannot be given its creator yet.
		if (requester?.kind === 'suspended') {
			throw new AccessControlUnavailableError(
				'The requester is signed in but not confirmed, so no saved set can be given its creator yet.',
				{ retryAfterSeconds: requester.retryAfterSeconds },
			);
		}

		const { esClient } = context;
		const marksRecorded = await recordsAttribution({ esClient, setsIndex });

		if (requester && !marksRecorded) {
			throw new AccessControlError(
				`The sets index "${setsIndex}" does not map attribution as a keyword, so it cannot record who saved a set, and no set is saved while saved sets have owners. Add it as ${MIGRATION_GUIDE_URL}#sets-index-attribution describes.`,
			);
		}

		const catalogue = setsScope?.catalogue;
		const catalogueRecorded = catalogue !== undefined && (await recordsCatalogue({ esClient, setsIndex }));

		if (requester && !catalogueRecorded) {
			throw new AccessControlError(
				`The sets index "${setsIndex}" does not map catalogue as a keyword, so it cannot record which catalogue a set was saved from, and no set is saved while saved sets have owners. Add it as ${MIGRATION_GUIDE_URL}#sets-index-per-catalogue describes.`,
			);
		}

		const { attribution, userId: savedUserId } = savedAttributionFor({ clientUserId: userId, requester });

		const catalogueType = types.find(([, x]) => x.name === type)[1];
		const { nested_fieldNames: nestedFieldNames, index, config } = catalogueType;
		const nestingPrefix = config?.[configOptionalProperties.NESTING_PREFIX];
		const rootFieldNames = config?.[NESTING_ROOT_FIELD_NAMES];
		const unlistedRootFieldNames = config?.[NESTING_UNLISTED_ROOT_FIELD_NAMES];
		const catalogueLabel = catalogueType.label ?? catalogueType.name;
		const recordedOption =
			provenance === undefined ? undefined : provenanceOptionOf({ catalogue: catalogueLabel, path, provenance });

		// Provenance is read through every chunk before anything is stored, so an index unable to hold it
		// is refused first. A function answering no option records nothing, so it needs no mapping.
		if (recordedOption !== undefined && !(await recordsProvenance({ esClient, setsIndex }))) {
			throw new AccessControlError(
				`The sets index "${setsIndex}" does not map both provenance and provenanceSemantics as keywords, so it cannot record the records a set holds, and no set is saved with provenance recorded. Add them as ${MIGRATION_GUIDE_URL}#sets-index-provenance describes.`,
			);
		}

		// The client's own filter and sort are checked before they are merged or resolved (see assertListedRootFields).
		assertApplicableFilterIsSqon({ clientSideFilter: sqon, disableClientFilters: context.disableClientFilters });
		assertListedRootFields({
			fieldNames: (sort ?? []).map(({ fieldName }) => fieldName),
			nestingPrefix,
			sqon,
			unlistedRootFieldNames,
		});

		// The path is read from each hit, so a path naming an unlisted root field is refused before any search.
		assertListedPath({ nestingPrefix, path, unlistedRootFieldNames });

		const resolveSets = setFilterResolverFor({ context, enableSets, esClient, getRequester, setsIndex, setsScope });
		const compiledFilter = compileFilter({
			clientSideFilter: sqon,
			disableClientFilters: context.disableClientFilters,
			serverSideFilter,
		});
		const resolvedSets = await resolveSets(compiledFilter);
		const query = buildQuery({
			caller: 'resolveSets',
			enableSets,
			legacyDateFieldNames: catalogueType.legacyDateFieldNames,
			nestedFieldNames,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
			filters: compiledFilter,
			resolvedSets,
			setsIndex,
		});

		const { ids, pathlessIds, pathValues } = await retrieveSetIds({
			index,
			query,
			path,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
			searchCatalogue: catalogueSearch({
				catalogue: catalogueType.label ?? catalogueType.name,
				esClient,
				readPath: 'sets',
				serverSideFilter,
			}),
			sort:
				sort && sort.length
					? sort
					: [
							{
								fieldName: '_id',
								order: 'asc',
							},
						],
		});

		if (!isIncludeEverythingFilter(artifactCreateFilter) && ids.length > 0) {
			const catalogue = catalogueType.label ?? catalogueType.name;
			const holdsOutside = await anyRecordOutsideCreateFilter({
				catalogue,
				chunkSize: artifactCreateChunkSize,
				createFilter: artifactCreateFilter,
				enableSets,
				esClient,
				index,
				legacyDateFieldNames: catalogueType.legacyDateFieldNames ?? [],
				nestedFieldNames,
				nestingPrefix,
				path,
				pathlessIds,
				pathValues,
				resolvedSets,
				rootFieldNames,
				serverSideFilter,
				setsIndex,
				unlistedRootFieldNames,
			}).catch((error) => {
				logEvent('error', 'sets.artifact_create_check_failed', { catalogue, message: error.message, path });
				throw error;
			});

			if (holdsOutside) {
				throw new AccessControlDeniedError({ catalogue, kind: 'no-artifact-create' });
			}
		}

		const recordedProvenance =
			recordedOption === undefined
				? undefined
				: await provenanceOfRecords({
						catalogue: catalogueLabel,
						chunkSize: artifactCreateChunkSize,
						enableSets,
						esClient,
						index,
						legacyDateFieldNames: catalogueType.legacyDateFieldNames ?? [],
						nestedFieldNames,
						nestingPrefix,
						option: recordedOption,
						path,
						pathlessIds,
						pathValues,
						resolvedSets,
						rootFieldNames,
						serverSideFilter,
						setsIndex,
						unlistedRootFieldNames,
					}).catch((error) => {
						logEvent('error', 'sets.provenance_failed', {
							catalogue: catalogueLabel,
							path,
							...failureFieldsOf(error),
						});
						throw error;
					});

		const body = {
			setId: uuid(),
			createdAt: Date.now(),
			ids,
			type,
			path,
			// A set records the client's filter only where that filter selected its ids.
			sqon: context.disableClientFilters ? null : sqon,
			...(marksRecorded && { attribution }),
			...(catalogueRecorded && { catalogue }),
			userId: savedUserId,
			size: ids.length,
		};

		await esClient.index({
			index: setsIndex,
			id: body.setId,
			refresh: refresh.toLowerCase(),
			body:
				recordedProvenance === undefined
					? body
					: { ...body, provenance: recordedProvenance, provenanceSemantics: recordedOption.testSemantics },
		});

		return { ...body, userId: null };
	};
