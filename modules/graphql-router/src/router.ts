import type { ConfigsObject, GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';
import {
	configFeatureFlagProperties,
	configOptionalProperties,
	configRootProperties,
} from '@overture-stack/arranger-types/configs/constants';
import { Router, type RequestHandler } from 'express';
import { merge } from 'lodash-es';

import {
	ACCESS_CONTROL_RECORD,
	type AccessControlRecord,
	createAccessControlRecord,
	describeAccessControlRecord,
} from '#accessControl/accessControlRecord.js';
import { assertFilterCallback } from '#accessControl/filterCallback.js';
import enforceAccessControl from '#accessControl/index.js';
import fallbackConfigs, { validateConfigs } from '#config/index.js';
import refuseDisabledDownloads from '#download/disableDownloads.js';
import downloadRoutes from '#download/index.js';
import getGraphQLRoutes, { FALLBACK_LABEL, isFallbackLabel, logSeparator } from '#graphqlRoutes.js';
import { createIndexProbe, type IndexProbe } from '#indexProbe.js';
import { buildCatalogueIntrospectionBody } from '#introspection/buildCatalogueIntrospection.js';
import getNestedFields from '#mapping/getNestedFields.js';
import resolveCatalogueFields from '#mapping/resolveCatalogueFields.js';
import { NESTING_ROOT_FIELD_NAMES, NESTING_UNLISTED_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';
import buildSearchClient, { getIndexMappingWithRootFields, type SearchClient } from '#searchClient/index.js';
import { assertSetProvenanceFn, type GetSetProvenanceFn } from '#sets/setProvenance.js';
import type { SetsIndexPeer } from '#sets/setsIndexGroups.js';
import type { SetsIndexResolution } from '#sets/resolveSetsIndex.js';
import { type GetRequesterFn, narrowsSetRecords } from '#sets/setsAccess.js';
import { setsWiringFor } from '#sets/setsWiring.js';
import type { ArrangerBaseContext } from '#types.js';
import { addArrangerLocals, keepRequestContextView } from '#utils/context.js';
import { logEvent } from '#utils/logEvent.js';
import { MIGRATION_GUIDE_URL } from '#utils/migrationGuide.js';

export const mergeConfigs = <Context extends ArrangerBaseContext>(
	fallback: Partial<ConfigsObject<Context>>,
	custom: Partial<ConfigsObject<Context>>,
): Partial<ConfigsObject<Context>> => merge({}, fallback, custom);

/** Resolves the identifier used in log output for this catalogue: an explicit `catalogueId`, falling back to `documentType`, then to a generic placeholder when neither is available. */
export const resolveLabel = ({ catalogueId, documentType }: { catalogueId?: string; documentType?: string }): string =>
	catalogueId || documentType || FALLBACK_LABEL;

/**
 * The middleware every request meets first: it keeps `req.context` as a view of `res.locals.arranger`,
 * records the router's access-control decision and debug flag there, then applies the request-level
 * controls `configs` enables.
 */
export const createRequestPreprocessingMiddleware = <Context extends ArrangerBaseContext>({
	accessControlRecord,
	configs,
	enableDebug,
}: {
	accessControlRecord: AccessControlRecord<Context>;
	configs: Partial<ConfigsObject<Context>>;
	enableDebug?: boolean;
}): RequestHandler[] => [
	keepRequestContextView,
	addArrangerLocals({
		[ACCESS_CONTROL_RECORD]: accessControlRecord,
		enableDebug,
	}),
	enforceAccessControl({ configs }),
];

// TODO: for multicatalogue, serverSideFilters may be also "per catalogue"
// i.e. each catalogue may have their own, with no global filters
// question: should global filters be allowed?

/**
 * Builds the router serving one catalogue: its GraphQL endpoint, introspection and downloads.
 *
 * @param getServerSideFilter the access-control filter callback every read applies, which must be a
 *   non-async function. Left out, the router applies `includeEverything` and records the choice as
 *   defaulted rather than configured; any other value makes construction reject.
 * @param getArtifactCreateFilter the records a requester may create an artifact (a saved set) from. Left out, saving a
 *   set is not checked against any filter; given, a set holding a record outside it is refused whole.
 * @param provenance a function giving what each saved set records of its records' provenance, read when a set is saved:
 *   the field each record's resource is read from, and the categories each record may draw on, each with its test and
 *   its name. Given, a saved set records the resources its records hold and the categories it draws on, and the sets
 *   index must map `provenance` as a keyword, which startup adds where it can. Left out, a set records none, and saving
 *   is as before. A value that is not a non-async function makes construction reject; the function is not called until
 *   a save, and a save whose answer is malformed or whose call throws is refused.
 * @param getRequester who made a request, read from the same context and stated explicitly: a principal with its
 *   id, an anonymous request or a suspended principal. Given, saved sets have owners: each set records how it was
 *   saved, the sets connection lists a principal its own sets and the sets with no owner, and a principal's set's
 *   stored filter and creator go to that principal alone. Without it, sets have no owners, as in 3.0.x.
 * @param setsIndexPeers the other catalogues that may hold saved sets in this catalogue's sets index, with their
 *   documentTypes, as `planSetsIndexes` groups them. Given with `setsIndexResolution`; absent, no peer is known.
 * @param setsIndexResolution this catalogue's resolved sets index, as `planSetsIndexes` resolves it. Absent, the
 *   router resolves it itself, with no peer information.
 */
const arrangerRouter = async <Context extends ArrangerBaseContext>({
	catalogueId,
	configs: customConfigs = {},
	configsSource,
	esClient: customEsClient = undefined,
	getArtifactCreateFilter,
	getRequester,
	getServerSideFilter,
	graphqlOptions = {},
	maxConcurrentSearches,
	onIndexMapping,
	provenance,
	setsIndexPeers,
	setsIndexResolution,
}: {
	/** Identifies this catalogue in log output, so concurrent multicatalogue loads are distinguishable. Falls back to `documentType` when not provided. */
	catalogueId?: string;
	configs: Partial<ConfigsObject<Context>>;
	/**
	 * @deprecated Not read, since the search server now reads configuration files: pass the configuration
	 * as `configs`. Passed with no `configs`, construction rejects; beside them, it is ignored with a warning.
	 */
	configsSource?: string;
	esClient?: SearchClient;
	getArtifactCreateFilter?: GetServerSideFilterFn<Context>;
	getRequester?: GetRequesterFn<Context>;
	getServerSideFilter?: GetServerSideFilterFn<Context>;
	graphqlOptions?: Record<string, unknown>; // FIXME
	/**
	 * The most searches one request runs at once against this catalogue's saved sets (lookups and chunks alike).
	 * A positive integer; absent, 5. Refused at construction when it is not one.
	 */
	maxConcurrentSearches?: number;
	/**
	 * Called once with a copy of the index mapping the router fetched, before the router resolves, so a
	 * host can check fields against it, and with a probe for the checks the mapping cannot answer. The
	 * probe stays usable after the hook returns. A promise it returns is awaited, and a throw or a
	 * rejection fails this router's construction.
	 */
	onIndexMapping?: (mappingFromIndex: Record<string, unknown>, indexProbe: IndexProbe) => Promise<void> | void;
	/** Gives what each saved set records of its provenance, read on each save; see the function's TSDoc. */
	provenance?: GetSetProvenanceFn;
	setsIndexPeers?: readonly SetsIndexPeer[];
	setsIndexResolution?: SetsIndexResolution;
}): Promise<Router> => {
	// A router given only a path would start with no configuration, so that case is refused; beside
	// `configs`, the path is ignored and the router builds from them.
	if (configsSource) {
		const hasConfigs = Object.keys(customConfigs).length > 0;

		if (hasConfigs) {
			process.emitWarning(
				`arrangerRouter: "configsSource" is not read, and is deprecated: the router builds from \`configs\`. See ${MIGRATION_GUIDE_URL}#arranger-server-package`,
				{ code: 'ARRANGER_CONFIGS_SOURCE', type: 'DeprecationWarning' },
			);
		} else {
			throw new Error(
				`arrangerRouter no longer reads "configsSource": pass the configuration as \`configs\` instead. See ${MIGRATION_GUIDE_URL}#arranger-server-package`,
			);
		}
	}

	const aggregatedConfigs = mergeConfigs(fallbackConfigs, customConfigs);
	const label = resolveLabel({ catalogueId, documentType: aggregatedConfigs[configRootProperties.DOCUMENT_TYPE] });

	// TODO: set up a real logger... winston or pino?
	console.log(
		`\n${logSeparator(label)}\nInitializing an Arranger instance${isFallbackLabel(label) ? '' : ` for "${label}"`}:`,
	);

	try {
		assertFilterCallback({ getServerSideFilter, optional: true, receiver: 'arrangerRouter' });
		assertFilterCallback({
			getServerSideFilter: getArtifactCreateFilter,
			name: 'getArtifactCreateFilter',
			optional: true,
			receiver: 'arrangerRouter',
		});
		assertSetProvenanceFn({ provenance, receiver: 'arrangerRouter' });

		const accessControlRecord = createAccessControlRecord(getServerSideFilter);

		logEvent('info', 'server_side_filter.startup', {
			catalogue: label,
			message: `server-side filter: ${describeAccessControlRecord(accessControlRecord)}`,
		});

		if (getRequester !== undefined && typeof getRequester !== 'function') {
			throw new Error(
				`arrangerRouter: getRequester must be a function when given, and was ${typeof getRequester}.`,
			);
		}

		if (narrowsSetRecords(accessControlRecord.getServerSideFilter) && getRequester === undefined) {
			logEvent('info', 'sets.unowned', {
				catalogue: label,
				message:
					"No getRequester is given, so saved sets have no owner: every reader is listed every set, a set's filter goes only to a reader reaching every record it lists, and each set's records stay narrowed by the server-side filter.",
			});
		}

		const { enableAdmin, enableDebug, esHost, esPass, esUser, searchEngine, ...validatedConfigs } = validateConfigs(
			aggregatedConfigs,
			customEsClient,
		);

		enableAdmin && console.log('    Instance will run in ADMIN mode!!');
		// TODO: research and document what that means

		const esClient =
			customEsClient ||
			(await buildSearchClient({
				client: searchEngine,
				node: esHost,
				password: esPass,
				username: esUser,
			}));

		const {
			mapping: mappingFromIndex,
			rootFieldNames,
			unlistedRootFieldNames,
		} = await getIndexMappingWithRootFields({
			catalogue: label,
			enableDebug,
			nestingPrefix: validatedConfigs[configOptionalProperties.NESTING_PREFIX],
			rootFields: validatedConfigs[configOptionalProperties.ROOT_FIELDS],
			searchClient: esClient,
			esIndex: validatedConfigs[configRootProperties.ES_INDEX],
		});

		// The root fields travel with the config to every resolver and export, so each prefixed or root-field name
		// resolves to its engine path (see NESTING_ROOT_FIELD_NAMES in middleware/utils/nestingPrefix.ts).
		const configs = {
			...validatedConfigs,
			[NESTING_ROOT_FIELD_NAMES]: rootFieldNames,
			[NESTING_UNLISTED_ROOT_FIELD_NAMES]: unlistedRootFieldNames,
		};

		await onIndexMapping?.(
			structuredClone(mappingFromIndex),
			createIndexProbe({
				index: configs[configRootProperties.ES_INDEX],
				nestedFieldNames: getNestedFields(mappingFromIndex),
				nestingPrefix: configs[configOptionalProperties.NESTING_PREFIX],
				rootFieldNames,
				searchClient: esClient,
				unlistedRootFieldNames,
			}),
		);

		const enableSets = configs[configFeatureFlagProperties.ENABLE_SETS] ?? false;
		const setsWiring = await setsWiringFor({
			catalogueId,
			configs,
			enableSets,
			esClient,
			label,
			owned: getRequester !== undefined,
			setsIndexPeers,
			setsIndexResolution,
		});

		const resolvedFields = resolveCatalogueFields(
			mappingFromIndex,
			configs[configOptionalProperties.EXTENDED] ?? [],
		);

		const router = Router();

		router.use(createRequestPreprocessingMiddleware({ accessControlRecord, configs, enableDebug }));

		const introspectionBody = buildCatalogueIntrospectionBody({
			catalogId: configs[configOptionalProperties.CATALOG_ID] ?? '',
			description: configs[configOptionalProperties.DESCRIPTION],
			documentType: configs[configRootProperties.DOCUMENT_TYPE] ?? '',
			resolvedFields,
		});

		router.get('/introspection', (_req, res) => res.json(introspectionBody));

		const graphQLRoutes = await getGraphQLRoutes({
			catalogueId,
			configs,
			enableAdmin,
			enableDebug,
			esClient,
			getArtifactCreateFilter,
			getRequester,
			getServerSideFilter: accessControlRecord.getServerSideFilter, // TODO: Extend for multicatalogue per-catalogue filters
			graphqlOptions,
			label,
			mappingFromIndex,
			maxConcurrentSearches,
			provenance,
			rethrowOnError: true,
			setsIndexPeers,
			setsIndexResolution: setsWiring.resolution,
		});

		router.use('/', graphQLRoutes);
		router.use(
			`/download`,
			configs[configFeatureFlagProperties.DISABLE_DOWNLOADS]
				? refuseDisabledDownloads()
				: downloadRoutes({
						getRequester,
						setsUnavailable: enableSets && setsWiring.resolution?.kind === 'unavailable',
					}),
		);
		router.get('/favicon.ico', (req, res) => res.status(204));

		return router;
	} catch (err) {
		// The full error (stack trace, cause chain) is debug-only noise once a caller classifies
		// and logs this failure itself (see classifyCatalogueFailureReason); this rethrow's cause
		// still carries the original error for that classification to inspect.
		aggregatedConfigs.enableDebug &&
			console.error(
				`\n${logSeparator(label)}\nError initializing Arranger instance${isFallbackLabel(label) ? '' : ` for "${label}"`}:`,
				err,
			);
		throw new Error('Failed to initialize Arranger server', { cause: err });
	}
};

export default arrangerRouter;
