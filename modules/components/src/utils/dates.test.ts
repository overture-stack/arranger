import displayFormatter, { STANDARD_DATE } from './dates.js';

// Built from local parts, so it names the same calendar day in every time zone.
const noonOn15March2024 = new Date(2024, 2, 15, 12);

describe('displayFormatter', () => {
	it('shows nothing for a missing value', () => {
		// @ts-expect-error a table cell can hold any value its data does, not only a string
		expect(displayFormatter(null, {})).toBe('');
	});

	it('formats a date-time string in the format given', () => {
		expect(displayFormatter('2024-03-15T12:00:00', { displayFormat: 'yyyy/MM/dd' })).toBe('2024/03/15');
	});

	it('formats as yyyy-MM-dd when the format is left out or null', () => {
		expect(STANDARD_DATE).toBe('yyyy-MM-dd');
		expect(displayFormatter('2024-03-15T12:00:00', {})).toBe('2024-03-15');
		expect(displayFormatter('2024-03-15T12:00:00', { displayFormat: null })).toBe('2024-03-15');
	});

	it('formats a number as milliseconds since the epoch', () => {
		// @ts-expect-error a table cell can hold any value its data does, not only a string
		expect(displayFormatter(noonOn15March2024.getTime(), {})).toBe('2024-03-15');
	});

	it('formats a Date', () => {
		// @ts-expect-error a table cell can hold any value its data does, not only a string
		expect(displayFormatter(noonOn15March2024, {})).toBe('2024-03-15');
	});

	it('returns a string that is not a date as it is', () => {
		expect(displayFormatter('not a date', {})).toBe('not a date');
	});

	it('returns an object that is not a date as it is, instead of throwing', () => {
		const notADate = { not: 'a date' };

		// @ts-expect-error a table cell can hold any value its data does, not only a string
		expect(displayFormatter(notADate, {})).toBe(notADate);
	});
});
