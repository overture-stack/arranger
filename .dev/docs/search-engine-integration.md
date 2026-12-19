# Search engine integration

Covers how Arranger interacts with OpenSearch and Elasticsearch: supported engines, client creation, startup sequence, query execution, downloads, Sets operations, and the permission model behind each.

Permission names throughout this document are OpenSearch/Elasticsearch transport action names. The authoritative reference for what each name covers is the [OpenSearch permissions reference](https://docs.opensearch.org/latest/security/access-control/permissions/) and [default action groups](https://docs.opensearch.org/latest/security/access-control/default-action-groups/) pages. Elasticsearch does not publish a canonical transport action list in its public documentation; OpenSearch's is the verifiable source for both engines (they share the same transport action naming, as OpenSearch forked the security plugin from Elasticsearch).

---

## Supported engines and clients

| Engine        | Versions                    | Client library                   | Notes                              |
| ------------- | --------------------------- | -------------------------------- | ---------------------------------- |
| OpenSearch    | 1.x or higher               | `@opensearch-project/opensearch` | Primary target                     |
| Elasticsearch | 7.x (licensed/default only) | `@elastic/elasticsearch` v7      | ES 8.x not supported; client is v7 |

OpenSearch forked from ES 7.x and maintains REST API parity, so the same query DSL and mapping conventions apply to both. ES OSS (`build_flavor: "oss"`) is not supported: Arranger explicitly rejects it during detection (it would have been misidentified as ES before the `build_flavor` check was added).

ES 8.x is blocked by the bundled client: `@elastic/elasticsearch` v7 cannot speak to an 8.x cluster. Upgrading the client is tracked on the roadmap under the OpenSearch-first migration item.

---

## Search engine auto-detection

**Entry point:** `modules/graphql-router/src/searchClient/index.ts::getClientType`

When the `SEARCH_ENGINE` environment variable is not set, Arranger probes the cluster on startup using up to three stages. Each stage is a fallback for the one before it.

### Stage 1: `GET /` - cluster info

```
GET https://<host>/
```

> **Required permission:** `cluster:monitor/main`

The response body contains a `version` object. Arranger reads:

- `version.distribution` = `"opensearch"` → OpenSearch
- `version.distribution` absent, `version.number` present → Elasticsearch

If the response is not `200 OK`, Arranger moves to Stage 2.

References: [OpenSearch info API](https://docs.opensearch.org/latest/api-reference/info/) | [Elasticsearch root endpoint](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/cluster.html)

### Stage 2: `X-Elastic-Product` response header (4xx fallback)

Elasticsearch 7.14+ sends `X-Elastic-Product: Elasticsearch` on **all** responses, including 401 and 403 errors. If Stage 1 returned a 4xx, Arranger checks this header before making any further network calls.

> **Required permission:** none - the header is on the error response itself.

If the header is present: detected as Elasticsearch; a warning is logged naming the missing permission. If the header is absent: move to Stage 3 (only on 403; 401 is a credential problem and Stage 3 is not attempted).

References: [Elasticsearch 7.14 compatibility header](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/api-conventions.html#x-elastic-product-header)

### Stage 3: `GET /_nodes/_local` - node info (403-only fallback)

```
GET https://<host>/_nodes/_local
```

> **Required permission:** `cluster:monitor/nodes/info`

Arranger reads `nodes.<id>.build_flavor` from the response:

- `"default"` → Elasticsearch (licensed distribution)
- `"oss"` → OpenSearch (OpenSearch sets this for historical compatibility with the ES OSS fork)

If this endpoint also returns 403, Arranger logs an error naming both missing permissions (`cluster:monitor/main` and `cluster:monitor/nodes/info`) and returns `undefined`, which causes startup to fail with a clear message.

References: [OpenSearch nodes info API](https://docs.opensearch.org/latest/api-reference/nodes-apis/nodes-info/) | [Elasticsearch nodes info API](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/cluster-nodes-info.html)

### SEARCH_ENGINE bypass

Setting `SEARCH_ENGINE=opensearch` or `SEARCH_ENGINE=elasticsearch` skips all three stages. The value is treated as the authoritative `clientType` with no network call. Use this when the search engine user lacks cluster monitoring permissions.

---

## Client creation

**Entry points:**

- `modules/graphql-router/src/searchClient/createOpenSearchClient.ts`
- `modules/graphql-router/src/searchClient/createElasticSearchClient.ts`

After detection, `buildSearchClient` instantiates the appropriate client. Both are wrapped by the `SearchClient` abstract type (`modules/graphql-router/src/searchClient/types.ts`). All downstream code receives a `SearchClient` and does not know which engine is behind it.

The two clients have compatible APIs for the operations used by Arranger (search, mapping get, cat aliases, index create/exists, document index). The abstraction exists precisely because the underlying SDK method signatures are close but not identical.

---

## Startup sequence

**Entry point:** `modules/graphql-router/src/graphqlRoutes.ts::arrangerRoutes`

**Note on startup script vs. application permissions:** Before the Node.js process starts, the image's entrypoint (`scripts/ping-elasticsearch.sh`) waits for `GET /_cluster/health` to answer with a 2xx status, using the application user's credentials. Without `cluster:monitor/health`, it gives up after five attempts and the server never starts. The image therefore needs `cluster:monitor/health` on that user, although no application code path calls `/_cluster/health`; running the server without the entrypoint does not need it. See the roadmap entry "Decouple startup health check from application credential" for the planned fix.

The following happens once per catalogue, in this order, when an `arrangerRoutes` instance starts:

### 1. Alias resolution

**File:** `modules/graphql-router/src/searchClient/fetchMapping.ts::getESAliases`

```
GET /_cat/aliases?format=json
```

> **Required permission:** `indices:admin/aliases/get` as an **index-level** permission on `*`.

Although `cluster_composite_ops_ro` also contains `indices:admin/aliases/get*`, that is a cluster-type action group grant and does not cover direct alias API calls. OpenSearch's static plugin config (`static_action_groups.yml`) classifies `indices:admin/aliases/get` as an index-level permission: the `manage_aliases` built-in action group has `type: "index"` and includes `indices:admin/aliases*`. A direct `GET /_cat/aliases` request resolves to all indices and is evaluated by the index-level privilege evaluator. Granting `indices:admin/aliases/get` only on a specific index pattern (e.g. `analyses-*`) still results in 403 because the request scope is all indices. The permission must be on `*`. See [OpenSearch CAT aliases API](https://docs.opensearch.org/latest/api-reference/cat/cat-aliases/) and [default action groups](https://docs.opensearch.org/latest/security/access-control/default-action-groups/).

The response lists all aliases the user can see. `checkESAlias` scans the list for the configured `esIndex` value. If found, the actual backing index name (e.g. `analyses-1`) is used for all subsequent calls; otherwise `esIndex` is used as-is.

> **Known issue:** `cat.aliases` retrieves all cluster aliases and filters client-side. A targeted `indices.getAlias({ index: esIndex })` call would achieve the same result with `indices:admin/aliases/get` scoped to the data index pattern only, removing the `*` wildcard requirement. See tech-debt.

### 2. Mapping fetch

**File:** `modules/graphql-router/src/searchClient/fetchMapping.ts::fetchMapping`

```
GET /<resolvedIndex>/_mapping
```

> **Required permission:** `indices:admin/mappings/get` on the data index (explicit - not in the `read` action group).

Note: `read` includes `indices:admin/mappings/fields/get*` (field-specific mapping API), not `indices:admin/mappings/get` (full mapping API). Arranger needs the full mapping to build its GraphQL schema. See [OpenSearch get mapping API](https://docs.opensearch.org/latest/api-reference/index-apis/get-mapping/).

### 3. Schema creation

**File:** `modules/graphql-router/src/graphqlRoutes.ts::createSchemasFromConfigs`

Converts the mapping into a GraphQL schema. No network calls.

### 4. Sets initialization (when Sets are enabled)

**File:** `modules/graphql-router/src/config/utils/index.ts::initializeSets`

```
HEAD /<setsIndex>
PUT  /<setsIndex>           (with mappings body, only when the index does not exist)
GET  /<setsIndex>/_mapping  (only when the index already exists)
```

> **Required permissions (sets index level):**
>
> - `indices:admin/get`: the existence check. `HEAD /<index>` authorizes as `indices:admin/get`, and a role holding only `indices:admin/exists` is refused.
> - `indices:admin/create`: creating the index on first run. The mappings travel in the create request, so creation needs no `indices:admin/mapping/put`. The `create_index` built-in action group covers it.
> - `indices:admin/mappings/get`: checking that an existing index stores each saved set's filter as data. Without it, startup continues and logs `sets.index_mapping_unchecked`.

`initializeSets` checks whether the sets index exists and creates it if not. When several catalogues share one sets index and start together, the instances that lose the race to create it treat `resource_already_exists_exception` as success. See [OpenSearch create index API](https://docs.opensearch.org/latest/api-reference/index-apis/create-index/).

---

## Per-request query execution

**Entry point:** `modules/graphql-router/src/schema/Root.ts` GraphQL resolvers

On each GraphQL query:

1. The resolver receives a SQON filter and calls `buildQuery` to translate it into an ES query body.

2. A value starting with `set_id:` compiles to a `terms` lookup against the catalogue's own sets index. The search engine fetches the set's `ids` while it runs the query, so no separate request is made.

    > **Required permission:** `indices:data/read/get` on the sets index, since the search engine fetches the set's document by id during the query. Covered by the `read` built-in action group (`indices:data/read*`).

3. The query runs:

    ```
    POST /<dataIndex>/_search
    ```

    > **Required permission:** `indices:data/read/search` on the data index. Covered by the `read` built-in action group (`indices:data/read*`).

References: [OpenSearch search API](https://docs.opensearch.org/latest/api-reference/search/) | [Elasticsearch search API](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/search-search.html)

---

## Downloads

**File:** `modules/graphql-router/src/utils/getAllData.js`

Downloads use `search_after` pagination, not the scroll API. This is intentional: `search_after` is stateless and does not require scroll context cleanup or `indices:data/read/scroll` permissions beyond what `read` already covers.

Sequence:

1. Runs a count query via GraphQL to determine `total`.
2. Iterates in batches of `chunkSize`, each as:

    ```
    POST /<dataIndex>/_search   (with sort + search_after)
    ```

    > **Required permission:** `indices:data/read/search` - same as regular queries.

3. Streams results through a Node.js `PassThrough` stream to the HTTP response.

References: [OpenSearch search API](https://docs.opensearch.org/latest/api-reference/search/) | [OpenSearch `search_after` pagination](https://docs.opensearch.org/latest/search-plugins/searching-data/paginate/#the-search_after-parameter) | [Elasticsearch `search_after`](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/paginate-search-results.html#search-after)

---

## Sets: saving a set

**File:** `modules/graphql-router/src/mapping/resolveSets.js::saveSet`

The `saveSet` GraphQL mutation:

1. Runs a search on the **data** index to collect all document IDs matching the supplied SQON, using `search_after` pagination:

    ```
    POST /<dataIndex>/_search   (with sort + search_after)
    ```

    > **Required permission:** `indices:data/read/search` on the data index.

2. Writes the set document (ID list, SQON, metadata) to the **sets** index:

    ```
    PUT /<setsIndex>/_doc/<uuid>
    ```

    > **Required permissions:** `indices:data/write/index` and `indices:data/write/bulk[s]` on the sets index. The search engine carries out a single-document write as a one-item bulk request at the shard, so a role holding only `indices:data/write/index` is refused. No cluster-level `indices:data/write/bulk` is needed. The `write` built-in action group covers both.

References: [OpenSearch search API](https://docs.opensearch.org/latest/api-reference/search/) | [OpenSearch index document API](https://docs.opensearch.org/latest/api-reference/document-apis/index-document/) | [Elasticsearch index API](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/docs-index_.html)

---

## Sets: listing saved sets

**File:** `modules/graphql-router/src/schema/index.ts::createSetsType`

The `sets` connection reads the sets index:

```
POST /<setsIndex>/_search
```

> **Required permission:** `indices:data/read/search` on the sets index. Covered by the `read` built-in action group (`indices:data/read*`).

---

## Minimum role requirements

An account's **minimum**, here, is what it needs before any catalogue's rows from the permission reference below are added: the grants that do not depend on which catalogues it reads. It is not the account's whole role unless the account reads no catalogue.

Each catalogue's rows, its saved-sets index included, go to the one account that reads it:

| Catalogue                                                                                          | Read with, and given its rows                                                                 |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Without an `auth.json`                                                                             | `ES_USER`                                                                                     |
| With an `auth.json`, and `SEARCH_ENGINE_PROTECTED_USER` and `SEARCH_ENGINE_PROTECTED_PASSWORD` set | the protected account                                                                         |
| With an `auth.json`, and the protected account unset                                               | `ES_USER`; a catalogue whose index declares `"usher": "protected"` is then refused at startup |

The minimum of each account:

| Account                                         | Minimum                                        | Needed for                                                                                                                                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ES_USER`, always                               | `cluster:monitor/health`                       | the image's entrypoint, which waits for a 2xx from `GET /_cluster/health` and aborts without one                                                                                                                                        |
| `ES_USER`, always                               | `cluster:monitor/main`, or set `SEARCH_ENGINE` | engine detection; the startup protection check builds its `ES_USER` client this way, and without one refuses every catalogue whose index declares `"usher": "protected"`. The entrypoint's own `GET /` only names the engine in its log |
| `ES_USER`, while it reads any catalogue         | `indices:admin/aliases/get` on `*`             | alias resolution                                                                                                                                                                                                                        |
| Protected account, when set                     | `cluster:monitor/main`, or set `SEARCH_ENGINE` | engine detection for the clients reading enforced catalogues                                                                                                                                                                            |
| Protected account, while it reads any catalogue | `indices:admin/aliases/get` on `*`             | alias resolution                                                                                                                                                                                                                        |

So where every catalogue has an `auth.json` and the protected account is set, `ES_USER`'s whole role is its two cluster actions. It must then reach none of an enforced catalogue's names: the startup check searches the configured index or alias, every index it covers and every saved-sets candidate with `ES_USER`, and passes only on a `401` or `403`, so a `404` for a name with no index behind it fails it too. The saved-sets candidates are `sets.index` where a `base.json` sets it, and otherwise `sets.legacySharedIndex` where set, plus `arranger-sets-<catalogue>`. A name the role does not reach answers `403` whether or not an index exists under it.

OpenSearch's `do_not_fail_on_forbidden` stays off: with it on, a forbidden search answers `200` with no hits, and the startup check refuses every catalogue whose index declares `"usher": "protected"`.

## Permission reference

All transport actions Arranger can initiate, grouped by phase. Each catalogue's rows add to the minimum above, on the account that reads that catalogue:

| Phase                                         | API call                                                           | Transport action                                         | Minimum grant                                                                                                                                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entrypoint script†                            | `GET /_cluster/health`                                             | `cluster:monitor/health`                                 | cluster-level explicit; the image does not start without it (startup script, not application code)                                                                                                                                            |
| Startup: detection                            | `GET /`                                                            | `cluster:monitor/main`                                   | cluster-level explicit, or set `SEARCH_ENGINE`                                                                                                                                                                                                |
| Startup: detection fallback                   | `GET /_nodes/_local`                                               | `cluster:monitor/nodes/info`                             | cluster-level explicit (not needed if `GET /` works)                                                                                                                                                                                          |
| Startup: alias resolution                     | `GET /_cat/aliases`                                                | `indices:admin/aliases/get`                              | index-level on `*` (explicit; `cluster_composite_ops_ro` does not cover direct alias API calls)                                                                                                                                               |
| Startup: mapping fetch                        | `GET /<index>/_mapping`                                            | `indices:admin/mappings/get`                             | explicit on data index                                                                                                                                                                                                                        |
| Startup: `usher` value                        | `GET /<index or alias>/_mapping`                                   | `indices:admin/mappings/get`                             | explicit on every index the configured index or alias covers (without it, the catalogue fails to load)                                                                                                                                        |
| Startup: sets check                           | `HEAD /<setsIndex>`                                                | `indices:admin/get`                                      | explicit on sets index (`indices:admin/exists` alone is refused)                                                                                                                                                                              |
| Startup: sets creation                        | `PUT /<setsIndex>`                                                 | `indices:admin/create`                                   | `create_index` on sets index (only when the index does not exist)                                                                                                                                                                             |
| Startup: sets mapping check                   | `GET /<setsIndex>/_mapping`                                        | `indices:admin/mappings/get`                             | explicit on sets index (only when the index exists; without it, startup logs `sets.index_mapping_unchecked`)                                                                                                                                  |
| Startup: sets mapping update                  | `PUT /<setsIndex>/_mapping` on Elasticsearch, `POST` on OpenSearch | `indices:admin/mapping/put`                              | explicit, or `create_index`, on sets index (only when an existing index lacks `attribution` or `catalogue` as a keyword, or lacks `provenance` or `provenanceSemantics` where the router is given that option; without it, startup logs `sets.index_mapping_outdated`) |
| Startup: condition check, enforced catalogues | `POST /<index>/_validate/query`, on every shard                    | `indices:admin/validate/query`                           | explicit on data index, for each catalogue with an `auth.json` while Usher's settings are present (without it, startup is refused)                                                                                                            |
| Per query: search                             | `POST /<index>/_search`                                            | `indices:data/read/search`                               | `read` on data index                                                                                                                                                                                                                          |
| Per query: set lookup                         | `GET /<setsIndex>/_doc/<id>`, by the engine                        | `indices:data/read/get`                                  | `read` on sets index                                                                                                                                                                                                                          |
| Downloads                                     | `POST /<index>/_search`                                            | `indices:data/read/search`                               | `read` on data index                                                                                                                                                                                                                          |
| Sets: listing                                 | `POST /<setsIndex>/_search`                                        | `indices:data/read/search`                               | `read` on sets index                                                                                                                                                                                                                          |
| saveSet: collect IDs                          | `POST /<dataIndex>/_search`                                        | `indices:data/read/search`                               | `read` on data index                                                                                                                                                                                                                          |
| saveSet: write set                            | `PUT /<setsIndex>/_doc/<id>`                                       | `indices:data/write/index`, `indices:data/write/bulk[s]` | `write` on sets index (no cluster-level `indices:data/write/bulk`)                                                                                                                                                                            |

† `cluster:monitor/health` is called by `scripts/ping-elasticsearch.sh` before the Node.js process starts, which waits for a 2xx answer and aborts after five attempts, so the image does not start without it. The application itself never calls `/_cluster/health`, so running the server without the image's entrypoint does not need it. See roadmap: "Decouple startup health check from application credential".

**Notes:**

- `read` = `indices:data/read*` + `indices:admin/mappings/fields/get*` + `indices:admin/resolve/index`. Source: [OpenSearch default action groups](https://docs.opensearch.org/latest/security/access-control/default-action-groups/).
- `cluster_composite_ops_ro` = `mget` + `msearch` + `mtv` + `aliases/exists*` + `aliases/get*` + `scroll` + `resolve/index`. Source: same link. Although the group contains `indices:admin/aliases/get*`, granting it does not cover `GET /_cat/aliases`: that API is evaluated by the index-level privilege evaluator. The cluster-type grant applies only during cluster-coordination operations such as internal alias routing in mget/msearch.
- `create_index` = `indices:admin/create` + `indices:admin/mapping/put`.
- The sets-index actions in this table were confirmed against OpenSearch 2.17.1 with its security plugin, replaying each call under a role granting exact actions.
- Permission names are identical for OpenSearch and Elasticsearch; both security plugins share the same transport action naming (OpenSearch forked the security plugin from the Elasticsearch codebase).

---

## External references

**OpenSearch:**

- [Default action groups](https://docs.opensearch.org/latest/security/access-control/default-action-groups/) - authoritative definitions; used to fact-check this document
- [Permissions reference](https://docs.opensearch.org/latest/security/access-control/permissions/)
- [Info API (`GET /`)](https://docs.opensearch.org/latest/api-reference/info/)
- [Nodes info API](https://docs.opensearch.org/latest/api-reference/nodes-apis/nodes-info/)
- [CAT aliases API](https://docs.opensearch.org/latest/api-reference/cat/cat-aliases/)
- [Get mapping API](https://docs.opensearch.org/latest/api-reference/index-apis/get-mapping/)
- [Create index API](https://docs.opensearch.org/latest/api-reference/index-apis/create-index/)

**Elasticsearch 7.17:**

- [Security privileges reference](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/security-privileges.html)
- [Nodes info API](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/cluster-nodes-info.html)
- [Get mapping API](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/indices-get-mapping.html)
- [CAT aliases API](https://www.elastic.co/guide/en/elasticsearch/reference/7.17/cat-aliases.html)
