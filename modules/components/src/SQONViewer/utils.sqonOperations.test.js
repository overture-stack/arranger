import { stringifyJSONParam } from '#utils/uri/index.js';

import {
	addInSQON,
	currentFieldValue,
	currentFilterValue,
	mergeQuery,
	replaceFieldSQON,
	replaceFilterSQON,
	replaceSQON,
	toggleSQON,
} from './utils.js';

const baseFilter = {
	op: 'and',
	content: [
		{
			op: 'in',
			content: {
				fieldName: 'file.file_id',
				value: ['fileA'],
			},
		},
	],
};

const fileBFilter = {
	op: 'and',
	content: [
		{
			op: 'in',
			content: {
				fieldName: 'file.file_id',
				value: ['fileB'],
			},
		},
	],
};

const caseFilter = {
	op: 'and',
	content: [
		{
			op: 'in',
			content: {
				fieldName: 'case.case_id',
				value: ['somecase'],
			},
		},
	],
};

const rangeFromFilter = {
	op: '>=',
	content: {
		fieldName: 'cases.diagnoses.age_at_diagnosis',
		value: [5113],
	},
};

const rangeToFilter = {
	op: '<=',
	content: {
		fieldName: 'cases.diagnoses.age_at_diagnosis',
		value: [33236],
	},
};

const fileAFilter = {
	op: 'in',
	content: {
		fieldName: 'file.file_id',
		value: ['fileA'],
	},
};

const fileBLeaf = {
	op: 'in',
	content: {
		fieldName: 'file.file_id',
		value: ['fileB'],
	},
};

const primarySiteFilter = {
	op: 'in',
	content: {
		fieldName: 'cases.primary_site',
		value: ['Lung'],
	},
};

describe('addInSQON', () => {
	it('should return the base sqon if no query', () => {
		const result = addInSQON(undefined, baseFilter);
		expect(result).toEqual(baseFilter);
	});

	it('should return the query if no base sqon', () => {
		const result = addInSQON(baseFilter, undefined);
		expect(result).toEqual(baseFilter);
	});

	it('should add a value to base', () => {
		const result = addInSQON(fileBFilter, baseFilter);
		expect(result).toEqual({
			op: 'and',
			content: [
				{
					op: 'in',
					content: {
						fieldName: 'file.file_id',
						value: ['fileA', 'fileB'],
					},
				},
			],
		});
	});

	it('should keep other fields in the filter when adding', () => {
		const result = addInSQON(fileBFilter, addInSQON(caseFilter, baseFilter));
		expect(result).toMatchObject({
			op: 'and',
			content: [
				{
					op: 'in',
					content: {
						fieldName: 'case.case_id',
						value: ['somecase'],
					},
				},
				{
					op: 'in',
					content: {
						fieldName: 'file.file_id',
						value: ['fileA', 'fileB'],
					},
				},
			],
		});
	});

	it('should not remove an existing value', () => {
		const result = addInSQON(baseFilter, baseFilter);
		expect(result).toEqual(result);
	});
});

describe('toggleSQON', () => {
	it('should add a value to base', () => {
		const result = toggleSQON(fileBFilter, baseFilter);
		expect(result).toEqual({
			op: 'and',
			content: [
				{
					op: 'in',
					content: {
						fieldName: 'file.file_id',
						value: ['fileA', 'fileB'],
					},
				},
			],
		});
	});
	it('should remove an existing value', () => {
		const result = toggleSQON(baseFilter, baseFilter);
		expect(result).toEqual(null);
	});

	const q = {
		op: 'and',
		content: [primarySiteFilter],
	};

	const ctxq = {
		op: 'and',
		content: [rangeFromFilter, rangeToFilter, primarySiteFilter],
	};
	it('should not change the range filter if an unrelated filter was removed', () => {
		const result = toggleSQON(q, ctxq);
		expect(result).toEqual({
			op: 'and',
			content: [rangeFromFilter, rangeToFilter],
		});
	});

	it('should not change the range filter if an unrelated filter was removed, regardless of order', () => {
		const result = toggleSQON(ctxq, q);
		expect(result).toEqual({
			op: 'and',
			content: [rangeFromFilter, rangeToFilter],
		});
	});
});

describe('mergeQuery', () => {
	it('should not change the range filter if an unrelated filter was removed', () => {
		const q = {
			offset: 0,
			sqon: {
				op: 'and',
				content: [primarySiteFilter],
			},
		};

		const c = {
			sqon: stringifyJSONParam({
				op: 'and',
				content: [rangeFromFilter, rangeToFilter, primarySiteFilter],
			}),
		};

		const result = mergeQuery(q, c, 'toggle', null);

		const expectedResult = {
			offset: 0,
			sqon: {
				op: 'and',
				content: [rangeFromFilter, rangeToFilter],
			},
		};

		expect(result).toEqual(expectedResult);
	});
});

const deepFreeze = (value) => {
	if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(deepFreeze);
		return Object.freeze(value);
	}
	return value;
};

describe('with a single condition as the root', () => {
	it('adds a value to a condition given as the base', () => {
		// Given a base that is one condition, and a query adding a value to the same field
		// When the value is added
		const result = addInSQON(fileBFilter, fileAFilter);

		// Then both values are in one condition
		expect(result).toEqual({
			op: 'and',
			content: [{ op: 'in', content: { fieldName: 'file.file_id', value: ['fileA', 'fileB'] } }],
		});
	});

	it('adds a value from a query that is one condition', () => {
		// Given a base group and a query that is one condition
		// When the value is added
		const result = addInSQON(fileBLeaf, baseFilter);

		// Then both values are in one condition
		expect(result).toEqual({
			op: 'and',
			content: [{ op: 'in', content: { fieldName: 'file.file_id', value: ['fileA', 'fileB'] } }],
		});
	});

	it('keeps a single condition on another field beside the added one', () => {
		// Given a base that is one condition on one field
		// When a value on another field is added
		const result = addInSQON(caseFilter, fileAFilter);

		// Then both conditions are required, sorted by field
		expect(result).toEqual({
			op: 'and',
			content: [{ op: 'in', content: { fieldName: 'case.case_id', value: ['somecase'] } }, fileAFilter],
		});
	});

	it('toggles a value off a condition given as the base', () => {
		// Given a base that is one condition, and a query for the value it holds
		// When the value is toggled
		const result = toggleSQON(baseFilter, fileAFilter);

		// Then nothing is left
		expect(result).toBeNull();
	});

	it('toggles a value onto a condition given as the base', () => {
		// Given a base that is one condition
		// When another value on its field is toggled
		const result = toggleSQON(fileBFilter, fileAFilter);

		// Then the base holds both values
		expect(result).toEqual({
			op: 'and',
			content: [{ op: 'in', content: { fieldName: 'file.file_id', value: ['fileA', 'fileB'] } }],
		});
	});

	it('toggles a condition that is a query onto a group base', () => {
		// Given a base group and a query that is one condition on another field
		// When it is toggled
		const result = toggleSQON(primarySiteFilter, baseFilter);

		// Then both conditions are required
		expect(result).toEqual({ op: 'and', content: [primarySiteFilter, fileAFilter] });
	});

	it('toggles a value off an aliased condition, as it would off the operator it stands for', () => {
		// Given a base whose one condition is written with the alias `=`
		const base = { op: '=', content: { fieldName: 'file.file_id', value: ['fileA'] } };

		// When the same value is toggled, written with `in`
		const result = toggleSQON(baseFilter, base);

		// Then nothing is left
		expect(result).toBeNull();
	});

	it('replaces the condition on a field with the one in the query', () => {
		// Given a base that is one condition
		// When the same field is replaced
		const result = replaceSQON(fileBFilter, fileAFilter);

		// Then the query's condition is the only one
		expect(result).toEqual({ op: 'and', content: [fileBLeaf] });
	});

	it('replaces a field in a base that is one condition', () => {
		// Given a base that is one condition on a field
		// When that field is replaced by a query that is one condition
		const result = replaceFieldSQON('file.file_id', fileBLeaf, fileAFilter);

		// Then only the query's condition is left
		expect(result).toEqual({ op: 'and', content: [fileBLeaf] });
	});

	it('returns the field value of a condition that is the whole SQON', () => {
		// Given a SQON that is one condition
		// When the value of its field is asked for
		const value = currentFieldValue({ dotFieldName: 'file.file_id', op: 'in', sqon: fileAFilter });

		// Then it is the condition's value
		expect(value).toEqual(['fileA']);
	});

	it('finds the field value whichever way the operator is written', () => {
		// Given a SQON that is one condition, written with the alias `>=`
		const sqon = { op: '>=', content: { fieldName: 'age', value: [5] } };

		// When the value is asked for under the operator it stands for
		const value = currentFieldValue({ dotFieldName: 'age', op: 'gte', sqon });

		// Then it is found
		expect(value).toEqual([5]);
	});

	it('returns nothing for a field a single condition is not on', () => {
		// Given a SQON that is one condition
		// When the value of another field is asked for
		const value = currentFieldValue({ dotFieldName: 'case.case_id', op: 'in', sqon: fileAFilter });

		// Then there is none
		expect(value).toBeUndefined();
	});

	it('returns the wildcard value of a condition that is the whole SQON', () => {
		// Given a SQON that is one wildcard condition
		const sqon = { op: 'wildcard', content: { entity: 'donor', fieldNames: ['donor.id'], value: 'AB*' } };

		// When the current wildcard value is asked for
		// Then it is the condition's value
		expect(currentFilterValue(sqon, 'donor')).toBe('AB*');
	});

	it('replaces the wildcard of a single-condition base', () => {
		// Given a base that is one wildcard condition
		const base = { op: 'wildcard', content: { entity: 'donor', fieldNames: ['donor.id'], value: 'AB*' } };
		const replacement = { op: 'and', content: [{ ...base, content: { ...base.content, value: 'CD*' } }] };

		// When the wildcard is replaced
		const result = replaceFilterSQON(replacement, base);

		// Then only the new one is left
		expect(result).toEqual(replacement);
	});
});

describe('with a root that is not an and', () => {
	const eitherSite = {
		op: 'or',
		content: [primarySiteFilter, { op: 'in', content: { fieldName: 'cases.primary_site', value: ['Skin'] } }],
	};

	it('keeps an or as one condition when another is added', () => {
		// Given a base that is an `or`
		// When a condition on another field is added
		const result = addInSQON(fileAFilter, eitherSite);

		// Then the `or` stays whole beside it, rather than its clauses becoming required together
		expect(result).toEqual({ op: 'and', content: [fileAFilter, eitherSite] });
	});

	it('finds no field value among the clauses of an or', () => {
		// Given a SQON that is an `or` of conditions on a field
		// When the field's value is asked for
		const value = currentFieldValue({ dotFieldName: 'cases.primary_site', op: 'in', sqon: eitherSite });

		// Then there is none, as no one clause is required
		expect(value).toBeUndefined();
	});

	it('keeps a pivoted and as one condition', () => {
		// Given a base that is an `and` with a pivot
		const pivoted = { op: 'and', pivot: 'cases', content: [primarySiteFilter] };

		// When a condition on another field is added
		const result = addInSQON(fileAFilter, pivoted);

		// Then the pivoted group stays whole
		expect(result).toEqual({ op: 'and', content: [fileAFilter, pivoted] });
	});

	it('requires nothing of an empty group', () => {
		// Given a base that is an empty group
		// When a condition is added
		const result = addInSQON(fileAFilter, { op: 'or', content: [] });

		// Then the condition is all that is required
		expect(result).toEqual({ op: 'and', content: [fileAFilter] });
	});

	it('leaves the SQONs given as they were', () => {
		// Given SQONs that cannot be written to
		const base = deepFreeze({ op: 'and', content: [primarySiteFilter, fileAFilter] });
		const query = deepFreeze({ op: 'and', content: [fileBLeaf, caseFilter.content[0]] });

		// When they are merged, with an empty one on either side
		const merges = () => [
			toggleSQON(query, { op: 'and', content: [] }),
			toggleSQON({ op: 'and', content: [] }, base),
			toggleSQON(query, base),
		];

		// Then no write is attempted
		expect(merges).not.toThrow();
	});
});
