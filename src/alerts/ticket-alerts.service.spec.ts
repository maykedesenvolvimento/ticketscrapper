import { ConfigService } from '@nestjs/config';
import {
    detectTicketAlertEvents,
    formatTelegramMessage,
    getTicketAgeHours,
    isWithinBusinessHours,
    parseOpenedAtToDate,
    parseWaitTimeHours,
    TicketAlertsService,
} from './ticket-alerts.service';
import { type RawTicket } from '../scraper/scraper.service';
import { type DynamoTicketItem } from '../tickets/tickets-dynamodb.repository';

function makeRaw(overrides: Partial<RawTicket> = {}): RawTicket {
    return {
        id: '131032',
        openedAt: '08/12/2026 09:00',
        area: 'TI',
        service: 'Suporte Técnico',
        team: 'CTIC Paracatu',
        description: 'Projetor da sala 102 sem imagem',
        requester: 'Prof. Carlos',
        unit: 'Campus Paracatu',
        status: 'NOVA',
        assignee: '',
        attendedAt: '',
        priority: '2',
        waitTime: '2h',
        ...overrides,
    };
}

function makeDynamo(overrides: Partial<DynamoTicketItem> = {}): DynamoTicketItem {
    return {
        ...makeRaw(),
        createdAt: '2026-12-08T12:00:00.000Z',
        updatedAt: '2026-12-08T12:00:00.000Z',
        ...overrides,
    };
}

function makeConfig(values: Record<string, unknown>): ConfigService {
    return {
        get: <T>(key: string) => values[key] as T,
    } as ConfigService;
}

describe('TicketAlertsService & helpers', () => {
    it('parses Brazilian openedAt dates and waitTime strings accurately', () => {
        const parsed = parseOpenedAtToDate('07/12/2026 09:30');
        expect(parsed).not.toBeNull();
        expect(parsed?.toISOString()).toBe('2026-12-07T12:30:00.000Z');

        expect(parseWaitTimeHours('2d 4h')).toBe(52);
        expect(parseWaitTimeHours('18h 30min')).toBe(18.5);
        expect(parseWaitTimeHours('')).toBeNull();

        const age = getTicketAgeHours(
            { openedAt: '07/12/2026 09:00', waitTime: '' },
            new Date('2026-12-08T14:00:00.000Z'), // 11:00 BRT -> 26h later
        );
        expect(age).toBeCloseTo(26, 1);
    });

    it('evaluates business hours in America/Sao_Paulo timezone', () => {
        // Tuesday 2026-12-08 10:00 BRT = 13:00 UTC
        expect(
            isWithinBusinessHours(new Date('2026-12-08T13:00:00.000Z'), 7, 19),
        ).toBe(true);
        // Tuesday 2026-12-08 21:00 BRT = 2026-12-09 00:00 UTC
        expect(
            isWithinBusinessHours(new Date('2026-12-09T00:00:00.000Z'), 7, 19),
        ).toBe(false);
        // Sunday 2026-12-06 10:00 BRT = 13:00 UTC
        expect(
            isWithinBusinessHours(new Date('2026-12-06T13:00:00.000Z'), 7, 19),
        ).toBe(false);
    });

    it('silently establishes baseline on initial bootstrap without spamming backlog', () => {
        const { events, nextStates } = detectTicketAlertEvents({
            previousTickets: [],
            scrapedTickets: [makeRaw({ id: '1' }), makeRaw({ id: '2' })],
            slaHours: 24,
            now: new Date('2026-12-08T14:00:00.000Z'),
        });

        expect(events).toHaveLength(0);
        expect(nextStates.size).toBe(2);
    });

    it('detects NEW_TICKET, STATUS_CHANGED, ASSIGNEE_CHANGED, REOPENED, RESOLVED and SLA_BREACHED with deduplication', () => {
        const now = new Date('2026-12-08T16:00:00.000Z'); // 13:00 BRT
        const previousTickets: DynamoTicketItem[] = [
            makeDynamo({ id: '100', status: 'NOVA', openedAt: '07/12/2026 08:00' }), // 29h old -> SLA breach
            makeDynamo({ id: '101', status: 'NOVA', assignee: '' }), // will move to EM ATENDIMENTO + assignee
            makeDynamo({ id: '102', status: 'RESOLVIDA' }), // will reopen
            makeDynamo({ id: '103', status: 'EM ATENDIMENTO' }), // absent -> resolved
        ];

        const scrapedTickets: RawTicket[] = [
            makeRaw({ id: '100', status: 'NOVA', openedAt: '07/12/2026 08:00' }),
            makeRaw({ id: '101', status: 'EM ATENDIMENTO', assignee: 'Mayke Santos' }),
            makeRaw({ id: '102', status: 'NOVA', openedAt: '08/12/2026 12:00' }),
            makeRaw({ id: '104', status: 'NOVA', openedAt: '08/12/2026 12:50' }), // brand new
        ];

        const { events, nextStates } = detectTicketAlertEvents({
            previousTickets,
            scrapedTickets,
            closedIds: ['103'],
            slaHours: 24,
            now,
        });

        const typesById = events.map((e) => `${e.ticket.id}:${e.type}`);
        expect(typesById).toContain('100:SLA_BREACHED');
        expect(typesById).toContain('101:STATUS_CHANGED');
        expect(typesById).toContain('101:ASSIGNEE_CHANGED');
        expect(typesById).toContain('102:REOPENED');
        expect(typesById).toContain('104:NEW_TICKET');
        expect(typesById).toContain('103:STATUS_CHANGED');

        // Run again with persisted alertState — zero duplicate alerts!
        const updatedPrev: DynamoTicketItem[] = [
            makeDynamo({
                ...scrapedTickets[0],
                alertState: nextStates.get('100'),
            }),
            makeDynamo({
                ...scrapedTickets[1],
                alertState: nextStates.get('101'),
            }),
            makeDynamo({
                ...scrapedTickets[2],
                alertState: nextStates.get('102'),
            }),
            makeDynamo({
                ...scrapedTickets[3],
                alertState: nextStates.get('104'),
            }),
        ];

        const secondPass = detectTicketAlertEvents({
            previousTickets: updatedPrev,
            scrapedTickets,
            closedIds: [],
            slaHours: 24,
            now,
        });
        expect(secondPass.events).toHaveLength(0);
    });

    it('delivers Telegram HTML messages and persists alertState', async () => {
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            text: async () => '{"ok":true}',
        });
        const persistAlertState = jest.fn().mockResolvedValue(undefined);

        const service = new TicketAlertsService(
            makeConfig({
                'alerts.telegramBotToken': 'bot-token-123',
                'alerts.telegramChatId': '-100999',
                'alerts.slaHours': 24,
                'alerts.businessHoursOnly': false,
                'alerts.appBaseUrl': 'https://cticptu.web.app',
            }),
            fetchMock,
        );

        const summary = await service.processSyncAlerts({
            previousTickets: [makeDynamo({ id: '1' })],
            scrapedTickets: [
                makeRaw({ id: '1' }),
                makeRaw({ id: '2', description: 'Erro <critico> & sem rede' }),
            ],
            persistAlertState,
            now: new Date('2026-12-08T14:00:00.000Z'),
        });

        expect(summary).toEqual({
            detected: 1,
            sent: 1,
            skippedByBusinessHours: false,
            channelsConfigured: true,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.telegram.org/botbot-token-123/sendMessage');
        const payload = JSON.parse(init.body);
        expect(payload.chat_id).toBe('-100999');
        expect(payload.parse_mode).toBe('HTML');
        expect(payload.text).toContain('#2');
        expect(payload.text).toContain('Erro &lt;critico&gt; &amp; sem rede');
        expect(payload.text).toContain('https://cticptu.web.app/?ticket=2');
        expect(persistAlertState).toHaveBeenCalledWith(
            '2',
            expect.objectContaining({
                sentEventKeys: expect.arrayContaining(['NEW:2']),
            }),
        );
    });

    it('skips sending outside business hours when businessHoursOnly is true', async () => {
        const fetchMock = jest.fn();
        const service = new TicketAlertsService(
            makeConfig({
                'alerts.telegramBotToken': 'bot-token-123',
                'alerts.telegramChatId': '-100999',
                'alerts.businessHoursOnly': true,
                'alerts.businessStartHour': 7,
                'alerts.businessEndHour': 19,
                'alerts.timezone': 'America/Sao_Paulo',
            }),
            fetchMock,
        );

        const summary = await service.processSyncAlerts({
            previousTickets: [makeDynamo({ id: '1' })],
            scrapedTickets: [makeRaw({ id: '1' }), makeRaw({ id: '2' })],
            now: new Date('2026-12-09T01:00:00.000Z'), // 22:00 BRT
        });

        expect(summary.detected).toBe(1);
        expect(summary.sent).toBe(0);
        expect(summary.skippedByBusinessHours).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('formats SLA breach message cleanly', () => {
        const msg = formatTelegramMessage({
            type: 'SLA_BREACHED',
            eventKey: 'SLA:555:24h',
            ticket: makeRaw({ id: '555' }),
            ageHours: 30,
            slaHours: 24,
        });
        expect(msg).toContain('SLA Estourado');
        expect(msg).toContain('1d 6h');
    });
});

describe('public/qr.js — offline QR SVG generator', () => {
    it('generates valid ISO 18004 QR matrix and SVG for ticket deep-link', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const qr = require('../../public/qr.js');
        const url = 'https://cticptu.web.app/?ticket=131032';
        const { version, size, grid } = qr.buildMatrix(url);

        expect(version).toBeGreaterThanOrEqual(2);
        expect(size).toBe(17 + version * 4);
        // Top-left finder corners must be dark
        expect(grid[0][0]).toBe(1);
        expect(grid[0][6]).toBe(1);
        expect(grid[6][0]).toBe(1);
        expect(grid[3][3]).toBe(1);
        // Dark module at (4*version + 9, 8)
        expect(grid[4 * version + 9][8]).toBe(1);

        const svg: string = qr.generateQrSvg(url, 96);
        expect(svg).toContain('<svg ');
        expect(svg).toContain('width="96"');
        expect(svg).toContain('<path d="M');
    });
});
