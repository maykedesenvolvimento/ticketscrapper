import { ConfigService } from '@nestjs/config';
import type {
    APIGatewayProxyEventV2,
    APIGatewayProxyStructuredResultV2,
    Handler,
} from 'aws-lambda';
import configuration from '../config/configuration';
import type { ScrapeResult } from '../scraper/scraper.service';
import { TicketsDynamoDbRepository } from '../tickets/tickets-dynamodb.repository';

export interface ApiLambdaDeps {
    dynamoRepo: Pick<
        TicketsDynamoDbRepository,
        'isEnabled' | 'getTableName' | 'findAll' | 'findOne' | 'upsertMany' | 'markAbsentAsResolved'
    >;
    scraperService?: { scrape(): Promise<ScrapeResult> };
    allowedOrigins?: string[];
    scrapeApiToken?: string;
}

function resolveCorsOrigin(
    requestOrigin: string | undefined,
    allowedOrigins: string[],
): string {
    if (allowedOrigins.includes('*')) return '*';
    if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
        return requestOrigin;
    }
    return allowedOrigins[0] ?? '*';
}

function jsonResponse(
    statusCode: number,
    body: unknown,
    corsOrigin: string,
): APIGatewayProxyStructuredResultV2 {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': corsOrigin,
            'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type,X-Scrape-Token',
            Vary: 'Origin',
        },
        body: JSON.stringify(body),
    };
}

export async function handleApiRequest(
    event: APIGatewayProxyEventV2,
    deps: ApiLambdaDeps,
): Promise<APIGatewayProxyStructuredResultV2> {
    const method = (event.requestContext?.http?.method ?? 'GET').toUpperCase();
    const rawPath = (event.rawPath ?? '/').replace(/\/+$/, '') || '/';
    const headers = event.headers ?? {};
    const requestOrigin = headers.origin ?? headers.Origin;
    const allowedOrigins = deps.allowedOrigins ?? ['*'];
    const corsOrigin = resolveCorsOrigin(requestOrigin, allowedOrigins);

    if (method === 'OPTIONS') {
        return {
            statusCode: 204,
            headers: {
                'Access-Control-Allow-Origin': corsOrigin,
                'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type,X-Scrape-Token',
                Vary: 'Origin',
            },
        };
    }

    try {
        if (method === 'GET' && (rawPath === '/' || rawPath === '/health')) {
            return jsonResponse(
                200,
                {
                    status: 'ok',
                    service: 'cticptu-api',
                    table: deps.dynamoRepo.getTableName(),
                },
                corsOrigin,
            );
        }

        if (method === 'GET' && rawPath === '/tickets') {
            const tickets = await deps.dynamoRepo.findAll();
            return jsonResponse(200, tickets, corsOrigin);
        }

        if (method === 'GET' && rawPath.startsWith('/tickets/')) {
            const id = decodeURIComponent(rawPath.slice('/tickets/'.length));
            if (!id) {
                return jsonResponse(400, { message: 'Missing ticket id' }, corsOrigin);
            }
            const ticket = await deps.dynamoRepo.findOne(id);
            if (!ticket) {
                return jsonResponse(404, { message: `Ticket ${id} not found` }, corsOrigin);
            }
            return jsonResponse(200, ticket, corsOrigin);
        }

        if (method === 'POST' && rawPath === '/tickets/scrape') {
            if (deps.scrapeApiToken) {
                const provided =
                    headers['x-scrape-token'] ?? headers['X-Scrape-Token'];
                if (provided !== deps.scrapeApiToken) {
                    return jsonResponse(401, { message: 'Unauthorized' }, corsOrigin);
                }
            }
            if (!deps.scraperService) {
                return jsonResponse(
                    501,
                    { message: 'On-demand scrape is not enabled on this endpoint' },
                    corsOrigin,
                );
            }
            const result = await deps.scraperService.scrape();
            if (!result.success) {
                return jsonResponse(
                    200,
                    {
                        success: false,
                        scrapedAt: result.scrapedAt.toISOString(),
                        ticketsFound: 0,
                        ticketsUpserted: 0,
                        ticketsClosed: 0,
                        error: result.error,
                    },
                    corsOrigin,
                );
            }
            let ticketsUpserted = 0;
            let ticketsClosed = 0;
            if (deps.dynamoRepo.isEnabled()) {
                ticketsUpserted = await deps.dynamoRepo.upsertMany(result.tickets);
                ticketsClosed = await deps.dynamoRepo.markAbsentAsResolved(
                    result.tickets.map((t) => t.id),
                );
            }
            return jsonResponse(
                200,
                {
                    success: true,
                    scrapedAt: result.scrapedAt.toISOString(),
                    ticketsFound: result.tickets.length,
                    ticketsUpserted,
                    ticketsClosed,
                },
                corsOrigin,
            );
        }

        return jsonResponse(404, { message: 'Not Found' }, corsOrigin);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return jsonResponse(500, { message: 'Internal Server Error', error: message }, corsOrigin);
    }
}

let cachedDeps: ApiLambdaDeps | null = null;

function getDefaultDeps(): ApiLambdaDeps {
    if (!cachedDeps) {
        process.env.DYNAMODB_ENABLED = process.env.DYNAMODB_ENABLED ?? 'true';
        const configService = new ConfigService(configuration());
        const allowedOrigins = (
            process.env.CORS_ALLOWED_ORIGINS ??
            'https://cticptu.web.app,https://cticptu.firebaseapp.com,http://localhost:3000'
        )
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

        cachedDeps = {
            dynamoRepo: new TicketsDynamoDbRepository(configService),
            allowedOrigins,
            scrapeApiToken: process.env.SCRAPE_API_TOKEN || undefined,
        };
    }
    return cachedDeps;
}

export const handler: Handler<
    APIGatewayProxyEventV2,
    APIGatewayProxyStructuredResultV2
> = async (event) => {
    return handleApiRequest(event, getDefaultDeps());
};
