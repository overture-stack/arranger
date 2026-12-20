/**
 * Marks a reading made by `readSqon`, so `foldSqon` folds nothing else. Registered through `Symbol.for`, so
 * a reading made by one copy of this package, such as its CommonJS build, is recognized by another. Set as a
 * property that is not enumerable, so a copy of a reading does not carry it.
 */
export const readingBrand: unique symbol = Symbol.for('@overture-stack/sqon/SqonReading');
