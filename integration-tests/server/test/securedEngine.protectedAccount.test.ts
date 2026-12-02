import assert from 'node:assert/strict';
import { after, before, mock, suite, test } from 'node:test';

import { ROWS } from '../../../modules/usher-adapter/src/testing/index.js';
import {
	clientAs,
	OPEN_RECORDS,
	SECURED_INDICES,
	securedEngineEnv,
	setUpSecuredEngine,
	setUsherValue,
	widenEsUserRole,
} from '../harness/securedEngine.js';
import {
	ENFORCED_CATALOGUE,
	GRANTED_PRINCIPAL,
	hitsQuery,
	namesOf,
	OPEN_CATALOGUE,
	type SecuredServer,
	startSecuredServer,
	writeSecuredCatalogues,
} from '../harness/securedServer.js';

/**
 * Against OpenSearch with its security plugin on, an enforcing search server given SEARCH_ENGINE_PROTECTED_USER and
 * SEARCH_ENGINE_PROTECTED_PASSWORD reads the enforced catalogue's indices with that account, which alone may read them,
 * and ES_USER cannot. Runs only from `scripts/secured-opensearch.ts`, which sets the engine up and this environment.
 */

const engine = securedEngineEnv();

/** Each JSON event line the server logged, as its event, level and message. */
type EventLine = Readonly<{
	catalogue?: string;
	event?: string;
	index?: string;
	indices?: string[];
	level?: string;
	message?: string;
	rule?: string;
}>;

const SKIP = engine ? false : 'SECURED_ES_HOST is unset: run scripts/secured-opensearch.ts';

/** Keeps every JSON console line in `lines`, printing none. */
const captureEventLines = (lines: EventLine[]): void => {
	(['debug', 'error', 'info', 'log', 'warn'] as const).forEach((level) =>
		mock.method(console, level, (first: unknown) => {
			if (typeof first === 'string' && first.startsWith('{')) {
				lines.push(JSON.parse(first) as EventLine);
			}
		}),
	);
};

/** The error code a failed catalogue's answer carries. */
const errorCodeOf = (body: unknown): unknown => (body as { error?: { code?: unknown } } | undefined)?.error?.code;

suite(
	'an enforcing search server reading protected indices with their own account',
	{ concurrency: false, skip: engine ? false : 'SECURED_ES_HOST is unset: run scripts/secured-opensearch.ts' },
	() => {
		const lines: EventLine[] = [];
		let server: SecuredServer;

		before(async () => {
			// Every console line is kept, so startup's events can be read, and none is printed.
			(['debug', 'error', 'info', 'log', 'warn'] as const).forEach((level) =>
				mock.method(console, level, (first: unknown) => {
					if (typeof first === 'string' && first.startsWith('{')) {
						lines.push(JSON.parse(first) as EventLine);
					}
				}),
			);

			server = await startSecuredServer({
				catalogueConfigsPath: await writeSecuredCatalogues({ declareOpen: true, enforced: true }),
				withUsher: true,
			});
		});

		after(async () => {
			await server?.close();
			mock.restoreAll();
		});

		test('reports the catalogue with an auth.json as enforced, and the one declared unenforced as unenforced', () => {
			assert.deepEqual(
				lines.filter(({ event }) => event === 'access_enforcement.catalogues').map(({ message }) => message),
				['access enforcement: 1 enforced, 0 unconfigured, 1 unenforced'],
			);
		});

		test("serves a granted principal exactly the enforced catalogue's records it may see", async () => {
			const { body, status } = await hitsQuery(server, ENFORCED_CATALOGUE, GRANTED_PRINCIPAL);

			assert.equal(status, 200, JSON.stringify(body));
			assert.deepEqual(namesOf(body), [...ROWS.everyGrant.visible].sort());
		});

		test("serves the unenforced catalogue's records, read with ES_USER", async () => {
			const { body, status } = await hitsQuery(server, OPEN_CATALOGUE);

			assert.equal(status, 200, JSON.stringify(body));
			assert.deepEqual(
				namesOf(body),
				OPEN_RECORDS.map(({ name }) => name),
			);
		});

		test("logs no enforced catalogue's index as readable with ES_USER, nor any check that could not run", () => {
			assert.deepEqual(
				lines
					.filter(
						({ event, level }) =>
							event === 'access_enforcement.index_unprotected' ||
							(event === 'access_enforcement.index_protection_unchecked' && level === 'warn'),
					)
					.map(({ message }) => message),
				[],
			);
		});
	},
);

suite(
	"ES_USER's role reaching an enforced catalogue's indices through a wildcard pattern",
	{ concurrency: false, skip: engine ? false : 'SECURED_ES_HOST is unset: run scripts/secured-opensearch.ts' },
	() => {
		const lines: EventLine[] = [];
		let server: SecuredServer;

		before(async () => {
			// Given ES_USER's role also granting a pattern that matches both of the enforced catalogue's indices
			await widenEsUserRole(['testing-secured-enf*']);
			(['debug', 'error', 'info', 'log', 'warn'] as const).forEach((level) =>
				mock.method(console, level, (first: unknown) => {
					if (typeof first === 'string' && first.startsWith('{')) {
						lines.push(JSON.parse(first) as EventLine);
					}
				}),
			);

			// When an enforcing server starts
			server = await startSecuredServer({
				catalogueConfigsPath: await writeSecuredCatalogues({ declareOpen: true, enforced: true }),
				withUsher: true,
			});
		});

		after(async () => {
			await server?.close();
			mock.restoreAll();
			await setUpSecuredEngine();
		});

		test('warns at startup that each of its indices can be read with ES_USER, naming the catalogue and the index', () => {
			assert.deepEqual(
				lines
					.filter(({ event }) => event === 'access_enforcement.index_unprotected')
					.map(({ catalogue, index, level }) => [level, catalogue, index])
					.sort(),
				[
					['warn', ENFORCED_CATALOGUE, SECURED_INDICES.enforced],
					['warn', ENFORCED_CATALOGUE, SECURED_INDICES.enforcedSets],
				],
			);
		});
	},
);

suite(
	'a catalogue whose index declares "usher": "protected", read through the protected account',
	{ concurrency: false, skip: SKIP },
	() => {
		const lines: EventLine[] = [];
		let server: SecuredServer;

		before(async () => {
			// Given the enforced catalogue's index marked protected, and the open one's marked unprotected in place of a
			// declaration in its base.json
			await setUsherValue(SECURED_INDICES.enforced, 'protected');
			await setUsherValue(SECURED_INDICES.open, 'unprotected');
			captureEventLines(lines);

			// When an enforcing server starts
			server = await startSecuredServer({
				catalogueConfigsPath: await writeSecuredCatalogues({ declareOpen: false, enforced: true }),
				withUsher: true,
			});
		});

		after(async () => {
			await server?.close();
			mock.restoreAll();
			await setUpSecuredEngine();
		});

		test("is a value ES_USER cannot read, since its role reaches no part of the enforced catalogue's index", async () => {
			const esUser = await clientAs('esUser');

			await assert.rejects(
				esUser.indices.getMapping({ index: SECURED_INDICES.enforced }),
				(error: { meta?: { statusCode?: unknown } }) => error?.meta?.statusCode === 403,
			);
		});

		test("serves a granted principal exactly the enforced catalogue's records it may see", async () => {
			const { body, status } = await hitsQuery(server, ENFORCED_CATALOGUE, GRANTED_PRINCIPAL);

			assert.equal(status, 200, JSON.stringify(body));
			assert.deepEqual(namesOf(body), [...ROWS.everyGrant.visible].sort());
		});

		test('serves the catalogue with no declaration whose index declares "usher": "unprotected"', async () => {
			const { body, status } = await hitsQuery(server, OPEN_CATALOGUE);

			assert.equal(status, 200, JSON.stringify(body));
			assert.deepEqual(
				namesOf(body),
				OPEN_RECORDS.map(({ name }) => name),
			);
		});

		test('logs no refusal, no unread value and no unset one', () => {
			assert.deepEqual(
				lines.filter(({ event }) =>
					[
						'access_enforcement.catalogue_refused',
						'access_enforcement.usher_marker_unread',
						'access_enforcement.usher_marker_unset',
					].includes(String(event)),
				),
				[],
			);
		});
	},
);

suite(
	'a catalogue whose index declares "usher": "protected", with ES_USER\'s role reaching its indices',
	{ concurrency: false, skip: SKIP },
	() => {
		const lines: EventLine[] = [];
		let server: SecuredServer;

		before(async () => {
			// Given ES_USER's role reaching both of the enforced catalogue's indices, and its index marked protected
			await widenEsUserRole(['testing-secured-enf*']);
			await setUsherValue(SECURED_INDICES.enforced, 'protected');
			captureEventLines(lines);

			// When an enforcing server starts
			server = await startSecuredServer({
				catalogueConfigsPath: await writeSecuredCatalogues({ declareOpen: true, enforced: true }),
				withUsher: true,
			});
		});

		after(async () => {
			await server?.close();
			mock.restoreAll();
			await setUpSecuredEngine();
		});

		test('fails the catalogue as access_enforcement_refused, serving none of its records, while the other serves', async () => {
			const [refused, open] = await Promise.all([
				hitsQuery(server, ENFORCED_CATALOGUE, GRANTED_PRINCIPAL),
				hitsQuery(server, OPEN_CATALOGUE),
			]);

			assert.equal(refused.status, 404, refused.text);
			assert.equal(errorCodeOf(refused.body), 'access_enforcement_refused', refused.text);
			assert.deepEqual(namesOf(refused.body), []);
			assert.deepEqual(
				namesOf(open.body),
				OPEN_RECORDS.map(({ name }) => name),
			);
		});

		test('logs the refusal under its rule, naming each index ES_USER can read', () => {
			assert.deepEqual(
				lines
					.filter(({ event }) => event === 'access_enforcement.catalogue_refused')
					.map(({ catalogue, indices, level, rule }) => [
						level,
						catalogue,
						rule,
						[...(indices ?? [])].sort(),
					]),
				[
					[
						'error',
						ENFORCED_CATALOGUE,
						'marked_protected_readable_with_es_user',
						[SECURED_INDICES.enforced, SECURED_INDICES.enforcedSets],
					],
				],
			);
		});
	},
);

suite(
	'a catalogue with an auth.json whose index declares "usher": "unprotected"',
	{ concurrency: false, skip: SKIP },
	() => {
		const lines: EventLine[] = [];
		let server: SecuredServer;

		before(async () => {
			await setUsherValue(SECURED_INDICES.enforced, 'unprotected');
			captureEventLines(lines);

			server = await startSecuredServer({
				catalogueConfigsPath: await writeSecuredCatalogues({ declareOpen: true, enforced: true }),
				withUsher: true,
			});
		});

		after(async () => {
			await server?.close();
			mock.restoreAll();
			await setUpSecuredEngine();
		});

		test('fails the catalogue as access_enforcement_refused, logging the rule it breaks', async () => {
			const refused = await hitsQuery(server, ENFORCED_CATALOGUE, GRANTED_PRINCIPAL);

			assert.equal(refused.status, 404, refused.text);
			assert.equal(errorCodeOf(refused.body), 'access_enforcement_refused', refused.text);
			assert.deepEqual(
				lines
					.filter(({ event }) => event === 'access_enforcement.catalogue_refused')
					.map(({ catalogue, rule }) => [catalogue, rule]),
				[[ENFORCED_CATALOGUE, 'marked_unprotected_with_auth_json']],
			);
		});
	},
);
