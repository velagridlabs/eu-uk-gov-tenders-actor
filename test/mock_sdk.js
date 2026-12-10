// Preloaded (node --import) by actor.test.js next to mock_fetch.js: injects Apify SDK faults so the
// real main.js can be exercised against failing dataset writes and charges.
import { Actor } from 'apify';

const mode = process.env.MOCK_SDK ?? 'ok';
const transient = () => Object.assign(new Error('Service Unavailable'), { statusCode: 503 });

const originalPush = Actor.pushData.bind(Actor);
const originalCharge = Actor.charge.bind(Actor);
let pushCalls = 0;
let chargeCalls = 0;

Actor.pushData = async (...args) => {
    pushCalls += 1;
    if (mode === 'push-down') throw transient();
    // The first record fails twice and then succeeds on the third attempt.
    if (mode === 'push-flaky' && pushCalls <= 2) throw transient();
    return originalPush(...args);
};

Actor.charge = async (options) => {
    chargeCalls += 1;
    if (process.env.MOCK_SDK_LOG_KEYS) process.stdout.write(`IDEMPOTENCY_KEY ${options.idempotencyKey}\n`);
    // The platform raises these while a run is in progress (here: right after the third charge).
    if ((mode === 'aborting' || mode === 'migrating') && chargeCalls === 3) {
        const result = await originalCharge(options);
        Actor.config.getEventManager().emit(mode);
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        return result;
    }
    if (mode === 'charge-throw' && chargeCalls === 2) {
        // The SDK counts the event locally before calling the platform, so it may already be debited.
        await originalCharge(options);
        throw transient();
    }
    return originalCharge(options);
};
