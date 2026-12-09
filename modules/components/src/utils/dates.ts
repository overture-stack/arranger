import { format, isValid, parseISO } from 'date-fns';
import { isNil } from 'lodash-es';

import { DEBUG } from './config.js';

export const STANDARD_DATE = 'yyyy-MM-dd';

const displayFormatter = (value: string, { displayFormat, ...props }: any) => {
	displayFormat ??= STANDARD_DATE; // handle `null`
	switch (true) {
		case isNil(value):
			return '';

		case isValid(new Date(value)):
			return format(new Date(value), displayFormat);

		// From date-fns 3 on, `parseISO` throws on anything but a string, where date-fns 2 returned an invalid date,
		// and a table cell can hold any value its data does.
		case typeof value === 'string' && isValid(parseISO(value)):
			return format(parseISO(value), displayFormat);

		case !isNaN(parseInt(value, 10)):
			return format(parseInt(value, 10), displayFormat);

		default: {
			DEBUG && console.error('unhandled data', value, props);
			return value;
		}
	}
};

export default displayFormatter;
