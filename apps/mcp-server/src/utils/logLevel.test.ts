import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { getLogLevel, logLevelSchema } from '#utils/logLevel.js';

suite('getLogLevel', () => {
	test('returns the level named by LOG_LEVEL when it is valid', () => {
		// Given LOG_LEVEL is set to a valid level
		const env = { LOG_LEVEL: 'debug' };

		// When the level is read
		const level = getLogLevel(env);

		// Then that level is returned
		assert.equal(level, 'debug');
	});

	test('returns info when LOG_LEVEL is absent', () => {
		// Given LOG_LEVEL is not set
		const env = {};

		// When the level is read
		const level = getLogLevel(env);

		// Then the default is returned
		assert.equal(level, 'info');
	});

	test('returns info when LOG_LEVEL is invalid, so the logger does not throw at import', () => {
		// Given LOG_LEVEL holds a value outside the allowed levels
		const env = { LOG_LEVEL: 'verbose' };

		// When the level is read
		const level = getLogLevel(env);

		// Then the default is returned rather than an error
		assert.equal(level, 'info');
	});
});

suite('logLevelSchema', () => {
	test('refuses a value outside the allowed levels with a message naming the variable', () => {
		// Given a value outside the allowed levels
		const value = 'verbose';

		// When the schema parses it
		const result = logLevelSchema.safeParse(value);

		// Then the parse fails with the message that names LOG_LEVEL and its allowed values
		assert.equal(result.success, false);
		assert.equal(
			result.error?.issues[0]?.message,
			'LOG_LEVEL must be one of: trace, debug, info, warn, error, fatal',
		);
	});
});
