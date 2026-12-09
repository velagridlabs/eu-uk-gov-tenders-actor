/** UK Find a Tender OCDS release packages, following validated `links.next` cursors. */
import { assertAllowedUrl, UK_FTS_HOST, UpstreamError } from './http.js';

export const UK_FTS_PATH = '/api/1.0/ocdsReleasePackages';
export const UK_PAGE_SIZE = 100;
const MAX_PAGES = 2000;

/**
 * The API's `stages` parameter is deliberately not used: in live testing it returned only a
 * fraction of the matching releases (update releases are dropped). Stages are filtered locally.
 */
export function buildUkUrl({ publishedFrom, publishedTo }) {
    const url = new URL(`https://${UK_FTS_HOST}${UK_FTS_PATH}`);
    url.searchParams.set('updatedFrom', `${publishedFrom}T00:00:00`);
    url.searchParams.set('updatedTo', `${publishedTo}T23:59:59`);
    url.searchParams.set('limit', String(UK_PAGE_SIZE));
    return url.href;
}

/** A cursor URL comes from the response body, so it is untrusted until it passes this check. */
export function assertCursorUrl(next) {
    const url = assertAllowedUrl(next);
    if (url.hostname !== UK_FTS_HOST || url.pathname !== UK_FTS_PATH) {
        throw new UpstreamError('Refused to follow an unexpected Find a Tender cursor URL.');
    }
    return url.href;
}

/** Yields `{ items, warnings }` per release package, newest first. */
export async function* ukPages({ client, options }) {
    let url = buildUkUrl(options);
    const seen = new Set([url]);

    for (let page = 1; page <= MAX_PAGES; page += 1) {
        const response = await client.requestJson(url);
        if (!Array.isArray(response?.releases)) {
            throw new UpstreamError('Find a Tender returned an unexpected response format.');
        }
        yield { items: response.releases, warnings: [] };

        const next = response.links?.next;
        if (!next || !response.releases.length) return;
        url = assertCursorUrl(next);
        if (seen.has(url)) throw new UpstreamError('Find a Tender repeated a pagination cursor.');
        seen.add(url);
    }
    yield { items: [], warnings: [{ code: 'PAGE_CAP', message: `Stopped after ${MAX_PAGES} Find a Tender pages.` }] };
}
