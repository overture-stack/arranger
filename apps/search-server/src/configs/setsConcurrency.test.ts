import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { setsDefaults } from '@overture-stack/arranger-types/configs/constants';

import { maxConcurrentSearchesOf, refuseMalformedSetsCaps } from './setsConcurrency.js';
import type { CataloguesMap } from './types/index.js';

const catalogueWithCap = (maxConcurrentSearches: unknown) =>
	({ sets: { maxConcurrentSearches } }) as unknown as CataloguesMap[string];

suite("a catalogue's cap on concurrent saved-set searches", () => {
	test('is 5 where the catalogue sets no cap', () => {
		assert.equal(setsDefaults.MAX_CONCURRENT_SEARCHES, 5);
		assert.equal(maxConcurrentSearchesOf('donor', { sets: {} }), 5);
		assert.equal(maxConcurrentSearchesOf('donor', {}), 5);
	});

	test('is the configured cap where it is a positive integer', () => {
		assert.equal(maxConcurrentSearchesOf('donor', catalogueWithCap(3)), 3);
		assert.equal(maxConcurrentSearchesOf('donor', catalogueWithCap(1)), 1);
	});

	test('is refused at startup, naming the key, when it is not a positive integer', () => {
		for (const value of [0, -1, 2.5, '7', null, Number.NaN]) {
			assert.throws(
				() => maxConcurrentSearchesOf('donor', catalogueWithCap(value)),
				(error: Error) => {
					assert.match(error.message, /sets\.maxConcurrentSearches/);
					assert.match(error.message, /must be a positive integer/);
					assert.match(error.message, /donor/);
					assert.equal(error.message.includes(String(value)), false);

					return true;
				},
			);
		}
	});

	test('logs a refused cap under configs.startup_refused, naming the catalogue and the key', (context) => {
		// Given a catalogue whose cap is 7.5, with console.error captured
		const errors = context.mock.method(console, 'error', () => undefined);

		// When the cap is read, Then it is refused, and the refusal is logged under the configuration event
		assert.throws(() => maxConcurrentSearchesOf('donor', catalogueWithCap(7.5)));
		const [line] = errors.mock.calls.map(({ arguments: args }) => String(args[0]));
		const logged = JSON.parse(line ?? '{}') as Record<string, unknown>;

		assert.equal(logged['event'], 'configs.startup_refused');
		assert.equal(logged['catalogue'], 'donor');
		assert.equal(logged['key'], 'sets.maxConcurrentSearches');

		// And the refused value appears nowhere in the logged line
		assert.equal(String(line).includes('7.5'), false);
	});

	test('refuses startup for the first catalogue whose cap is not a positive integer, and no other', () => {
		assert.doesNotThrow(() =>
			refuseMalformedSetsCaps({ donor: catalogueWithCap(2), records: catalogueWithCap(undefined) }),
		);
		assert.throws(
			() => refuseMalformedSetsCaps({ donor: catalogueWithCap(2), records: catalogueWithCap(0) }),
			/records.*sets\.maxConcurrentSearches/s,
		);
	});
});
