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

    it('processes alerts and saves sync metadata when alertsService and saveSyncMeta are provided', async () => {
        const scraperService = {
            scrape: jest.fn().mockResolvedValue({
                success: true,
                tickets: [makeTicket('10'), makeTicket('11')],
                scrapedAt: new Date('2026-12-08T12:00:00.000Z'),
            }),
        };
        const dynamoRepo = {
            isEnabled: () => true,
            findAll: jest.fn().mockResolvedValue([
                {
                    ...makeTicket('10'),
                    createdAt: '2026-12-08T10:00:00.000Z',
                    updatedAt: '2026-12-08T10:00:00.000Z',
                },
                {
                    ...makeTicket('99'),
                    status: 'EM ATENDIMENTO',
                    createdAt: '2026-12-08T10:00:00.000Z',
                    updatedAt: '2026-12-08T10:00:00.000Z',
                },
            ]),
            upsertMany: jest.fn().mockResolvedValue(2),
            markAbsentAsResolved: jest.fn().mockResolvedValue(1),
            updateAlertState: jest.fn().mockResolvedValue(undefined),
            saveSyncMeta: jest.fn().mockResolvedValue(undefined),
        };
        const alertsService = {
            processSyncAlerts: jest.fn().mockResolvedValue({
                detected: 2,
                sent: 2,
                skippedByBusinessHours: false,
                channelsConfigured: true,
            }),
        };

        const output = await runScraperSync({
            scraperService,
            dynamoRepo,
            alertsService,
        });

        expect(output.alertsSent).toBe(2);
        expect(alertsService.processSyncAlerts).toHaveBeenCalledWith(
            expect.objectContaining({
                closedIds: ['99'],
            }),
        );
        expect(dynamoRepo.saveSyncMeta).toHaveBeenCalledWith(
            expect.objectContaining({
                lastSyncSuccess: true,
                ticketsFound: 2,
                alertsSent: 2,
            }),
        );
    });

    it('skips markAbsentAsResolved and Telegram alerts during historical backfill (includeClosed: true)', async () => {
        const scraperService = {
            scrape: jest.fn().mockResolvedValue({
                success: true,
                tickets: [makeTicket('501'), makeTicket('502')],
                scrapedAt: new Date('2026-12-08T18:00:00.000Z'),
                mode: 'historical',
            }),
        };
        const dynamoRepo = {
            isEnabled: () => true,
            findAll: jest.fn().mockResolvedValue([]),
            upsertMany: jest.fn().mockResolvedValue(2),
            markAbsentAsResolved: jest.fn(),
            saveSyncMeta: jest.fn(),
        };
        const alertsService = {
            processSyncAlerts: jest.fn(),
        };

        const output = await runScraperSync(
            { scraperService, dynamoRepo, alertsService },
            { includeClosed: true, maxPages: 5 },
        );

        expect(output.success).toBe(true);
        expect(output.mode).toBe('historical');
        expect(scraperService.scrape).toHaveBeenCalledWith(
            expect.objectContaining({ includeClosed: true, maxPages: 5 }),
        );
        expect(dynamoRepo.markAbsentAsResolved).not.toHaveBeenCalled();
        expect(alertsService.processSyncAlerts).not.toHaveBeenCalled();
    });
});
