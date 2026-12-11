import type { Client as ElasticClient } from '@elastic/elasticsearch';
import type { Client as OpenSearchClient } from '@opensearch-project/opensearch';

export type SupportedClients = { elasticsearch: ElasticClient; opensearch: OpenSearchClient };
export type SupportedClientTypes = keyof SupportedClients;
export type SearchConfig = {
	node: string;
	clientType?: string;
	auth?: {
		password: string;
		username: string;
	};
};
export type SearchConfigWithClient = Omit<SearchConfig, 'clientType'> & {
	clientType: SupportedClientTypes;
};

// Parameters
export type SearchClientIndicesGetMappingParams = { index: string | string[] };
export type SearchClientIndicesRefreshParams = { index: string | string[] };
export type SearchClientIndicesCatAliasesParams = { error_trace?: boolean; format?: string };
/** A search's parameters. `allow_partial_search_results: false` makes a shard refusing the search fail the whole search. */
export type SearchClientSearchParams = {
	_source?: boolean | string | string[];
	allow_partial_search_results?: boolean;
	body?: Record<string, any>;
	index: string | string[];
	size?: number;
};
export type SearchClientIndicesCreateParams = { index: string; body?: Record<string, any> };
export type SearchClientIndicesCloseParams = {
	index: string | string[];
	body: {
		acknowledged: boolean;
		index: string | string[];
		shards_acknowledged: boolean;
	};
};
export type SearchClientIndicesDeleteParams = { index: string | string[] };
export type SearchClientIndicesExistsParams = { index: string | string[] };
export type SearchClientIndicesOpenParams = { index: string | string[] };
export type SearchClientIndicesPutMappingsParams = { index: string; body: Record<string, any> };
export type SearchClientIndicesPutSettingsParams = { body: Record<string, any> };
/**
 * Asks the engine whether `body.query` is a query it would run against `index`; `explain` adds its
 * reasons when not, and `all_shards` asks every shard rather than one chosen at random.
 */
export type SearchClientIndicesValidateQueryParams = {
	all_shards?: boolean;
	body: { query: Record<string, any> };
	explain?: boolean;
	index: string | string[];
};
export type SearchClientBulkParams = { body: Record<string, any>[] };
export type SearchClientCreateParams = { id: string; index: string; body: Record<string, any> };
export type SearchClientDeleteParams = { index: string; id: string };
/** One document by its id, read from its index: `found` is false, and `_source` absent, for an id the index does not hold. */
export type SearchClientGetParams = { _source_excludes?: string[]; index: string; id: string };
export type SearchClientGetResponse = {
	body: { _id?: string; _source?: Record<string, any>; found?: boolean };
};
export type SearchClientDeleteByQueryParams = { index: string; body: Record<string, any> };
/** A document to index: its body, the id it is stored under where given, and when the write becomes searchable. */
export type SearchClientIndexParams = {
	body: Record<string, any>;
	id?: string;
	index: string;
	refresh?: boolean | 'wait_for';
};
export type SearchClientUpdateParams = { id: string; index: string; body: Record<string, any> };

// Response Bodies
type ShardData = {
	failed: number;
	successful: number;
	total: number;
};
export type SearchClientAcknowledgedResponseBody = {
	acknowledged: boolean;
};
export type SearchClientAcknowledgedShardsResponseBody = {
	acknowledged: boolean;
	shards_acknowledged: boolean;
};
export type SearchClientIndicesCloseResponseBody = SearchClientAcknowledgedShardsResponseBody & {
	indices: Record<string, { closed: boolean }>;
};
export type SearchClientIndicesCreateResponseBody = SearchClientAcknowledgedShardsResponseBody & {
	index: string;
};
export type SearchClientIndicesGetMappingResponseBody = Record<string, { mappings: any }>;
export type SearchClientIndicesOpenResponseBody = SearchClientAcknowledgedShardsResponseBody | { task?: string };
/** The engine's verdict on a query; with `explain`, `error` and each index's explanation say why it is not valid. */
export type SearchClientIndicesValidateQueryResponseBody = {
	_shards?: ShardData;
	error?: string;
	explanations?: { error?: string; index?: string; valid: boolean }[];
	valid: boolean;
};
export type SearchClientShardDataResponseBody = {
	_shards: ShardData;
};
export type SearchClientCatAliasesResponseBody = object[];
export type SearchClientBulkResponseBody = {
	errors: boolean;
	items: Record<string, { _index: string; status: number }>[];
	took: number;
};
export type SearchClientWriteResponseBody = {
	_id: string;
	_index: string;
	_primary_term: number;
	_seq_no: number;
	_shards: ShardData;
	_version: number;
	result: 'created' | 'deleted' | 'noop' | 'not_found' | 'updated';
};
export type SearchClientDeleteByQueryBody = Record<string, any>;

// Response Types
// TODO: this will need revision
type SearchClientBaseResponse = Record<string, any>;
type SearchClientHitsResponse = SearchClientBaseResponse & {
	body: {
		hits: {
			hits: {
				_source: any;
			}[];
		};
	};
};
type SearchClientAggregationsResponse = SearchClientBaseResponse & {
	body: {
		aggregations: Record<string, any>;
	};
};

/** How many records a search matched: exact when `relation` is "eq", a lower bound when "gte", or a bare number when the engine reports totals as integers. */
export type SearchClientTotalHits = number | { relation: 'eq' | 'gte'; value: number };
export type SearchClientSearchBody = {
	_shards: ShardData;
	aggregations?: Record<string, any>;
	hits?: {
		hits: { _id: string; _index: string; _source?: any }[];
		total?: SearchClientTotalHits;
	};
	timed_out: boolean;
	took: number;
};
export type SearchQueryResponse = SearchClientHitsResponse | SearchClientAggregationsResponse;

type SearchClientBaseResponseType<ResponseBody> = {
	body: ResponseBody;
	statusCode: number | null;
	headers: Record<string, any> | null;
	warnings: string[] | null;
	meta: {
		context: unknown;
		name: string | symbol;
		request: {
			params: Record<string, any>;
			options: Record<string, any>;
			id: any;
		};
		connection: Record<string, any>;
		attempts: number;
		aborted: boolean;
	};
};

export type SearchClientIndicesCloseResponse = SearchClientBaseResponseType<SearchClientIndicesCloseResponseBody>;
export type SearchClientIndicesCreateResponse = SearchClientBaseResponseType<SearchClientIndicesCreateResponseBody>;
export type SearchClientIndicesDeleteResponse = SearchClientBaseResponseType<SearchClientAcknowledgedResponseBody>;
export type SearchClientIndicesExistsResponse = SearchClientBaseResponseType<boolean>;
export type SearchClientIndicesGetMappingResponse =
	SearchClientBaseResponseType<SearchClientIndicesGetMappingResponseBody>;
export type SearchClientIndicesPutSettingsResponse = SearchClientBaseResponseType<SearchClientAcknowledgedResponseBody>;
export type SearchClientIndicesPutMappingResponse = SearchClientBaseResponseType<SearchClientAcknowledgedResponseBody>;
export type SearchClientIndicesOpenResponse = SearchClientBaseResponseType<SearchClientIndicesOpenResponseBody>;
export type SearchClientIndicesRefreshResponse = SearchClientBaseResponseType<SearchClientShardDataResponseBody>;
/** The engine's answer to `indices.validateQuery`. */
export type SearchClientIndicesValidateQueryResponse =
	SearchClientBaseResponseType<SearchClientIndicesValidateQueryResponseBody>;
export type SearchClientCatAliasesResponse = SearchClientBaseResponseType<SearchClientCatAliasesResponseBody>;
export type SearchClientBulkResponse = SearchClientBaseResponseType<SearchClientBulkResponseBody>;
export type SearchClientCreateResponse = SearchClientBaseResponseType<SearchClientWriteResponseBody>;
export type SearchClientDeleteByQueryResponse = SearchClientBaseResponseType<SearchClientDeleteByQueryBody>;
export type SearchClientDeleteResponse = SearchClientBaseResponseType<SearchClientWriteResponseBody>;
export type SearchClientIndexResponse = SearchClientBaseResponseType<SearchClientWriteResponseBody>;
export type SearchClientSearchResponse = SearchClientBaseResponseType<SearchClientSearchBody>;
export type SearchClientUpdateResponse = SearchClientBaseResponseType<SearchClientWriteResponseBody>;

export type SearchClientOptions = {
	requestTimeout?: number | string;
};

// Main SearchClient definition
export type SearchClient = {
	indices: {
		close: (
			input: SearchClientIndicesCloseParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesCloseResponse>;
		create: (
			input: SearchClientIndicesCreateParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesCreateResponse>;
		delete: (
			input: SearchClientIndicesDeleteParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesDeleteResponse>;
		exists: (
			input: SearchClientIndicesExistsParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesExistsResponse>;
		getMapping: (
			input: SearchClientIndicesGetMappingParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesGetMappingResponse>;
		putSettings: (
			input: SearchClientIndicesPutSettingsParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesPutSettingsResponse>;
		putMapping: (
			input: SearchClientIndicesPutMappingsParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesPutMappingResponse>;
		open: (
			input: SearchClientIndicesOpenParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesOpenResponse>;
		refresh: (
			input: SearchClientIndicesRefreshParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesRefreshResponse>;
		validateQuery: (
			input: SearchClientIndicesValidateQueryParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientIndicesValidateQueryResponse>;
	};
	cat: {
		aliases: (
			input: SearchClientIndicesCatAliasesParams,
			options?: SearchClientOptions,
		) => Promise<SearchClientCatAliasesResponse>;
	};
	bulk: (input: SearchClientBulkParams, options?: SearchClientOptions) => Promise<SearchClientBulkResponse>;
	create: (input: SearchClientCreateParams, options?: SearchClientOptions) => Promise<SearchClientCreateResponse>;
	deleteByQuery: (
		input: SearchClientDeleteByQueryParams,
		options?: SearchClientOptions,
	) => Promise<SearchClientDeleteByQueryResponse>;
	delete: (input: SearchClientDeleteParams, options?: SearchClientOptions) => Promise<SearchClientDeleteResponse>;
	get: (input: SearchClientGetParams, options?: SearchClientOptions) => Promise<SearchClientGetResponse>;
	index: (input: SearchClientIndexParams, options?: SearchClientOptions) => Promise<SearchClientIndexResponse>;
	search: (input: SearchClientSearchParams, options?: SearchClientOptions) => Promise<SearchClientSearchResponse>;
	update: (input: SearchClientUpdateParams, options?: SearchClientOptions) => Promise<SearchClientUpdateResponse>;
};
