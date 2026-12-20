import { readSqon } from '@overture-stack/sqon';

import { getValueSQONValues, isWildcardFilter, readViewableSqon, removeValueSQON } from './utils.js';

describe('getValueSQONValues', () => {
	it('wraps a bare scalar value in a single-element array', () => {
		expect(getValueSQONValues({ op: 'in', content: { fieldName: 'category', value: 'LOSH' } })).toEqual(['LOSH']);
	});

	it('returns an already-array value unchanged in length, not nested', () => {
		expect(
			getValueSQONValues({ op: 'in', content: { fieldName: 'category', value: ['LOSH', 'TNTS'] } }),
		).toEqual(['LOSH', 'TNTS']);
	});

	it('returns an empty array when value is missing', () => {
		expect(getValueSQONValues({ op: 'in', content: { fieldName: 'category' } })).toEqual([]);
	});

	it('returns an empty array when content itself is missing', () => {
		expect(getValueSQONValues({ op: 'in' })).toEqual([]);
	});
});

describe('isWildcardFilter', () => {
	it('returns true for the canonical "wildcard" op', () => {
		expect(isWildcardFilter('wildcard')).toBe(true);
	});

	it('returns true for the legacy "filter" alias', () => {
		expect(isWildcardFilter('filter')).toBe(true);
	});

	it('returns false for unrelated ops', () => {
		expect(isWildcardFilter('in')).toBe(false);
		expect(isWildcardFilter('and')).toBe(false);
		expect(isWildcardFilter('gt')).toBe(false);
	});
});

const deepFreeze = (value) => {
	if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(deepFreeze);
		return Object.freeze(value);
	}
	return value;
};

describe('removeValueSQON', () => {
	const leaf = (fieldName, value, op = 'in') => ({ op, content: { fieldName, value } });

	// Reads the SQON, then removes `value` from the condition at `location` in it
	const withoutValue = (sqon, location, value) => {
		const reading = readSqon(sqon);
		const { index } = reading.visits.find(
			(visit) =>
				visit.location.length === location.length && visit.location.every((at, step) => at === location[step]),
		);

		return removeValueSQON({ index, reading, value });
	};

	it('takes one value out of a condition holding several', () => {
		// Given a SQON of one condition holding two values
		// When one of them is removed
		const result = withoutValue(leaf('sex', ['F', 'M']), [], 'F');

		// Then the other is left, under the operator as written
		expect(result).toEqual(leaf('sex', ['M']));
	});

	it('removes the condition when its last value goes, leaving nothing when it was the whole SQON', () => {
		// Given a SQON that is one condition holding one value
		// When the value is removed
		// Then nothing is left
		expect(withoutValue(leaf('sex', ['F']), [], 'F')).toBeNull();
	});

	it('keeps the other conditions, in order, and the root operator', () => {
		// Given an `or` of three conditions
		const sqon = { op: 'or', content: [leaf('a', ['1']), leaf('b', ['2']), leaf('c', ['3'])] };

		// When the only value of the second is removed
		const result = withoutValue(sqon, [1], '2');

		// Then the others stay in place under the `or`
		expect(result).toEqual({ op: 'or', content: [leaf('a', ['1']), leaf('c', ['3'])] });
	});

	it('takes a value out of a condition inside a nested group', () => {
		// Given a condition inside a nested group
		const sqon = {
			op: 'and',
			content: [leaf('a', ['1']), { op: 'or', content: [leaf('b', ['2', '3']), leaf('c', ['4'])] }],
		};

		// When one value of the nested condition is removed
		const result = withoutValue(sqon, [1, 0], '2');

		// Then only that value goes
		expect(result).toEqual({
			op: 'and',
			content: [leaf('a', ['1']), { op: 'or', content: [leaf('b', ['3']), leaf('c', ['4'])] }],
		});
	});

	it('takes a value out of a condition within a not, leaving the group and its pivot as written', () => {
		// Given a pivoted `and` under a `not`
		const sqon = {
			op: 'not',
			content: [{ op: 'and', pivot: 'a', content: [leaf('a.b', ['1', '2']), leaf('a.c', ['3'])] }],
		};

		// When one value of a condition in it is removed
		const result = withoutValue(sqon, [0, 0], '1');

		// Then only that value goes
		expect(result).toEqual({
			op: 'not',
			content: [{ op: 'and', pivot: 'a', content: [leaf('a.b', ['2']), leaf('a.c', ['3'])] }],
		});
	});

	it('removes a nested group left empty by the removal', () => {
		// Given a nested group holding one condition
		const sqon = { op: 'and', content: [leaf('a', ['1']), { op: 'not', content: [leaf('b', ['2'])] }] };

		// When that condition's only value is removed
		const result = withoutValue(sqon, [1, 0], '2');

		// Then the group goes with it
		expect(result).toEqual({ op: 'and', content: [leaf('a', ['1'])] });
	});

	it('keeps a group that was empty already', () => {
		// Given an empty group beside a condition
		const sqon = { op: 'and', content: [leaf('a', ['1']), { op: 'or', content: [] }] };

		// When the condition's value is removed
		const result = withoutValue(sqon, [0], '1');

		// Then the empty group stays, as written
		expect(result).toEqual({ op: 'and', content: [{ op: 'or', content: [] }] });
	});

	it('removes a range condition whole', () => {
		// Given a range condition beside another
		const sqon = { op: 'and', content: [leaf('age', [5], '>='), leaf('a', ['1'])] };

		// When its value is removed
		const result = withoutValue(sqon, [0], 5);

		// Then the condition goes, whole
		expect(result).toEqual({ op: 'and', content: [leaf('a', ['1'])] });
	});

	it('removes a between condition whole, rather than leaving it with one bound', () => {
		// Given a between condition
		const sqon = { op: 'and', content: [leaf('age', [5, 9], 'between'), leaf('a', ['1'])] };

		// When one of its bounds is removed
		const result = withoutValue(sqon, [0], 5);

		// Then the condition goes, whole
		expect(result).toEqual({ op: 'and', content: [leaf('a', ['1'])] });
	});

	it('removes a wildcard condition whole', () => {
		// Given a wildcard condition
		const wildcard = { op: 'wildcard', content: { entity: 'donor', fieldNames: ['donor.id'], value: 'AB*' } };

		// When its value is removed
		// Then it goes
		expect(withoutValue({ op: 'and', content: [wildcard] }, [0], 'AB*')).toBeNull();
	});

	it('leaves the SQON given as it was', () => {
		// Given a SQON that cannot be written to
		const sqon = { op: 'and', content: [leaf('a', ['1', '2'])] };
		const before = structuredClone(sqon);
		deepFreeze(sqon);

		// When a value is removed
		withoutValue(sqon, [0], '1');

		// Then the SQON is as it was
		expect(sqon).toEqual(before);
	});
});

describe('readViewableSqon', () => {
	it('reads nothing for no SQON', () => {
		expect(readViewableSqon(null)).toEqual({ reading: null });
		expect(readViewableSqon(undefined)).toEqual({ reading: null });
	});

	it('reads nothing, and no failure, for the empty object makeSQON gives for no fields', () => {
		expect(readViewableSqon({})).toEqual({ reading: null });
	});

	it('reads a single condition as the root', () => {
		// Given a SQON that is one condition
		// When it is read
		const { failure, reading } = readViewableSqon({ op: 'in', content: { fieldName: 'a', value: ['1'] } });

		// Then the reading has that condition alone
		expect(failure).toBeUndefined();
		expect(reading.visits.map(({ kind }) => kind)).toEqual(['leaf']);
	});

	it('gives the failure, and no reading, for a SQON the schema refuses', () => {
		// Given a SQON with an operator SQON does not have
		// When it is read
		const { failure, reading } = readViewableSqon({ op: 'nand', content: [] });

		// Then there is no reading, and the failure names the rule broken
		expect(reading).toBeNull();
		expect(failure.problem).toBe('operator');
	});
});
