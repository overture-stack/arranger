import { Readable } from 'node:stream';

import {
	configOptionalProperties,
	configRootProperties,
	downloadProperties,
} from '@overture-stack/arranger-types/configs/constants';

import { AccessControlQueryTooLargeError } from '#accessControl/AccessControlError.js';
import { isIncludeEverythingFilter } from '#accessControl/includeEverything.js';
import { readAccessControlRecord } from '#accessControl/accessControlRecord.js';
import { resolveServerSideFilter } from '#accessControl/resolveServerSideFilter.js';
import fallbackConfigs from '#config/index.js';
import { assertApplicableFilterIsSqon } from '#mapping/utils/assertFilterIsSqon.js';
import compileFilter from '#mapping/utils/compileFilter.js';
import { isInvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';
import { buildQuery, isESValueSafeJSInt } from '#middleware/index.js';
import {
	applyNestingPrefix,
	assertListedRootFields,
	NESTING_ROOT_FIELD_NAMES,
	NESTING_UNLISTED_ROOT_FIELD_NAMES,
	ROOT_FIELD_RESOLUTION_ERROR_NAME,
	restrictedSourceOf,
	unwrapSource,
} from '#middleware/utils/nestingPrefix.js';
import { CLAUSE_LIMIT_RULE, findClauseLimitRefusal } from '#searchClient/clauseLimit.js';
import { setFilterResolverFor } from '#sets/resolveSetFilters.js';
import { isSetsDisabledError } from '#sets/SetsDisabledError.js';
import { exportStateOf } from '#utils/context.js';
import { logEvent, serializeError } from '#utils/logEvent.js';

/**
 * An export refused for what its caller sent rather than for a fault on the server. The message names
 * what was wrong without repeating the value, since the value may have come from a client. The
 * `./download` entry point exports it so an integration can tell the outcomes apart as the router's
 * own `/download` does: this error is a bad request, answered with a 400, while an
 * `AccessControlError` or `AccessControlQueryTooLargeError` is a refusal and any other error a server
 * fault, each answered with a 500.
 */
export class InvalidExportRequestError extends Error {
	name = 'InvalidExportRequestError';
}

const requirePageSize = (chunkSize) => {
	if (Number.isInteger(chunkSize) && chunkSize > 0) {
		return chunkSize;
	}

	throw new InvalidExportRequestError('chunkSize must be a positive integer, sent as a JSON number.');
};

const SORT_ORDERS = ['asc', 'desc'];

const isSortEntry = (entry) =>
	typeof entry === 'object' &&
	entry !== null &&
	typeof entry.fieldName === 'string' &&
	entry.fieldName.length > 0 &&
	typeof entry.order === 'string' &&
	SORT_ORDERS.includes(entry.order.toLowerCase());

/**
 * Whether `sort` can order an export: an array, empty for the default order, of objects each naming a
 * non-empty `fieldName` and an `order` of `asc` or `desc` in any case. A hole in the array counts as
 * an entry, and is refused as one.
 *
 * @param {unknown} sort the value to check, as a caller or a client sent it.
 * @returns {boolean}
 */
export const isExportSort = (sort) => Array.isArray(sort) && Array.from(sort).every(isSortEntry);

const requireSort = (sort) => {
	if (isExportSort(sort)) {
		return sort.map(({ fieldName, order }) => ({ fieldName, order: order.toLowerCase() }));
	}

	throw new InvalidExportRequestError(
		'sort must be an array of entries, each with a non-empty fieldName and an order of asc or desc.',
	);
};

const compileQuery = (queryArguments) => {
	try {
		return buildQuery({ caller: 'getAllData', ...queryArguments });
	} catch (cause) {
		// A refusal for saved sets being disabled is the server's answer, not a fault in the filter's rules.
		if (isSetsDisabledError(cause)) {
			throw cause;
		}

		// A root field the deployment's own filter names, which the catalogue does not list, is the server's fault. It
		// is a plain Error with the cause kept for the log, answered as a server fault.
		if (cause?.name === ROOT_FIELD_RESOLUTION_ERROR_NAME) {
			throw new Error('The export filter could not be compiled because of a problem on the server.', { cause });
		}

		// Every other compile failure is the caller's. A broken SQON rule is named, since its message never carries the
		// filter's values; anything else stays unnamed, since its message may describe the compiler's internals.
		throw new InvalidExportRequestError(
			isInvalidFilterError(cause)
				? `The export filter could not be compiled: ${cause.message}`
				: 'The export filter could not be compiled.',
			{ cause },
		);
	}
};

// A caller's 0 asks for the configured limit, and a configured 0 means no limit at all. Where the configured
// limit is a ceiling, a caller's own limit applies only when it is smaller.
const rowLimitFor = ({ downloads, maxRows }) => {
	const configured = downloads[downloadProperties.MAX_ROWS] > 0 ? downloads[downloadProperties.MAX_ROWS] : Infinity;
	const requested = downloads[downloadProperties.ALLOW_CUSTOM_MAX_ROWS] && maxRows > 0 ? maxRows : undefined;

	return requested === undefined
		? configured
		: downloads[downloadProperties.MAX_ROWS_IS_CEILING]
			? Math.min(requested, configured)
			: requested;
};

const searchAfterLastOf = (hits) => {
	const sortValues = hits.at(-1)?.sort;

	if (Array.isArray(sortValues)) {
		return sortValues.map(isESValueSafeJSInt);
	}

	throw new Error('A page of the export carried no sort values to continue after.');
};

// The engine's refusal of a query past its clause limit is the access filter's where one restricts any
// record, and the caller's own filter's where none does.
const searchFailureFor = ({ catalogue, cause, serverSideFilterApplies }) => {
	const refusal = findClauseLimitRefusal(cause);

	return refusal
		? serverSideFilterApplies
			? new AccessControlQueryTooLargeError({
					catalogue,
					cause,
					clauseLimit: refusal.clauseLimit,
					readPath: 'export',
				})
			: new InvalidExportRequestError(CLAUSE_LIMIT_RULE, { cause })
		: new Error('The search engine failed to return a page of the export.', { cause });
};

// The engine's own failures are kept as the cause, for the server log: they can quote the caller's
// sort fields or filter values, so they never become the message. `query` is sent even if it compiled
// empty, which the engine refuses, where leaving it out would match every document.
const pageSearcher =
	({ catalogue, esClient, index, query, serverSideFilterApplies, source, sort }) =>
	async ({ searchAfter, size, trackTotalHits }) => {
		const { body } = await esClient
			.search({
				...(serverSideFilterApplies ? { allow_partial_search_results: false } : {}),
				// Under a prefix, the page asks for the envelope and listed root fields only (see restrictedSourceOf).
				...(source && { _source: source }),
				body: {
					query,
					...(searchAfter ? { search_after: searchAfter } : {}),
					sort,
					track_total_hits: trackTotalHits,
				},
				index,
				size,
			})
			.catch((cause) => {
				throw searchFailureFor({ catalogue, cause, serverSideFilterApplies });
			});

		if ((body._shards?.failed ?? 0) === 0) {
			return { hits: body.hits.hits, total: body.hits.total?.value ?? body.hits.total };
		}

		throw new Error('A page of the export failed on some shards, so the export would be incomplete.', {
			cause: body._shards,
		});
	};

// Pulled one page at a time as the stream is read, so a consumer that stops reading stops the
// searches, and one that destroys the stream ends them after the page already requested.
async function* exportChunks({
	aliasedRootFieldNames,
	chunkSize,
	nestingPrefix,
	rowLimit,
	searchPage,
	unlistedRootFieldNames,
}) {
	const firstSize = Math.min(chunkSize, rowLimit);
	const firstPage = await searchPage({ size: firstSize, trackTotalHits: true });
	const matchingTotal = firstPage.total;
	const total = typeof matchingTotal === 'number' ? Math.min(matchingTotal, rowLimit) : matchingTotal;
	// Additive beside `{ hits, total }`, so an export the limit cuts short says so to every reader.
	const truncated = typeof matchingTotal === 'number' && matchingTotal > rowLimit;

	let delivered = 0;
	let hits = firstPage.hits;
	let size = firstSize;

	while (hits.length > 0) {
		// A root field's `_name` is added to an exported row only when a requested column reads it.
		yield {
			hits: hits.map((hit) =>
				unwrapSource(hit?._source, nestingPrefix, aliasedRootFieldNames, unlistedRootFieldNames),
			),
			matchingTotal,
			total,
			truncated,
		};

		delivered += hits.length;
		const hasMore = hits.length >= size && delivered < rowLimit;
		const searchAfter = hasMore ? searchAfterLastOf(hits) : undefined;
		size = Math.min(chunkSize, rowLimit - delivered);
		hits = hasMore ? (await searchPage({ searchAfter, size, trackTotalHits: false })).hits : [];
	}
}

/**
 * Streams the documents an export selects as `{ hits, matchingTotal, total, truncated }` chunks, one per
 * search page, under the filter resolved from the context's access-control record and the caller's own
 * callback. `total` is capped at the row limit, `matchingTotal` is how many documents the filter matches,
 * and `truncated` says whether the limit cut the export short. Every refusal rejects the call before any
 * search, and a failed search or shard errors the stream, or is logged as `download.stream_failed` when it
 * fails after the stream was destroyed. Where the resolved filter restricts any record, a
 * shard refusing a search fails it, and the engine's refusal of a query past its clause limit errors the
 * stream with an `AccessControlQueryTooLargeError`; where it restricts none, that refusal errors it with an
 * `InvalidExportRequestError` stating the rule the caller's filter broke.
 *
 * @template Context
 * @param {object} args
 * @param {number} [args.chunkSize] how many documents each page asks for, a positive integer, where leaving
 *   it out takes the catalogue's configured size, `DOWNLOAD_STREAM_BUFFER_SIZE`.
 * @param {Context} [args.ctx] the request context, normally the one a router built.
 * @param {import('@overture-stack/arranger-types/configs').GetServerSideFilterFn<Context>} [args.getServerSideFilter]
 *   a filter of the caller's own, which can only narrow the one the router recorded.
 * @param {number | null} [args.maxRows] the caller's row limit, honoured only when the catalogue allows
 *   custom row limits, where 0 asks for the configured one.
 * @param {{ fieldName: string, order: 'asc' | 'desc' }[]} [args.sort] the export's order, ahead of the
 *   `_id` tiebreaker: entries each naming a non-empty `fieldName` and an `order` of `asc` or `desc` in
 *   any case, where leaving it out or passing an empty array keeps the default order.
 * @param {Function} [args.getRequester] the host's answer to who made a request, given with saved sets that have owners,
 *   for a context no GraphQL router built. A context the GraphQL router built applies the `getRequester` it recorded,
 *   or none where it recorded none, whatever is passed here.
 * @param {unknown} [args.sqon] the caller's filter.
 * @returns {Promise<import('node:stream').Readable>}
 * @throws {AccessControlError} when no filter can be resolved or a callback cannot be evaluated.
 * @throws {SetsDisabledError} when the filter looks up a saved set while saved sets are not enabled.
 * @throws {InvalidExportRequestError} when `chunkSize` is not a positive integer, `sort` is not an array
 *   of such entries, the client's filter or sort names an unlisted root field, or the filter cannot be compiled
 *   for a reason of the caller's own, such as a malformed filter.
 * @throws {Error} when the deployment's own server-side filter names a root field the catalogue does not list. The
 *   error's cause carries the rule; its message is the server's fixed text.
 */
export default async ({
	chunkSize,
	columns = [],
	ctx: givenContext = {},
	getRequester,
	getServerSideFilter,
	maxRows = null,
	sort = [],
	sqon,
}) => {
	const ctx = exportStateOf(givenContext);
	const serverSideFilter = resolveServerSideFilter({ context: ctx, getServerSideFilter });
	const { configs, esClient } = ctx;
	// A caller's own chunkSize wins, and is checked as the caller's input. Otherwise the catalogue's
	// DOWNLOAD_STREAM_BUFFER_SIZE pages the export where it is usable, as in 3.0, and the default where not,
	// since a server setting is never the request's fault.
	const configuredPageSize =
		configs.config?.[configRootProperties.DOWNLOADS]?.[downloadProperties.STREAM_BUFFER_SIZE];
	const pageSize =
		chunkSize === undefined
			? Number.isInteger(configuredPageSize) && configuredPageSize > 0
				? configuredPageSize
				: fallbackConfigs.downloads.chunkSize
			: requirePageSize(chunkSize);
	const exportSort = requireSort(sort);
	const nestingPrefix = configs.config?.[configOptionalProperties.NESTING_PREFIX];
	// Undefined when the catalogue's root fields are unknown: resolution then fails closed rather than guessing a path.
	const rootFieldNames = configs.config?.[NESTING_ROOT_FIELD_NAMES];
	const unlistedRootFieldNames = configs.config?.[NESTING_UNLISTED_ROOT_FIELD_NAMES];
	// A root field's `_name` is added to an exported row only when a requested column reads it, or a field under it
	// (`_name.child`), so an export without such a column keeps each row as it was stored.
	const columnNames = columns.flatMap((column) => [column?.accessor, column?.fieldName]);
	const aliasedRootFieldNames = (rootFieldNames ?? []).filter((name) =>
		columnNames.some((columnName) => columnName === `_${name}` || columnName?.startsWith(`_${name}.`)),
	);

	// From the mapping, like every other call site, rather than from `extendedFields`: nesting is an
	// index-mapping fact, and `extendedFields` falls back to raw file config whenever extending the
	// mapping throws, including when a catalogue simply has no `extended.json`. Every nested field has
	// to be listed here for its filters to compile as nested queries.
	//
	// Guarded rather than defaulted, because `buildQuery` defaults this argument to `[]`: a `configs`
	// that never went through `addMappingsToTypes` would otherwise reach the compiler with no nested
	// field listed, and nothing raised. Absent is a wiring fault, not "nothing nested".
	if (!Array.isArray(configs.nested_fieldNames)) {
		throw new Error(
			`Cannot build an export query for "${configs.name}": its configs carry no \`nested_fieldNames\`. ` +
				'That list comes from the index mapping via `addMappingsToTypes`, and every filter on a nested field ' +
				'needs it to compile as a nested query.',
		);
	}

	const disableClientFilters = configs.config?.[configOptionalProperties.DISABLE_FILTERS] ?? false;

	// Export is a read path like any other, so the access-control filter has to be composed here
	// too. Without this the caller's SQON reaches Elasticsearch alone and the export returns every
	// document the query matches, whatever the deployment's filter says.
	// The export's own filter and sort are checked before they are merged or resolved (see assertListedRootFields).
	try {
		assertApplicableFilterIsSqon({ clientSideFilter: sqon, disableClientFilters });
		assertListedRootFields({
			fieldNames: exportSort.map(({ fieldName }) => fieldName),
			nestingPrefix,
			sqon,
			unlistedRootFieldNames,
		});
	} catch (cause) {
		// The client's own mistake answers 400, as every other export refusal does.
		if (isInvalidFilterError(cause)) {
			throw new InvalidExportRequestError(cause.message, { cause });
		}

		throw cause;
	}

	// A context the GraphQL router built carries the catalogue's own sets index and scope, and the getRequester it was
	// built with, which no caller can drop or swap; one built elsewhere carries neither, so a saved-set filter is refused
	// there.
	const record = readAccessControlRecord(ctx);
	const resolveSets = setFilterResolverFor({
		context: ctx,
		enableSets: configs.enableSets ?? false,
		esClient,
		getRequester: record ? record.getRequester : getRequester,
		setsIndex: configs.setsIndex,
		setsScope: configs.setsScope,
	});
	const compiledFilter = compileFilter({
		clientSideFilter: sqon,
		disableClientFilters,
		serverSideFilter,
	});
	const resolvedSets = await resolveSets(compiledFilter);
	const query = compileQuery({
		enableSets: configs.enableSets ?? false,
		filters: compiledFilter,
		resolvedSets,
		legacyDateFieldNames: configs.legacyDateFieldNames,
		nestedFieldNames: configs.nested_fieldNames,
		nestingPrefix,
		rootFieldNames,
		unlistedRootFieldNames,
		setsIndex: configs.setsIndex,
	});

	const esSort = exportSort
		.map(({ fieldName, order }) => ({
			[applyNestingPrefix(fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames)]: order,
		}))
		.concat({ _id: 'asc' });

	const searchPage = pageSearcher({
		catalogue: configs.label ?? configs.name,
		esClient,
		index: configs.index,
		query,
		serverSideFilterApplies: !isIncludeEverythingFilter(serverSideFilter),
		source: restrictedSourceOf(nestingPrefix, rootFieldNames),
		sort: esSort,
	});

	// A page failing once the consumer has destroyed the stream reaches no reader, so it is logged here.
	const chunks = Readable.from(
		exportChunks({
			aliasedRootFieldNames,
			chunkSize: pageSize,
			nestingPrefix,
			unlistedRootFieldNames,
			rowLimit: rowLimitFor({ downloads: configs.config[configRootProperties.DOWNLOADS], maxRows }),
			searchPage: (pageArguments) =>
				searchPage(pageArguments).catch((error) => {
					if (chunks.destroyed) {
						logEvent('error', 'download.stream_failed', { error: serializeError(error, { stack: true }) });
					}

					throw error;
				}),
		}),
	);

	return chunks;
};
