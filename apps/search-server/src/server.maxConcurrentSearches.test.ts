import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, suite, test } from 'node:test';

import type { SearchClient } from '@overture-stack/arranger-graphql-router';

import { eventNameOf } from './eventLines.fixture.js';

/**
 * The image's startup reading `sets.maxConcurrentSearches` from a catalogue's configs. In a file of its own because the
 * configuration module reads the environment once, when first imported, and the test runner gives each file its own
 * process.
 */
const { default: arrangerServer } = await import('./server.js');

/** An engine that refuses every call, so a catalogue that fails to load still lets the image start. */
const refusing: ProxyHandler<() => unknown> = {
	apply: () => Promise.reject(new Error('connect ECONNREFUSED')),
	get: (_target, property) => (property === 'then' ? undefined : new Proxy(() => undefined, refusing)),
};
const ENGINE_DOWN = new Proxy(() => undefined, refusing) as unknown as SearchClient;

/** A catalogue id no refusal's prose would contain by chance, so a check that it is named cannot pass on wording. */
const CATALOGUE = 'catalogue-m3';

const writeCatalogue = async (root: string, baseJson: Readonly<Record<string, unknown>>): Promise<string> => {
	await mkdir(path.join(root, CATALOGUE), { recursive: true });
	await writeFile(path.join(root, CATALOGUE, 'auth.json'), JSON.stringify({ auth: { kind: 'open' } }));
	await writeFile(
		path.join(root, CATALOGUE, 'base.json'),
		JSON.stringify({
			catalogId: CATALOGUE,
			documentType: 'record',
			esIndex: `testing-cap-${CATALOGUE}`,
			...baseJson,
		}),
	);
	return root;
};

const startImage = (catalogueConfigsPath: string): Promise<Server> =>
	arrangerServer({ catalogueConfigsPath, esClient: ENGINE_DOWN, serverPort: 0 });

const workspace = await mkdtemp(path.join(os.tmpdir(), 'arranger-max-concurrent-'));

suite('search-server image: sets.maxConcurrentSearches at startup', { concurrency: false }, () => {
	after(async () => {
		await rm(workspace, { force: true, recursive: true });
	});

	test('refuses startup naming sets.maxConcurrentSearches, logging the refusal under configs.startup_refused', async (context) => {
		// Given a catalogue whose base.json sets sets.maxConcurrentSearches to 0
		const errors = context.mock.method(console, 'error', () => undefined);
		const configs = await writeCatalogue(path.join(workspace, 'cap-zero'), {
			sets: { maxConcurrentSearches: 0 },
		});

		// When the image starts, Then startup is refused naming the key, and the refusal is logged under its event
		await assert.rejects(startImage(configs), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /sets\.maxConcurrentSearches/);
			assert.match(error.message, new RegExp(CATALOGUE));

			return true;
		});
		assert.ok(errors.mock.calls.some(({ arguments: args }) => eventNameOf(args) === 'configs.startup_refused'));
	});

	test('starts a catalogue whose sets.maxConcurrentSearches is a positive integer', async () => {
		// Given a catalogue whose base.json sets sets.maxConcurrentSearches to 1
		const configs = await writeCatalogue(path.join(workspace, 'cap-one'), {
			sets: { maxConcurrentSearches: 1 },
		});

		// When the image starts, Then it listens
		const server = await startImage(configs);

		try {
			assert.equal(server.listening, true);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});
