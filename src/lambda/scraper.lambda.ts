import { ConfigService } from '@nestjs/config';
import type { Handler, ScheduledEvent } from 'aws-lambda';
import configuration from '../config/configuration';
import { ScraperService, type ScrapeResult } from '../scraper/scraper.service';
import { TicketsDynamoDbRepository } from '../tickets/tickets-dynamodb.repository';

export interface ScraperLambdaOutput {
    success: boolean;
    scrapedAt: string;
    ticketsFound: number;
    ticketsUpserted: number;
    ticketsClosed: number;
    error?: string;
}

export interface ScraperLambdaDeps {
    scraperService: Pick<ScraperService, 'scrape'>;
    dynamoRepo: Pick<
        TicketsDynamoDbRepository,
        'isEnabled' | 'upsertMany' | 'markAbsentAsResolved'
    >;
}

export async function runScraperSync(
    deps: ScraperLambdaDeps,
): Promise<ScraperLambdaOutput> {
    const result: ScrapeResult = await deps.scraperService.scrape();

    if (!result.success) {
        return {
            success: false,
            scrapedAt: result.scrapedAt.toISOString(),
            ticketsFound: 0,
            ticketsUpserted: 0,
            ticketsClosed: 0,
            error: result.error,
        };
    }

    let ticketsUpserted = 0;
    let ticketsClosed = 0;

    if (deps.dynamoRepo.isEnabled()) {
        ticketsUpserted = await deps.dynamoRepo.upsertMany(result.tickets);
        const presentIds = result.tickets.map((t) => t.id);
        ticketsClosed = await deps.dynamoRepo.markAbsentAsResolved(presentIds);
    }

    return {
        success: true,
        scrapedAt: result.scrapedAt.toISOString(),
        ticketsFound: result.tickets.length,
        ticketsUpserted,
        ticketsClosed,
    };
}

let cachedDeps: ScraperLambdaDeps | null = null;

function getDefaultDeps(): ScraperLambdaDeps {
    if (!cachedDeps) {
        process.env.DYNAMODB_ENABLED = process.env.DYNAMODB_ENABLED ?? 'true';
        const configService = new ConfigService(configuration());
        cachedDeps = {
            scraperService: new ScraperService(configService),
            dynamoRepo: new TicketsDynamoDbRepository(configService),
        };
    }
    return cachedDeps;
}

export const handler: Handler<ScheduledEvent, ScraperLambdaOutput> = async () => {
    return runScraperSync(getDefaultDeps());
};
