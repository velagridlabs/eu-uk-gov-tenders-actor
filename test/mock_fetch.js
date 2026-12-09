// Preloaded (node --import) by actor.test.js so that main.js runs against canned API pages.
import { jsonResponse, tedCompetition, ukPage, ukPipeline } from './fixtures.js';

const mode = process.env.MOCK_MODE ?? 'ok';

globalThis.fetch = async (url) => {
    const { hostname } = new URL(url);
    if (mode === 'down') return jsonResponse('bad request', 400);
    if (hostname === 'api.ted.europa.eu') {
        if (mode === 'ted-down') return jsonResponse('bad request', 400);
        const notices = mode === 'empty' ? [] : [1, 2, 3, 4].map((n) => ({
            ...tedCompetition(), 'publication-number': `${n}-2026`,
        }));
        return jsonResponse({ notices, totalNoticeCount: notices.length });
    }
    if (hostname === 'www.find-tender.service.gov.uk') {
        const releases = mode === 'empty' ? [] : [1, 2, 3, 4].map((n) => ({ ...ukPipeline(), id: `10000${n}-2026` }));
        return jsonResponse(ukPage(releases));
    }
    throw new Error(`Unexpected request to ${hostname}`);
};
