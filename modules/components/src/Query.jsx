import { isEqual, debounce } from 'lodash-es';
import { Component } from 'react';

import defaultApiFetcher from './utils/api.js';

/**
 * Fetches `query` with `variables` through `apiFetcher`, and hands `{ data, error, loading }` to the `render` prop.
 * It fetches on mount while `shouldFetch` is true, which it is unless told otherwise, and fetches again when, with
 * `shouldFetch` true, `query` or `variables` change or `shouldFetch` has just turned true. With `renderError` set, an
 * error is shown as JSON instead of being passed to `render`.
 */
class Query extends Component {
	// Kept on the class: React 19 dropped `defaultProps` for function components, not for classes.
	static defaultProps = { shouldFetch: true };

	state = { data: null, error: null, loading: this.props.shouldFetch };

	componentDidMount() {
		if (this.props.shouldFetch) {
			this.fetch(this.props);
		}
	}
	UNSAFE_componentWillReceiveProps(next) {
		if (
			next.shouldFetch &&
			(!this.props.shouldFetch ||
				!isEqual(this.props.query, next.query) ||
				!isEqual(this.props.variables, next.variables))
		) {
			this.fetch(next);
		}
	}
	componentDidCatch(error, info) {
		this.setState({ error });
	}
	fetch = debounce(async ({ callback, query, variables, ...options }) => {
		const { apiFetcher = defaultApiFetcher } = this.props;
		this.setState({ loading: true });
		try {
			let { data, errors } = await apiFetcher({
				...options,
				body: { query, variables },
			});

			this.setState({
				data,
				error: errors ? { errors } : null,
				loading: false,
			});

			callback?.({ data, errors });
		} catch (error) {
			this.setState({ data: null, error: error.message, loading: false });
		}
	}, this.props.debounceTime || 0);
	render() {
		const { loading, error, data } = this.state;
		const { render, renderError } = this.props;
		return error && renderError ? <pre>{JSON.stringify(error, null, 2)}</pre> : render({ data, loading, error });
	}
}

/**
 * Wraps `Component` in a `Query` configured by `getOptions(props)`, and hands `Component` the query's
 * `{ data, error, loading }` beside its own props, under the `key` that `getOptions` returns, or `response` when it returns none.
 */
export const withQuery = (getOptions) => (Component) => (props) => {
	const options = getOptions(props);

	return (
		<Query
			apiFetcher={props.apiFetcher}
			{...options}
			render={(data) => <Component {...props} {...{ [options.key || 'response']: data }} />}
		/>
	);
};

export default Query;
