export interface Env {
	GH_TOKEN?: string;
}

/*
CORS proxy for the EdgeTX Buddy web app.

Originally based on CORS Anywhere as a Cloudflare Worker, (c) 2019 by Zibri
https://github.com/Zibri/cloudflare-cors-anywhere

This must never become an open proxy again: only the URLs matched below are
forwarded, and GH_TOKEN is only ever sent to URLs matching ARTIFACT_PATH.
*/

const RELEASE_PATH = /^\/EdgeTX\/[\w.-]+\/releases\/download\/[^/]+\/[^/]+$/;
const ARTIFACT_PATH = /^\/repos\/EdgeTX\/edgetx\/actions\/artifacts\/\d+\/zip$/;

const ALLOWED_METHODS = 'GET, HEAD, OPTIONS';
const MAX_REDIRECTS = 3;

const FORWARDED_REQUEST_HEADERS = ['accept', 'if-modified-since', 'if-none-match', 'range', 'user-agent'];

const FORWARDED_RESPONSE_HEADERS = [
	'accept-ranges',
	'cache-control',
	'content-disposition',
	'content-length',
	'content-range',
	'content-type',
	'etag',
	'last-modified',
];

const CORS_HEADERS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Expose-Headers': FORWARDED_RESPONSE_HEADERS.join(', '),
};

function isReleaseUrl(url: URL) {
	return url.origin === 'https://github.com' && RELEASE_PATH.test(url.pathname);
}

function isArtifactUrl(url: URL) {
	return url.origin === 'https://api.github.com' && ARTIFACT_PATH.test(url.pathname);
}

function isAllowedTarget(url: URL) {
	return isReleaseUrl(url) || isArtifactUrl(url);
}

// GitHub redirects downloads to its storage hosts
function isAllowedRedirect(url: URL) {
	return (
		isAllowedTarget(url) ||
		(url.protocol === 'https:' &&
			(url.hostname.endsWith('.githubusercontent.com') || url.hostname.endsWith('.blob.core.windows.net')))
	);
}

// The target is the request path without its leading slash:
// https://<proxy>/https://github.com/EdgeTX/...
function getTarget(request: Request): URL | null {
	// "https://" in a path may have been collapsed to "https:/"
	const raw = new URL(request.url).pathname.slice(1).replace(/^https:\/(?!\/)/, 'https://');
	try {
		const url = new URL(raw);
		return isAllowedTarget(url) ? new URL(url.pathname, url.origin) : null;
	} catch {
		return null;
	}
}

function errorResponse(status: number, message: string, headers: Record<string, string> = {}) {
	return new Response(`${message}\n`, {
		status,
		headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain', ...headers },
	});
}

// Redirects are followed by hand so that the token never leaves api.github.com
async function fetchUpstream(target: URL, request: Request, token?: string): Promise<Response> {
	let url = target;

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const headers = new Headers();
		for (const name of FORWARDED_REQUEST_HEADERS) {
			const value = request.headers.get(name);
			if (value !== null) headers.set(name, value);
		}
		if (token && isArtifactUrl(url)) {
			headers.set('Authorization', `token ${token}`);
		}

		const response = await fetch(url.href, { method: request.method, headers, redirect: 'manual' });
		const location = response.headers.get('Location');
		if (response.status < 300 || response.status >= 400 || !location) {
			return response;
		}

		await response.body?.cancel();
		url = new URL(location, url);
		if (!isAllowedRedirect(url)) {
			throw new Error(`unexpected redirect to ${url.hostname}`);
		}
	}
	throw new Error('too many redirects');
}

export default {
	async fetch(request, env): Promise<Response> {
		const target = getTarget(request);
		if (!target) {
			return errorResponse(403, 'Forbidden');
		}

		if (request.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					...CORS_HEADERS,
					'Access-Control-Allow-Methods': ALLOWED_METHODS,
					'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ?? '*',
					// Fewer preflights means fewer requests counted against the quota
					'Access-Control-Max-Age': '86400',
				},
			});
		}

		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return errorResponse(405, 'Method not allowed', { Allow: ALLOWED_METHODS });
		}

		let upstream: Response;
		try {
			upstream = await fetchUpstream(target, request, env.GH_TOKEN);
		} catch (e) {
			console.error(e);
			return errorResponse(502, 'Upstream request failed');
		}

		const headers = new Headers(CORS_HEADERS);
		for (const name of FORWARDED_RESPONSE_HEADERS) {
			const value = upstream.headers.get(name);
			if (value !== null) headers.set(name, value);
		}
		// The body is decoded by fetch, so its length no longer matches
		if (upstream.headers.has('content-encoding')) {
			headers.delete('content-length');
		}

		return new Response(upstream.body, { status: upstream.status, headers });
	},
} satisfies ExportedHandler<Env>;
