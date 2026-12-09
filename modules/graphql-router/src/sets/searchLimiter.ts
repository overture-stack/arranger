import { setsDefaults } from '@overture-stack/arranger-types/configs/constants';

/** Runs one search of a saved set's check, once a slot under its request's cap is free. */
export type SearchLimit = <Result>(search: () => Promise<Result>) => Promise<Result>;

/**
 * A catalogue's cap on concurrent searches, which must be a positive integer.
 *
 * @param maximum the most searches that may run at once.
 * @returns the cap, unchanged.
 * @throws {Error} when the cap is not a positive integer.
 */
export const checkedSearchCap = (maximum: number): number => {
	if (!Number.isInteger(maximum) || maximum < 1) {
		throw new Error(
			`The maxConcurrentSearches option must be a positive integer. Set it to a whole number of 1 or more, or leave it out for ${setsDefaults.MAX_CONCURRENT_SEARCHES}.`,
		);
	}

	return maximum;
};

/**
 * A limiter that runs at most `maximum` searches at once, queuing the rest in the order they were asked for. One
 * limiter is held per request and catalogue, so every saved set checked in a request shares the cap.
 *
 * @param maximum the most searches that may run at once.
 * @throws {Error} when the cap is not a positive integer.
 */
export const searchLimitOf = (maximum: number): SearchLimit => {
	const slots = { free: checkedSearchCap(maximum) };
	const queue: (() => void)[] = [];

	const acquire = (): Promise<void> => {
		if (slots.free > 0) {
			slots.free -= 1;

			return Promise.resolve();
		}

		return new Promise((resolve) => {
			queue.push(resolve);
		});
	};

	const release = (): void => {
		const next = queue.shift();

		if (next) {
			next();
		} else {
			slots.free += 1;
		}
	};

	return async (search) => {
		await acquire();

		try {
			return await search();
		} finally {
			release();
		}
	};
};
