/**
 * Write-then-charge delivery of one tender record.
 *
 * Order matters for billing safety:
 *  1. the row is written to the dataset first, retried on transient errors (bounded);
 *  2. only a row that is in the dataset is charged, once, with an idempotency key.
 *
 * So a tender is never billed without being delivered. If `Actor.charge()` throws, the SDK may
 * already have counted (and the platform may already have debited) the event; the row is in the
 * dataset either way, and the failure is reported to the pipeline, which stops cleanly. The charge
 * itself is not retried: the SDK counts an event locally before calling the platform, so a retry
 * would inflate `getChargedEventCount()` and the OUTPUT tally.
 */

export const PUSH_MAX_ATTEMPTS = 3;
export const PUSH_BACKOFF_MS = Object.freeze([250, 1000]);

export class DeliveryError extends Error {
    constructor(message, { cause, attempts } = {}) {
        super(message, { cause });
        this.name = 'DeliveryError';
        this.attempts = attempts;
    }
}

/**
 * Client errors (bad payload, auth, schema validation) will not succeed on retry; network errors,
 * timeouts, 408/429 and 5xx may.
 */
export function isTransientError(err) {
    const status = err?.statusCode ?? err?.status;
    if (Number.isInteger(status) && status >= 400 && status < 500) return status === 408 || status === 429;
    return true;
}

const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Calls `pushData(record)` up to PUSH_MAX_ATTEMPTS times with a short bounded backoff. */
export async function pushWithRetry(pushData, record, {
    maxAttempts = PUSH_MAX_ATTEMPTS, backoffMs = PUSH_BACKOFF_MS, sleep = realSleep, logger,
} = {}) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            await pushData(record);
            return attempt;
        } catch (err) {
            if (attempt >= maxAttempts || !isTransientError(err)) {
                throw new DeliveryError(
                    `Could not write a tender to the dataset after ${attempt} attempt(s): ${err?.message ?? err}`,
                    { cause: err, attempts: attempt },
                );
            }
            const delay = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0;
            logger?.warning?.(`Dataset write failed (attempt ${attempt}/${maxAttempts}), retrying in ${delay} ms: ${err?.message ?? err}`);
            await sleep(delay);
        }
    }
}

/**
 * @param pushData (record) => Promise; a plain dataset write, no event name.
 * @param charge ({ eventName, count, idempotencyKey }) => Promise<ChargeResult>
 * @param idempotencyKeyFor (record) => string, stable for one record within one run.
 * @returns (record) => Promise<{ chargedCount, eventChargeLimitReached, chargeError, pushAttempts }>
 *   Rejects with DeliveryError only when the row could not be written (and so was not charged).
 */
export function createDeliverer({
    isPpe, eventName, pushData, charge, idempotencyKeyFor, sleep, logger, maxAttempts, backoffMs,
}) {
    return async (record) => {
        const pushAttempts = await pushWithRetry(pushData, record, { sleep, logger, maxAttempts, backoffMs });
        if (!isPpe) return { chargedCount: 0, eventChargeLimitReached: false, chargeError: null, pushAttempts };
        try {
            const result = await charge({ eventName, count: 1, idempotencyKey: idempotencyKeyFor(record) });
            return {
                chargedCount: result?.chargedCount ?? 0,
                eventChargeLimitReached: Boolean(result?.eventChargeLimitReached),
                chargeError: null,
                pushAttempts,
            };
        } catch (err) {
            return { chargedCount: null, eventChargeLimitReached: false, chargeError: err ?? new Error('charge failed'), pushAttempts };
        }
    };
}
