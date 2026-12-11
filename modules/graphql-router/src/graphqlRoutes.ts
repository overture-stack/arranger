// TODO: for TS, we'll have to update "apollo-server-express" (which relies on graphql updates too)
import { mergeSchemas } from '@graphql-tools/schema';
import type { IResolvers } from '@graphql-tools/utils';
import {
	configArrangerNetworkProperties,
	type ConfigsObject,
	type GetServerSideFilterFn,
	type LocalNodeConfig,
} from '@overture-stack/arranger-types/configs';
import {
	configFeatureFlagProperties,
	configOptionalProperties,
	configRootProperties,
} from '@overture-stack/arranger-types/configs/constants';
import { ApolloServerPluginLandingPageDisabled } from 'apollo-server-core';
import { ApolloServer } from 'apollo-server-express';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { GraphQLError, GraphQLFormattedError, GraphQLSchema } from 'graphql';

import {
	ACCESS_ENFORCEMENT_DENIED_CODE,
	ACCESS_CONTROL_FAILURE_MESSAGE,
	ACCESS_ENFORCEMENT_QUERY_TOO_LARGE_CODE,
	ACCESS_ENFORCEMENT_UNAVAILABLE_CODE,
	ACCESS_ENFORCEMENT_UNAVAILABLE_MESSAGE,
	type AccessControlDeniedError,
	type AccessControlError,
	type AccessControlQueryTooLargeError,
	type AccessControlUnavailableError,
	denialAnswerOf,
	isAccessControlDeniedError,
	isAccessControlError,
	isAccessControlQueryTooLargeError,
	isAccessControlUnavailableError,
	isForbiddenDenialKind,
} from '#accessControl/AccessControlError.js';
import { assertFilterCallback } from '#accessControl/filterCallback.js';
import { initializeSets } from '#config/index.js';
import { extendCharts } from '#mapping/extendCharts.js';
import {
	extendColumns,
	extendFacets,
	flattenMappingToFields,
	warnOfIgnoredSortDeclarations,
} from '#mapping/extendMapping.js';
import { addMappingsToTypes, resolveExtendedFields } from '#mapping/index.js';
import mappingToAggregationFields from '#mapping/mappingToAggregationFields.js';
import { buildGraphqlNameRegistry } from '#mapping/utils/graphqlNameRegistry.js';
import { isInvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';
import { createSchemaFromNetworkConfig } from '#network/index.js';
import type { LocalCatalogueSchemaData } from '#network/types.js';
import { createCatalogueResolvers, createSchemaForResolvers } from '#schema/index.js';
import type { SchemaTypesTuple } from '#schema/types.js';
import { SCHEMA_BUILD_ERROR_NAME, type SearchClient } from '#searchClient/index.js';
import type { GetSetProvenanceFn } from '#sets/setProvenance.js';
import type { GetRequesterFn, SetsScope } from '#sets/setsAccess.js';
import { isSetsDisabledError, SETS_UNAVAILABLE_MESSAGE } from '#sets/SetsDisabledError.js';
import type { SetsIndexPeer } from '#sets/setsIndexGroups.js';
import type { SetsIndexResolution } from '#sets/resolveSetsIndex.js';
import { setsWiringFor } from '#sets/setsWiring.js';
import type { ArrangerBaseContext, GraphQLEndpointOptions, RequestContextProps } from '#types.js';
import { addArrangerLocals, keepRequestContextView, requestStateOf } from '#utils/context.js';
import { engineErrorDetailsOf } from '#utils/engineErrorDetails.js';
import { FALLBACK_LABEL, isFallbackLabel, logSeparator } from '#utils/label.js';
import { logEvent, serializeError } from '#utils/logEvent.js';
import { MIGRATION_GUIDE_URL } from '#utils/migrationGuide.js';
import { maxAliasesRule, maxDepthRule } from '#utils/queryValidation.js';
import { SERVER_PROBLEM_MESSAGE } from '#utils/serverProblem.js';

export { FALLBACK_LABEL, isFallbackLabel, logSeparator };

/** Wraps a schema/endpoint-build failure with the marker `classifyCatalogueFailureReason` recognizes, preserving the original error as `cause`. */
const schemaBuildError = (message: string, cause: unknown): Error =>
	Object.assign(new Error(message, { cause }), { name: SCHEMA_BUILD_ERROR_NAME });

// TODO: Fix types once SearchClient response types are merged
const getTypesWithMappings = async <Context extends ArrangerBaseContext>({
	configs,
	enableDebug,
	enableSets,
	label,
	mappingFromIndex,
	setsIndex,
	setsScope,
}: {
	enableDebug: boolean;
	/** Whether saved sets are enabled; a read path refuses a saved set while this is false. */
	enableSets: boolean;
	/** Identifies this catalogue in log output, so concurrent multicatalogue loads are distinguishable. */
	label?: string;
	mappingFromIndex: any;
	configs: ConfigsObject<Context>;
	/** The catalogue's own sets index, where every read path looks up a saved set. Absent while saved sets are not enabled. */
	setsIndex?: string;
	/** The catalogue a saved set is scoped to, under `getRequester`. */
	setsScope?: SetsScope;
}) => {
	if (Object.keys(configs).length > 0) {
		try {
			console.log(
				`  - Now creating a GraphQL mapping based on the index${isFallbackLabel(label) ? '' : ` for "${label}"`}:`,
			);

			const fieldsFromMapping = flattenMappingToFields(mappingFromIndex);

			// Field names are sanitized into valid GraphQL identifiers below (see graphqlNameRegistry.ts);
			// the one thing sanitization can't resolve on its own is two distinct raw fields colliding on
			// the same sanitized name.
			const graphqlNameRegistry = buildGraphqlNameRegistry({
				documentType: configs?.[configRootProperties.DOCUMENT_TYPE],
				fieldsFromMapping,
			});

			if (graphqlNameRegistry.collisions.length > 0) {
				const details = graphqlNameRegistry.collisions
					.map(({ graphqlName, rawPaths }) => `\`${graphqlName}\`: ${rawPaths.join(', ')}`)
					.join('; ');
				throw schemaBuildError(
					`Two or more fields in this catalogue's mapping collide on the same GraphQL name: ${details}`,
					undefined,
				);
			}

			// Combines the mapping from ES with the "extended" custom configs
			const effectiveExtended = resolveExtendedFields({
				label: label ?? FALLBACK_LABEL,
				mappingFields: fieldsFromMapping,
				providedExtended: configs?.[configRootProperties.EXTENDED],
			});

			// Uses the "extended" fields to enhance the "facets" custom configs
			const effectiveFacets = await (async () => {
				try {
					const providedFacets = configs?.[configRootProperties.FACETS];
					if (!providedFacets) {
						throw new Error('No facets config provided.');
					}
					return extendFacets(providedFacets, effectiveExtended);
				} catch (err) {
					console.log(
						'    Something happened while extending the facet mappings.\n' +
							'    Defaulting to "facets" config from files.\n',
					);
					enableDebug && console.debug(`  DEBUG: ${err}`);

					return configs?.[configRootProperties.FACETS] || [];
				}
			})();

			warnOfIgnoredSortDeclarations(configs?.[configRootProperties.TABLE]);

			// Uses the "extended" fields to enhance the "table" custom configs
			const effectiveTable = await (async () => {
				try {
					const providedTable = configs?.[configRootProperties.TABLE];
					if (!providedTable) {
						throw new Error('No table configs provided.');
					}
					return extendColumns(providedTable, effectiveExtended);
				} catch (err) {
					console.log(
						'    Something happened while extending the column mappings.\n' +
							'    Defaulting to "table" config from files.\n',
					);
					enableDebug && console.debug(`  DEBUG: ${err}`);

					return configs?.[configRootProperties.TABLE] || [];
				}
			})();

			// Validate and enchance charts config with dynamic properties
			const extendedChartsConfigs = extendCharts(configs?.[configRootProperties.CHARTS], effectiveExtended);

			const typesWithMappings = addMappingsToTypes({
				graphQLType: {
					config: {
						...configs,
						[configRootProperties.CHARTS]: extendedChartsConfigs,
						[configRootProperties.FACETS]: effectiveFacets,
						[configRootProperties.TABLE]: effectiveTable,
					},
					customFields: '',
					enableSets,
					extendedFields: effectiveExtended,
					index: configs?.[configRootProperties.ES_INDEX],
					label,
					name: configs?.[configRootProperties.DOCUMENT_TYPE],
					setsIndex,
					setsScope,
				},
				mapping: mappingFromIndex,
				registry: graphqlNameRegistry,
			});

			return {
				fieldsFromMapping,
				typesWithMappings,
			};
		} catch (error) {
			// A schema-build error thrown directly above (e.g. the invalid-name check) already carries
			// its own specific, actionable message; only wrap an error that isn't one of ours yet.
			if (error instanceof Error && error.name === SCHEMA_BUILD_ERROR_NAME) {
				throw error;
			}

			enableDebug &&
				console.error(
					`  DEBUG${isFallbackLabel(label) ? '' : ` (${label})`}: ${error instanceof Error ? error.message : error}`,
				);
			throw schemaBuildError('Something went wrong while creating the GraphQL mapping', error);
		}
	}

	throw new Error('  No configs available at getTypesWithMappings');
};

/**
 * Create the GQL schema based on type configuration and runtime flags.
 */
const createSchema = <Context extends ArrangerBaseContext>({
	enableDebug = false,
	enableAdmin = false,
	enableSets = false,
	getArtifactCreateFilter,
	getRequester,
	getServerSideFilter,
	graphqlOptions = {},
	maxConcurrentSearches,
	provenance,
	setsIndex,
	setsScope,
	types,
}: {
	enableDebug?: boolean;
	enableAdmin?: boolean;
	enableSets?: boolean;
	getArtifactCreateFilter?: GetServerSideFilterFn<Context>;
	getRequester?: GetRequesterFn<Context>;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	graphqlOptions?: GraphQLEndpointOptions<Context>;
	maxConcurrentSearches?: number;
	provenance?: GetSetProvenanceFn;
	setsIndex?: string;
	setsScope?: SetsScope;
	types: SchemaTypesTuple;
}): { schema: GraphQLSchema; resolvers: IResolvers<any, Context> } => {
	const { resolvers, typesWithSets } = createCatalogueResolvers({
		debug: enableDebug,
		enableAdmin,
		enableSets,
		getArtifactCreateFilter,
		getRequester,
		getServerSideFilter,
		maxConcurrentSearches,
		provenance,
		setsIndex,
		setsScope,
		types,
	});

	return {
		schema: createSchemaForResolvers({
			middleware: graphqlOptions.middleware || [],
			typesWithSets,
			resolvers,
		}),
		resolvers,
	};
};

const noSchemaHandler =
	(endpoint = 'unspecified'): RequestHandler =>
	(_req, res) => {
		console.log(`  - Something went wrong initialising a GraphQL endpoint: ${endpoint}`);

		return res.json({
			error: 'Schema is undefined. Make sure your server has a valid GraphQL Schema.',
		});
	};

const INTERNAL_SERVER_ERROR_CODE = 'INTERNAL_SERVER_ERROR';

/** The code the router's own rule errors are answered with, which Apollo gives a request's own mistakes too. */
const BAD_USER_INPUT_CODE = 'BAD_USER_INPUT';

/** The code a request using saved sets is answered with while the server has them disabled. */
const SETS_DISABLED_CODE = 'SETS_DISABLED';

/** The codes Apollo gives a request's own mistakes, found before any resolver runs. */
const REQUEST_MISTAKE_CODES: ReadonlySet<string> = new Set([
	BAD_USER_INPUT_CODE,
	'GRAPHQL_PARSE_FAILED',
	'GRAPHQL_VALIDATION_FAILED',
	'PERSISTED_QUERY_NOT_FOUND',
	'PERSISTED_QUERY_NOT_SUPPORTED',
]);

/** Apollo's own fixed answers to a request it cannot run as an operation, which it raises with no code of their own. */
const APOLLO_REQUEST_MISTAKE_MESSAGES: ReadonlySet<string> = new Set([
	'GraphQL operations must contain a non-empty `query` or a `persistedQuery` extension.',
	'Operation batching disabled.',
	'provided sha does not match query',
]);

// graphql-js appends "Did you mean ...?" field-name suggestions to validation errors on a separate code path
// from introspection, so they would describe the schema even when disableGraphQLIntrospection is true.
// TODO: evaluate whether this is needed after switching away from Apollo
const FIELD_SUGGESTION_SUFFIX = / Did you mean .+\?$/i;

/** The code Apollo gave `error`, or the internal-error code where it holds none that is text. */
const codeOf = (error: GraphQLError): string => {
	const code = error.extensions?.code;

	return typeof code === 'string' ? code : INTERNAL_SERVER_ERROR_CODE;
};

const isRequestMistake = (error: GraphQLError): boolean =>
	REQUEST_MISTAKE_CODES.has(codeOf(error)) ||
	(error.path === undefined && APOLLO_REQUEST_MISTAKE_MESSAGES.has(error.message));

/**
 * The formatted error a client is given: built from scratch, never spread from `error`, so it holds its message,
 * the error's locations and path where it has them, and the code alone. Apollo hands this hook errors that are
 * not all GraphQLErrors with a working `toJSON` (the batching-disabled rejection is a plain Error), so only the
 * fields Apollo has already normalized onto `error` are read.
 */
const answerWith = ({
	code,
	error,
	message,
}: {
	code: string;
	error: GraphQLError;
	message: string;
}): GraphQLFormattedError => ({
	extensions: { code },
	...(error.locations && { locations: error.locations }),
	message,
	...(error.path && { path: error.path }),
});

const maskAccessControlError = (error: GraphQLError, accessControlError: AccessControlError): GraphQLFormattedError => {
	logEvent('error', 'access_enforcement.evaluation_failed', {
		cause: accessControlError.cause,
		message: accessControlError.message,
		path: error.path,
	});

	return answerWith({
		code: codeOf(error),
		error,
		message: ACCESS_CONTROL_FAILURE_MESSAGE,
	});
};

// The callback's refusal to serve the request yet: its own code and the router's text, never the configuration
// failure's, logged as neither an evaluation failure nor at error, since nothing is misconfigured.
const answerUnavailable = (error: GraphQLError, unavailable: AccessControlUnavailableError): GraphQLFormattedError => {
	logEvent('warn', 'access_enforcement.unavailable_answered', {
		message: unavailable.message,
		path: error.path,
		retryAfterSeconds: unavailable.retryAfterSeconds,
	});

	return answerWith({
		code: ACCESS_ENFORCEMENT_UNAVAILABLE_CODE,
		error,
		message: ACCESS_ENFORCEMENT_UNAVAILABLE_MESSAGE,
	});
};

// The callback's denial of the catalogue: forbidden where the person may raise it, a problem on the server where
// only the operator can fix it, and the router's text for its kind either way.
const answerDenied = (error: GraphQLError, denied: AccessControlDeniedError): GraphQLFormattedError => {
	const { catalogue, kind, text } = denialAnswerOf(denied);
	const forbidden = isForbiddenDenialKind(kind);

	logEvent(forbidden ? 'info' : 'error', 'access_enforcement.denial_answered', { catalogue, kind, path: error.path });

	return answerWith({
		code: forbidden ? ACCESS_ENFORCEMENT_DENIED_CODE : INTERNAL_SERVER_ERROR_CODE,
		error,
		message: text,
	});
};

const answerQueryTooLarge = (error: GraphQLError, tooLarge: AccessControlQueryTooLargeError): GraphQLFormattedError => {
	logEvent('error', 'access_enforcement.query_too_large', {
		catalogue: tooLarge.catalogue,
		clauseLimit: tooLarge.clauseLimit,
		path: error.path,
		readPath: tooLarge.readPath,
	});

	return answerWith({ code: ACCESS_ENFORCEMENT_QUERY_TOO_LARGE_CODE, error, message: tooLarge.message });
};

// A request's own mistake keeps its message, which graphql-js, Apollo or the router's rules write without the
// server's detail. A rule's own detail, such as which part of a filter broke it, is its cause, logged only.
const answerRequestMistake = ({
	cause,
	code,
	error,
	message: givenMessage,
}: {
	cause?: unknown;
	code: string;
	error: GraphQLError;
	/** Replaces the error's own message, for a refusal whose text the catalogue sets. */
	message?: string;
}): GraphQLFormattedError => {
	const message = givenMessage ?? error.message.replace(FIELD_SUGGESTION_SUFFIX, '');

	logEvent('info', 'graphql.invalid_request', {
		...(cause !== undefined && { cause }),
		code,
		message,
		path: error.path,
	});

	return answerWith({ code, error, message });
};

const answerServerProblem = (error: GraphQLError, label?: string): GraphQLFormattedError => {
	logEvent('error', 'graphql.failed', {
		...(label && { catalogue: label }),
		error: serializeError(error.originalError ?? error, { stack: true }),
		path: error.path,
	});

	return answerWith({
		code: codeOf(error),
		error,
		message: SERVER_PROBLEM_MESSAGE,
	});
};

const answerFor = (error: GraphQLError, label?: string, setsUnavailable = false): GraphQLFormattedError => {
	// Widened, so each check narrows it on its own: every refusal class has Error's shape.
	const originalError: unknown = error.originalError;

	if (isAccessControlDeniedError(originalError)) {
		return answerDenied(error, originalError);
	}

	if (isAccessControlUnavailableError(originalError)) {
		return answerUnavailable(error, originalError);
	}

	if (isAccessControlQueryTooLargeError(originalError)) {
		return answerQueryTooLarge(error, originalError);
	}

	if (isAccessControlError(originalError)) {
		return maskAccessControlError(error, originalError);
	}

	if (isInvalidFilterError(originalError)) {
		return answerRequestMistake({ cause: originalError.cause, code: BAD_USER_INPUT_CODE, error });
	}

	if (isSetsDisabledError(originalError)) {
		return answerRequestMistake({
			code: SETS_DISABLED_CODE,
			error,
			...(setsUnavailable && { message: SETS_UNAVAILABLE_MESSAGE }),
		});
	}

	if (isRequestMistake(error)) {
		return answerRequestMistake({ code: codeOf(error), error });
	}

	return answerServerProblem(error, label);
};

/**
 * Apollo's error formatter for one catalogue's endpoint. A formatter that throws is answered by Apollo with the
 * thrown error itself, so a failure here is answered as a problem on the server too.
 *
 * @param label the catalogue's label, naming it in the server log.
 */
const formatErrorFor =
	(label?: string, setsUnavailable = false) =>
	(error: GraphQLError): GraphQLFormattedError => {
		try {
			return answerFor(error, label, setsUnavailable);
		} catch (formattingError) {
			logEvent('error', 'graphql.format_failed', {
				...(label && { catalogue: label }),
				error: serializeError(formattingError, { stack: true }),
			});

			return { extensions: { code: INTERNAL_SERVER_ERROR_CODE }, message: SERVER_PROBLEM_MESSAGE };
		}
	};

export const createEndpoint = async <Context extends ArrangerBaseContext>({
	disableClientFilters = false,
	disableGraphQLIntrospection,
	disablePlayground,
	enableDebug,
	enableGraphQLBatching = false,
	esClient,
	graphqlOptions = {},
	label,
	maxAliases,
	maxDepth,
	schema,
	setsUnavailable = false,
}: {
	disableClientFilters?: boolean;
	disableGraphQLIntrospection?: boolean;
	disablePlayground: boolean;
	enableDebug?: boolean;
	enableGraphQLBatching?: boolean;
	esClient: SearchClient;
	graphqlOptions?: GraphQLEndpointOptions<Context>;
	/** Identifies this catalogue in log output, so concurrent multicatalogue loads are distinguishable. */
	label?: string;
	maxAliases?: number;
	maxDepth?: number;
	schema: GraphQLSchema;
	/** Whether the catalogue has saved sets enabled but no usable sets index, so they are answered as unavailable. */
	setsUnavailable?: boolean;
}) => {
	const mainPath = '/graphql';
	const router = Router();

	console.log(`\n${logSeparator(label)}\nStarting GraphQL server${isFallbackLabel(label) ? '' : ` for "${label}"`}:`);

	const apolloFeatureFlags = disablePlayground && { plugins: [ApolloServerPluginLandingPageDisabled()] };
	const validationRules = [maxAliasesRule(maxAliases), maxDepthRule(maxDepth)];

	try {
		// TODO: D.R.Y this thing!

		if (schema) {
			// TODO: It is unclear what the value for connection should be, or where it is sourced from. This type can be tightened (or removed?).
			const buildContext = async (req: Request, res: Response, connection: any) => {
				// Add request information to context as needed for ArrangeBaseContext.request
				const headers = new Headers();
				for (const [key, value] of Object.entries(req.headers)) {
					if (value !== undefined) {
						const valueAsString = Array.isArray(value) ? value.join(', ') : value;
						headers.set(key, valueAsString);
					}
				}
				const request: RequestContextProps = { headers };

				// Add to context based on external parameters
				const externalContext =
					typeof graphqlOptions.context === 'function'
						? await graphqlOptions.context(req, res, connection)
						: graphqlOptions.context;

				// The request's state comes first, so a filter callback reads what an application recorded in
				// res.locals before the router here as it does on the export path, and the keys after it take precedence.
				return {
					...requestStateOf(res.locals),
					esClient,
					request,
					...(externalContext || {}),

					// After the spread: an external context must not be able to switch this off.
					disableClientFilters,

					// After the spreads, so neither an application's locals nor an external context can replace
					// it: the request's own object, whose hidden members a copy would drop.
					locals: res.locals,
				};
			};

			// TODO: context type mismatch
			const apolloServer = new ApolloServer({
				allowBatchedHttpRequests: enableGraphQLBatching,
				cache: 'bounded',
				context: ({ req, res, con }) => buildContext(req, res, con),
				formatError: formatErrorFor(label, setsUnavailable),
				introspection: !disableGraphQLIntrospection,
				schema,
				validationRules,
				...apolloFeatureFlags,
			});

			await apolloServer.start();

			// TODO: invalid types between router and the app expected by apolloServer. Works as is but types are not valid.
			apolloServer.applyMiddleware({
				app: router,
				// The app already enforces its own CORS policy (see apps/search-server/src/server.ts);
				// Apollo's own default here would layer a second, permissive policy on top, disagreeing
				// with (and undermining) whatever origin restriction the app configured.
				cors: false,
				path: mainPath,
			});

			console.log(`  - GraphQL endpoint running at ...${mainPath}`);
			console.log(`  - GraphQL playground available at ...${mainPath}`);
		} else {
			router.use(mainPath, noSchemaHandler(mainPath));
		}
	} catch (err) {
		enableDebug && console.debug(`  DEBUG${isFallbackLabel(label) ? '' : ` (${label})`}: ${err}`);
		throw schemaBuildError('Something went wrong while starting the GraphQL endpoint', err);
	}

	router.use(
		'/',
		addArrangerLocals({
			schema,
		}),
	);

	console.log(`\n  Success!${isFallbackLabel(label) ? '' : ` ("${label}")`}`);

	return router;
};

export const createSchemasFromConfigs = async <Context extends ArrangerBaseContext>({
	configs,
	enableDebug = false,
	enableAdmin = false,
	enableSets = false,
	esClient,
	getArtifactCreateFilter,
	getRequester,
	getServerSideFilter,
	graphqlOptions = {},
	label,
	mappingFromIndex,
	maxConcurrentSearches,
	provenance,
	setsIndex,
	setsScope,
}: {
	configs: ConfigsObject<Context>;
	enableDebug?: boolean;
	enableAdmin?: boolean;
	/** Whether saved sets are enabled. Absent means they are not, so a saved set is refused on every read path. */
	enableSets?: boolean;
	esClient: SearchClient;
	getArtifactCreateFilter?: GetServerSideFilterFn<Context>;
	/** Who made a request, for saved sets under a filter callback: see `GetRequesterFn`. */
	getRequester?: GetRequesterFn<Context>;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	graphqlOptions?: GraphQLEndpointOptions<Context>;
	/** Identifies this catalogue in log output, so concurrent multicatalogue loads are distinguishable. */
	label?: string;
	mappingFromIndex: Record<string, unknown>;
	/** The most searches one request runs at once against this catalogue's saved sets; a positive integer, default 5. */
	maxConcurrentSearches?: number;
	/** Gives what each saved set records of its provenance, read on each save; absent, none is recorded. */
	provenance?: GetSetProvenanceFn;
	setsIndex?: string;
	setsScope?: SetsScope;
}) => {
	assertFilterCallback({ getServerSideFilter, receiver: 'createSchemasFromConfigs' });

	try {
		if (!configs) {
			throw new Error('  No configs were provided. Please provide a config object.');
		}

		const { fieldsFromMapping, typesWithMappings } = await getTypesWithMappings<Context>({
			configs,
			enableDebug,
			enableSets,
			label,
			mappingFromIndex,
			setsIndex,
			setsScope,
		});

		const { schema, resolvers } = await createSchema({
			enableDebug,
			enableAdmin,
			enableSets,
			getArtifactCreateFilter,
			getRequester,
			getServerSideFilter,
			graphqlOptions,
			maxConcurrentSearches,
			provenance,
			setsIndex,
			setsScope,
			types: typesWithMappings,
		});

		const schemasToMerge = [schema];

		/**
		 * Federated Network Search
		 */
		const networkConfigsObj = configs[configRootProperties.NETWORK_AGGREGATION];

		if (networkConfigsObj) {
			enableDebug &&
				console.debug(
					'    DEBUG: `network` config provided for network aggregation. Adding network search to the gql schema...',
				);

			// TODO: This initial setup assumes that the config only references the local catalogue,
			//       needs to be updated for a multi-catalogue setup with the local catalogue info provided in the function arguments
			const localCatalogId = 'local';
			const configLocalNodeProps = networkConfigsObj[configArrangerNetworkProperties.LOCAL_NODE];
			const localNodeConfigs: LocalNodeConfig[] = configLocalNodeProps
				? [{ catalogId: localCatalogId, ...configLocalNodeProps }]
				: [];

			// Build local catalogues by extracting aggregations and hits resolvers from the provided resolvers
			// TODO: Move this extraction to the calling function (search-server), it's their responsibility to provide only the required resolvers for each catalogue
			const localCatalogues: LocalCatalogueSchemaData<Context>[] = [];

			const documentResolvers = resolvers[configs.documentType];
			if (documentResolvers && typeof documentResolvers === 'object') {
				const aggregationResolver =
					'aggregations' in documentResolvers &&
					typeof documentResolvers['aggregations'] === 'function' &&
					documentResolvers['aggregations'];
				const hitsResolver =
					'hits' in documentResolvers &&
					typeof documentResolvers['hits'] === 'function' &&
					documentResolvers['hits'];
				const aggregations = mappingToAggregationFields(mappingFromIndex);

				// If the resolvers were where we expected them to be, pass them into the
				if (aggregationResolver && hitsResolver) {
					localCatalogues.push({
						catalogId: localCatalogId,
						configs: { aggregations },
						resolvers: { aggregations: aggregationResolver, hits: hitsResolver },
					});
				}
			}

			const networkSchemaResult = await createSchemaFromNetworkConfig<Context>({
				customizeRemoteRequest: configs?.network?.customizeRemoteRequest,
				enableDebug,
				getServerSideFilter,
				remoteNodeConfigs: networkConfigsObj[configArrangerNetworkProperties.REMOTE_NODES] ?? [],
				localNodeConfigs,
				localCatalogues,
			});
			if (networkSchemaResult.success) {
				schemasToMerge.push(networkSchemaResult.data);
			} else {
				console.error(
					`Error creating network schema for catalogue ${configs.catalogId}: ${networkSchemaResult.case}. No network search can be added to the GQL schema.`,
				);
			}
		}

		const fullSchema = mergeSchemas({ schemas: schemasToMerge });

		console.log(`\n  Success!${isFallbackLabel(label) ? '' : ` ("${label}")`}`);

		return {
			fieldsFromMapping,
			typesWithMappings,
			schema: fullSchema,
		};
	} catch (error: unknown) {
		// A schema-build error thrown deeper down (e.g. getTypesWithMappings' invalid-name check)
		// already carries its own specific message; only wrap an error that isn't one of ours yet.
		// Not logged here: router.ts's own catch already prints the full error (message, cause
		// chain, stack) behind enableDebug, and the curated code/message summary always logs once
		// further up, in apps/search-server; repeating it at every intermediate layer was just noise.
		if (error instanceof Error && error.name === SCHEMA_BUILD_ERROR_NAME) {
			throw error;
		}

		throw schemaBuildError('Something went wrong while creating the GraphQL schemas', error);
	}
};

export type ArrangerRoutesArgs<Context extends ArrangerBaseContext> = {
	/** The catalogue's id, which a saved set is recorded and scoped by; the label stands in without it. */
	catalogueId?: string;
	configs: ConfigsObject<Context>;
	enableAdmin?: boolean;
	enableDebug?: boolean;
	esClient: SearchClient;
	getArtifactCreateFilter?: GetServerSideFilterFn<Context>;
	/** Who made a request, for saved sets under a filter callback: see `GetRequesterFn`. */
	getRequester?: GetRequesterFn<Context>;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	graphqlOptions?: GraphQLEndpointOptions<Context>;
	/** Identifies this catalogue in log output, so concurrent multicatalogue loads are distinguishable. */
	label?: string;
	mappingFromIndex: Record<string, unknown>;
	/** The most searches one request runs at once against this catalogue's saved sets; a positive integer, default 5. */
	maxConcurrentSearches?: number;
	/** Gives what each saved set records of its provenance, read on each save; absent, none is recorded. */
	provenance?: GetSetProvenanceFn;
	/** The catalogues that may hold saved sets in this one's sets index, given with `setsIndexResolution`. */
	setsIndexPeers?: readonly SetsIndexPeer[];
	/** The catalogue's resolved sets index, given by a host that resolved it. Resolved here when absent. */
	setsIndexResolution?: SetsIndexResolution;
	/** When true, a schema/endpoint build failure is rethrown instead of caught and turned into a 500-responding handler. Off by default so direct callers of this function keep today's contract (never rejects); `arrangerRouter` opts in, since it already classifies and reports a rejected catalogue as `failed` rather than crashing. */
	rethrowOnError?: boolean;
};

/** The reason a catalogue's saved sets are unavailable, in words a log reader can act on. */
const describeSetsUnavailable = (resolution: Extract<SetsIndexResolution, { kind: 'unavailable' }>): string => {
	switch (resolution.reason) {
		case 'legacy_index_missing':
			return `the shared sets index "${resolution.index}" named by ES_ARRANGER_SETS_INDEX does not exist`;
		case 'index_check_refused':
			return `the search engine refused a check of the sets index "${resolution.index ?? 'unknown'}"`;
		case 'missing_catalogue_id':
			return 'saved sets are scoped by catalogue under getRequester, and this catalogue has no catalogue id';
	}
};

const arrangerRoutes = async <Context extends ArrangerBaseContext = ArrangerBaseContext>({
	catalogueId,
	configs,
	enableAdmin,
	enableDebug,
	esClient,
	getArtifactCreateFilter,
	getRequester,
	getServerSideFilter,
	graphqlOptions = {},
	label = configs[configRootProperties.DOCUMENT_TYPE] || FALLBACK_LABEL,
	mappingFromIndex,
	maxConcurrentSearches,
	provenance,
	rethrowOnError = false,
	setsIndexPeers,
	setsIndexResolution: givenSetsIndexResolution,
}: ArrangerRoutesArgs<Context>): Promise<RequestHandler | RequestHandler[]> => {
	// Ahead of the try, so even with rethrowOnError off an unusable filter fails the build instead of
	// turning into a handler that answers every request with a 500.
	assertFilterCallback({ getServerSideFilter, receiver: 'getGraphQLRoutes' });

	const enableSets = configs[configFeatureFlagProperties.ENABLE_SETS] ?? false;

	try {
		const { resolution: setsIndexResolution, scope: setsScope } = await setsWiringFor({
			catalogueId,
			configs,
			enableSets,
			esClient,
			label,
			owned: getRequester !== undefined,
			setsIndexPeers,
			setsIndexResolution: givenSetsIndexResolution,
		});
		const setsResolved = setsIndexResolution?.kind === 'index';
		const setsIndex = setsIndexResolution?.kind === 'index' ? setsIndexResolution.index : undefined;

		const { fieldsFromMapping, schema, typesWithMappings } = await createSchemasFromConfigs({
			configs,
			enableDebug,
			enableAdmin,
			enableSets: enableSets && setsResolved,
			esClient,
			getArtifactCreateFilter,
			getRequester,
			getServerSideFilter,
			graphqlOptions,
			label,
			mappingFromIndex,
			maxConcurrentSearches,
			provenance,
			setsIndex,
			setsScope,
		});

		const graphQLEndpoints = await createEndpoint({
			disableClientFilters: configs[configOptionalProperties.DISABLE_FILTERS] ?? false,
			disableGraphQLIntrospection: configs[configOptionalProperties.DISABLE_GRAPHQL_INTROSPECTION] ?? false,
			disablePlayground: configs[configOptionalProperties.DISABLE_GRAPHQL_PLAYGROUND] ?? false,
			enableDebug,
			enableGraphQLBatching: configs[configOptionalProperties.ENABLE_GRAPHQL_BATCHING] ?? false,
			esClient,
			graphqlOptions,
			label,
			maxAliases: configs[configOptionalProperties.GRAPHQL_MAX_ALIASES],
			maxDepth: configs[configOptionalProperties.GRAPHQL_MAX_DEPTH],
			schema,
			setsUnavailable: enableSets && setsIndexResolution?.kind === 'unavailable',
		});

		if (enableSets && setsIndexResolution?.kind === 'unavailable') {
			const catalogue = setsScope?.catalogue ?? label;

			logEvent('error', 'sets.unavailable', {
				catalogue,
				...(setsIndexResolution.index !== undefined && { index: setsIndexResolution.index }),
				message: `Saved sets of "${catalogue}" are unavailable, since ${describeSetsUnavailable(setsIndexResolution)}. The catalogue answers saved-set requests as unavailable. See ${MIGRATION_GUIDE_URL}#sets-index-per-catalogue`,
				reason: setsIndexResolution.reason,
			});
		}

		if (setsIndexResolution?.kind === 'index') {
			try {
				await initializeSets({
					enableSets: enableSets && setsResolved,
					enableDebug,
					esClient,
					label,
					recordsProvenance: provenance !== undefined,
					setsIndex: setsIndexResolution.index,
				});
			} catch (setsError) {
				const message = setsError instanceof Error ? setsError.message : `${setsError}`;
				console.error(
					`\n${logSeparator(label)}\nSets initialization failed: ${message}\nThe catalogue endpoint will continue without Sets support.`,
					{ ...(label && { catalogue: label }), ...engineErrorDetailsOf(setsError) },
				);
			}
		}

		return [
			// Makes the catalogue's configuration and search client available to every read path, under
			// res.locals.arranger, with req.context kept as a view of it for routes built without the router.
			keepRequestContextView,
			addArrangerLocals({
				configs: typesWithMappings?.[1],
				esClient,
				fieldsFromMapping,
			}),
			graphQLEndpoints,
		];
	} catch (error) {
		const message = error instanceof Error ? error.message : `${error}`;

		if (rethrowOnError) {
			// router.ts's own catch already prints the full error (message, cause chain, stack)
			// behind enableDebug, and the curated code/message summary always logs once further up,
			// in apps/search-server; nothing more to log here.
			throw error;
		}

		// With rethrowOnError off (the default for a direct getGraphQLRoutes caller), nothing further
		// up the chain ever sees this failure, the caller only gets the 500 response below, so this
		// is the only place it's ever visible server-side.
		console.info(
			`\n${logSeparator(label)}\nError thrown while generating the GraphQL endpoints${isFallbackLabel(label) ? '' : ` for "${label}"`}.`,
		);
		console.error(message);

		return (req, res) =>
			res.status(500).send({
				// TODO: revisit this response
				detail: 'Please notify the systems admin - ',
				message: message.trim() || 'The GraphQL server is unavailable due to an internal error',
				type: 'system/unspecified-internal-error',
			});
	}
};

export default arrangerRoutes;
