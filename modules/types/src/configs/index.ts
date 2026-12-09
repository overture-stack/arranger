// TODO: reorganize these constants into their actual dependency tree: server/node (including networking) vs catalogue (and array nested properties), etc.
import type { SqonNode } from '@overture-stack/sqon';

import type { ValuesOf } from '#tools/typeFns.js';

import type {
	configArrangerNetworkProperties,
	baseNodeProperties,
	chartsProperties,
	configArrangerFeatureFlagProperties,
	configFeatureFlagProperties,
	configOptionalProperties,
	configRequiredProperties,
	configRuntimeFeatureFlagProperties,
	dataFieldProperties,
	downloadProperties,
	facetsProperties,
	localNodeProperties,
	remoteNodeProperties,
	setsProperties,
	tableProperties,
} from './constants.js';

export * from './constants.js';
export * from './networkAggregationConfigUtils.js';

export type ArrangerFeatureFlagConfigs = Record<ValuesOf<typeof configArrangerFeatureFlagProperties>, boolean>;
export type RuntimeFeatureFlagConfigs = Record<ValuesOf<typeof configRuntimeFeatureFlagProperties>, boolean>;
export type AllFeatureFlagConfigs = Record<ValuesOf<typeof configFeatureFlagProperties>, boolean>;

// Catalogue Configs

/**
 * What a catalogue provides for one aggregation (facet) in its `facets` configuration. Only `fieldName` is
 * required: the GraphQL router fills `displayName` and `displayType` from the field's `extended` entry, and
 * `isActive` and `show` default to `false`.
 *
 * What the GraphQL router builds from it, and the GraphQL `configs` query serves, is `EffectiveAggConfigs`, a type
 * internal to the GraphQL router.
 */
export type AggConfigs = {
	[dataFieldProperties.DISPLAY_NAME]?: string;
	[dataFieldProperties.DISPLAY_TYPE]?: string;
	[dataFieldProperties.FIELD_NAME]: string;
	/** Read only by `LiveAdvancedFacetView`, which is not exported. `show` decides whether a facet is displayed and fetched. */
	[dataFieldProperties.IS_ACTIVE]?: boolean;
	[dataFieldProperties.SHOW]?: boolean;
	// TODO: implement these
	// can change show
	// max results
	// collapsible
};

export type ChartConfigs = {
	[chartsProperties.QUERY]?: string;
};

/**
 * What a catalogue provides for one column in its `table` configuration. Only `fieldName` is required: the GraphQL
 * router fills every key left out from the field's `extended` entry or a default.
 *
 * What the GraphQL router builds from it, and the GraphQL `configs` query serves, is `EffectiveColumnConfigs`, a
 * type internal to the GraphQL router.
 */
export type ColumnConfigs = {
	[dataFieldProperties.ACCESSOR]?: string;
	[dataFieldProperties.CAN_CHANGE_SHOW]?: boolean;
	[dataFieldProperties.DISPLAY_FORMAT]?: string;
	[dataFieldProperties.DISPLAY_NAME]?: string;
	[dataFieldProperties.DISPLAY_TYPE]?: string;
	[dataFieldProperties.DISPLAY_VALUES]?: Record<string, any>; // TODO: not "any". used for "readable" replacements e.g. true as "yes"
	[dataFieldProperties.FIELD_NAME]: string;
	/**
	 * Whether the table lists every value of the column (`true`) or shows the first (`false` or `null`). Left out, it
	 * follows the field's `isArray` in `extended`, where introspection and the MCP server read the field's cardinality.
	 */
	[dataFieldProperties.IS_ARRAY]?: boolean | null;
	[dataFieldProperties.JSON_PATH]?: string;
	[dataFieldProperties.QUERY]?: string;
	[dataFieldProperties.SHOW]?: boolean;
	[dataFieldProperties.SORTABLE]?: boolean;
};

export type DownloadsConfigs = {
	[downloadProperties.ALLOW_CUSTOM_MAX_ROWS]?: boolean;
	[downloadProperties.MAX_ROWS]?: number;
	/**
	 * Whether `maxRows` bounds a request's own row limit too, which then applies only when it is smaller.
	 * Otherwise a request's own limit, where custom limits are allowed, replaces `maxRows`.
	 */
	[downloadProperties.MAX_ROWS_IS_CEILING]?: boolean;
	[downloadProperties.STREAM_BUFFER_SIZE]?: number;
};

// TODO: make this a union of types
export type DisplayType = 'all' | 'bits' | 'boolean' | 'bytes' | 'date' | 'list' | 'nested' | 'number';

/**
 * What a catalogue provides for one field in its `extended` configuration. Only `fieldName` is required: the
 * GraphQL router fills every key left out from the index mapping or a default.
 *
 * What the GraphQL router builds from it, and the GraphQL `configs` query serves, is `EffectiveExtendedConfigs`,
 * which the GraphQL router's package exports.
 */
export type ExtendedConfigs = {
	[dataFieldProperties.DISPLAY_NAME]?: string;
	[dataFieldProperties.DISPLAY_TYPE]?: string;
	[dataFieldProperties.DISPLAY_VALUES]?: Record<string, any>; // TODO: not "any"
	[dataFieldProperties.FIELD_NAME]: string;
	/**
	 * Has no effect: nothing in Arranger reads it, and the GraphQL router serves it unchanged.
	 *
	 * @deprecated Remove it from the configuration. See `docs/reference/08-Migration/v3.1.md#deprecated-config-keys`.
	 */
	[dataFieldProperties.IS_ACTIVE]?: boolean;
	[dataFieldProperties.IS_ARRAY]?: boolean;
	[dataFieldProperties.PRIMARY_KEY]?: boolean;
	[dataFieldProperties.QUICKSEARCH_ENABLED]?: boolean;
	[dataFieldProperties.RANGE_STEP]?: number;
	/**
	 * The index mapping decides a field's type, and a `type` provided here is ignored.
	 *
	 * @deprecated Remove it from the configuration. See `docs/reference/08-Migration/v3.1.md#deprecated-config-keys`.
	 */
	[dataFieldProperties.TYPE]?: DisplayType;
	[dataFieldProperties.UNIT]?: string | null;
};

/**
 * What a catalogue provides in its `facets` configuration. Left out, or empty, the GraphQL router derives up to ten
 * aggregations from the `extended` fields.
 *
 * What the GraphQL router builds from it, and the GraphQL `configs` query serves, is `EffectiveFacetsConfigs`, a
 * type internal to the GraphQL router.
 */
export type FacetsConfigs = {
	[facetsProperties.AGGS]?: AggConfigs[];
};

export type MatchBoxConfigs = {
	[dataFieldProperties.DISPLAY_NAME]: string;
	[dataFieldProperties.FIELD_NAME]: string;
};

export type SetsConfigs = {
	/** The catalogue's own sets index. Absent, the router picks one; see `resolveSetsIndex` in the router package. */
	[setsProperties.INDEX]?: string;
	/**
	 * A sets index shared by catalogues before each had its own. It is a legacy marker: it names an index that
	 * exists and needs migrating, and a catalogue without `index` of its own is served from it while it does.
	 */
	[setsProperties.LEGACY_SHARED_INDEX]?: string;
	/**
	 * The most searches one request runs at once against this catalogue's saved sets, lookups and chunks alike: a
	 * positive integer. Absent, 5. The search server reads this key from the catalogue's configs and passes it to the
	 * router's `maxConcurrentSearches` option. The router does not read it from its own `configs.sets`, so a host
	 * embedding the router sets the option instead.
	 */
	[setsProperties.MAX_CONCURRENT_SEARCHES]?: number;
	/**
	 * Accepted but has no effect: nothing reads a saved set's type.
	 *
	 * @deprecated Nothing reads it, so remove it from the config.
	 */
	[setsProperties.TYPE]?: string;
};

/**
 * What a catalogue provides for one default sort in its `table` configuration. Only `fieldName` is required:
 * `desc` left out sorts ascending.
 *
 * What the GraphQL router serves from it is `EffectiveSortingConfigs`, a type internal to the GraphQL router.
 */
export type SortingConfigs = {
	[tableProperties.DESCENDING]?: boolean;
	[dataFieldProperties.FIELD_NAME]: string;
	/**
	 * Has no effect: nothing in Arranger reads it, and the GraphQL `configs` query does not serve it.
	 *
	 * @deprecated Remove it from the sort. See `docs/reference/08-Migration/v3.1.md#deprecated-config-keys`.
	 */
	[dataFieldProperties.IS_ACTIVE]?: boolean;
};

/**
 * What a catalogue provides in its `table` configuration. Every key is optional, and with no `columns` the GraphQL
 * router derives up to ten from the `extended` fields.
 *
 * What the GraphQL router builds from it, and the GraphQL `configs` query serves, is `EffectiveTableConfigs`, a
 * type internal to the GraphQL router.
 */
export type TableConfigs = {
	[tableProperties.COLUMNS]?: ColumnConfigs[];
	[tableProperties.DEFAULT_SORTING]?: SortingConfigs[];
	[tableProperties.MAX_RESULTS_WINDOW]?: number;
	[tableProperties.ROW_ID_FIELD_NAME]?: string;
};

export type BaseNodeConfig = {
	[baseNodeProperties.DISPLAY_NAME]: string;
	[baseNodeProperties.NODE_ID]?: string;
};
export type RemoteNodeConfig = {
	[remoteNodeProperties.DOCUMENT_TYPE]: string;
	[remoteNodeProperties.GRAPHQL_URL]: string;
} & BaseNodeConfig;
export type LocalNodeConfig = {
	[localNodeProperties.CATALOG_ID]: string;
} & BaseNodeConfig;

export type NodeConfig = RemoteNodeConfig | LocalNodeConfig;

/**
 * Properties to add into an arranger network remote node request.
 */
export type CustomRemoteRequestProps = Partial<{
	headers: Record<string, string | string[]>;
}>;

/**
 * A CustomizeRemoteRequest function is used to provide additional paramters to the
 * remote node request that the arranger network resolver will use. This function should
 * return the CustomRemoteRequestProps that will be added to each outgoing request.
 *
 * This function accepts as a parameter the remoteNode config for is the destination for
 * the request in order to customize the request for that specific node.
 *
 * A concrete example for this is to pass authorization headers through to each of the remote
 * nodes, which is useful when an Arranger node network has a known custom auth layer added
 * onto each of its nodes.
 */
export type CustomizeRemoteRequestFn<Context> = (params: {
	context: Context;
	remoteNode: RemoteNodeConfig;
}) => CustomRemoteRequestProps | undefined;
export type NetworkConfig<Context> = {
	[configArrangerNetworkProperties.REMOTE_NODES]?: RemoteNodeConfig[];
	[configArrangerNetworkProperties.CUSTOMIZE_REMOTE_REQUEST]?: CustomizeRemoteRequestFn<Context>;

	// TODO: To support multi-catalogue, we need to update this to be `'localNodes': LocalNodeConfig[];`
	[configArrangerNetworkProperties.LOCAL_NODE]?: BaseNodeConfig;
};

/** The read path of a filter callback's evaluation, one name per call site. */
export type FilterReadPath = 'aggregations' | 'export' | 'hits' | 'network' | 'sets';

/** What a GraphQL router tells a filter callback about the read in progress. */
export type FilterCallDetails = { readPath: FilterReadPath };

/**
 * Derives the server-side filter for one read from the request's context. The router passes the read
 * path as the second argument, ignored by a callback taking one argument.
 */
export type GetServerSideFilterFn<Context> = (context: Context, details?: FilterCallDetails) => SqonNode;

export type SearchEngineType = 'elasticsearch' | 'opensearch';

/**
 * Full config object
 */
export type ConfigsObject<Context> = {
	// Arranger will fail without these
	[configRequiredProperties.DOCUMENT_TYPE]: string;
	[configRequiredProperties.ES_INDEX]: string;
	[configRequiredProperties.ES_PASS]: string;
	[configRequiredProperties.ES_USER]: string;
} & Partial<
	// these either have defaults or can be autogenerated
	AllFeatureFlagConfigs & {
		/**
		 * The records a requester may create an artifact (a saved set) from. Saving a set is refused when any record
		 * the set would hold falls outside it. Absent means no creation check.
		 */
		getArtifactCreateFilter: GetServerSideFilterFn<Context>;
		getServerSideFilter: GetServerSideFilterFn<Context>;
		[configOptionalProperties.CATALOG_ID]: string;
		[configOptionalProperties.DESCRIPTION]: string;
		[configOptionalProperties.ES_HOST]: string;
		[configOptionalProperties.GRAPHQL_MAX_ALIASES]: number;
		[configOptionalProperties.GRAPHQL_MAX_DEPTH]: number;
		[configOptionalProperties.NESTING_PREFIX]: string;
		/**
		 * The top-level fields beside a `nestingPrefix` envelope that are exposed as `_name`, by raw name without the
		 * underscore. Required with `nestingPrefix` and refused without it. A top-level field not listed here is never
		 * exposed, fetched or queryable. `[]` exposes none.
		 */
		[configOptionalProperties.ROOT_FIELDS]: string[];
		[configOptionalProperties.NETWORK_AGGREGATION]?: NetworkConfig<Context>;
		[configOptionalProperties.SEARCH_ENGINE]: SearchEngineType;
		// dependent libraries
		[configOptionalProperties.CHARTS]: ChartConfigs;
		[configOptionalProperties.DOWNLOADS]: DownloadsConfigs;
		[configOptionalProperties.EXTENDED]: ExtendedConfigs[];
		[configOptionalProperties.FACETS]: FacetsConfigs;
		[configOptionalProperties.MATCHBOX]: MatchBoxConfigs[];
		[configOptionalProperties.SETS]: SetsConfigs;
		[configOptionalProperties.TABLE]: TableConfigs;
	}
>;
