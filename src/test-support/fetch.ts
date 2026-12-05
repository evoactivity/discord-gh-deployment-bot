export type FakeResponse = {
	body?: unknown;
	headers?: Record<string, string>;
	status?: number;
};

export type FakeFetch = {
	fetch: typeof globalThis.fetch;
	/** Every request received, in order. */
	requests: Request[];
};

const rateLimitHeaders = {
	'x-ratelimit-limit': '60',
	'x-ratelimit-remaining': '59',
	'x-ratelimit-reset': '1796421600',
};

/**
 * Answers each request with the result of `route`. A route returning undefined fails the test
 * with a 599 response that names the unexpected URL.
 */
export function createFakeFetch(route: (url: URL, request: Request) => FakeResponse | undefined): FakeFetch {
	const requests: Request[] = [];

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push(request);

		const url = new URL(request.url);
		const response = route(url, request) ?? {
			status: 599,
			body: { message: `No fake response for ${url.pathname}${url.search}` },
		};

		return new Response(JSON.stringify(response.body ?? {}), {
			status: response.status ?? 200,
			headers: { 'content-type': 'application/json', ...rateLimitHeaders, ...response.headers },
		});
	};

	return { fetch, requests };
}

/** Routes requests by `pathname + search` to fixed responses. */
export function fakeRoutes(routes: Record<string, FakeResponse | FakeResponse[]>): FakeFetch {
	const calls = new Map<string, number>();

	return createFakeFetch((url) => {
		const key = `${url.pathname}${url.search}`;
		const entry = routes[key];

		if (entry === undefined) {
			return undefined;
		}

		if (!Array.isArray(entry)) {
			return entry;
		}

		// An array answers successive calls in order, repeating the last answer.
		const count = calls.get(key) ?? 0;
		calls.set(key, count + 1);
		return entry[Math.min(count, entry.length - 1)];
	});
}
