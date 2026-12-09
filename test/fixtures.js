// Trimmed from live TED v3 and Find a Tender responses (December 2026). Contact details removed.
import { parseInput } from '../src/input.js';

export const NOW = new Date('2026-12-08T12:00:00Z');
export const FETCHED_AT = NOW.toISOString();

export const optionsFor = (input = {}) => parseInput(input, { now: NOW }).options;

export const tedCompetition = () => ({
    'publication-number': '853846-2026',
    'publication-date': '2026-12-08+01:00',
    'notice-type': 'cn-standard',
    'form-type': 'competition',
    'official-language': ['DEU'],
    'notice-title': { eng: 'Germany – Construction work – Hochbehälter', deu: 'Deutschland – Bauarbeiten – Hochbehälter' },
    'title-proc': { deu: 'Anbindung Hochbehälter - Los 02' },
    'description-proc': { deu: 'Tief- und Leitungsbauarbeiten' },
    'description-lot': { deu: ['Los 02'] },
    'buyer-name': { deu: ['Verbandsgemeinde Ransbach-Baumbach'] },
    'buyer-country': ['DEU'],
    'main-classification-proc': ['45000000'],
    'classification-cpv': ['45000000', '45231100', '45000000', '45231100'],
    'estimated-value-proc': '557385.00',
    'estimated-value-cur-proc': 'EUR',
    'total-value': 600000,
    'total-value-cur': ['EUR'],
    'deadline-receipt-tender-date-lot': ['2027-02-01+01:00', '2027-01-21+01:00'],
    'deadline-receipt-tender-time-lot': ['12:00:00+01:00', '10:00:00+01:00'],
});

export const tedPin = () => ({
    'publication-number': '853847-2026',
    'publication-date': '2026-12-08+01:00',
    'notice-type': 'pin-only',
    'form-type': 'planning',
    'official-language': ['POL'],
    'title-part': { pol: ['Publiczny transport zbiorowy'] },
    'description-part': { pol: ['Usługi transportu'] },
    'buyer-name': { pol: ['Gmina Dobrzany'] },
    'buyer-country': ['POL'],
    'main-classification-part': ['60112000'],
    'classification-cpv': ['60112000'],
});

const ukDoc = (id, noticeType) => ({ id, noticeType, url: `https://www.find-tender.service.gov.uk/Notice/${id}` });

export const ukPipeline = () => ({
    id: '116349-2026',
    ocid: 'ocds-h6vhtk-052407',
    tag: ['planningUpdate'],
    date: '2026-12-08T18:07:09Z',
    language: 'en',
    buyer: { id: 'GB-PPON-1', name: 'Walsall Council' },
    parties: [{ id: 'GB-PPON-1', name: 'Walsall Council', roles: ['buyer'], address: { country: 'GB' } }],
    planning: { documents: [ukDoc('116349-2026', 'UK1')] },
    tender: {
        title: 'Waste Treatment & Disposal Services',
        description: 'Treatment and disposal of mattresses',
        items: [{ id: '1', additionalClassifications: [{ scheme: 'CPV', id: '90510000' }] }],
        value: { amountGross: 12000000, amount: 10000000, currency: 'GBP' },
        communication: { futureNoticeDate: '2027-01-04T23:59:59Z' },
    },
});

export const ukEngagement = () => ({
    id: '116354-2026',
    ocid: 'ocds-h6vhtk-07cde0',
    tag: ['planning'],
    date: '2026-12-08T21:31:06Z',
    language: 'en',
    buyer: { id: 'GB-PPON-2', name: 'Central Bedfordshire Council' },
    parties: [{ id: 'GB-PPON-2', roles: ['buyer'], address: { country: 'GB' } }],
    planning: {
        milestones: [{ id: 'engagement', type: 'engagement', dueDate: '2027-01-12T23:59:59+00:00' }],
        documents: [ukDoc('116354-2026', 'UK2')],
    },
    tender: {
        title: 'Mental Health Prevention Support Service',
        description: 'Preliminary market engagement for adults.',
        items: [{ id: '1', additionalClassifications: [{ scheme: 'CPV', id: '85000000' }] }],
    },
});

/** Legacy (pre Procurement Act 2023) format: no notice type, no buyer country. */
export const ukLegacyAward = () => ({
    id: '116353-2026',
    ocid: 'ocds-h6vhtk-07cddf',
    tag: ['award', 'contract'],
    date: '2026-12-08T21:29:22Z',
    language: 'en',
    buyer: { id: 'GB-FTS-189016', name: "The Mayor's Office for Policing and Crime" },
    parties: [{ id: 'GB-FTS-189016', roles: ['buyer'] }],
    tender: {
        title: 'Mapinfo Licences',
        description: 'Desktop mapping GIS software solution.<br/><br/>Three years &amp; support.',
        classification: { scheme: 'CPV', id: '72000000' },
        lots: [{ id: '1' }],
    },
    awards: [{ id: '1', status: 'active' }],
    contracts: [{ id: '1', value: { amount: 212439.73, currency: 'GBP' } }],
});

export const ukPage = (releases, next) => ({ releases, ...(next ? { links: { next } } : {}) });

export const jsonResponse = (body, status = 200, headers = {}) => new Response(
    typeof body === 'string' ? body : JSON.stringify(body),
    { status, headers },
);
