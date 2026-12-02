import assert from 'node:assert/strict';
import { after, before, mock, suite, test, type TestContext } from 'node:test';

import { RECORDS } from '../../../modules/usher-adapter/src/testing/index.js';
import type { SearchClient } from '../harness/parity.js';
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
 * Against OpenSearch with its security plugin on, ES_USER reaches none of an enforced catalogue's indices, so a search
 * server reading that catalogue with ES_USER alone serves none of its records: whether the build treats the catalogue
 * as unenforced, as one predating access enforcement does, or enforces it with the protected account unset. Runs only
 * from `scripts/secured-opensearch.ts`, which sets the engine up and this environment, with no protected account.
 */

const engine = securedEngineEnv();
const SKIP = engine ? false : 'SECURED_ES_HOST is unset: run scripts/secured-opensearch.ts';

/** The indices holding protected data: the enforced catalogue's index and its saved-sets index. */
const PROTECTED_INDICES: readonly string[] = [SECURED_INDICES.enforced, SECURED_INDICES.enforcedSets];

/** What a search answered: refused with an HTTP status, or the indices and ids of the hits it returned. */
type SearchOutcome =
	| Readonly<{ kind: 'refused'; status: unknown }>
	| Readonly<{ hits: readonly { id: string; index: string }[]; kind: 'answered' }>;

const searchOutcomeOf = (client: SearchClient, index: string): Promise<SearchOutcome> =>
	client.search({ body: { query: { match_all: {} } }, index, size: 100 }).then(
		({ body }): SearchOutcome => ({
			hits: (body.hits?.hits ?? []).map((hit) => ({ id: String(hit._id), index: String(hit._index) })),
			kind: 'answered',
		}),
		(error: { meta?: { statusCode?: unknown } }): SearchOutcome => ({
			kind: 'refused',
			status: error?.meta?.statusCode,
		}),
	);

/** Asserts no hit of `outcome` comes from a protected index. */
const assertNoProtectedHit = (outcome: SearchOutcome): void => {
	if (outcome.kind === 'answered') {
		assert.deepEqual(
			outcome.hits.filter(({ index }) => PROTECTED_INDICES.includes(index)),
			[],
		);
	}
};

/** The enforced catalogue's record names, each as it would appear quoted in an answer. */
const PROTECTED_NAMES = RECORDS.map(({ name }) => `"${name}"`);

/** Each JSON event line logged while a server starts and serves, as its event, level and message. */
type EventLine = Readonly<{ catalogue?: string; event?: string; level?: string; message?: string; rule?: string }>;

const captureEventLines = (): EventLine[] => {
	const lines: EventLine[] = [];
	(['debug', 'error', 'info', 'log', 'warn'] as const).forEach((level) =>
		mock.method(console, level, (first: unknown) => {
			if (typeof first === 'string' && first.startsWith('{')) {
				lines.push(JSON.parse(first) as EventLine);
			}
		}),
	);
	return lines;
};

suite("ES_USER reading an enforced catalogue's indices directly", { concurrency: false, skip: SKIP }, () => {
	let esUser: SearchClient;

	before(async () => {
		esUser = await clientAs('esUser');
	});

	test("reads the unenforced catalogue's index, so a refusal below is the role's and not a broken account", async () => {
		const outcome = await searchOutcomeOf(esUser, SECURED_INDICES.open);

		assert.equal(outcome.kind, 'answered', JSON.stringify(outcome));
		assert.deepEqual(
			outcome.kind === 'answered' ? outcome.hits.map(({ id }) => id).sort() : [],
			OPEN_RECORDS.map(({ name }) => name),
		);
	});

	PROTECTED_INDICES.forEach((index) => {
		test(`is refused the protected index "${index}" with 403`, async () => {
			assert.deepEqual(await searchOutcomeOf(esUser, index), { kind: 'refused', status: 403 });
		});
	});

	test('is refused, with 403, a name outside its role under which no index exists yet', async () => {
		// The startup check of a protected-marked catalogue reads its saved-sets index before the router creates it, so
		// it relies on the engine refusing a forbidden name whether or not an index exists under it.
		assert.deepEqual(await searchOutcomeOf(esUser, `${SECURED_INDICES.enforcedSets}-not-yet-created`), {
			kind: 'refused',
			status: 403,
		});
	});

	test('gets no protected record through a wildcard pattern covering every index, refused or not', async (context: TestContext) => {
		const outcome = await searchOutcomeOf(esUser, 'testing-secured-*');

		// Which of the two the engine does depends on its do_not_fail_on_forbidden setting; either keeps protected
		// records from ES_USER, and the run reports which.
		context.diagnostic(
			outcome.kind === 'refused'
				? `wildcard refused with ${String(outcome.status)}`
				: `wildcard answered, forbidden indices dropped: ${[...new Set(outcome.hits.map(({ index }) => index))].join(', ')}`,
		);
		assertNoProtectedHit(outcome);
	});
});

suite('a search server reading an enforced catalogue with ES_USER alone', { concurrency: false, skip: SKIP }, () => {
	/** Starts a server over the given configs, runs `check` on what it served and logged, and stops it. */
	const servedBy = async (
		configs: { declareOpen: boolean; enforced: boolean; withUsher: boolean },
		check: (server: SecuredServer, lines: readonly EventLine[]) => Promise<void>,
	): Promise<void> => {
		const lines = captureEventLines();
		const server = await startSecuredServer({
			catalogueConfigsPath: await writeSecuredCatalogues(configs),
			withUsher: configs.withUsher,
		});

		try {
			await check(server, lines);
		} finally {
			await server.close();
			mock.restoreAll();
		}
	};

	after(() => {
		mock.restoreAll();
	});

	test('serves none of its records when the build treats it as unenforced, its catalogue reporting failed, while the unenforced one serves', async () => {
		// Given the catalogue with no auth.json and no Usher, as a build predating access enforcement reads it
		await servedBy({ declareOpen: false, enforced: false, withUsher: false }, async (server) => {
			const [protectedAnswer, openAnswer] = await Promise.all([
				hitsQuery(server, ENFORCED_CATALOGUE),
				hitsQuery(server, OPEN_CATALOGUE),
			]);

			// Then the catalogue failed to load and serves none of its records
			assert.equal(protectedAnswer.status, 404, protectedAnswer.text);
			assert.equal((protectedAnswer.body as { status?: unknown })?.status, 'failed', protectedAnswer.text);
			assert.deepEqual(namesOf(protectedAnswer.body), []);
			PROTECTED_NAMES.forEach((name) =>
				assert.equal(protectedAnswer.text.includes(name), false, protectedAnswer.text),
			);

			// And the catalogue ES_USER may read still serves
			assert.deepEqual(
				namesOf(openAnswer.body),
				OPEN_RECORDS.map(({ name }) => name),
			);
		});
	});

	test('serves a granted principal none of its records when enforced with the protected account unset, and logs no index as readable', async () => {
		// Given the catalogue with its auth.json and Usher, and no SEARCH_ENGINE_PROTECTED_USER in this environment
		await servedBy({ declareOpen: true, enforced: true, withUsher: true }, async (server, lines) => {
			const answer = await hitsQuery(server, ENFORCED_CATALOGUE, GRANTED_PRINCIPAL);

			// Then it is enforced, failed to load reading with ES_USER, and serves the principal nothing
			assert.deepEqual(
				lines.filter(({ event }) => event === 'access_enforcement.catalogues').map(({ message }) => message),
				['access enforcement: 1 enforced, 0 unconfigured, 1 unenforced'],
			);
			assert.equal(answer.status, 404, answer.text);
			assert.deepEqual(namesOf(answer.body), []);
			PROTECTED_NAMES.forEach((name) => assert.equal(answer.text.includes(name), false, answer.text));

			// And no protected index was found readable with ES_USER
			assert.deepEqual(
				lines.filter(({ event }) => event === 'access_enforcement.index_unprotected'),
				[],
			);
		});
	});
});

suite(
	'a catalogue whose index declares "usher": "protected", enforced with the protected account unset and ES_USER reaching its index',
	{ concurrency: false, skip: SKIP },
	() => {
		after(async () => {
			mock.restoreAll();
			await setUpSecuredEngine();
		});

		test('fails the catalogue as access_enforcement_refused, logging the rule it breaks, while the other serves', async () => {
			// Given the enforced catalogue's index marked protected, no SEARCH_ENGINE_PROTECTED_USER, and ES_USER's role
			// reaching the index, so its mapping and usher value can be read with ES_USER at all
			await widenEsUserRole(['testing-secured-enf*']);
			await setUsherValue(SECURED_INDICES.enforced, 'protected');
			const lines = captureEventLines();
			const server = await startSecuredServer({
				catalogueConfigsPath: await writeSecuredCatalogues({ declareOpen: true, enforced: true }),
				withUsher: true,
			});

			try {
				// When both catalogues are read
				const [refused, open] = await Promise.all([
					hitsQuery(server, ENFORCED_CATALOGUE, GRANTED_PRINCIPAL),
					hitsQuery(server, OPEN_CATALOGUE),
				]);

				// Then the protected one failed under its rule, and the other serves
				assert.equal(refused.status, 404, refused.text);
				assert.equal(
					(refused.body as { error?: { code?: unknown } })?.error?.code,
					'access_enforcement_refused',
					refused.text,
				);
				assert.deepEqual(
					lines
						.filter(({ event }) => event === 'access_enforcement.catalogue_refused')
						.map(({ catalogue, rule }) => [catalogue, rule]),
					[[ENFORCED_CATALOGUE, 'marked_protected_without_protected_account']],
				);
				assert.deepEqual(
					namesOf(open.body),
					OPEN_RECORDS.map(({ name }) => name),
				);
			} finally {
				await server.close();
				mock.restoreAll();
			}
		});
	},
);
