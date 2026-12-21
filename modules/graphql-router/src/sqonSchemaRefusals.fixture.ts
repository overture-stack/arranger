import assert from 'node:assert/strict';

import { readSqon, SqonReadError } from '@overture-stack/sqon';

const leaf = (op: string, content: unknown): { content: unknown; op: string } => ({ content, op });

/**
 * Filters SQON's schema refuses, each named for the shape it holds. Every read path refuses each of them, as the
 * client's mistake in a client's filter and as a failure on the server in a server-side one.
 */
export const SCHEMA_REFUSED_FILTERS: readonly (readonly [string, unknown])[] = [
	['an object with keys but no operator', { content: [leaf('in', { fieldName: 'study', value: ['A'] })] }],
	['an all with no values', { content: [leaf('all', { fieldName: 'study', value: [] })], op: 'and' }],
	['a between with one value', { content: [leaf('between', { fieldName: 'age', value: [40] })], op: 'and' }],
	['a null value', leaf('in', { fieldName: 'study', value: null })],
	['null in a value list', { content: [leaf('in', { fieldName: 'study', value: ['A', null] })], op: 'and' }],
	['an empty fieldName', { content: [leaf('in', { fieldName: '', value: ['A'] })], op: 'and' }],
	['field in place of fieldName', { content: [leaf('in', { field: 'study', value: ['A'] })], op: 'and' }],
	['a null range bound', { content: [leaf('gte', { fieldName: 'age', value: null })], op: 'and' }],
	['a null range bound beside a number', leaf('gte', { fieldName: 'age', value: [null, 40] })],
	['a between with a null bound', { content: [leaf('between', { fieldName: 'age', value: [null, 40] })], op: 'and' }],
	['a leaf whose content is text', { content: [leaf('in', 'study')], op: 'and' }],
	['a group whose content is text', leaf('or', 'study')],
	['a wildcard naming no fieldNames', leaf('wildcard', { value: 'A*' })],
];

/**
 * The `SqonReadError` SQON's schema refuses `filter` with, failing the test where the schema accepts it.
 *
 * @param filter a filter the schema is expected to refuse.
 */
export const schemaRefusalOf = (filter: unknown): SqonReadError => {
	try {
		readSqon(filter);
	} catch (error) {
		return error instanceof SqonReadError ? error : assert.fail(`readSqon threw ${String(error)}`);
	}

	return assert.fail('readSqon accepted the filter');
};
