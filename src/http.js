/**
 * HTTPS client locked to the two official procurement APIs: no redirects, bounded time and size,
 * paced per host, with exponential backoff on 429/5xx.
 */

export const TED_HOST = 'api.ted.europa.eu';
export const UK_FTS_HOST = 'www.find-tender.service.gov.uk';
export const ALLOWED_HOSTS = Object.freeze([TED_HOST, UK_FTS_HOST]);

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// Both APIs throttle bursts, so requests to one host are spaced out.
const HOST_INTERVAL_MS = Object.freeze({ [TED_HOST]: 1000, [UK_FTS_HOST]: 1500 });

export class UpstreamError extends Error {
    constructor(message, { status = null, retryable = false, retryAfter = null } = {}) {
        super(message);
        this.name = 'UpstreamError';
        this.status = status;
        this.retryable = retryable;
        this.retryAfter = retryAfter;
    }
}

export function assertAllowedUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new UpstreamError('Refused to request a malformed URL.');
    }
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.includes(url.hostname)
        || url.port !== '' || url.username !== '' || url.password !== '') {
        throw new UpstreamError('Refused to request a URL outside the official API allowlist.');
    }
    return url;
}

/** Retry-After as milliseconds (delta-seconds or HTTP date), or null. */
export function parseRetryAfter(header, now = Date.now()) {
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : null;
    const date = Date.parse(header);
    return Number.isFinite(date) && date > now ? date - now : null;
}

export function backoffDelayMs(attempt, retryAfterMs = null, random = Math.random) {
    const ceiling = Math.min(30_000, 1000 * 2 ** (attempt - 1));
    // "Equal jitter": at least half the ceiling, so a retry is never immediate.
    const delay = ceiling / 2 + random() * (ceiling / 2);
    return Math.round(Math.max(delay, retryAfterMs ?? 0));
}

async function readBounded(response, maxBytes) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        response.body?.cancel().catch(() => {});
        throw new UpstreamError('API response exceeded the size limit.');
    }
    if (!response.body) return '';
    const chunks = [];
    let total = 0;
    // Throwing inside for-await cancels the stream.
    for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > maxBytes) throw new UpstreamError('API response exceeded the size limit.');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

export function createHttpClient({
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
    now = Date.now,
    timeoutMs = 20_000,
    maxBytes = 30_000_000,
    maxAttempts = 6,
    // Find a Tender answers 429 with "Retry-After: 120".
    maxRetryAfterMs = 180_000,
    intervals = HOST_INTERVAL_MS,
    logger = { warning: () => {} },
} = {}) {
    const nextSlot = new Map();
    const pace = async (host) => {
        const current = now();
        const slot = Math.max(current, nextSlot.get(host) ?? 0);
        nextSlot.set(host, slot + (intervals[host] ?? 0));
        if (slot > current) await sleep(slot - current);
    };

    async function attemptOnce(url, { method, body }) {
        const headers = { Accept: 'application/json', 'User-Agent': 'VelaGridLabs-Tenders-Actor/1.0' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';

        let response;
        try {
            response = await fetchImpl(url.href, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                redirect: 'error',
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (response.status === 200) {
                const text = await readBounded(response, maxBytes);
                try {
                    return JSON.parse(text);
                } catch {
                    throw new UpstreamError(`${url.hostname} returned invalid JSON.`, { retryable: true });
                }
            }
        } catch (err) {
            if (err instanceof UpstreamError) throw err;
            const kind = err?.name === 'TimeoutError' ? 'timed out' : 'failed (network error or redirect)';
            throw new UpstreamError(`Request to ${url.hostname} ${kind}.`, { retryable: true });
        }

        response.body?.cancel().catch(() => {});
        throw new UpstreamError(`${url.hostname} returned HTTP ${response.status}.`, {
            status: response.status,
            retryable: RETRYABLE_STATUS.has(response.status),
            retryAfter: response.headers.get('retry-after'),
        });
    }

    async function requestJson(target, { method = 'GET', body } = {}) {
        const url = assertAllowedUrl(target);
        for (let attempt = 1; ; attempt += 1) {
            await pace(url.hostname);
            try {
                return await attemptOnce(url, { method, body });
            } catch (err) {
                if (!(err instanceof UpstreamError) || !err.retryable || attempt >= maxAttempts) throw err;
                const retryAfterMs = parseRetryAfter(err.retryAfter, now());
                if (retryAfterMs !== null && retryAfterMs > maxRetryAfterMs) throw err;
                const delay = backoffDelayMs(attempt, retryAfterMs, random);
                logger.warning(`${err.message} Retry ${attempt}/${maxAttempts - 1} in ${Math.round(delay / 1000)}s.`);
                await sleep(delay);
            }
        }
    }

    return { requestJson };
}
