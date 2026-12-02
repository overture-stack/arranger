import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import type { SearchClient } from '@overture-stack/arranger-graphql-router';

import type { CataloguesMap } from '#configs/types/index.js';

import { eventNameOf } from './eventLines.fixture.js';
import {
	checkIndexProtection,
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
