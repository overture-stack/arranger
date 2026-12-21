import { configOptionalProperties, tableDefaults } from '@overture-stack/arranger-types/configs/constants';
import getFields from 'graphql-fields';
import { JSONPath } from 'jsonpath-plus';
import { chunk, isObject, flattenDeep } from 'lodash-es';

import { evaluateFilterCallback } from '#accessControl/filterCallback.js';
import { serverSideFilterFor } from '#accessControl/networkServerSideFilter.js';
// import { ENV_CONFIG } from '#config/index.js';
import { buildQuery, isESValueSafeJSInt } from '#middleware/index.js';
import {
	applyNestingPrefix,
	applyNestingPrefixToFieldNames,
	assertListedRootFields,
	NESTING_ROOT_FIELD_NAMES,
	NESTING_UNLISTED_ROOT_FIELD_NAMES,
	unwrapHits,
} from '#middleware/utils/nestingPrefix.js';
import { setFilterResolverFor } from '#sets/resolveSetFilters.js';

import { assertApplicableFilterIsSqon } from './utils/assertFilterIsSqon.js';
import compileFilter from './utils/compileFilter.js';
import { catalogueSearch } from './utils/esSearch.js';

const findCopyToSourceFields = (mapping, path = '', results = {}) => {
	Object.entries(mapping).forEach(([k, v]) => {
		if (v.type === 'nested') {
			findCopyToSourceFields(v.properties, k, results);
		} else if (Object.keys(v).includes('copy_to')) {
			const fullPath = path ? `${path}.${k}` : k;
			const copy_to = v.copy_to[0];
			results[copy_to] = [...(results[copy_to] || []), fullPath];
		}
	});
	return results;
};

/**
 * The paths of the fields the schema types as JSON, those mapped with `type: 'object'`, which a hit serves whole, as
 * stored.
 *
 * @param {Record<string, any>} [mapping] a type's mapping, its properties at the root.
 * @param {string} [parent] the path the mapping sits under.
 * @returns {string[]}
 */
const jsonFieldPathsOf = (mapping = {}, parent = '') =>
	Object.entries(mapping).flatMap(([fieldName, metadata]) => {
		const fullPath = parent ? `${parent}.${fieldName}` : fieldName;

		return metadata?.type === 'object'
			? [fullPath]
			: metadata?.properties
				? jsonFieldPathsOf(metadata.properties, fullPath)
				: [];
	});

const processChunk = ({
	copyToSourceFields,
	extendedFieldsObj,
	graphqlNameByPath = {},
	hits,
	jsonFieldPaths = [],
	nestedFieldNames,
	nestingPrefix,
	rootFieldNames = [],
}) => {
	const warnings = [];
	// unwrapSource (middleware/utils/nestingPrefix.ts) merges the envelope's contents onto the top
	// level but deliberately leaves the envelope key itself in place, on the assumption that it's
	// inert since the schema never references it. That held before this file did anything more than
	// pass values through unchanged; now that array-vs-scalar mismatches get coerced and warned
	// about below, walking into that leftover key produces a second, spurious warning for a path
	// (e.g. "data.x") no real GraphQL query can ever select. Skipping it here, not in nestingPrefix.ts,
	// since this is the one place that leftover key's presence actually causes an observable problem.
	const envelopeKey = nestingPrefix?.split('.')[0];

	// Under a prefix, a root field beside the envelope is walked under its `_name` alone, so its raw key is skipped
	// here, the way the envelope key is. Without a prefix there are no root fields, so nothing is skipped.
	const isSkippedTopLevelKey = (fieldName) => Boolean(nestingPrefix) && rootFieldNames.includes(fieldName);

	const resolveCopiedTo = ({ node }) => {
		const foundValues = Object.entries(copyToSourceFields).reduce((acc, pair) => {
			const copyToField = pair[0];
			const sourceField = pair[1];
			const found = {};

			found[graphqlNameByPath[copyToField] ?? copyToField] = flattenDeep(
				sourceField.map((path) =>
					JSONPath({
						json: node,
						path: path
							.split('.')
							.reduce((acc, part, index) => (index === 0 ? `$.${part}` : `${acc}..${part}`), ''),
					}),
				),
			);
			return found;
		}, {});
		return foundValues;
	};

	const results = hits.map((hit) => {
		const joinParent = (parent, fieldName) => (parent ? `${parent}.${fieldName}` : fieldName);

		const resolveNested = ({ node, nestedFieldNames, parent = '' }) => {
			if (!isObject(node) || !node) {
				// Backwards compatibility for Array fields when data has not been migrated
				return extendedFieldsObj?.[parent]?.isArray && !Array.isArray(node) ? [node] : node;
			}

			return Object.entries(node).reduce((acc, entry) => {
				const fieldName = entry[0];
				const hits = entry[1];

				if (parent === '' && (fieldName === envelopeKey || isSkippedTopLevelKey(fieldName))) {
					return acc;
				}

				// TODO: inner hits query if necessary
				const fullPath = joinParent(parent, fieldName);
				const graphqlName = graphqlNameByPath[fullPath] ?? fieldName;

				// A field the schema types as JSON is the stored value itself, never walked or coerced.
				if (jsonFieldPaths.includes(fullPath)) {
					acc[graphqlName] = hits;
					return acc;
				}

				const areHitsNested = nestedFieldNames?.includes(fullPath);
				const hitsAreActuallyNested = areHitsNested && Array.isArray(hits);

				// ES never enforces a field's cardinality against its mapping: any keyword/text/etc.
				// field can hold an array of values on a given document regardless of whether
				// extended.json declares `isArray`. Without `isArray`, the schema types the field as
				// a plain scalar, and `Object.assign(hits.constructor(), ...)` below would otherwise
				// round-trip an array of primitives unchanged (lodash's `isObject` treats arrays as
				// objects too), letting it reach GraphQL's own scalar serializer, which throws
				// ("String cannot represent value: [...]") and nulls the whole hit. Coercing to the
				// first value here keeps the response usable; the dropped values are recorded so
				// they aren't just silently lost.
				if (
					Array.isArray(hits) &&
					hits.length > 0 &&
					!hitsAreActuallyNested &&
					!extendedFieldsObj?.[fullPath]?.isArray
				) {
					if (hits.length > 1) {
						// Structured, not a pre-built message: one of these gets recorded per affected
						// hit, so the resolver aggregates them into a single summary line per field
						// per request rather than logging one line per hit (see `hitsToEdges` caller).
						warnings.push({ field: graphqlName, fullPath, valueCount: hits.length });
					}
					acc[graphqlName] = hits[0];
					return acc;
				}

				// The GraphQL schema may expose this field under a sanitized name (see
				// mapping/utils/graphqlNameRegistry.ts); the raw key stays on `source` too (harmless,
				// since nothing in the schema ever asks for it), this just also adds the one resolvers
				// actually look up.
				acc[graphqlName] = hitsAreActuallyNested
					? {
							hits: {
								edges: hits.map((node) => ({
									node: Object.assign(
										{},
										node,
										resolveNested({
											node,
											nestedFieldNames,
											parent: fullPath,
										}),
									),
								})),
								total: hits.length,
							},
						}
					: isObject(hits) && hits
						? Object.assign(
								hits.constructor(),
								resolveNested({
									node: hits,
									nestedFieldNames,
									parent: fullPath,
								}),
							)
						: resolveNested({
								node: hits,
								nestedFieldNames,
								parent: fullPath,
							});

				return acc;
			}, {});
		};

		const source = hit._source;

		const nested_nodes = resolveNested({
			node: source,
			nestedFieldNames,
		});

		const copied_to_nodes = resolveCopiedTo({ node: source });

		return {
			searchAfter: hit.sort ? hit.sort.map(isESValueSafeJSInt) : [],
			node: Object.assign(
				source, // we're not afraid of mutating source here!
				{ id: hit._id },
				nested_nodes,
				copied_to_nodes,
			),
		};
	});

	return { results, warnings };
};

export const hitsToEdges = ({
	copyToSourceFields = {},
	extendedFields = [],
	graphqlNameByPath = {},
	hits,
	jsonFieldPaths = [],
	nestedFieldNames,
	nestingPrefix,
	Parallel,
	rootFieldNames = [],
	systemCores = process?.env?.SYSTEM_CORES || 2,
}) => {
	const extendedFieldsObj = extendedFields.reduce(
		(acc, field) => ({
			...acc,
			[field.fieldName]: field,
		}),
		{},
	);

	/*
	If there's a large request, we'll trigger ludicrous mode and do some parallel
	map-reduce based on # of cores available. Otherwise, only one child-process
	is spawn for compute
  */
	const dataSize = hits?.hits?.length || 0;
	const chunkSize = dataSize > 1000 ? dataSize / systemCores + (dataSize % systemCores) : dataSize;

	const chunks = chunk(hits.hits, chunkSize);

	const chunkPromises = chunks.map((chunk) => {
		const params = {
			copyToSourceFields,
			extendedFieldsObj,
			graphqlNameByPath,
			hits: chunk,
			jsonFieldPaths,
			nestedFieldNames,
			nestingPrefix,
			rootFieldNames,
		};

		//Parallel.spawn output has a .then but it's not returning an actual promise
		return new Promise((resolve, reject) => {
			if (chunkSize >= dataSize) {
				try {
					const results = processChunk(params);
					return resolve(results);
				} catch (err) {
					return reject(err);
				}
			}

			new Parallel(params)
				.require(flattenDeep, isObject, JSONPath)
				.spawn(processChunk)
				.then(resolve, (err) => {
					reject(err);
				});
		});
	});

	return Promise.all(chunkPromises)
		.then((chunks) =>
			chunks.reduce(
				(acc, chunk) => ({
					results: acc.results.concat(chunk.results),
					warnings: acc.warnings.concat(chunk.warnings),
				}),
				{ results: [], warnings: [] },
			),
		)
		.catch((err) => console.error('hits.edges_failed', err));
};

export const applyResultsWindow = (first, maxResultsWindow) =>
	Math.min(first, maxResultsWindow ?? tableDefaults.MAX_RESULTS_WINDOW);

/**
 * The hits resolver for one type.
 *
 * @param {object} args
 * @param {Function} args.getServerSideFilter the filter callback each read applies.
 * @param {object} [args.Parallel] the worker pool hits are mapped in, needed only for a page larger than one chunk.
 * @param {Function} [args.getRequester] the host's answer to who made a request; with it, a saved set is resolved
 *   under the sets connection's rule before the filter compiles.
 * @param {string[]} [args.requiredSourceFields] stored fields every hit carries, whichever the client selected,
 *   for a resolver of its node's fields that reads them.
 * @param {readonly string[]} [args.withheldSourceFields] stored fields no request reads from the engine, whichever the client
 *   selected, so a field its resolver answers in no other way is never sent to the caller.
 * @param {object} args.type the type's definition.
 */
export default ({
		getRequester,
		getServerSideFilter,
		Parallel,
		requiredSourceFields = [],
		type,
		withheldSourceFields = [],
	}) =>
	/**
	 * @param {unknown} obj
	 * @param {{ filters?: any, first?: number, offset?: number, score?: any, searchAfter?: any, sort?: any, trackTotalHits?: boolean }} args
	 * @param {any} context
	 * @param {any} info
	 */
	async (obj, args, context, info) => {
		const { first = 10, offset = 0, filters, score, sort, searchAfter, trackTotalHits = true } = args;
		const fields = getFields(info);
		const nestedFieldNames = type.nested_fieldNames;
		const nestingPrefix = type.config?.[configOptionalProperties.NESTING_PREFIX];
		const rootFieldNames = type.config?.[NESTING_ROOT_FIELD_NAMES];
		const unlistedRootFieldNames = type.config?.[NESTING_UNLISTED_ROOT_FIELD_NAMES];
		const esNestedFieldNames =
			applyNestingPrefixToFieldNames(nestedFieldNames, nestingPrefix, rootFieldNames, unlistedRootFieldNames) ??
			nestedFieldNames;

		const { esClient } = context;
		const { extendedFields } = type;
		const serverSideFilter = serverSideFilterFor({
			args,
			serverSideFilter: evaluateFilterCallback({ context, getServerSideFilter, readPath: 'hits' }),
		});

		// The client's own filter and sort are checked before they are merged or resolved (see assertListedRootFields).
		assertApplicableFilterIsSqon({ clientSideFilter: filters, disableClientFilters: context.disableClientFilters });
		assertListedRootFields({
			fieldNames: (sort ?? []).map(({ fieldName }) => fieldName),
			nestingPrefix,
			sqon: filters,
			unlistedRootFieldNames,
		});

		const resolveSets = setFilterResolverFor({
			context,
			enableSets: type.enableSets,
			esClient,
			getRequester,
			setsIndex: type.setsIndex,
			setsScope: type.setsScope,
		});
		const compiledFilter = compileFilter({
			clientSideFilter: filters || { op: 'and', content: [] },
			disableClientFilters: context.disableClientFilters,
			serverSideFilter,
		});
		const resolvedSets = await resolveSets(compiledFilter);
		const query = buildQuery({
			caller: 'resolveHits',
			enableSets: type.enableSets,
			legacyDateFieldNames: type.legacyDateFieldNames,
			nestedFieldNames,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
			filters: compiledFilter,
			resolvedSets,
			setsIndex: type.setsIndex,
		});

		const body =
			(query && {
				query,
			}) ||
			{};

		if (sort && sort.length) {
			// TODO: add query here to sort based on result. https://www.elastic.co/guide/en/elasticsearch/guide/current/nested-sorting.html
			body.sort = sort.map(({ fieldName, missing, order, ...rest }) => {
				const esFieldName = applyNestingPrefix(
					fieldName,
					nestingPrefix,
					rootFieldNames,
					unlistedRootFieldNames,
				);
				const nested_path = esNestedFieldNames
					.filter((nestedFieldName) => esFieldName.indexOf(nestedFieldName) === 0)
					.reduce((deepestPath, path) => (deepestPath.length > path.length ? deepestPath : path), '');

				return {
					[esFieldName]: {
						missing: missing
							? missing === 'first'
								? '_first'
								: '_last'
							: order === 'asc'
								? '_first'
								: '_last',
						order,
						...rest,
						...(nested_path?.length ? { nested: { path: nested_path } } : {}),
					},
				};
			});
		}

		if (searchAfter) {
			body.search_after = searchAfter;
		}

		const copyToSourceFields = findCopyToSourceFields(type.mapping);

		// A per-field _source pattern list can't be prefixed field-by-field without risking a
		// mismatch against a GraphQL-sanitized name; requesting the whole envelope is a strict
		// superset of any narrower list, so it's the simple, always-correct choice here.
		//
		// The unprefixed branch selects by name, so each is translated back to its raw form before
		// `_source` matches it against the index. Unknown names pass through, covering synthetic
		// fields like `id` that never came from the mapping.
		const rawTopLevelNames = type.graphqlNameRegistry?.rawTopLevelNamesByGraphqlName || {};
		const sourceFields = (
			nestingPrefix
				? [nestingPrefix, ...(rootFieldNames ?? [])]
				: [
						...((fields.edges &&
							Object.keys(fields.edges.node || {}).map((name) => rawTopLevelNames[name] ?? name)) ||
							[]),
						...Object.values(copyToSourceFields),
						...requiredSourceFields,
					]
		).filter((name) => !withheldSourceFields.includes(name));

		const searchResult = await catalogueSearch({
			catalogue: type.label ?? type.name,
			esClient,
			readPath: 'hits',
			serverSideFilter,
		})({
			index: type.index,
			size: applyResultsWindow(first, type.config?.table?.maxResultsWindow),
			from: offset,
			track_total_hits: trackTotalHits,
			_source: sourceFields,
			track_scores: !!score,
			body,
		});

		const hits = unwrapHits(searchResult?.body?.hits, nestingPrefix, rootFieldNames, unlistedRootFieldNames) || {
			hits: [],
			total: { value: 0 },
		};

		return {
			edges: () =>
				hitsToEdges({
					copyToSourceFields,
					extendedFields,
					graphqlNameByPath: type.graphqlNameRegistry?.leafNamesByPath,
					hits,
					jsonFieldPaths: jsonFieldPathsOf(type.mapping),
					nestedFieldNames,
					nestingPrefix,
					Parallel,
					rootFieldNames,
				}).then(({ results, warnings }) => {
					if (warnings.length) {
						// Aggregated per field, not logged per hit: a query touching many hits with the
						// same misconfigured field would otherwise produce one near-identical line per
						// hit. `type.name` and the client's named operation (if it sent one) are the
						// two things a bare per-occurrence message was missing: which catalogue this
						// came from, and which query to go trace it back to.
						const operationName = info.operation?.name?.value ?? 'unnamed query';
						const byField = warnings.reduce((acc, warning) => {
							(acc[warning.fullPath] ??= { ...warning, hitCount: 0 }).hitCount++;
							return acc;
						}, {});
						const summaries = Object.values(byField).map(({ field, fullPath, hitCount }) => ({
							catalogue: type.name,
							field,
							fullPath,
							hitCount,
							message: `Field "${field}" held multiple values on ${hitCount} of ${results.length} hits; only the first value is shown for each.`,
							operationName,
							totalHits: results.length,
						}));
						// An application's own res.locals keys reach the context, so `warnings` may hold anything.
						context.warnings = [...(Array.isArray(context.warnings) ? context.warnings : []), ...summaries];
						summaries.forEach((summary) =>
							console.warn(
								`  WARNING [${summary.catalogue}/${summary.operationName}]: ${summary.message}`,
							),
						);
					}
					return results;
				}),
			total: () => hits.total.value,
		};
	};
