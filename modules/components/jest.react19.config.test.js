const React = require('react');
const ReactDOMServer = require('react-dom/server');

describe('React 19 test run', () => {
	it('loads React 19 for react', () => {
		expect(React.version.startsWith('19.')).toBe(true);
	});

	it('shares one React between react and react-dom', () => {
		const UsesHook = () => {
			const [value] = React.useState('shared');
			return React.createElement('span', null, value);
		};
		expect(ReactDOMServer.renderToStaticMarkup(React.createElement(UsesHook))).toBe('<span>shared</span>');
	});
});
