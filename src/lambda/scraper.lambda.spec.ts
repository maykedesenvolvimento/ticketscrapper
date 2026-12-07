import { runScraperSync } from './scraper.lambda';
import { type RawTicket } from '../scraper/scraper.service';

function makeTicket(id: string): RawTicket {
    return {
        id,
        openedAt: '07/12/2026 09:00',
        area: 'TI',
        service: 'Suporte',
        team: 'CTIC',
        description: `Chamado ${id}`,
        requester: 'Usuario',
        unit: 'Campus Paracatu',
        status: 'NOVA',
        assignee: '',
        attendedAt: '',
        priority: '1',
        waitTime: '1h',
    };
}

describe('scraper.lambda — runScraperSync', () => {
    it('upserts scraped tickets and marks absent ones as resolved in DynamoDB', async () => {
        const scraperService = {
            scrape: jest.fn().mockResolvedValue({
                success: true,
                tickets: [makeTicket('10'), makeTicket('11')],
                scrapedAt: new Date('2026-12-07T12:00:00.000Z'),
            }),
        };
        const dynamoRepo = {
            isEnabled: () => true,
            upsertMany: jest.fn().mockResolvedValue(2),
            markAbsentAsResolved: jest.fn().mockResolvedValue(1),
        };

        const output = await runScraperSync({ scraperService, dynamoRepo });

        expect(output).toEqual({
            success: true,
            scrapedAt: '2026-12-07T12:00:00.000Z',
            ticketsFound: 2,
            ticketsUpserted: 2,
            ticketsClosed: 1,
        });
        expect(dynamoRepo.upsertMany).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({ id: '10' }),
                expect.objectContaining({ id: '11' }),
            ]),
        );
        expect(dynamoRepo.markAbsentAsResolved).toHaveBeenCalledWith(['10', '11']);
    });

    it('returns failure summary without touching DynamoDB when scrape fails', async () => {
        const scraperService = {
            scrape: jest.fn().mockResolvedValue({
                success: false,
                tickets: [],
                scrapedAt: new Date('2026-12-07T12:05:00.000Z'),
                error: 'VirtualIF unreachable',
            }),
        };
        const dynamoRepo = {
            isEnabled: () => true,
            upsertMany: jest.fn(),
            markAbsentAsResolved: jest.fn(),
        };

        const output = await runScraperSync({ scraperService, dynamoRepo });

        expect(output.success).toBe(false);
        expect(output.error).toBe('VirtualIF unreachable');
        expect(dynamoRepo.upsertMany).not.toHaveBeenCalled();
        expect(dynamoRepo.markAbsentAsResolved).not.toHaveBeenCalled();
    });
});
