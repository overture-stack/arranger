import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import type { BridgeEventData, BridgeLogger } from '@overture-stack/usher-bridge--express';

import { createBridgeLogger } from './index.js';

/**
 * The logger shim writes each line in the GraphQL router's line shape: one JSON object per line holding
 * the event's own fields unchanged, then the event's name, the level and the write time.
 */

/**
 * Asserts `line` is `fields` as logged at `level` under `event`: every field unchanged except `time`, which is the
 * line's write time, an ISO timestamp.
 */
const assertLineOf = (line: string | undefined, fields: Record<string, unknown>, event: string, level: string) => {
	const { time, ...logged } = JSON.parse(line ?? 'null') as Record<string, unknown>;
	const expected = Object.fromEntries(Object.entries(fields).filter(([field]) => field !== 'time'));

	assert.equal(new Date(String(time)).toISOString(), time);
	assert.deepEqual(logged, { ...expected, event, level });
};

/** A Bridge event as the Bridge hands its logger: a CloudEvents envelope, and its type as the message. */
const bridgeEvent = (type: string) => ({
	data: { actorId: null, actorType: 'system', reason: 'eventSourceEmpty' },
	id: '9b2f4c1e-0d3a-4e6b-8f5a-2c7d1e9a0b34',
	severity: 'critical',
	source: 'https://search.example.org/usher-bridge',
	specversion: '1.0',
	time: '2026-10-06T21:00:00.000Z',
	type,
});

/**
 * A Bridge event as the Bridge's event log builds it: its fields inside `data` beside the actor, logged at
 * the level its severity maps to, with its type as the message.
 */
const envelopeOf = <Name extends keyof BridgeEventData>(
	name: Name,
	data: BridgeEventData[Name],
	severity: 'critical' | 'error' | 'warning',
) => ({
	data: { actorId: null, actorType: 'system', ...data },
	id: '4c1e9b2f-3a0d-4b6e-9f5a-7d1e2c9a0b34',
	severity,
	source: 'https://search.example.org/usher-bridge',
	specversion: '1.0',
	time: '2026-10-21T09:00:00.000Z',
	type: `bio.overture.${name}`,
});

/** The level the Bridge logs each severity at. */
const LEVEL_OF_SEVERITY: Readonly<Record<'critical' | 'error' | 'warning', keyof BridgeLogger>> = {
	critical: 'error',
	error: 'error',
	warning: 'warn',
};

suite('the logger shim', () => {
	for (const level of ['error', 'warn', 'info'] as const) {
		test(`writes a bridge event at ${level} at that level, with the event's fields unchanged`, () => {
			// Given the shim, writing to a recorder
			const written: string[] = [];
			const logger = createBridgeLogger({ write: (line: string) => written.push(line) });
			const event = bridgeEvent('bio.overture.bridge.startRefusal');

			// When the Bridge logs an event at this level
			logger[level](event, event.type);

			// Then one line holds the envelope's fields, with the event's name, the level and the write time replacing any of the same name
			assert.equal(written.length, 1);
			assertLineOf(written[0], event, event.type, level);
		});
	}

	for (const event of [
		envelopeOf(
			'category.unknown',
			{ catalogue: 'records', category: 'resource.reef-elders', resourceId: 'REEF_ARCHIVE' },
			'warning',
		),
		envelopeOf('category.unknown', { catalogue: 'records', category: 'global.embargoed' }, 'warning'),
		envelopeOf(
			'category.unmapped',
			{ catalogue: 'records', category: 'resource.reef-elders', resourceId: 'REEF_ARCHIVE' },
			'error',
		),
		envelopeOf('category.unmapped', { catalogue: 'records', category: 'global.embargoed' }, 'critical'),
		envelopeOf('catalogue.renderingMismatch', { capability: 'record.view', catalogue: 'records' }, 'critical'),
		envelopeOf('catalogue.renderingMismatch', { capability: 'artifact.create', catalogue: 'records' }, 'critical'),
		envelopeOf(
			'catalogue.filterLimit',
			{ capability: 'record.view', catalogue: 'records', filterClauseLimit: 1024 },
			'error',
		),
		envelopeOf(
			'catalogue.filterLimit',
			{ capability: 'artifact.create', catalogue: 'records', filterClauseLimit: 1024 },
			'error',
		),
	]) {
		const scope = 'resourceId' in event.data ? ', scoped to a resource' : '';
		const capability = 'capability' in event.data ? `, for the ${event.data.capability} capability` : '';
		test(`writes the bridge's ${event.type} event${scope}${capability} with every field it carries`, () => {
			// Given the shim, writing to a recorder
			const written: string[] = [];
			const logger = createBridgeLogger({ write: (line: string) => written.push(line) });
			const level = LEVEL_OF_SEVERITY[event.severity];

			// When the Bridge logs the event at the level its severity maps to
			logger[level](event, event.type);

			// Then one line holds the event whole, its data and resource included, at that level
			assert.equal(written.length, 1);
			assertLineOf(written[0], event, event.type, level);
		});
	}

	test("keeps the line's own event, level and time when an event carries fields of those names", () => {
		// Given the shim, and an event whose own fields are named event, level, message and time
		const written: string[] = [];
		const logger = createBridgeLogger({ write: (line: string) => written.push(line) });

		// When the event is logged at warn
		logger.warn(
			{ event: 'forged', level: 'error', message: 'a field of its own', reason: 'kept', time: 'never' },
			'access_enforcement.unavailable',
		);

		// Then the line's event, level and time are its own, and the event's other fields are kept
		const line = JSON.parse(written[0] ?? 'null') as Record<string, unknown>;
		assert.deepEqual(
			[line['event'], line['level'], line['message'], line['reason']],
			['access_enforcement.unavailable', 'warn', 'a field of its own', 'kept'],
		);
		assert.notEqual(line['time'], 'never');
	});

	test('writes each line as one line, so a log collector never splits an event', () => {
		// Given the shim, and an event whose fields hold a line break
		const written: string[] = [];
		const logger = createBridgeLogger({ write: (line: string) => written.push(line) });

		// When the event is logged
		logger.info({ note: 'first\nsecond' }, 'access_enforcement.permitted');

		// Then the written line holds no line break of its own
		assert.equal(written.length, 1);
		assert.equal(written[0]?.includes('\n'), false);
	});
});
