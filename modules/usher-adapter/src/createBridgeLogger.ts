import { eventLineOf } from '@overture-stack/arranger-graphql-router/utils';
import type { BridgeLogger } from '@overture-stack/usher-bridge--express';

import type { LineWriter } from './types.js';

type Level = keyof BridgeLogger;

/**
 * A `BridgeLogger` writing each event as one JSON line in the GraphQL router's line shape: the event's
 * fields, then the logger's message argument as `event`, the level and the time, which override any field
 * of the same name. The line's write time therefore replaces a Bridge envelope's own `time`. It never throws, as the
 * Bridge requires of its logger, so a writer that fails loses its line.
 *
 * @param options `write`, called once with each line.
 */
export const createBridgeLogger = ({ write }: { write: LineWriter }): BridgeLogger => {
	const logAt =
		(level: Level) =>
		(fields: object, event: string): void => {
			try {
				write(eventLineOf(event, fields, level));
			} catch {
				// A logger must not throw, so a failing writer drops the line.
			}
		};

	return { error: logAt('error'), info: logAt('info'), warn: logAt('warn') };
};
