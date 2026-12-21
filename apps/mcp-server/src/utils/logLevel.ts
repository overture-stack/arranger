import { z as zod } from 'zod';

/**
 * Zod schema for `LOG_LEVEL`. An unset value defaults to `info`, and any value outside the list is refused with a
 * message that names the variable and the allowed levels.
 */
export const logLevelSchema = zod
	.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'], {
		error: 'LOG_LEVEL must be one of: trace, debug, info, warn, error, fatal',
	})
	.optional()
	.default('info');

/** A log level the `LOG_LEVEL` variable may take. */
export type LogLevel = zod.infer<typeof logLevelSchema>;

/**
 * Reads the log level from the environment: the one config seam for `LOG_LEVEL` before the rest of the config is read,
 * since loggers are built as their modules load.
 *
 * An absent value gives `info`. An invalid value also gives `info`, rather than throwing: config validation reports
 * the invalid value and exits at startup, so the logger never throws at import on a bad value.
 *
 * @param env - The environment to read `LOG_LEVEL` from; `process.env` unless a test gives its own.
 * @returns The validated log level, or `info` when the variable is absent or invalid.
 */
export const getLogLevel = (env: Readonly<Record<string, string | undefined>> = process.env): LogLevel => {
	const result = logLevelSchema.safeParse(env.LOG_LEVEL);
	return result.success ? result.data : 'info';
};
