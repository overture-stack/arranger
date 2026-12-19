/**
 * A value refused by `readSqon`, for a reason that makes `SqonSchema` refuse it too. `problem` names the rule
 * broken and `location` where. The message says both and never repeats a value from the SQON, so it can be
 * shown to whoever sent the SQON.
 */
export class SqonReadError extends Error {
	override name = 'SqonReadError';

	/**
	 * Path from the root to the value at fault, as JSON keys and list indexes: `['content', 1, 'op']` for the
	 * operator of the root's second child. Empty for a root that is not an object, and for `depth`.
	 */
	readonly location: readonly (number | string)[];

	/**
	 * The rule broken. `content`: a group whose `content` is not a list. `depth`: nested deeper than
	 * `SQON_MAX_DEPTH` JSON levels. `leaf`: a leaf refused by its operator's schema. `node`: a node that is not an
	 * object. `operator`: no `op`, or one outside SQON's operators and their aliases. `pivot`: a `pivot` neither a
	 * string nor `null`.
	 */
	readonly problem: 'content' | 'depth' | 'leaf' | 'node' | 'operator' | 'pivot';

	/**
	 * @param message - The rule broken and where, holding no value from the SQON.
	 * @param details - Where the problem is, and which rule it breaks.
	 */
	constructor(
		message: string,
		{ location, problem }: { location: readonly (number | string)[]; problem: SqonReadError['problem'] },
	) {
		super(message);
		this.location = Object.freeze([...location]);
		this.problem = problem;
	}
}
