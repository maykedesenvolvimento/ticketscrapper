import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { handleApiRequest, type ApiLambdaDeps } from './api.lambda';

function makeEvent(
    method: string,
    rawPath: string,
    headers: Record<string, string> = {},
): APIGatewayProxyEventV2 {
    return {
        version: '2.0',
        routeKey: '$default',
        rawPath,
        rawQueryString: '',
        headers,
        requestContext: {
            http: {
                method,
                path: rawPath,
                protocol: 'HTTP/1.1',
                sourceIp: '127.0.0.1',
                userAgent: 'jest',
            },
        },
        isBase64Encoded: false,
    } as APIGatewayProxyEventV2;
}

describe('api.lambda — handleApiRequest', () => {
    const sampleTicket = {
        id: '131032',
        openedAt: '07/12/2026 10:00',
        area: 'TI',
        service: 'Suporte',
        team: 'CTIC',
        description: 'Impressora offline',
        requester: 'Maria',
        unit: 'Campus Paracatu',
        status: 'NOVA',
        assignee: '',
        attendedAt: '',
        priority: '2',
        waitTime: '1h',
        createdAt: '2026-12-07T13:00:00.000Z',
        updatedAt: '2026-12-07T13:00:00.000Z',
    };

    const makeDeps = (overrides: Partial<ApiLambdaDeps> = {}): ApiLambdaDeps => ({
        dynamoRepo: {
            isEnabled: () => true,
            getTableName: () => 'CticptuTickets-prod',
            findAll: jest.fn().mockResolvedValue([sampleTicket]),
            findOne: jest.fn().mockImplementation((id: string) =>
                Promise.resolve(id === sampleTicket.id ? sampleTicket : null),
            ),
            upsertMany: jest.fn().mockResolvedValue(1),
            markAbsentAsResolved: jest.fn().mockResolvedValue(0),
        },
        allowedOrigins: ['https://cticptu.web.app', 'http://localhost:3000'],
        ...overrides,
    });

    it('returns health status with matching CORS origin', async () => {
        const res = await handleApiRequest(
            makeEvent('GET', '/health', { origin: 'https://cticptu.web.app' }),
            makeDeps(),
        );

        expect(res.statusCode).toBe(200);
        expect(res.headers?.['Access-Control-Allow-Origin']).toBe(
            'https://cticptu.web.app',
        );
        expect(JSON.parse(res.body ?? '{}')).toEqual({
            status: 'ok',
            service: 'cticptu-api',
            table: 'CticptuTickets-prod',
        });
    });

    it('returns all tickets on GET /tickets', async () => {
        const res = await handleApiRequest(makeEvent('GET', '/tickets'), makeDeps());

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body ?? '[]')).toHaveLength(1);
    });

    it('returns 200 for known ticket and 404 for unknown ticket', async () => {
        const deps = makeDeps();
        const okRes = await handleApiRequest(
            makeEvent('GET', '/tickets/131032'),
            deps,
        );
        expect(okRes.statusCode).toBe(200);
        expect(JSON.parse(okRes.body ?? '{}').id).toBe('131032');

        const missingRes = await handleApiRequest(
            makeEvent('GET', '/tickets/999999'),
            deps,
        );
        expect(missingRes.statusCode).toBe(404);
    });

    it('handles OPTIONS preflight with 204', async () => {
        const res = await handleApiRequest(
            makeEvent('OPTIONS', '/tickets', { origin: 'http://localhost:3000' }),
            makeDeps(),
        );
        expect(res.statusCode).toBe(204);
        expect(res.headers?.['Access-Control-Allow-Origin']).toBe(
            'http://localhost:3000',
        );
    });

    it('enforces X-Scrape-Token on POST /tickets/scrape when configured', async () => {
        const deps = makeDeps({
            scrapeApiToken: 'secret-token',
            scraperService: {
                scrape: jest.fn().mockResolvedValue({
                    success: true,
                    tickets: [sampleTicket],
                    scrapedAt: new Date('2026-12-07T14:00:00.000Z'),
                }),
            },
        });

        const denied = await handleApiRequest(
            makeEvent('POST', '/tickets/scrape'),
            deps,
        );
        expect(denied.statusCode).toBe(401);

        const allowed = await handleApiRequest(
            makeEvent('POST', '/tickets/scrape', { 'x-scrape-token': 'secret-token' }),
            deps,
        );
        expect(allowed.statusCode).toBe(200);
        expect(JSON.parse(allowed.body ?? '{}').ticketsFound).toBe(1);
    });
});
