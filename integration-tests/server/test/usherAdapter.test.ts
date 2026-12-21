import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, suite, test, type TestContext } from 'node:test';
import path from 'path';

import {
	ANSWERS,
	createUsherMiddleware,
	type KeyRegistration,
	type RecordKeyRegistration,
	RETRY_AFTER_SECONDS,
	SUSPENDED_HEADER,
} from '@overture-stack/usher-bridge--express';
import type { SqonNode } from '@overture-stack/sqon';
import { type CategoryName, canonicalRecordNarrowing, type Enforcement } from '@overture-stack/usher-types';
import axios from 'axios';
import dotenv from 'dotenv';
import express, { type RequestHandler } from 'express';

import {
	ACCESS_CONTROL_FAILURE_MESSAGE,
	ACCESS_ENFORCEMENT_DENIED_CODE,
	ACCESS_ENFORCEMENT_UNAVAILABLE_MESSAGE,
} from '../../../modules/graphql-router/src/index.js';
import { buildCatalogueRouter } from '../../../apps/search-server/src/arrangerRoutes.js';
import { checkIndexProtection } from '../../../apps/search-server/src/protectedIndices.js';
import { withNoAccess, withUsherFilters } from '../../../apps/search-server/src/usher.js';
import { type CatalogueIndex, createUsherAccessControl } from '../../../modules/usher-adapter/src/index.js';
import {
	createFakeBridge,
	type FakeBridge,
	type FakeBridgeMode,
	type FakeBridgeTable,
} from '../../../modules/usher-adapter/src/testing/createFakeBridge.js';
import {
	ABSENT_CATEGORIES_OWNER,
	ABSENT_CATEGORIES_REGISTRATION,
	ARTIFACT_CREATE,
	type CatalogueRecord,
	CATEGORY_CONDITIONS,
	CATEGORY_FIELD,
	CONFIGURED_RESOURCES,
	CONTROLLED_ONLY_ANONYMOUS,
	CONTROLLED_ONLY_REGISTRATION,
	createRecordingLogger,
	DENIAL_KINDS,
	denialAnswerFor,
	type DenialKind,
	EVENTS,
	EVERY_RECORD,
	INDEX_MAPPING,
	type LoggedLine,
	RECORDS,
	RECORDS_REGISTRATION,
	RESOURCE_FIELD,
	type ResultRow,
	ROWS,
	UNAVAILABLE_GRAPHQL_CODE,
} from '../../../modules/usher-adapter/src/testing/index.js';
import {
	asUisSend,
	clause,
	clientQueriesOver,
	dropIndices,
	type Facets,
	type QueryFields,
	type RecordAnswers,
	readersFor,
	searchClientFromEnv,
	type SearchClient,
	seedIndex,
	serve,
	type Served,
	type Sqon,
	startRouter,
	type Target,
} from '../harness/parity.js';

/**
 * The Usher adapter through the GraphQL router, on every endpoint: a host built as the image builds
 * one, each catalogue's router given its own callback and its index mapping verified before it serves,
 * behind the image's request identifier and the Bridge's real Express layer over the fake Bridge.
 * Each principal is a row of the fixture table, and each is checked against what no access control
 * shows for exactly its visible records.
 */

dotenv.config({ path: path.resolve('../../.env.test') });

const esClient = await searchClientFromEnv();

const DOCUMENT_TYPE = 'record';
const ID_FIELD = 'name';

const QUERY_FIELDS: QueryFields = {
	keyword: { fieldName: 'sample_type', values: ['blood', 'saliva', 'tissue'] },
	nested: { fieldName: 'files.file_type', path: 'files', values: ['bam', 'cram', 'vcf'] },
	other: { fieldName: CATEGORY_FIELD, values: ['community-governed', 'controlled'] },
};

const CLIENT_QUERIES = clientQueriesOver(QUERY_FIELDS);

const { everythingFor, exportOf, facetsFor, facetsOf, hitsOf, recordsFor, saveSet } = readersFor({
	documentType: DOCUMENT_TYPE,
	facets: ['study_id', CATEGORY_FIELD, 'sample_type', 'files__file_type'],
	idField: ID_FIELD,
});

const seed = (
	esIndex: string,
	records: readonly object[],
	properties: Readonly<Record<string, unknown>> = INDEX_MAPPING,
): Promise<void> =>
	seedIndex({
		esClient,
		esIndex,
		idField: ID_FIELD,
		mappings: { mappings: { properties: structuredClone(properties) } },
		records: records.map((record) => structuredClone(record) as Record<string, unknown>),
	});

/** Each row a signed-in principal, its credential the row's name and its results for `records` alone. */
const PRINCIPALS: FakeBridgeTable['principals'] = Object.fromEntries(
	Object.entries(ROWS).map(([name, row]) => [name, { results: { records: row.result }, subject: `subject-${name}` }]),
);

/** A principal viewing as `heartControlledGrant` does, who may save sets from its granted category alone. */
const SAVES_FROM_GRANT = 'savesFromGrant';

const TABLE: FakeBridgeTable = {
	anonymous: { records: ROWS.anonymousBaselineOn.result },
	principals: {
		...PRINCIPALS,
		[SAVES_FROM_GRANT]: {
			artifactCreate: { records: ARTIFACT_CREATE.heartControlledGrant },
			results: { records: ROWS.heartControlledGrant.result },
			subject: `subject-${SAVES_FROM_GRANT}`,
		},
	},
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** A call the GraphQL router made on the engine: a search or a write, with its index and body. */
type EngineCall = Readonly<{ body: unknown; index: unknown; method: 'index' | 'search' }>;

/** Wraps the engine client so a suite sees every search and every write the GraphQL router sends. */
const recordingSearchClient = (client: SearchClient): { calls: readonly EngineCall[]; client: SearchClient } => {
	const calls: EngineCall[] = [];
	const record = (method: EngineCall['method'], params: { body?: unknown; index?: unknown }): void => {
		calls.push(JSON.parse(JSON.stringify({ body: params.body ?? null, index: params.index ?? null, method })));
	};

	return {
		calls,
		client: {
			...client,
			index: (params, options) => {
				record('index', params);
				return client.index(params, options);
			},
			search: (params, options) => {
				record('search', params);
				return client.search(params, options);
			},
		},
	};
};

/** Records a request identifier as the image does: generated on the server, never read from a header. */
const recordRequestId: RequestHandler = (_request, response, next) => {
	response.locals.requestId = randomUUID();
	next();
};

type Catalogue = Readonly<{
	/** Settings the catalogue adds to what every test catalogue sets, such as a nestingPrefix and its rootFields. */
	configs?: Readonly<Record<string, unknown>>;
	esIndex: string;
	registration: KeyRegistration;
	setsIndex: string;
}>;

type UsherHost = Served &
	Readonly<{
		bridge: FakeBridge;
		calls: readonly EngineCall[];
		lines: readonly LoggedLine[];

		/** Where a request for `catalogueId` goes, signed in with `credential` or anonymous without one. */
		targetFor: (catalogueId: string, credential?: string) => Target;
	}>;

/**
 * Starts a host over `catalogues`: one GraphQL router per catalogue, mounted at its id, each given its
 * own callback and handing its index mapping and probe to the adapter, which verifies every catalogue
 * that loaded before the host listens. The Bridge's real layer is mounted ahead of the routers, or behind
 * them for the misconfigured host. A suite reading what startup logged passes its own recording logger.
 */
const startUsherHost = async ({
	catalogues,
	downloads,
	recording = createRecordingLogger(),
	routersAheadOfBridge = false,
	table,
}: {
	catalogues: Readonly<Record<string, Catalogue>>;
	downloads?: Readonly<{ allowCustomMaxRows?: boolean; maxRows: number }>;
	recording?: ReturnType<typeof createRecordingLogger>;
	routersAheadOfBridge?: boolean;
	table: FakeBridgeTable;
}): Promise<UsherHost> => {
	const bridge = createFakeBridge(table);
	const { lines, logger } = recording;
	const { calls, client } = recordingSearchClient(esClient);
	const accessControl = createUsherAccessControl({
		bridge: bridge.core,
		catalogues: Object.fromEntries(Object.entries(catalogues).map(([id, { registration }]) => [id, registration])),
		logger,
	});
	const indices: Record<string, CatalogueIndex> = {};
	// Each router gets what the image gives it, through the image's own wiring, so the two cannot drift.
	const usherCatalogs = withUsherFilters(
		Object.fromEntries(
			Object.entries(catalogues).map(([id, { configs, esIndex, setsIndex }]) => [
				id,
				{
					documentType: DOCUMENT_TYPE,
					enableSets: true,
					esIndex,
					sets: { index: setsIndex },
					...(downloads && { downloads }),
					...configs,
				},
			]),
		),
		accessControl,
	);

	const outcomes = await Promise.allSettled(
		Object.entries(catalogues).map(async ([id, { esIndex, setsIndex }]) => ({
			id,
			router: await buildCatalogueRouter({
				catalogueConfigs: usherCatalogs[id],
				catalogueId: id,
				enableDebug: false,
				esClient: client,
				onIndexMapping: (catalogueId, mapping, probe) => {
					indices[catalogueId] = { mapping, probe };
				},
			}),
		})),
	);
	await accessControl.verify(indices);

	const mounted = outcomes.flatMap((outcome) =>
		outcome.status === 'fulfilled' ? [express.Router().use(`/${outcome.value.id}`, outcome.value.router)] : [],
	);
	const bridgeLayer = createUsherMiddleware(bridge.core);
	const served = await serve(
		express().use([
			recordRequestId,
			...(routersAheadOfBridge ? [...mounted, bridgeLayer] : [bridgeLayer, ...mounted]),
		]),
	);

	return {
		...served,
		bridge,
		calls,
		lines,
		targetFor: (catalogueId, credential) => ({
			base: `${served.base}/${catalogueId}`,
			headers: credential === undefined ? {} : { authorization: `Bearer ${credential}` },
		}),
	};
};

/** A client filter naming exactly `names`, as the UIs send one. */
const naming = (names: readonly string[]): Sqon | null => asUisSend(clause('in', ID_FIELD, [...names]));

const sorted = (values: readonly string[]): string[] => [...values].sort();

/** The event a console call logged: the `event` of the router's JSON line, else its first argument. */
const eventOf = ({ arguments: [first] }: { arguments: unknown[] }): unknown =>
	typeof first === 'string' && first.startsWith('{') ? (JSON.parse(first) as { event?: unknown }).event : first;

/** Asserts that the hits, saved set and export in `answer` hold exactly the records named in `visible`. */
const assertRecordsAre = (answer: RecordAnswers, visible: readonly string[]): void => {
	assert.deepEqual(sorted(answer.hits.ids), sorted(visible));
	assert.equal(answer.hits.total, visible.length);
	assert.deepEqual(sorted(answer.savedSet.ids), sorted(visible));
	assert.equal(answer.savedSet.size, visible.length);
	assert.deepEqual(sorted(answer.exported.rows), sorted(visible));
};

const allBucketsEmpty = (facets: Facets): boolean =>
	Object.values(facets).every((buckets) => buckets.every(({ doc_count }) => doc_count === 0));

/** Whatever `act` makes the host do, and the calls and log lines it made while doing it. */
const during = async <Answer>(
	host: UsherHost,
	act: () => Promise<Answer>,
): Promise<{ answer: Answer; calls: EngineCall[]; lines: LoggedLine[] }> => {
	const [callsBefore, linesBefore] = [host.calls.length, host.lines.length];
	const answer = await act();

	return { answer, calls: host.calls.slice(callsBefore), lines: host.lines.slice(linesBefore) };
};

const HITS_QUERY = `query { ${DOCUMENT_TYPE} { hits(first: 100) { total edges { node { ${ID_FIELD} } } } } }`;
const SAVE_SET_MUTATION = `mutation ($sqon: JSON!) { saveSet(type: ${DOCUMENT_TYPE}, sqon: $sqon, path: "${ID_FIELD}") { setId size } }`;

/** Posts a GraphQL query and returns the whole response, whatever its status or errors. */
const postGraphql = (target: Target, query: string, variables: Record<string, unknown> = {}) =>
	axios.post(`${target.base}/graphql`, { query, variables }, { headers: target.headers, validateStatus: () => true });

/**
 * Posts an export of the identifying column, asking for `maxRows` when given, filtered by `sqon` when given, and
 * returns the whole response.
 */
const postExport = (target: Target, maxRows?: number, sqon: Sqon | null = null) =>
	axios.post(
		`${target.base}/download`,
		new URLSearchParams({
			downloadKey: 'usher',
			httpHeaders: '{}',
			params: JSON.stringify({
				fileName: '',
				files: [
					{
						columns: [
							{
								accessor: ID_FIELD,
								canChangeShow: true,
								displayName: ID_FIELD,
								fieldName: ID_FIELD,
								isArray: false,
								jsonPath: null,
								query: null,
								show: true,
								sortable: true,
								type: 'keyword',
							},
						],
						fileName: 'usher.tsv',
						fileType: 'tsv',
						...(maxRows !== undefined && { maxRows }),
						sqon,
					},
				],
			}),
		}),
		{ headers: target.headers, responseType: 'text', validateStatus: () => true },
	);

const FACETS_QUERY = `query { ${DOCUMENT_TYPE} { aggregations { study_id { buckets { key doc_count } } } } }`;

/** Each GraphQL error's code and message, in order. */
const errorsOf = (response: { data?: { errors?: { extensions?: { code?: unknown }; message?: unknown }[] } }) =>
	(response.data?.errors ?? []).map(({ extensions, message }) => [extensions?.code, message]);

/**
 * The facet is on the resource field, and each bucket's `top_hits` asks for as many record names as the index holds.
 * The GraphQL router returns only the first.
 */
const TOP_HITS_QUERY = `query ($filters: JSON) { ${DOCUMENT_TYPE} { aggregations(filters: $filters, aggregations_filter_themselves: false) { ${RESOURCE_FIELD} { buckets { key top_hits(_source: ["${ID_FIELD}"], size: ${EVERY_RECORD.length}) } } } } }`;

/** Each resource bucket's key and the record name its `top_hits` returns, under `filters`. */
const topHitsOf = async (target: Target, filters: Sqon | null): Promise<{ key: string; name: string }[]> => {
	const response = await postGraphql(target, TOP_HITS_QUERY, { filters });
	assert.deepEqual(errorsOf(response), []);
	const buckets: { key: string; top_hits: Record<string, unknown> }[] =
		response.data?.data?.[DOCUMENT_TYPE]?.aggregations?.[RESOURCE_FIELD]?.buckets ?? [];

	return buckets.map(({ key, top_hits }) => ({ key, name: String(top_hits[ID_FIELD]) }));
};

/** The resource each record belongs to. */
const RESOURCE_OF: Readonly<Record<string, string>> = Object.fromEntries(
	RECORDS.map((record) => [String(record[ID_FIELD]), String(record[RESOURCE_FIELD])]),
);

/** The resources holding at least one of `names`, sorted. */
const resourcesOf = (names: readonly string[]): string[] =>
	sorted([...new Set(names.map((name) => RESOURCE_OF[name]))]);

/**
 * How each endpoint answers a request: the GraphQL errors of hits, facets and saving a set, and the export's
 * status and text.
 */
const refusalsFor = async (target: Target) => {
	const [hits, facets, savedSet, exported] = await Promise.all([
		postGraphql(target, HITS_QUERY),
		postGraphql(target, FACETS_QUERY),
		postGraphql(target, SAVE_SET_MUTATION, { sqon: naming(EVERY_RECORD) }),
		postExport(target),
	]);

	return {
		exported: { status: exported.status, text: exported.data },
		facets: errorsOf(facets),
		hits: errorsOf(hits),
		savedSet: errorsOf(savedSet),
	};
};

/** What `refusalsFor` reads when every endpoint answers the denial of `catalogue` as `kind`. */
const expectedRefusals = (kind: DenialKind, catalogue: string) => {
	const { code, status, text } = denialAnswerFor(kind, catalogue);

	return {
		exported: { status, text },
		facets: [[code, text]],
		hits: [[code, text]],
		savedSet: [[code, text]],
	};
};

const closeAll = async (...served: (Served | undefined)[]): Promise<void> => {
	await Promise.all(served.flatMap((each) => (each ? [each.close()] : [])));
};

suite('the Usher adapter through the GraphQL router', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter';
	const setsIndex = 'testing-usher-adapter-sets';
	const unrestrictedSetsIndex = 'testing-usher-adapter-unrestricted-sets';
	let host: UsherHost;
	let unrestricted: Served;

	before(async () => {
		await seed(esIndex, RECORDS);
		host = await startUsherHost({
			catalogues: { records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex } },
			table: TABLE,
		});
		unrestricted = await startRouter({
			documentType: DOCUMENT_TYPE,
			esClient,
			esIndex,
			setsIndex: unrestrictedSetsIndex,
		});
	});

	after(async () => {
		await closeAll(host, unrestricted);
		await dropIndices(esClient, esIndex, setsIndex, unrestrictedSetsIndex);
		assert.deepEqual(host?.bridge.unexpected ?? [], [], 'a principal outside the fake bridge table was asked for');
	});

	suite("the request's access reaches the callback", () => {
		const CREDENTIAL = 'heartControlledGrant';

		const READ_PATHS: [string, (target: Target) => Promise<unknown>][] = [
			['hits', (target) => hitsOf(target, null)],
			['aggregations', (target) => facetsOf(target, null, false)],
			['sets', (target) => saveSet(target, null)],
			['export', (target) => exportOf(target, null)],
		];

		for (const [readPath, read] of READ_PATHS) {
			test(`on the ${readPath} path, naming the subject, that path and a request identifier the server generated`, async () => {
				// Given a signed-in principal
				// When it reads on this path
				const { lines } = await during(host, () => read(host.targetFor('records', CREDENTIAL)));

				// Then every application logged names its subject, this read path and one server-generated request identifier
				assert.ok(lines.length > 0, 'the callback logged nothing, so the access never reached it');
				assert.deepEqual(
					[
						...new Set(
							lines.map(({ fields, message }) =>
								JSON.stringify([message, fields['actorId'], fields['readPath']]),
							),
						),
					],
					[JSON.stringify([EVENTS.permitted, `subject-${CREDENTIAL}`, readPath])],
				);
				const requestIds = new Set(lines.map(({ fields }) => fields['requestId']));
				assert.equal(requestIds.size, 1);
				assert.match(String([...requestIds][0]), UUID);
			});
		}

		test('under one request identifier when one GraphQL request reads hits and aggregations', async () => {
			// Given a signed-in principal
			// When one request asks for hits and aggregations together
			const { answer, lines } = await during(host, () =>
				postGraphql(
					host.targetFor('records', CREDENTIAL),
					`query { ${DOCUMENT_TYPE} { hits { total } aggregations { study_id { buckets { key doc_count } } } } }`,
				),
			);

			// Then both read paths logged, and every event carries the same request identifier
			assert.equal(answer.data.errors, undefined, JSON.stringify(answer.data.errors));
			assert.deepEqual(sorted([...new Set(lines.map(({ fields }) => String(fields['readPath'])))]), [
				'aggregations',
				'hits',
			]);
			assert.equal(new Set(lines.map(({ fields }) => fields['requestId'])).size, 1);
		});

		test('under a different request identifier for each request', async () => {
			const first = await during(host, () => hitsOf(host.targetFor('records', CREDENTIAL), null));
			const second = await during(host, () => hitsOf(host.targetFor('records', CREDENTIAL), null));

			assert.notEqual(first.lines[0]?.fields['requestId'], second.lines[0]?.fields['requestId']);
		});
	});

	suite('each row sees exactly its visible records, on every endpoint', () => {
		const ROWS_SEEN: [string, ResultRow, string | undefined][] = [
			...Object.entries(ROWS).map(([name, row]): [string, ResultRow, string | undefined] => [name, row, name]),
			['an anonymous request, which the bridge answers with the open tier', ROWS.anonymousBaselineOn, undefined],
		];

		for (const [name, row, credential] of ROWS_SEEN) {
			if (row.visible.length > 0) {
				test(`${name}: ${row.description} sees ${row.visible.join(', ')}, as no access control shows them`, async () => {
					// Given the row's principal, and no access control asked for exactly its visible records
					// When every endpoint answers both
					const [seen, shown] = await Promise.all([
						everythingFor(host.targetFor('records', credential), null),
						everythingFor(unrestricted, naming(row.visible)),
					]);

					// Then the principal sees those records alone on every endpoint, its pages hold no record
					// twice and none outside them, and its facets count what no access control counts for them.
					// Order is the parity suite's to hold, so a ranking change fails there rather than on every row
					assertRecordsAre(seen, row.visible);
					const paged = seen.pages.flatMap(({ ids }) => ids);
					assert.equal(paged.length, Math.min(4, row.visible.length));
					assert.equal(new Set(paged).size, paged.length);
					assert.ok(
						paged.every((id) => row.visible.includes(id)),
						`a page held a record outside ${row.visible.join(', ')}: ${paged.join(', ')}`,
					);
					assert.deepEqual(
						seen.pages.map(({ total }) => total),
						[row.visible.length, row.visible.length],
					);
					assert.deepEqual(
						{
							facetsFiltered: seen.facetsFiltered,
							facetsUnfiltered: seen.facetsUnfiltered,
							header: seen.exported.header,
						},
						{
							facetsFiltered: shown.facetsFiltered,
							facetsUnfiltered: shown.facetsUnfiltered,
							header: shown.exported.header,
						},
					);
				});
			} else if (row.result.kind === 'deny') {
				const kind = DENIAL_KINDS[row.result.reason];

				test(`${name}: ${row.description} is refused on every endpoint as ${kind}, sending the engine nothing, while the same request with no access control sees every record`, async () => {
					// Given the row's principal, and the same request answered with no access control as a positive control
					// When every endpoint answers both
					const { answer: refusals, calls } = await during(host, () =>
						refusalsFor(host.targetFor('records', credential)),
					);
					const shown = await recordsFor(unrestricted, null);

					// Then each endpoint answers the denial of the catalogue for the kind, no search reached the
					// engine, and the positive control sees every record
					assert.deepEqual(refusals, expectedRefusals(kind, 'records'));
					assert.deepEqual(calls, []);
					assert.deepEqual(sorted(shown.hits.ids), sorted(EVERY_RECORD));
				});
			} else {
				test(`${name}: ${row.description} sees nothing on any endpoint, while the same request with no access control sees every record`, async () => {
					// Given the row's principal, and the same request answered with no access control as a positive control
					const [seen, shown] = await Promise.all([
						everythingFor(host.targetFor('records', credential), null),
						recordsFor(unrestricted, null),
					]);

					// Then the principal sees nothing anywhere, and the positive control sees every record
					assert.deepEqual(
						{
							exported: seen.exported.rows,
							hits: seen.hits,
							pages: seen.pages,
							savedSet: seen.savedSet,
						},
						{
							exported: [],
							hits: { ids: [], total: 0 },
							pages: [
								{ ids: [], total: 0 },
								{ ids: [], total: 0 },
							],
							savedSet: { ids: [], size: 0 },
						},
					);
					assert.ok(allBucketsEmpty(seen.facetsFiltered), JSON.stringify(seen.facetsFiltered));
					assert.ok(allBucketsEmpty(seen.facetsUnfiltered), JSON.stringify(seen.facetsUnfiltered));
					assert.deepEqual(sorted(shown.hits.ids), sorted(EVERY_RECORD));
				});
			}
		}

		test('composes a narrow filter, which arrives deeply frozen, on every read path without writing to it', async () => {
			// Given the principal holding every grant, whose filter the callback hands back frozen
			const before = JSON.stringify(ROWS.everyGrant.result);

			// When every endpoint answers it, Then each answers rather than failing on a write, and the filter is unchanged
			const seen = await everythingFor(host.targetFor('records', 'everyGrant'), null);
			assert.deepEqual(sorted(seen.hits.ids), sorted(ROWS.everyGrant.visible));
			assert.equal(JSON.stringify(ROWS.everyGrant.result), before);
		});
	});

	suite('an under-privileged principal against a fully-privileged one', () => {
		for (const [under, full] of [
			['anonymousBaselineOn', 'heartControlledGrant'],
			['heartControlledGrant', 'everyGrant'],
			['heartByGrantUnheld', 'anonymousBaselineOn'],
			['reefControlledAlone', 'everyGrant'],
		] as const) {
			test(`${under} sees exactly ${full}'s records less the ones withheld from it, on every endpoint`, async () => {
				// Given two principals, the second holding everything the first does and more
				const withheld = ROWS[full].visible.filter((name) => !ROWS[under].visible.includes(name));

				// When each reads every endpoint
				const [lesser, greater] = await Promise.all([
					recordsFor(host.targetFor('records', under), null),
					recordsFor(host.targetFor('records', full), null),
				]);

				// Then the difference on each is exactly the withheld records
				const difference = (fewer: readonly string[], more: readonly string[]): string[] =>
					sorted(more.filter((name) => !fewer.includes(name)));
				assert.ok(withheld.length > 0, 'the pair withholds nothing, so it compares nothing');
				assert.deepEqual(difference(lesser.hits.ids, greater.hits.ids), sorted(withheld));
				assert.deepEqual(difference(lesser.savedSet.ids, greater.savedSet.ids), sorted(withheld));
				assert.deepEqual(difference(lesser.exported.rows, greater.exported.rows), sorted(withheld));
				assert.equal(greater.hits.total - lesser.hits.total, withheld.length);
			});
		}
	});

	suite("a client filter under a principal's access", () => {
		for (const [name, asked] of [
			['heartControlledGrant', ['h1', 'l1', 'r1', 'r2', 'x1']],
			['reefControlledAlone', ['h1', 'r1', 'r3', 'x1']],
		] as const) {
			test(`${name} sees only the records it asked for that its access permits, on every endpoint`, async () => {
				// Given a principal, and a client filter naming records it may see beside records it may not
				const permitted = asked.filter((record) => ROWS[name].visible.includes(record));
				assert.ok(asked.length > permitted.length, 'the filter names no withheld record, so it tests nothing');

				// When every endpoint answers the filter for the principal
				const answer = await recordsFor(host.targetFor('records', name), naming(asked));

				// Then the hits, the saved set and the export each hold exactly the records both permit
				assertRecordsAre(answer, permitted);
			});
		}
	});

	suite("a facet's top_hits under a principal's access", () => {
		const topHitsIndex = 'testing-usher-adapter-top-hits';
		const topHitsSetsIndex = 'testing-usher-adapter-top-hits-sets';
		const PRINCIPALS_TESTED = ['heartControlledGrant', 'reefControlledAlone'] as const;
		/**
		 * Withheld from both principals, and indexed first in one shard so each leads its resource among equal
		 * scores, so a `top_hits` that ignored the access filter would return it, and the test would see the leak.
		 */
		const LEADING = ['h4', 'r2'];
		let topHitsHost: UsherHost;
		let topHitsUnrestricted: Served;

		/** The resources holding both records in `visible` and records outside it. */
		const mixedFor = (visible: readonly string[]): string[] =>
			resourcesOf(visible).filter((resource) =>
				EVERY_RECORD.some((name) => RESOURCE_OF[name] === resource && !visible.includes(name)),
			);

		before(async () => {
			await seedIndex({
				esClient,
				esIndex: topHitsIndex,
				idField: ID_FIELD,
				mappings: {
					mappings: { properties: structuredClone(INDEX_MAPPING) },
					settings: { number_of_shards: 1 },
				},
				records: RECORDS.filter(({ name }) => !LEADING.includes(String(name))).map(
					(record) => structuredClone(record) as Record<string, unknown>,
				),
				recordsFirst: RECORDS.filter(({ name }) => LEADING.includes(String(name))).map(
					(record) => structuredClone(record) as Record<string, unknown>,
				),
			});
			topHitsHost = await startUsherHost({
				catalogues: {
					records: { esIndex: topHitsIndex, registration: RECORDS_REGISTRATION, setsIndex: topHitsSetsIndex },
				},
				table: TABLE,
			});
			topHitsUnrestricted = await startRouter({
				documentType: DOCUMENT_TYPE,
				esClient,
				esIndex: topHitsIndex,
				setsIndex: topHitsSetsIndex,
			});
		});

		after(async () => {
			await closeAll(topHitsHost, topHitsUnrestricted);
			await dropIndices(esClient, topHitsIndex, topHitsSetsIndex);
		});

		test("returns a record from every resource with no access control, and in each resource mixing a principal's records, one withheld from that principal first", async () => {
			// Given no access control, When the resource facet returns its top_hits
			const buckets = await topHitsOf(topHitsUnrestricted, null);

			// Then every resource has a bucket, each carrying a record of its own
			assert.deepEqual(sorted(buckets.map(({ key }) => key)), resourcesOf(EVERY_RECORD));
			assert.ok(
				buckets.every(({ key, name }) => RESOURCE_OF[name] === key),
				JSON.stringify(buckets),
			);

			// And each resource mixing a principal's records leads with one withheld from it. This ordering is what lets the principal cases fail
			for (const principal of PRINCIPALS_TESTED) {
				const { visible } = ROWS[principal];
				assert.ok(
					buckets
						.filter(({ key }) => mixedFor(visible).includes(key))
						.every(({ name }) => !visible.includes(name)),
					`a resource mixing ${principal}'s records no longer leads with a withheld one, so the top_hits cases for ${principal} test nothing: ${JSON.stringify(buckets)}`,
				);
			}
		});

		for (const principal of PRINCIPALS_TESTED) {
			const { visible } = ROWS[principal];

			for (const [circumstance, filters] of [
				['with no client filter', null],
				[
					'when a client filter on the faceted field, which the facet sets aside, names every resource',
					asUisSend(clause('in', RESOURCE_FIELD, resourcesOf(EVERY_RECORD))),
				],
			] as const) {
				test(`${principal}: each bucket's top_hits is a record it may see, ${circumstance}`, async () => {
					// Given a principal sharing a resource with a record withheld from it
					assert.ok(
						mixedFor(visible).length > 0,
						'no resource mixes visible and withheld records, so top_hits has nothing to pick wrongly',
					);

					// When the resource facet returns its top_hits
					const buckets = await topHitsOf(topHitsHost.targetFor('records', principal), filters);

					// Then each bucket carries a visible record of its own, and the buckets are the resources the principal sees
					assert.ok(
						buckets.every(({ key, name }) => visible.includes(name) && RESOURCE_OF[name] === key),
						JSON.stringify(buckets),
					);
					assert.deepEqual(sorted(buckets.map(({ key }) => key)), resourcesOf(visible));
				});
			}
		}
	});

	suite('allow against no access control', () => {
		for (const [description, filters] of CLIENT_QUERIES) {
			test(`${description} gives the same hits, pages, counts, facets, saved set and export, x1 included`, async () => {
				const [shown, allowed] = await Promise.all([
					everythingFor(unrestricted, filters),
					everythingFor(host.targetFor('records', 'open'), filters),
				]);

				assert.deepEqual(allowed, shown);
			});
		}
	});

	suite('saving a set needs artifact.create on every record', () => {
		test('saves records of the granted category', async () => {
			// Given a principal who may save from HEART_STUDY's controlled records, h1 among them
			// When it saves h1
			const answer = await postGraphql(host.targetFor('records', SAVES_FROM_GRANT), SAVE_SET_MUTATION, {
				sqon: naming(['h1']),
			});

			// Then the set holds h1
			assert.deepEqual(errorsOf(answer), []);
			assert.equal(answer.data.data?.saveSet?.size, 1);
		});

		test('refuses records it views only through the baseline, and writes nothing', async () => {
			// Given the same principal, who views h2 through the baseline alone
			// When it saves h2
			const { answer, calls } = await during(host, () =>
				postGraphql(host.targetFor('records', SAVES_FROM_GRANT), SAVE_SET_MUTATION, { sqon: naming(['h2']) }),
			);

			// Then the save is refused naming artifact.create, and nothing reaches the sets index
			assert.deepEqual(errorsOf(answer), [
				[
					ACCESS_ENFORCEMENT_DENIED_CODE,
					'Some of the records selected in catalogue "records" can\'t be saved as a set: a set needs artifact.create on every record it holds.',
				],
			]);
			assert.deepEqual(
				calls.filter(({ method }) => method === 'index'),
				[],
			);
		});
	});

	suite('a saved set belongs to whoever saved it', () => {
		const SET_HITS_QUERY = `query ($sqon: JSON) { ${DOCUMENT_TYPE} { hits(first: 100, filters: $sqon) { total } } }`;
		const bySet = (setId: string) => ({
			sqon: { content: [{ content: { fieldName: ID_FIELD, value: [`set_id:${setId}`] }, op: 'in' }], op: 'and' },
		});

		test('answers as a missing id to another principal', async () => {
			// Given a set everyGrant saved of h1 and h2, which heartControlledGrant also sees
			const saved = await postGraphql(host.targetFor('records', 'everyGrant'), SAVE_SET_MUTATION, {
				sqon: naming(['h1', 'h2']),
			});
			const setId = saved.data.data?.saveSet?.setId;
			assert.equal(typeof setId, 'string', JSON.stringify(saved.data));

			// When each filters by it
			const [owner, other] = await Promise.all(
				['everyGrant', 'heartControlledGrant'].map((credential) =>
					postGraphql(host.targetFor('records', credential), SET_HITS_QUERY, bySet(setId)),
				),
			);

			// Then the owner finds both records, and the other principal none
			assert.equal(owner.data.data?.[DOCUMENT_TYPE]?.hits?.total, 2);
			assert.equal(other.data.data?.[DOCUMENT_TYPE]?.hits?.total, 0);
		});
	});

	suite('an export cut short by the row limit', () => {
		const cutSetsIndex = 'testing-usher-adapter-cut-sets';
		let cutting: UsherHost;

		before(async () => {
			cutting = await startUsherHost({
				catalogues: { records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex: cutSetsIndex } },
				downloads: { allowCustomMaxRows: true, maxRows: 2 },
				table: TABLE,
			});
		});

		after(async () => {
			await closeAll(cutting);
			await dropIndices(esClient, cutSetsIndex);
		});

		test('says so, counting only the records the principal may see', async () => {
			// Given a host whose exports stop at two rows, and a principal seeing six records
			// When the principal exports
			const response = await postExport(cutting.targetFor('records', 'everyGrant'));

			// Then two rows arrive, marked cut, and the total it reports is the principal's, never the index's
			assert.equal(response.status, 200, response.data);
			assert.equal(String(response.data).split('\n').filter(Boolean).length - 1, 2);
			assert.equal(response.headers['arranger-export-truncated'], 'true');
			assert.equal(response.headers['arranger-export-matching-total'], String(ROWS.everyGrant.visible.length));
		});

		test('holds a request asking for more rows to the configured limit', async () => {
			// Given a host whose exports stop at two rows, letting a request ask for its own limit
			// When a principal seeing six records asks for five
			const response = await postExport(cutting.targetFor('records', 'everyGrant'), 5);

			// Then two rows arrive, since the configured limit is a ceiling
			assert.equal(response.status, 200, response.data);
			assert.equal(String(response.data).split('\n').filter(Boolean).length - 1, 2);
		});

		test("names the file it is saved under by the rows it holds and the principal's matching total", async () => {
			// Given a host whose exports stop at two rows, and a principal seeing six records
			// When the principal exports, naming the file usher.tsv
			const response = await postExport(cutting.targetFor('records', 'everyGrant'));

			// Then the attachment is named for two of the records that principal sees
			assert.equal(response.status, 200, response.data);
			assert.match(
				String(response.headers['content-disposition']),
				new RegExp(`filename="usher-2-of-${ROWS.everyGrant.visible.length}\\.tsv"`, 'u'),
			);
		});
	});
});

suite('every grant against no access control', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-reachable';
	const setsIndex = 'testing-usher-adapter-reachable-sets';
	const unrestrictedSetsIndex = 'testing-usher-adapter-reachable-unrestricted-sets';
	const fullIndex = 'testing-usher-adapter-parity-full';
	const fullSetsIndex = 'testing-usher-adapter-parity-full-sets';
	const fullUnrestrictedSetsIndex = 'testing-usher-adapter-parity-full-unrestricted-sets';
	const served: Record<string, Served> = {};
	let host: UsherHost;
	let fullHost: UsherHost;

	before(async () => {
		await Promise.all([
			seed(
				esIndex,
				RECORDS.filter(({ name }) => ROWS.everyGrant.visible.includes(name)),
			),
			seed(fullIndex, RECORDS),
		]);
		[host, fullHost] = await Promise.all([
			startUsherHost({
				catalogues: { records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex } },
				table: TABLE,
			}),
			startUsherHost({
				catalogues: {
					records: { esIndex: fullIndex, registration: RECORDS_REGISTRATION, setsIndex: fullSetsIndex },
				},
				table: TABLE,
			}),
		]);
		[served.unrestricted, served.fullUnrestricted] = await Promise.all([
			startRouter({ documentType: DOCUMENT_TYPE, esClient, esIndex, setsIndex: unrestrictedSetsIndex }),
			startRouter({
				documentType: DOCUMENT_TYPE,
				esClient,
				esIndex: fullIndex,
				setsIndex: fullUnrestrictedSetsIndex,
			}),
		]);
	});

	after(async () => {
		await closeAll(host, fullHost, ...Object.values(served));
		await dropIndices(
			esClient,
			esIndex,
			setsIndex,
			unrestrictedSetsIndex,
			fullIndex,
			fullSetsIndex,
			fullUnrestrictedSetsIndex,
		);
		assert.deepEqual([...(host?.bridge.unexpected ?? []), ...(fullHost?.bridge.unexpected ?? [])], []);
	});

	for (const [description, filters] of CLIENT_QUERIES) {
		test(`over the records a grant can reach, ${description} gives the same hits, pages, counts, facets, saved set and export`, async () => {
			// Given the same client query, sent with no access control and by the principal holding every grant
			// When every endpoint answers it
			const [shown, granted] = await Promise.all([
				everythingFor(served.unrestricted as Served, filters),
				everythingFor(host.targetFor('records', 'everyGrant'), filters),
			]);

			// Then every answer is identical, in the same order
			assert.deepEqual(granted, shown);
		});
	}

	test('over every record, hides x1 and h4 alone: the record whose resource is configured nowhere, and the staged one', async () => {
		// Given x1 and the staged h4 beside every record a grant can reach
		// When the same search runs with no access control and with every grant
		const [shown, granted] = await Promise.all([
			hitsOf(served.fullUnrestricted as Served, null),
			hitsOf(fullHost.targetFor('records', 'everyGrant'), null),
		]);

		// Then the difference is exactly x1 and h4
		assert.deepEqual(sorted(shown.ids.filter((id) => !granted.ids.includes(id))), ['h4', 'x1']);
		assert.equal(shown.total - granted.total, 2);
	});
});

suite("one context holding two catalogues' results", { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-two-catalogues';
	let host: UsherHost;

	const TWO_CATALOGUE_TABLE: FakeBridgeTable = {
		anonymous: { controlledOnly: CONTROLLED_ONLY_ANONYMOUS.result, records: ROWS.anonymousBaselineOn.result },
		principals: {
			bothCatalogues: {
				results: {
					controlledOnly: CONTROLLED_ONLY_ANONYMOUS.result,
					records: ROWS.heartControlledGrant.result,
				},
				subject: 'subject-both',
			},
			recordsOnly: { results: { records: ROWS.heartControlledGrant.result }, subject: 'subject-records-only' },
		},
	};

	before(async () => {
		await seed(esIndex, RECORDS);
		host = await startUsherHost({
			catalogues: {
				controlledOnly: {
					esIndex,
					registration: CONTROLLED_ONLY_REGISTRATION,
					setsIndex: `${esIndex}-controlled-sets`,
				},
				records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex: `${esIndex}-records-sets` },
			},
			table: TWO_CATALOGUE_TABLE,
		});
	});

	after(async () => {
		await closeAll(host);
		await dropIndices(esClient, esIndex, `${esIndex}-controlled-sets`, `${esIndex}-records-sets`);
		assert.deepEqual(host?.bridge.unexpected ?? [], []);
	});

	test('registers both catalogues with the bridge in one call', () => {
		assert.deepEqual(host.bridge.registered, [
			{ controlledOnly: CONTROLLED_ONLY_REGISTRATION, records: RECORDS_REGISTRATION },
		]);
	});

	for (const [description, credential, records, controlledOnly] of [
		[
			'a signed-in principal',
			'bothCatalogues',
			ROWS.heartControlledGrant.visible,
			CONTROLLED_ONLY_ANONYMOUS.visible,
		],
		['an anonymous principal', undefined, ROWS.anonymousBaselineOn.visible, CONTROLLED_ONLY_ANONYMOUS.visible],
	] as const) {
		test(`each catalogue's GraphQL router reads only its own result, for ${description}`, async () => {
			// Given one request's access holding a result for each catalogue
			// When the same principal reads each catalogue
			const [fromRecords, fromControlledOnly] = await Promise.all([
				recordsFor(host.targetFor('records', credential), null),
				recordsFor(host.targetFor('controlledOnly', credential), null),
			]);

			// Then each catalogue shows its own result's records, on every endpoint
			assertRecordsAre(fromRecords, records);
			assertRecordsAre(fromControlledOnly, controlledOnly);
		});
	}

	test('a configured catalogue absent from the results is refused as misconfigured, while the other answers normally', async () => {
		// Given a principal whose results name the records catalogue alone
		// When it reads both catalogues
		const [fromRecords, fromControlledOnly] = await Promise.all([
			recordsFor(host.targetFor('records', 'recordsOnly'), null),
			refusalsFor(host.targetFor('controlledOnly', 'recordsOnly')),
		]);

		// Then the other answers its own records, and the catalogue missing from them is refused on every endpoint
		// as misconfigured, the system's fault rather than the principal's
		assertRecordsAre(fromRecords, ROWS.heartControlledGrant.visible);
		assert.deepEqual(fromControlledOnly, expectedRefusals('misconfigured', 'controlledOnly'));
	});
});

suite('a catalogue mapping no category values', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-absent-categories';
	const setsIndex = 'testing-usher-adapter-absent-categories-sets';
	const unrestrictedSetsIndex = 'testing-usher-adapter-absent-categories-unrestricted-sets';
	const OWNER = 'owner';
	let host: UsherHost;
	let unrestricted: Served;

	before(async () => {
		await seed(esIndex, RECORDS);
		host = await startUsherHost({
			catalogues: { absentCategories: { esIndex, registration: ABSENT_CATEGORIES_REGISTRATION, setsIndex } },
			table: {
				anonymous: { absentCategories: { kind: 'deny', reason: 'no-grants' } },
				principals: {
					[OWNER]: {
						results: { absentCategories: ABSENT_CATEGORIES_OWNER.result },
						subject: 'subject-owner',
					},
				},
			},
		});
		unrestricted = await startRouter({
			documentType: DOCUMENT_TYPE,
			esClient,
			esIndex,
			setsIndex: unrestrictedSetsIndex,
		});
	});

	after(async () => {
		await closeAll(host, unrestricted);
		await dropIndices(esClient, esIndex, setsIndex, unrestrictedSetsIndex);
		assert.deepEqual(host?.bridge.unexpected ?? [], []);
	});

	test('faceted on its resource field, counts what no access control counts for the same records', async () => {
		// Given an owner's narrowing, whose staged clause is a bare test on the resource field inside its `or`,
		// and no access control asked for exactly the records it reveals
		const { visible } = ABSENT_CATEGORIES_OWNER;

		// When the resource facet is asked, filtering itself and not, beside the hits
		const [seen, shown, hits] = await Promise.all([
			facetsFor(host.targetFor('absentCategories', OWNER), null),
			facetsFor(unrestricted, naming(visible)),
			hitsOf(host.targetFor('absentCategories', OWNER), null),
		]);

		// Then the records are the held resources' whole, and the facet counts them as no access control
		// does, the access filter applying whole rather than losing its clause on the facet's own field
		assert.deepEqual(sorted(hits.ids), sorted(visible));
		assert.deepEqual(
			[seen.facetsUnfiltered.study_id, seen.facetsFiltered.study_id],
			[shown.facetsUnfiltered.study_id, shown.facetsFiltered.study_id],
		);
	});
});

suite('the failure cases', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-failures';
	const setsIndex = 'testing-usher-adapter-failures-sets';
	const misorderedSetsIndex = 'testing-usher-adapter-misordered-sets';
	const SIGNED_IN = 'heartControlledGrant';
	let host: UsherHost;
	let misordered: UsherHost;

	before(async () => {
		await seed(esIndex, RECORDS);
		[host, misordered] = await Promise.all([
			startUsherHost({
				catalogues: { records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex } },
				table: TABLE,
			}),
			startUsherHost({
				catalogues: {
					records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex: misorderedSetsIndex },
				},
				routersAheadOfBridge: true,
				table: TABLE,
			}),
		]);
	});

	afterEach(() => host.bridge.setMode({ kind: 'normal' }));

	after(async () => {
		await closeAll(host, misordered);
		await dropIndices(esClient, esIndex, setsIndex, misorderedSetsIndex);
		assert.deepEqual([...(host?.bridge.unexpected ?? []), ...(misordered?.bridge.unexpected ?? [])], []);
	});

	const SUSPENDING_MODES: [string, FakeBridgeMode][] = [
		['the bridge uncertain', { kind: 'uncertain' }],
		["the bridge normal and the principal's exchange failed", { credential: SIGNED_IN, kind: 'exchangeFailed' }],
	];

	for (const [circumstance, mode] of SUSPENDING_MODES) {
		suite(`a signed-in principal suspended, with ${circumstance}`, () => {
			test('searches, facets and counts serve the open tier alone, exactly what an anonymous principal sees', async () => {
				// Given a signed-in principal the Bridge marked suspended, its subject null
				host.bridge.setMode(mode);

				// When it searches, pages and reads facets, beside an anonymous principal
				const read = (credential?: string) =>
					Promise.all([
						hitsOf(host.targetFor('records', credential), null),
						hitsOf(host.targetFor('records', credential), null, { first: 2 }),
						facetsFor(host.targetFor('records', credential), null),
					]);
				const [suspended, anonymous] = await Promise.all([read(SIGNED_IN), read()]);

				// Then the two see the same, and that is the open tier
				assert.deepEqual(suspended, anonymous);
				assert.deepEqual(sorted(suspended[0].ids), sorted(ROWS.anonymousBaselineOn.visible));
			});

			test(`its export answers 503 with the GraphQL router's text and Retry-After, before any row is read`, async (context) => {
				// Given a suspended principal
				host.bridge.setMode(mode);
				const errors = context.mock.method(console, 'error', () => undefined);

				// When it exports
				const { answer, calls, lines } = await during(host, () =>
					postExport(host.targetFor('records', SIGNED_IN)),
				);

				// Then the answer is the GraphQL router's unavailable answer with the Bridge's wait, nothing reached
				// the engine, and the refusal is logged as unavailable, never as a configuration fault
				assert.equal(answer.status, 503);
				assert.equal(answer.data, ACCESS_ENFORCEMENT_UNAVAILABLE_MESSAGE);
				assert.equal(answer.headers['retry-after'], String(RETRY_AFTER_SECONDS));
				assert.match(String(answer.headers['content-type']), /^text\/plain/);
				assert.equal(answer.headers['x-content-type-options'], 'nosniff');
				assert.deepEqual(calls, []);
				assert.deepEqual(
					lines.map(({ fields, message }) => [
						message,
						fields['readPath'],
						fields['suspended'],
						fields['actorId'],
					]),
					[[EVENTS.unavailable, 'export', true, null]],
				);
				assert.ok(errors.mock.calls.every((call) => eventOf(call) !== 'access_enforcement.evaluation_failed'));
			});

			test('saving a set answers the unavailable GraphQL error with null data, and saves nothing', async (context) => {
				// Given a suspended principal
				host.bridge.setMode(mode);
				const errors = context.mock.method(console, 'error', () => undefined);

				// When it saves a set
				const { answer, calls, lines } = await during(host, () =>
					postGraphql(host.targetFor('records', SIGNED_IN), SAVE_SET_MUTATION, { sqon: {} }),
				);

				// Then one error carries the unavailable code and the GraphQL router's text, no data, and nothing
				// reached the engine, neither a search nor a write
				assert.deepEqual(
					answer.data.errors.map(
						({ extensions, message }: { extensions?: { code?: string }; message: string }) => [
							extensions?.code,
							message,
						],
					),
					[[UNAVAILABLE_GRAPHQL_CODE, ACCESS_ENFORCEMENT_UNAVAILABLE_MESSAGE]],
				);
				assert.equal(answer.data.data?.saveSet ?? null, null);
				assert.deepEqual(calls, []);
				assert.deepEqual(
					lines.map(({ fields, message }) => [message, fields['readPath'], fields['suspended']]),
					[[EVENTS.unavailable, 'sets', true]],
				);
				assert.ok(errors.mock.calls.every((call) => eventOf(call) !== 'access_enforcement.evaluation_failed'));
			});

			test("an anonymous principal's export is served as normal, since nothing is reduced for it", async () => {
				host.bridge.setMode(mode);

				const exported = await exportOf(host.targetFor('records'), null);

				assert.deepEqual(sorted(exported.rows), sorted(ROWS.anonymousBaselineOn.visible));
			});
		});
	}

	/** Whether a response carries the suspended marker, and whether a browser may read it. */
	const markOf = ({ headers }: { headers: Record<string, unknown> }) => ({
		exposed: String(headers['access-control-expose-headers'] ?? '')
			.split(',')
			.map((name) => name.trim())
			.includes(SUSPENDED_HEADER),
		marked: headers[SUSPENDED_HEADER.toLowerCase()] ?? null,
	});

	const SEARCHES: [string, string][] = [
		['hits', HITS_QUERY],
		['aggregations', `query { ${DOCUMENT_TYPE} { aggregations { study_id { buckets { key doc_count } } } } }`],
	];

	for (const [circumstance, mode] of SUSPENDING_MODES) {
		for (const [readPath, query] of SEARCHES) {
			test(`marks a suspended principal's ${readPath} with Usher-Suspended, readable by a browser, with ${circumstance}`, async () => {
				// Given a signed-in principal the Bridge marked suspended
				host.bridge.setMode(mode);

				// When it searches through Arranger's stack
				const answer = await postGraphql(host.targetFor('records', SIGNED_IN), query);

				// Then the answer is served, carrying the marker and exposing it
				assert.equal(answer.data.errors, undefined, JSON.stringify(answer.data.errors));
				assert.deepEqual(markOf(answer), { exposed: true, marked: 'true' });
			});
		}
	}

	for (const [description, credential] of [
		['an anonymous principal', undefined],
		['a confirmed signed-in principal', SIGNED_IN],
	] as const) {
		for (const [readPath, query] of SEARCHES) {
			test(`leaves ${description}'s ${readPath} unmarked, since nothing is reduced for it`, async () => {
				const answer = await postGraphql(host.targetFor('records', credential), query);

				assert.equal(answer.data.errors, undefined, JSON.stringify(answer.data.errors));
				assert.deepEqual(markOf(answer), { exposed: false, marked: null });
			});
		}
	}

	test('the fake bridge cold answers 503 itself, and no query reaches the engine', async () => {
		// Given a Bridge that has never reached the Controller
		host.bridge.setMode({ kind: 'cold' });

		// When a search and an export arrive
		const { answer, calls } = await during(host, () =>
			Promise.all([postGraphql(host.targetFor('records'), HITS_QUERY), postExport(host.targetFor('records'))]),
		);

		// Then each is answered 503 by the Bridge's layer, before any read path runs
		assert.deepEqual(
			answer.map(({ data, status }) => [status, data]),
			[
				[503, ANSWERS.unavailable],
				[503, ANSWERS.unavailable],
			],
		);
		assert.deepEqual(calls, []);
	});

	test('the fake bridge refusing the credential answers 401, and no query reaches the engine', async () => {
		// Given a Bridge refusing the credential
		host.bridge.setMode({ kind: 'refused' });

		// When a search and an export arrive with it
		const { answer, calls } = await during(host, () =>
			Promise.all([
				postGraphql(host.targetFor('records', SIGNED_IN), HITS_QUERY),
				postExport(host.targetFor('records', SIGNED_IN)),
			]),
		);

		// Then each is answered 401, and nothing reached the engine
		assert.deepEqual(
			answer.map(({ status }) => status),
			[401, 401],
		);
		assert.deepEqual(calls, []);
	});

	test('a host mounting the GraphQL routers ahead of the bridge fails closed, as a configuration fault', async (context) => {
		// Given a host whose routers answer before the Bridge's layer attaches any access
		const errors = context.mock.method(console, 'error', () => undefined);

		// When a search and an export arrive
		const [searched, exported] = await Promise.all([
			postGraphql(misordered.targetFor('records'), HITS_QUERY),
			postExport(misordered.targetFor('records')),
		]);

		// Then GraphQL answers the configuration-problem text, the export answers 500 with it, and the
		// fault is logged as the alert a misconfiguration raises
		assert.deepEqual(
			searched.data.errors.map(({ message }: { message: string }) => message),
			[ACCESS_CONTROL_FAILURE_MESSAGE],
		);
		assert.equal(exported.status, 500);
		assert.equal(exported.data, ACCESS_CONTROL_FAILURE_MESSAGE);
		assert.match(String(exported.headers['content-type']), /^text\/plain/);
		assert.equal(exported.headers['x-content-type-options'], 'nosniff');
		assert.ok(
			errors.mock.calls.some((call) => eventOf(call) === 'access_enforcement.evaluation_failed'),
			'access_enforcement.evaluation_failed was never logged',
		);
	});
});

suite('a catalogue that fails to load, beside one that loads', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-loads';
	const neverCreated = 'testing-usher-adapter-never-created';
	let host: UsherHost;

	before(async () => {
		await Promise.all([seed(esIndex, RECORDS), dropIndices(esClient, neverCreated)]);
		host = await startUsherHost({
			catalogues: {
				failed: {
					esIndex: neverCreated,
					registration: CONTROLLED_ONLY_REGISTRATION,
					setsIndex: `${neverCreated}-sets`,
				},
				records: { esIndex, registration: RECORDS_REGISTRATION, setsIndex: `${esIndex}-sets` },
			},
			table: TABLE,
		});
	});

	after(async () => {
		await closeAll(host);
		await dropIndices(esClient, esIndex, `${esIndex}-sets`, `${neverCreated}-sets`);
		assert.deepEqual(host?.bridge.unexpected ?? [], []);
	});

	test('is registered with the bridge beside the one that loaded, since the bridge takes its registrations once', () => {
		assert.deepEqual(host.bridge.registered, [
			{ failed: CONTROLLED_ONLY_REGISTRATION, records: RECORDS_REGISTRATION },
		]);
	});

	test('leaves the one that loaded serving normally', async () => {
		assertRecordsAre(
			await recordsFor(host.targetFor('records', 'heartControlledGrant'), null),
			ROWS.heartControlledGrant.visible,
		);
	});
});

suite("startup checks against the catalogue's own index", { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-startup-checks';
	const setsIndex = `${esIndex}-sets`;
	const CATALOGUE = 'catalogue-k7';

	/** The mapping beside a date field read as milliseconds alone, which no ISO 8601 date parses as. */
	const PROPERTIES = { ...INDEX_MAPPING, released: { format: 'epoch_millis', type: 'date' } };

	/**
	 * The records, each released at an instant given in milliseconds, so every shard holding one parses a
	 * bound on the field rather than passing over a field it holds no value of.
	 */
	const RELEASED_RECORDS = RECORDS.map((record, index) => ({ ...record, released: 1_614_816_000_000 + index }));

	const withCategories = (global: RecordKeyRegistration['categories']['global']): RecordKeyRegistration => ({
		...RECORDS_REGISTRATION,
		categories: { global },
	});

	type Startup = Readonly<{ host: UsherHost; kind: 'started' }> | Readonly<{ error: unknown; kind: 'refused' }>;

	/**
	 * Starts a host over the one catalogue, registered as given, hands `check` what startup did and logged,
	 * and closes a host that started whatever `check` finds.
	 */
	const startOver = async (
		registration: KeyRegistration,
		check: (startup: Startup, lines: readonly LoggedLine[]) => void,
	): Promise<void> => {
		const recording = createRecordingLogger();
		const startup = await startUsherHost({
			catalogues: { [CATALOGUE]: { esIndex, registration, setsIndex } },
			recording,
			table: TABLE,
		}).then(
			(host): Startup => ({ host, kind: 'started' }),
			(error: unknown): Startup => ({ error, kind: 'refused' }),
		);

		try {
			check(startup, recording.lines);
		} finally {
			await closeAll(startup.kind === 'started' ? startup.host : undefined);
		}
	};

	/** What a refused startup says, or that it started, so a test can ask whether it names something. */
	const describeStartup = (startup: Startup): string => {
		switch (startup.kind) {
			case 'refused':
				return startup.error instanceof Error ? startup.error.message : String(startup.error);
			case 'started':
				return 'started';
		}
	};

	after(async () => {
		await dropIndices(esClient, esIndex, setsIndex);
	});

	test('refuses a catalogue whose resource field holds several values in some record, naming the catalogue and the field', async () => {
		// Given an index where one record holds two resource identifiers
		await seed(
			esIndex,
			[...RELEASED_RECORDS, { ...RELEASED_RECORDS[0], name: 'h9', study_id: ['HEART_STUDY', 'LUNG_COHORT'] }],
			PROPERTIES,
		);

		// When a host verifies the catalogue
		await startOver(RECORDS_REGISTRATION, (startup) => {
			// Then startup is refused, naming the catalogue and the resource field, and saying fewer than 5 records
			// hold more than one value there
			const refusal = describeStartup(startup);
			assert.equal(startup.kind, 'refused', refusal);
			assert.ok(
				[CATALOGUE, `"${RESOURCE_FIELD}"`, 'fewer than 5 records hold more than one value'].every((name) =>
					refusal.includes(name),
				),
				refusal,
			);
		});
	});

	test('warns of a category matching no record, naming the catalogue and the category, and starts', async () => {
		// Given the fixture catalogue, whose index holds no record at the signed-in level
		await seed(esIndex, RELEASED_RECORDS, PROPERTIES);
		const registration = withCategories(CATEGORY_CONDITIONS);

		// When a host verifies the catalogue
		await startOver(registration, (startup, lines) => {
			// Then it starts, having registered the catalogue, and warned once of that category alone
			assert.equal(startup.kind, 'started', describeStartup(startup));
			assert.deepEqual(startup.kind === 'started' ? startup.host.bridge.registered : [], [
				{ [CATALOGUE]: registration },
			]);
			assert.deepEqual(lines, [
				{
					fields: { catalogue: CATALOGUE, category: 'global.signed_in' },
					level: 'warn',
					message: EVENTS.categoryMatchesNoRecord,
				},
			]);
		});
	});

	test("refuses a condition its mapping admits but the engine refuses, naming the catalogue and the category, and logs the engine's explanation", async () => {
		// Given a date field read as milliseconds alone, and a condition bounding it with an ISO 8601 date,
		// which the mapping check admits since epoch_millis is a format it enforces on
		await seed(esIndex, RELEASED_RECORDS, PROPERTIES);
		const registration = withCategories({
			...CATEGORY_CONDITIONS,
			'global.embargoed': { content: { fieldName: 'released', value: '2021-03-04' }, op: 'gte' },
		});

		// When a host verifies the catalogue
		await startOver(registration, (startup, lines) => {
			// Then startup is refused naming the catalogue and the category, never the bound, and the engine's
			// explanation is the one error logged, for that category alone
			const refusal = describeStartup(startup);
			assert.equal(startup.kind, 'refused', refusal);
			assert.ok(
				[CATALOGUE, '"global.embargoed"'].every((name) => refusal.includes(name)),
				refusal,
			);
			assert.equal(refusal.includes('2021-03-04'), false, refusal);
			const errors = lines.filter(({ level }) => level === 'error');
			assert.deepEqual(
				errors.map(({ fields, level, message }) => [message, level, fields['catalogue'], fields['category']]),
				[[EVENTS.categoryConditionRefused, 'error', CATALOGUE, 'global.embargoed']],
			);
			assert.ok(String(errors[0]?.fields['explanation'] ?? '').length > 0, JSON.stringify(lines));
		});
	});
});

suite('access fields that are root fields beside a nestingPrefix envelope', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-root-fields';
	const setsIndex = `${esIndex}-sets`;
	const CATALOGUE = 'enveloped';
	const ROOT_CATEGORY_FIELD = `_${CATEGORY_FIELD}`;
	const ROOT_RESOURCE_FIELD = `_${RESOURCE_FIELD}`;
	const SYSTEM_ID = 'systemId';

	/** Every record field but the category and resource lives in the data envelope; organization is never listed. */
	const ENVELOPED_MAPPING = {
		[CATEGORY_FIELD]: { type: 'keyword' },
		data: {
			properties: {
				files: INDEX_MAPPING.files,
				name: INDEX_MAPPING.name,
				sample_type: INDEX_MAPPING.sample_type,
			},
		},
		organization: { type: 'keyword' },
		[RESOURCE_FIELD]: { type: 'keyword' },
		[SYSTEM_ID]: { type: 'keyword' },
	};

	const configsListing = (rootFields: readonly string[]) => ({ nestingPrefix: 'data', rootFields: [...rootFields] });
	const LISTING_EVERY_ACCESS_FIELD = configsListing([CATEGORY_FIELD, RESOURCE_FIELD, SYSTEM_ID]);

	/** A record of the shared fixture, enveloped, with h3 of HEART_STUDY lacking the category field. */
	const enveloped = ({ data_category, study_id, ...data }: CatalogueRecord): Record<string, unknown> => ({
		...(data_category === undefined ? {} : { [CATEGORY_FIELD]: data_category }),
		data,
		organization: 'SECRETORG',
		[RESOURCE_FIELD]: study_id,
		[SYSTEM_ID]: `SYS-${data.name}`,
	});
	const ENVELOPED_RECORDS = [
		...RECORDS,
		{ files: [{ file_type: 'bam' }], name: 'h3', sample_type: 'blood', study_id: 'HEART_STUDY' },
	].map(enveloped);

	const rootCategoryCondition = (value: string): SqonNode => ({
		content: { fieldName: ROOT_CATEGORY_FIELD, value: [value] },
		op: 'in',
	});
	const ROOT_CONDITIONS = {
		'global.anyone': rootCategoryCondition('general'),
		'global.community-governed': rootCategoryCondition('community-governed'),
		'global.controlled': rootCategoryCondition('controlled'),
	};
	const ROOT_REGISTRATION: RecordKeyRegistration = {
		categories: { global: ROOT_CONDITIONS },
		kind: 'record',
		resourceFieldName: ROOT_RESOURCE_FIELD,
		resources: [...CONFIGURED_RESOURCES],
	};

	/**
	 * HEART_STUDY held with its anyone level and `heldCategories`, and its unmarked records where `unmarkedHeld`, rendered
	 * on the root fields as the Bridge does.
	 */
	const heartHolding = (heldCategories: CategoryName[], unmarkedHeld = false): Enforcement => ({
		kind: 'narrow',
		sqon: canonicalRecordNarrowing({
			globalCategories: ROOT_CONDITIONS,
			heldResources: [
				{
					heldCategories: ['global.anyone', ...heldCategories],
					resource: 'HEART_STUDY',
					resourceCategories: {},
					unmarkedHeld,
				},
			],
			knownResources: [...CONFIGURED_RESOURCES],
			resourceFieldName: ROOT_RESOURCE_FIELD,
		}),
	});
	const HELD = {
		heartAnyone: heartHolding([]),
		heartControlled: heartHolding(['global.controlled']),
		heartEvery: heartHolding(['global.community-governed', 'global.controlled']),
		heartUnmarked: heartHolding([], true),
	};
	const ROOT_TABLE: FakeBridgeTable = {
		anonymous: { [CATALOGUE]: { kind: 'deny', reason: 'no-grants' } },
		principals: Object.fromEntries(
			Object.entries(HELD).map(([name, result]) => [
				name,
				{
					artifactCreate: { [CATALOGUE]: result },
					results: { [CATALOGUE]: result },
					subject: `subject-${name}`,
				},
			]),
		),
	};

	const rootReaders = readersFor({
		documentType: DOCUMENT_TYPE,
		facets: [ROOT_RESOURCE_FIELD, ROOT_CATEGORY_FIELD, 'sample_type'],
		idField: ID_FIELD,
	});

	const startOver = (
		registration: KeyRegistration,
		configs: Readonly<Record<string, unknown>> = LISTING_EVERY_ACCESS_FIELD,
		recording = createRecordingLogger(),
	) =>
		startUsherHost({
			catalogues: { [CATALOGUE]: { configs, esIndex, registration, setsIndex } },
			recording,
			table: ROOT_TABLE,
		});

	const seedEnveloped = (records: Record<string, unknown>[]) =>
		seedIndex({
			esClient,
			esIndex,
			idField: SYSTEM_ID,
			mappings: { mappings: { properties: structuredClone(ENVELOPED_MAPPING) } },
			records,
		});

	const refusalOf = (startup: Promise<UsherHost>): Promise<string> =>
		startup.then(
			async (host) => {
				await closeAll(host);
				return 'started';
			},
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

	let host: UsherHost;
	const recording = createRecordingLogger();

	before(async () => {
		await dropIndices(esClient, setsIndex);
		await seedEnveloped(ENVELOPED_RECORDS);
		host = await startOver(ROOT_REGISTRATION, LISTING_EVERY_ACCESS_FIELD, recording);
	});

	after(async () => {
		await closeAll(host);
		await dropIndices(esClient, esIndex, setsIndex);
		assert.deepEqual(host?.bridge.unexpected ?? [], []);
	});

	test('starts, finding each condition and the resource field at their root paths, so no category matches nothing', () => {
		// Then the catalogue registered, and startup logged nothing, where a probe reading the envelope would have
		// counted no record for either category
		assert.deepEqual(host.bridge.registered, [{ [CATALOGUE]: ROOT_REGISTRATION }]);
		assert.deepEqual(recording.lines, []);
	});

	for (const [principal, visible] of [
		['heartAnyone', ['h2']],
		['heartControlled', ['h1', 'h2']],
		['heartEvery', ['h1', 'h2']],
		['heartUnmarked', ['h2', 'h3', 'h4']],
	] as const) {
		test(`${principal} sees ${visible.join(', ')} on every read path: a record lacking the root category field is unmarked, as one holding a blank value is`, async () => {
			assertRecordsAre(await rootReaders.recordsFor(host.targetFor(CATALOGUE, principal), null), visible);
		});
	}

	test('refuses a catalogue whose root resource field holds several values in some record, naming the catalogue and the field', async () => {
		// Given an index where one record holds two resource identifiers in the root resource field
		const [first] = ENVELOPED_RECORDS;
		await seedEnveloped([
			...ENVELOPED_RECORDS,
			{ ...first, [RESOURCE_FIELD]: ['HEART_STUDY', 'LUNG_COHORT'], [SYSTEM_ID]: 'SYS-h9' },
		]);

		try {
			// When a host verifies the catalogue, Then startup is refused naming the catalogue and the root field
			const refusal = await refusalOf(startOver(ROOT_REGISTRATION));
			assert.ok(
				[CATALOGUE, `"${ROOT_RESOURCE_FIELD}"`, 'fewer than 5 records hold more than one value'].every((name) =>
					refusal.includes(name),
				),
				refusal,
			);
		} finally {
			await seedEnveloped(ENVELOPED_RECORDS);
		}
	});

	test('refuses a category condition naming an unlisted root field, naming the catalogue, the category and the field', async () => {
		// Given a category reading organization, which the catalogue does not list
		const registration: RecordKeyRegistration = {
			...ROOT_REGISTRATION,
			categories: {
				global: {
					...ROOT_CONDITIONS,
					'global.controlled': { content: { fieldName: '_organization', value: ['SECRETORG'] }, op: 'in' },
				},
			},
		};

		// When a host verifies the catalogue, Then startup is refused naming the catalogue, the category and the field
		const refusal = await refusalOf(startOver(registration));
		assert.ok(
			[CATALOGUE, '"global.controlled"', '"_organization"'].every((name) => refusal.includes(name)),
			refusal,
		);
		assert.equal(refusal.includes('RootFieldResolutionError'), false, refusal);
	});

	suite('a set saved by a root-field path', () => {
		const SAVE_BY_SYSTEM_ID = `mutation ($sqon: JSON!) { saveSet(type: ${DOCUMENT_TYPE}, sqon: $sqon, path: "_${SYSTEM_ID}") { setId size } }`;
		const SET_BY_ID = `query ($filters: JSON) { sets { hits(filters: $filters) { edges { node { setId ids size } } } } }`;
		const filtersFor = (setId: string) => asUisSend(clause('in', 'setId', [setId]));
		let setId: string;

		before(async () => {
			const saved = await postGraphql(host.targetFor(CATALOGUE, 'heartControlled'), SAVE_BY_SYSTEM_ID, {
				sqon: naming(['h1']),
			});
			assert.deepEqual(errorsOf(saved), []);
			setId = saved.data.data?.saveSet?.setId;
			assert.equal(typeof setId, 'string', JSON.stringify(saved.data));
		});

		test('passes the artifact-create check and is read back for its owner, matched on the root path', async () => {
			// When its owner reads it from the sets connection
			const { answer, calls } = await during(host, () =>
				postGraphql(host.targetFor(CATALOGUE, 'heartControlled'), SET_BY_ID, { filters: filtersFor(setId) }),
			);

			// Then the owner is served it whole, checked by a search matching its values on systemId itself
			assert.deepEqual(errorsOf(answer), []);
			assert.deepEqual(answer.data.data?.sets?.hits?.edges?.[0]?.node, { ids: ['SYS-h1'], setId, size: 1 });
			assert.ok(
				calls.some(({ body }) => JSON.stringify(body).includes(`"terms":{"${SYSTEM_ID}":["SYS-h1"]}`)),
				JSON.stringify(calls),
			);
		});

		suite('once the catalogue stops listing that root field', () => {
			let unlisting: UsherHost;

			before(async () => {
				unlisting = await startOver(ROOT_REGISTRATION, configsListing([CATEGORY_FIELD, RESOURCE_FIELD]));
			});

			after(async () => {
				await closeAll(unlisting);
			});

			test("fails closed on the set's contents, logging an error naming the field", async (context) => {
				// Given the server's error log
				const errors = context.mock.method(console, 'error', () => undefined);

				// When the owner reads the set
				const answer = await postGraphql(unlisting.targetFor(CATALOGUE, 'heartControlled'), SET_BY_ID, {
					filters: filtersFor(setId),
				});

				// Then its ids and size are refused with the server's fixed text, never read at another path, and the
				// server logged the field
				const node = answer.data.data?.sets?.hits?.edges?.[0]?.node;
				assert.equal(node?.ids ?? null, null, JSON.stringify(answer.data));
				assert.equal(node?.size ?? null, null, JSON.stringify(answer.data));
				assert.ok(errorsOf(answer).length > 0, JSON.stringify(answer.data));
				assert.equal(JSON.stringify(answer.data).includes(SYSTEM_ID), false, JSON.stringify(answer.data));
				assert.ok(
					errors.mock.calls.some(
						(call) =>
							eventOf(call) === 'graphql.failed' &&
							String(JSON.parse(String(call.arguments[0])).error?.message).includes(`"_${SYSTEM_ID}"`),
					),
					JSON.stringify(errors.mock.calls.map((call) => call.arguments)),
				);
			});

			test('refuses an export filtering on the field by the set, naming the field, and exports nothing', async () => {
				// When the owner exports the records the set names on _systemId
				const exported = await postExport(
					unlisting.targetFor(CATALOGUE, 'heartControlled'),
					undefined,
					asUisSend(clause('in', `_${SYSTEM_ID}`, [`set_id:${setId}`])),
				);

				// Then the export is refused as the client's mistake, naming the field
				assert.equal(exported.status, 400, exported.data);
				assert.match(String(exported.data), new RegExp(`_${SYSTEM_ID}`, 'u'));
			});
		});
	});
});

suite('an unconfigured catalogue: an auth.json, and no Usher settings', { concurrency: false }, () => {
	const esIndex = 'testing-usher-adapter-unconfigured';
	const setsIndex = `${esIndex}-sets`;
	const CATALOGUE = 'unconfigured';
	const SETS_QUERY = 'query { sets { hits { total edges { node { setId ids } } } } }';
	let served: Served;
	let calls: readonly EngineCall[];

	before(async () => {
		await dropIndices(esClient, setsIndex);
		await seed(esIndex, RECORDS);
		const recording = recordingSearchClient(esClient);
		calls = recording.calls;
		const router = await buildCatalogueRouter({
			catalogueConfigs: withNoAccess({
				[CATALOGUE]: { documentType: DOCUMENT_TYPE, enableSets: true, esIndex, sets: { index: setsIndex } },
			})[CATALOGUE],
			catalogueId: CATALOGUE,
			enableDebug: false,
			esClient: recording.client,
		});
		served = await serve(express().use(recordRequestId, express.Router().use(`/${CATALOGUE}`, router)));
	});

	after(async () => {
		await closeAll(served);
		await dropIndices(esClient, esIndex, setsIndex);
	});

	const target = (): Target => ({ base: `${served.base}/${CATALOGUE}`, headers: {} });

	test('denies hits, facets and counts, saving a set and an export as to a principal holding no grants, sending the engine nothing', async () => {
		const callsBefore = calls.length;

		assert.deepEqual(await refusalsFor(target()), expectedRefusals('no-access', CATALOGUE));
		assert.deepEqual(calls.slice(callsBefore), []);
	});

	test('denies the sets connection the same way, sending the engine nothing', async () => {
		const callsBefore = calls.length;
		const { code, text } = denialAnswerFor('no-access', CATALOGUE);

		assert.deepEqual(errorsOf(await postGraphql(target(), SETS_QUERY)), [[code, text]]);
		assert.deepEqual(calls.slice(callsBefore), []);
	});

	test('denies a signed-in request the same way, since no access is configured to grant it', async () => {
		assert.deepEqual(
			await refusalsFor({ ...target(), headers: { authorization: 'Bearer everyGrant' } }),
			expectedRefusals('no-access', CATALOGUE),
		);
	});
});

suite(
	"checking at startup that an enforced catalogue's indices are protected, against the engine",
	{ concurrency: false },
	() => {
		const esIndex = 'testing-usher-adapter-protection-check';
		const setsIndex = `${esIndex}-sets`;
		const absentSetsIndex = `${esIndex}-never-created`;

		before(async () => {
			await Promise.all([seed(esIndex, RECORDS), seed(setsIndex, [])]);
			await dropIndices(esClient, absentSetsIndex);
		});

		after(async () => {
			await dropIndices(esClient, esIndex, setsIndex);
		});

		/** Each line the check logged at warn or info, as its event, level and index. */
		const warningsDuring = async (context: TestContext, catalogs: Record<string, unknown>) => {
			const warn = context.mock.method(console, 'warn', () => undefined);
			const info = context.mock.method(console, 'info', () => undefined);
			await checkIndexProtection({
				account: { kind: 'absent' },
				catalogs: catalogs as never,
				enforced: ['enforced'],
				esClient,
			});

			return [...warn.mock.calls, ...info.mock.calls]
				.map(({ arguments: [first] }) => String(first))
				.filter((line) => line.startsWith('{'))
				.map((line) => JSON.parse(line) as { event: string; index: string; level: string })
				.filter(({ event }) => event.startsWith('access_enforcement.index_'))
				.map(({ event, index, level }) => [event, level, index])
				.sort();
		};

		test('warns of the index and the sets index, which this engine, run without security, lets ES_USER read', async (context) => {
			assert.deepEqual(
				await warningsDuring(context, {
					enforced: { enableSets: true, esIndex, sets: { index: setsIndex } },
				}),
				[
					['access_enforcement.index_unprotected', 'warn', esIndex],
					['access_enforcement.index_unprotected', 'warn', setsIndex],
				],
			);
		});

		test('logs a sets index the engine answers does not exist at info, as unchecked, beside the readable index', async (context) => {
			assert.deepEqual(
				await warningsDuring(context, {
					enforced: { enableSets: true, esIndex, sets: { index: absentSetsIndex } },
				}),
				[
					['access_enforcement.index_protection_unchecked', 'info', absentSetsIndex],
					['access_enforcement.index_unprotected', 'warn', esIndex],
				],
			);
		});
	},
);
