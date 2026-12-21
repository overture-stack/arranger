import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import pino from 'pino';

import { loggerOptionsFor, resolveLogFormat } from '#utils/logger.js';

suite('resolveLogFormat', () => {
	test('chooses colourized pretty output when stderr is a terminal', () => {
		// Given stderr is attached to a terminal
		const isTerminal = true;

		// When the format is chosen
		const format = resolveLogFormat(isTerminal);

		// Then a person reading it gets pretty output
		assert.equal(format, 'pretty');
	});

	test('chooses JSON lines when stderr is not a terminal, so a log collector can parse each entry', () => {
		// Given stderr is a pipe or file, as in a container
		const isTerminal = false;

		// When the format is chosen
		const format = resolveLogFormat(isTerminal);

		// Then each entry is one JSON line
		assert.equal(format, 'json');
	});
});

/** The entries a logger built with `options` writes for one warning, each parsed from its line. */
const warningLinesFor = (options: pino.LoggerOptions): Record<string, unknown>[] => {
	const lines: string[] = [];
	const logger = pino(options, {
		write: (line: string) => {
			lines.push(line);
		},
	});

	logger.warn('a refused request');

	return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
};

suite('loggerOptionsFor', () => {
	test("writes JSON lines naming the level and carrying an ISO 8601 time, as the GraphQL router's event lines do", () => {
		// Given a logger built with the JSON options
		const options = loggerOptionsFor('json');

		// When it logs a warning
		const [entry] = warningLinesFor(options);

		// Then the line names its level and carries an ISO 8601 time
		assert.equal(entry?.['level'], 'warn');
		assert.match(String(entry?.['time']), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
	});

	test("leaves pretty output pino's numeric level and epoch time, which pino-pretty formats", () => {
		// Given a logger built with the pretty options
		const options = loggerOptionsFor('pretty');

		// When it logs a warning
		const [entry] = warningLinesFor(options);

		// Then the line carries pino's own fields
		assert.equal(entry?.['level'], 40);
		assert.equal(typeof entry?.['time'], 'number');
	});
});
