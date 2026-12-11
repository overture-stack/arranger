import { type JestConfigWithTsJest } from 'ts-jest';

import jestConfig from './jest.config';

const jestReact19Config: JestConfigWithTsJest = {
	...jestConfig,
	moduleNameMapper: {
		...jestConfig.moduleNameMapper,
		'^react$': 'react-19',
		'^react-dom$': 'react-dom-19',
		'^react-dom/(.*)$': 'react-dom-19/$1',
		'^react/(.*)$': 'react-19/$1',
	},
	testPathIgnorePatterns: ['/node_modules/'],
};

export default jestReact19Config;
