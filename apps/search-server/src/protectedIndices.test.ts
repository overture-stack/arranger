import assert from 'node:assert/strict';
import { suite, test, type TestContext } from 'node:test';

import { ACCESS_ENFORCEMENT_REFUSED_ERROR_NAME, type SearchClient } from '@overture-stack/arranger-graphql-router';

import type { CataloguesMap } from '#configs/types/index.js';

import { eventNameOf } from './eventLines.fixture.js';
import {
	checkIndexProtection,
	checkUsherMarker,
	refuseSetsIndexSharedAcrossEnforcement,
	setsIndicesOf,
	withProtectedSearchAccount,
} from './protectedIndices.js';

const PROTECTED_ACCOUNT = { kind: 'present', password: 'not-a-real-password', username: 'arranger-protected' } as const;

suite('the indices a catalogue keeps its saved sets in', () => {
	test('is its own sets index where configured, whatever the legacy shared one', () => {
		assert.deepEqual(
			setsIndicesOf('donor', { enableSets: true, sets: { index: 'donor-sets', legacySharedIndex: 'shared' } }),
			['donor-sets'],
		);
	});

	test('is the legacy shared index and the default where none is configured, since either may be resolved', () => {
		assert.deepEqual(setsIndicesOf('donor', { enableSets: true, sets: { legacySharedIndex: 'shared' } }), [
			'shared',
			'arranger-sets-donor',
		]);
	});

	test('is none with saved sets off', () => {
		assert.deepEqual(setsIndicesOf('donor', { sets: { index: 'donor-sets' } }), []);
	});
});

suite("an enforced catalogue's saved-sets index shared with one not enforced", () => {
	const decide = (catalogs: CataloguesMap) =>
		refuseSetsIndexSharedAcrossEnforcement({ catalogs, enforced: ['donor'] });

	test('refuses startup for a configured index both name, naming the index and both catalogues', () => {
		assert.throws(
			() =>
				decide({
					donor: { enableSets: true, sets: { index: 'shared-sets' } },
					open: { enableSets: true, sets: { index: 'shared-sets' } },
				}),
			{ message: /"shared-sets", of catalogue "donor" and of catalogue "open"/u },
		);
	});

	test('refuses startup for the legacy shared index both may resolve to', () => {
		assert.throws(
			() =>
				decide({
					donor: { enableSets: true, sets: { legacySharedIndex: 'arranger-sets' } },
					open: { enableSets: true, sets: { legacySharedIndex: 'arranger-sets' } },
				}),
			{ message: /"arranger-sets", of catalogue "donor" and of catalogue "open"/u },
		);
	});

	test('starts where each keeps its own, or where the other has saved sets off', () => {
		assert.doesNotThrow(() =>
			decide({
				donor: { enableSets: true, sets: { index: 'donor-sets' } },
				open: { enableSets: true, sets: { index: 'open-sets' } },
				quiet: { sets: { index: 'donor-sets' } },
			}),
		);
	});
});

suite('reading an enforced catalogue with the protected search account', () => {
	test("gives the enforced catalogue the account's credentials, and leaves every other catalogue on ES_USER", () => {
		const catalogs = withProtectedSearchAccount(
			{ donor: { esPass: 'es-pass', esUser: 'es-user' }, open: { esPass: 'es-pass', esUser: 'es-user' } },
			['donor'],
			PROTECTED_ACCOUNT,
		);

		assert.deepEqual(catalogs, {
			donor: { esPass: PROTECTED_ACCOUNT.password, esUser: PROTECTED_ACCOUNT.username },
			open: { esPass: 'es-pass', esUser: 'es-user' },
		});
	});

	test('leaves every catalogue on ES_USER where the account is unset', () => {
		const catalogs = { donor: { esUser: 'es-user' } };

		assert.equal(withProtectedSearchAccount(catalogs, ['donor'], { kind: 'absent' }), catalogs);
	});
});

suite("checking at startup that an enforced catalogue's indices are protected", () => {
	const CATALOGS: CataloguesMap = {
		donor: { enableSets: true, esIndex: 'donor-index', sets: { index: 'donor-sets' } },
		open: { esIndex: 'open-index' },
	};

	/** A client whose reads each answer as `answer` does, recording the index of each. */
	const clientAnswering = (answer: () => Promise<unknown>) => {
		const reads: unknown[] = [];
		const client = {
			search: ({ index }: { index: string }) => {
				reads.push(index);
				return answer();
			},
		} as unknown as SearchClient;
		return { client, reads };
	};

	const rejectingWith = (statusCode?: number) => () =>
		Promise.reject(Object.assign(new Error('refused'), statusCode === undefined ? {} : { meta: { statusCode } }));

	/** Each warning's event and fields, as JSON lines. */
	const warningsOf = (calls: { arguments: unknown[] }[]) =>
		calls
			.filter(({ arguments: args }) => eventNameOf(args) !== undefined)
			.map(({ arguments: args }) => JSON.parse(String(args[0])) as Record<string, unknown>);

	test('warns of each index ES_USER can read, naming the catalogue and the index, and that the account is unset', async (context) => {
		const warn = context.mock.method(console, 'warn', () => undefined);
		const { client, reads } = clientAnswering(() => Promise.resolve({ body: {} }));

		await checkIndexProtection({
			account: { kind: 'absent' },
			catalogs: CATALOGS,
			enforced: ['donor'],
			esClient: client,
		});

		assert.deepEqual(reads.sort(), ['donor-index', 'donor-sets']);
		const warnings = warningsOf(warn.mock.calls);
		assert.deepEqual(warnings.map(({ catalogue, event, index }) => [event, catalogue, index]).sort(), [
			['access_enforcement.index_unprotected', 'donor', 'donor-index'],
			['access_enforcement.index_unprotected', 'donor', 'donor-sets'],
		]);
		warnings.forEach(({ message }) => assert.match(String(message), /SEARCH_ENGINE_PROTECTED_USER is unset/u));
	});

	test('warns without naming the account as unset where it is set', async (context) => {
		const warn = context.mock.method(console, 'warn', () => undefined);
		const { client } = clientAnswering(() => Promise.resolve({ body: {} }));

		await checkIndexProtection({
			account: PROTECTED_ACCOUNT,
			catalogs: CATALOGS,
			enforced: ['donor'],
			esClient: client,
		});

		const warnings = warningsOf(warn.mock.calls);
		assert.equal(warnings.length, 2);
		warnings.forEach(({ message }) => {
			assert.doesNotMatch(String(message), /unset/u);
			assert.doesNotMatch(String(message), new RegExp(PROTECTED_ACCOUNT.password, 'u'));
		});
	});

	[401, 403].forEach((statusCode) => {
		test(`passes silently where the engine refuses ES_USER the read with ${statusCode}`, async (context) => {
			const warn = context.mock.method(console, 'warn', () => undefined);
			const { client } = clientAnswering(rejectingWith(statusCode));

			await checkIndexProtection({
				account: PROTECTED_ACCOUNT,
				catalogs: CATALOGS,
				enforced: ['donor'],
				esClient: client,
			});

			assert.deepEqual(warningsOf(warn.mock.calls), []);
		});
	});

	test('logs an index that does not exist at info, as unchecked with status 404, warning of nothing', async (context) => {
		const warn = context.mock.method(console, 'warn', () => undefined);
		const info = context.mock.method(console, 'info', () => undefined);
		const { client } = clientAnswering(rejectingWith(404));

		await checkIndexProtection({
			account: PROTECTED_ACCOUNT,
			catalogs: CATALOGS,
			enforced: ['donor'],
			esClient: client,
		});

		assert.deepEqual(warningsOf(warn.mock.calls), []);
		const lines = warningsOf(info.mock.calls);
		assert.deepEqual(lines.map(({ event, index, level, status }) => [event, level, index, status]).sort(), [
			['access_enforcement.index_protection_unchecked', 'info', 'donor-index', '404'],
			['access_enforcement.index_protection_unchecked', 'info', 'donor-sets', '404'],
		]);
		lines.forEach(({ message }) => assert.match(String(message), /does not exist/u));
	});

	[
		{ expected: '500', reject: rejectingWith(500) },
		{ expected: 'no answer', reject: rejectingWith() },
	].forEach(({ expected, reject }) => {
		test(`warns that the check could not run where the read fails with ${expected}, never reading it as passed`, async (context) => {
			const warn = context.mock.method(console, 'warn', () => undefined);
			const { client } = clientAnswering(reject);

			await checkIndexProtection({
				account: PROTECTED_ACCOUNT,
				catalogs: CATALOGS,
				enforced: ['donor'],
				esClient: client,
			});

			assert.deepEqual(
				warningsOf(warn.mock.calls)
					.map(({ event, index, status }) => [event, index, status])
					.sort(),
				[
					['access_enforcement.index_protection_unchecked', 'donor-index', expected],
					['access_enforcement.index_protection_unchecked', 'donor-sets', expected],
				],
			);
		});
	});

	test('checks only enforced catalogues', async (context) => {
		context.mock.method(console, 'warn', () => undefined);
		const { client, reads } = clientAnswering(() => Promise.resolve({ body: {} }));

		await checkIndexProtection({ account: PROTECTED_ACCOUNT, catalogs: CATALOGS, enforced: [], esClient: client });

		assert.deepEqual(reads, []);
	});
});

suite("checking a catalogue's usher value as its router builds", () => {
	const CONFIGS: CataloguesMap[string] = { enableSets: true, esIndex: 'donors', sets: { index: 'donors-sets' } };

	/** Each JSON event line logged at any level, as its fields. */
	const eventsLogged = (context: TestContext) => {
		const calls = (['error', 'info', 'warn'] as const).map((level) =>
			context.mock.method(console, level, () => undefined),
		);

		return () =>
			calls
				.flatMap((method) => method.mock.calls)
				.filter(({ arguments: args }) => eventNameOf(args) !== undefined)
				.map(({ arguments: args }) => JSON.parse(String(args[0])) as Record<string, unknown>);
	};

	/** An ES_USER client whose reads answer as `answerFor` says for each index, recording each index read. */
	const esUserAnswering = (answerFor: (index: string) => Promise<unknown>) => {
		const reads: string[] = [];
		const client = {
			search: ({ index }: { index: string }) => {
				reads.push(index);
				return answerFor(index);
			},
		} as unknown as SearchClient;
		return { client, reads };
	};

	const refusedWith = (statusCode: number) => () =>
		Promise.reject(Object.assign(new Error('refused'), { meta: { statusCode } }));

	/** Runs the check over indices declaring `metaByIndex`, recording the outcome it reports, and settles to its error. */
	const check = async ({
		access = 'enforced',
		esClient = esUserAnswering(refusedWith(403)).client,
		metaByIndex = { donors: { usher: 'protected' } },
		protectedAccountSet = true,
		readMappingMeta = async () => metaByIndex,
	}: {
		access?: 'enforced' | 'unconfigured' | 'unenforced';
		esClient?: SearchClient;
		metaByIndex?: Record<string, unknown>;
		protectedAccountSet?: boolean;
		readMappingMeta?: () => Promise<Record<string, unknown>>;
	} = {}) => {
		const outcomes: string[] = [];
		const error = await checkUsherMarker({
			access,
			catalogueId: 'donor',
			configs: CONFIGS,
			esClient,
			onMarker: (outcome) => outcomes.push(outcome),
			probe: { readMappingMeta },
			protectedAccountSet,
		}).then(
			() => undefined,
			(rejection: unknown) => rejection,
		);

		return { error, outcomes };
	};

	const assertRefused = (error: unknown, events: Record<string, unknown>[], rule: string) => {
		assert.ok(error instanceof Error, 'the catalogue was not failed');
		assert.equal(error.name, ACCESS_ENFORCEMENT_REFUSED_ERROR_NAME);
		const refusals = events.filter(({ event }) => event === 'access_enforcement.catalogue_refused');
		assert.deepEqual(
			refusals.map(({ catalogue, level, rule: loggedRule }) => [level, catalogue, loggedRule]),
			[['error', 'donor', rule]],
		);
		assert.equal(refusals[0]?.message, error.message);
	};

	test('serves a protected, enforced catalogue whose every index the engine refuses ES_USER with 403, reading each', async (context) => {
		// Given an alias over two indices, both protected, and ES_USER refused everywhere
		const events = eventsLogged(context);
		const { client, reads } = esUserAnswering(refusedWith(403));

		// When the check runs
		const { error, outcomes } = await check({
			esClient: client,
			metaByIndex: { 'donors-v1': { usher: 'protected' }, 'donors-v2': { usher: 'protected' } },
		});

		// Then the catalogue is served, every name it may read was tried, and nothing was logged
		assert.equal(error, undefined);
		assert.deepEqual(outcomes, ['protected']);
		assert.deepEqual(reads.sort(), ['donors', 'donors-sets', 'donors-v1', 'donors-v2']);
		assert.deepEqual(events(), []);
	});

	test('fails a protected, enforced catalogue when ES_USER can read one of its indices, naming that index', async (context) => {
		// Given ES_USER answered on the saved-sets index alone
		const events = eventsLogged(context);
		const { client } = esUserAnswering((index) =>
			index === 'donors-sets' ? Promise.resolve({ body: {} }) : refusedWith(403)(),
		);

		// When the check runs
		const { error } = await check({ esClient: client });

		// Then the catalogue fails under its rule, naming the readable index and no other
		assertRefused(error, events(), 'marked_protected_readable_with_es_user');
		assert.deepEqual(events().find(({ event }) => event === 'access_enforcement.catalogue_refused')?.indices, [
			'donors-sets',
		]);

		// And, the index being a saved-sets index, it offers one of the catalogue's own beside narrowing ES_USER's role
		assert.match(
			error instanceof Error ? error.message : '',
			/Narrow ES_USER's role.*give the catalogue a saved-sets index of its own instead, with "sets": \{ "index": \.\.\. \}/u,
		);
	});

	test("offers no saved-sets index of the catalogue's own when only its records index can be read with ES_USER", async (context) => {
		eventsLogged(context);
		const { client } = esUserAnswering((index) =>
			index === 'donors' ? Promise.resolve({ body: {} }) : refusedWith(403)(),
		);

		const { error } = await check({ esClient: client });

		assert.ok(error instanceof Error);
		assert.match(error.message, /Narrow ES_USER's role/u);
		assert.doesNotMatch(error.message, /saved-sets index of its own/u);
	});

	[404, 500].forEach((statusCode) => {
		test(`fails a protected, enforced catalogue when ES_USER's read fails with ${statusCode}, which confirms nothing`, async (context) => {
			const events = eventsLogged(context);
			const { client } = esUserAnswering((index) =>
				index === 'donors-sets' ? refusedWith(statusCode)() : refusedWith(403)(),
			);

			const { error } = await check({ esClient: client });

			assertRefused(error, events(), 'marked_protected_unconfirmed');
		});
	});

	test('fails a protected, enforced catalogue with the protected account unset, reading nothing with ES_USER', async (context) => {
		const events = eventsLogged(context);
		const { client, reads } = esUserAnswering(refusedWith(403));

		const { error } = await check({ esClient: client, protectedAccountSet: false });

		assertRefused(error, events(), 'marked_protected_without_protected_account');
		assert.deepEqual(reads, []);
	});

	test('fails a protected catalogue with no auth.json', async (context) => {
		const events = eventsLogged(context);

		const { error, outcomes } = await check({ access: 'unenforced' });

		assertRefused(error, events(), 'marked_protected_without_auth_json');
		assert.deepEqual(outcomes, ['protected']);
	});

	(['enforced', 'unconfigured'] as const).forEach((access) => {
		test(`fails an unprotected catalogue with an auth.json, ${access}`, async (context) => {
			const events = eventsLogged(context);

			const { error } = await check({ access, metaByIndex: { donors: { usher: 'unprotected' } } });

			assertRefused(error, events(), 'marked_unprotected_with_auth_json');
		});
	});

	test('serves an unprotected catalogue with no auth.json, reading nothing with ES_USER, and logs nothing', async (context) => {
		const events = eventsLogged(context);
		const { client, reads } = esUserAnswering(() => Promise.resolve({ body: {} }));

		const { error, outcomes } = await check({
			access: 'unenforced',
			esClient: client,
			metaByIndex: { donors: { usher: 'unprotected' } },
		});

		assert.equal(error, undefined);
		assert.deepEqual(outcomes, ['unprotected']);
		assert.deepEqual(reads, []);
		assert.deepEqual(events(), []);
	});

	(['enforced', 'unconfigured', 'unenforced'] as const).forEach((access) => {
		test(`serves an unset catalogue, ${access}, warning once that its value is unset, naming the catalogue and index`, async (context) => {
			const events = eventsLogged(context);
			const { client, reads } = esUserAnswering(() => Promise.resolve({ body: {} }));

			const { error, outcomes } = await check({ access, esClient: client, metaByIndex: { donors: undefined } });

			assert.equal(error, undefined);
			assert.deepEqual(outcomes, ['unset']);
			assert.deepEqual(reads, []);
			assert.deepEqual(
				events().map(({ catalogue, event, indices, level }) => [level, event, catalogue, indices]),
				[['warn', 'access_enforcement.usher_marker_unset', 'donor', ['donors']]],
			);
		});
	});

	test('fails a catalogue whose usher value is invalid, reporting it as invalid', async (context) => {
		const events = eventsLogged(context);

		const { error, outcomes } = await check({ metaByIndex: { donors: { Usher: 'protected' } } });

		assertRefused(error, events(), 'usher_marker_invalid');
		assert.deepEqual(outcomes, ['invalid']);
		assert.match(error instanceof Error ? error.message : '', /"Usher"/u);
	});

	test("fails a catalogue whose mapping's _meta cannot be read, with the engine's own error, reporting no value", async (context) => {
		// Given the engine refusing the read
		const events = eventsLogged(context);
		const engineError = Object.assign(new Error('refused'), { meta: { statusCode: 403 } });

		// When the check runs
		const { error, outcomes } = await check({ readMappingMeta: () => Promise.reject(engineError) });

		// Then the catalogue fails with the engine's error, logged as unread, and no value is recorded
		assert.equal(error, engineError);
		assert.deepEqual(outcomes, []);
		assert.deepEqual(
			events().map(({ catalogue, event, level }) => [level, event, catalogue]),
			[['error', 'access_enforcement.usher_marker_unread', 'donor']],
		);
	});
});
