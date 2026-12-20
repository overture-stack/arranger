import type { SqonDescriptionWords } from './types.js';

/**
 * The English words for every leaf phrase and group that has words, such as `isOneOf` for "is one of", and for a
 * pivot of each scope, where `{path}` stands for the pivot's path.
 */
export const SQON_DESCRIPTION_WORDS: SqonDescriptionWords = Object.freeze({
	and: 'and',
	has: 'has',
	hasAllOf: 'has all of',
	is: 'is',
	isNoneOf: 'is none of',
	isNot: 'is not',
	isOneOf: 'is one of',
	noneOf: 'none of',
	not: 'not',
	notAllOf: 'not all of',
	onAnyItem: 'on any {path} item',
	onTheSameItem: 'on the same {path} item',
	or: 'or',
});
