import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import pretty from 'pino-pretty';

import { getLogLevel } from '#utils/logLevel.js';

/** The two output formats a log stream can take. */
export type LogFormat = 'json' | 'pretty';

/**
 * Chooses the log format from whether stderr is attached to a terminal.
 *
 * A terminal gets `pino-pretty`'s colourized, human-readable lines. Anything else, such as a container runtime's log
 * collector, gets pino's JSON lines, which log tooling can parse. A multi-line pretty block in a pod log cannot be
 * parsed, so the choice has to follow where the output goes rather than being fixed.
 *
 * @param isTerminal - Whether stderr is a terminal, normally `process.stderr.isTTY`.
 * @returns `'pretty'` when stderr is a terminal, otherwise `'json'`.
 */
export const resolveLogFormat = (isTerminal: boolean): LogFormat => (isTerminal ? 'pretty' : 'json');

/**
 * Creates the destination for a log format. Both write to stderr, to keep stdout clean for the MCP STDIO transport.
 * Pino writes to stdout by default, so the JSON destination names stderr explicitly.
 *
 * @param format - The output format to write.
 * @returns A stream that writes the given format to stderr.
 */
const createStream = (format: LogFormat): DestinationStream => {
	if (format === 'pretty') {
		return pretty({
			colorize: true,
			translateTime: 'UTC:yyyy-mm-dd"T"HH:MM:ss.l"Z"', // UTC time with ISO format, e.g., 2024-06-01T12:00:00.000Z
			ignore: 'pid,hostname',
			destination: 2, // stderr
		});
	}
	return pino.destination({ dest: 2, sync: true }); // stderr
};

/**
 * The logger options for a log format. Every logger is named `mcp-server`, at the level `LOG_LEVEL` sets. JSON lines
 * carry the level's name and an ISO 8601 time, as the GraphQL router's event lines do, so one log query covers both
 * apps; pretty output keeps pino's own fields, which `pino-pretty` formats.
 *
 * @param format - The output format the logger writes.
 * @returns The options to build a pino logger with.
 */
export const loggerOptionsFor = (format: LogFormat): LoggerOptions => ({
	level: getLogLevel(),
	name: 'mcp-server',
	...(format === 'json'
		? {
				formatters: { level: (label: string) => ({ level: label }) },
				timestamp: pino.stdTimeFunctions.isoTime,
			}
		: {}),
});

/**
 * Creates a pino logger instance with optional module name prefix. If a module name is provided, it will be included
 * as a prefix in all log messages from that logger instance.
 *
 * @param moduleName - Optional name of the module to include as a prefix in log messages.
 * @remarks If no module name is provided, the logger will not include any prefix in log messages.
 * @remarks The format follows whether stderr is a terminal, see `resolveLogFormat`.
 *
 * @returns A pino logger instance, optionally with a module name prefix in log messages.
 *
 * @example
 * ```ts
 * const logger = createLogger('MyModule');
 * logger.info('This is an info message'); // Output: [MyModule] This is an info message
 * ```
 */
export const createLogger = (moduleName?: string): Logger => {
	const format = resolveLogFormat(process.stderr.isTTY === true);
	const logger = pino(loggerOptionsFor(format), createStream(format));

	if (!moduleName) {
		return logger;
	}

	return logger.child(
		{},
		{
			msgPrefix: `[${moduleName}] `,
		},
	);
};

/**
 * Default logger instance without a module name prefix for general use across the application.
 */
const logger = createLogger();

export default logger;
