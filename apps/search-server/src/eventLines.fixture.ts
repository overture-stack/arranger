import assert from 'node:assert/strict';

/** Matches an event name in the `area.event` form used by every logged event. */
const EVENT_NAME = /^[a-z_]+\.[a-z_]+$/u;

/**
 * Parses a console call's arguments as a single JSON event line, asserting there is one argument and its `time` is
 * an ISO timestamp. Returns the line's other fields.
 *
 * @param args the arguments passed to the console method.
 */
export const parsedEventLine = (args: readonly unknown[]): Record<string, unknown> => {
	assert.equal(args.length, 1, `expected one JSON line, got ${JSON.stringify(args)}`);
	const { time, ...line } = JSON.parse(String(args[0])) as Record<string, unknown>;
	assert.equal(new Date(String(time)).toISOString(), time);
	return line;
};

/**
 * The event a console call logged: the `event` of its JSON line, or undefined for a line that is not an event, such as
 * a startup banner. A named event written as plain text fails the test, since a JSON log reader would miss it.
 *
 * @param args the arguments passed to the console method.
 */
export const eventNameOf = (args: readonly unknown[]): unknown => {
	const [first] = args;

	assert.ok(
		!(typeof first === 'string' && EVENT_NAME.test(first)),
		`${String(first)} was logged as plain text, not a JSON line`,
	);

	return typeof first === 'string' && first.startsWith('{') ? parsedEventLine(args)['event'] : undefined;
};
