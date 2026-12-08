import { ConfigService } from '@nestjs/config';
import type { Handler, ScheduledEvent } from 'aws-lambda';
import configuration from '../config/configuration';
import {
    ScraperService,
    type ScrapeOptions,
    type ScrapeResult,
} from '../scraper/scraper.service';
import {
    isActiveTicketStatus,
    TicketsDynamoDbRepository,
    type DynamoTicketItem,
} from '../tickets/tickets-dynamodb.repository';
import { TicketAlertsService } from '../alerts/ticket-alerts.service';

export interface ScraperLambdaEvent extends Partial<ScheduledEvent> {
    includeClosed?: boolean;
    includeComments?: boolean;
    statusIds?: string[];
    dateFrom?: string;
    dateTo?: string;
    maxPages?: number;
    includePareceres?: boolean;
    skipAlerts?: boolean;
}

export interface ScraperLambdaOutput {
    success: boolean;
    scrapedAt: string;
    mode?: 'active' | 'historical';
    ticketsFound: number;
    ticketsUpserted: number;
    ticketsClosed: number;
    alertsSent?: number;
    error?: string;
}

export interface ScraperLambdaDeps {
    scraperService: Pick<ScraperService, 'scrape'>;
    dynamoRepo: Pick<
        TicketsDynamoDbRepository,
        'isEnabled' | 'upsertMany' | 'markAbsentAsResolved'
    > &
        Partial<
            Pick<
                TicketsDynamoDbRepository,
                'findAll' | 'updateAlertState' | 'saveSyncMeta'
            >
        >;
    alertsService?: Pick<TicketAlertsService, 'processSyncAlerts'>;
}

export async function runScraperSync(
    deps: ScraperLambdaDeps,
    options: ScrapeOptions & { skipAlerts?: boolean } = {},
): Promise<ScraperLambdaOutput> {
    const isHistorical = Boolean(options.includeClosed);
    const hasCustomOptions =
        isHistorical ||
        Boolean(options.includeComments) ||
        Boolean(options.statusIds?.length) ||
        Boolean(options.dateFrom) ||
        Boolean(options.dateTo) ||
        Boolean(options.maxPages) ||
        Boolean(options.includePareceres);

    const result: ScrapeResult = hasCustomOptions
        ? await deps.scraperService.scrape(options)
        : await deps.scraperService.scrape();
    const scrapedAtIso = result.scrapedAt.toISOString();

    if (!result.success) {
        if (!isHistorical && deps.dynamoRepo.isEnabled() && deps.dynamoRepo.saveSyncMeta) {
            try {
                await deps.dynamoRepo.saveSyncMeta({
                    lastSyncAt: scrapedAtIso,
                    lastSyncSuccess: false,
                    ticketsFound: 0,
                    ticketsUpserted: 0,
                    ticketsClosed: 0,
                    alertsSent: 0,
                    lastError: result.error,
                });
            } catch {
                // ignore sync meta persistence failure on error path
            }
        }
        return {
            success: false,
            scrapedAt: scrapedAtIso,
            ...(isHistorical ? { mode: 'historical' as const } : {}),
            ticketsFound: 0,
            ticketsUpserted: 0,
            ticketsClosed: 0,
            error: result.error,
        };
    }

    let previousTickets: DynamoTicketItem[] = [];
    let ticketsUpserted = 0;
    let ticketsClosed = 0;
    let alertsSent: number | undefined;

    if (deps.dynamoRepo.isEnabled()) {
        if (deps.dynamoRepo.findAll) {
            previousTickets = await deps.dynamoRepo.findAll();
        }

        ticketsUpserted =
            previousTickets.length > 0
                ? await deps.dynamoRepo.upsertMany(result.tickets, {
                      previousTickets,
                  })
                : await deps.dynamoRepo.upsertMany(result.tickets);

        const presentIds = result.tickets.map((t) => t.id);

        // Only auto-close absent tickets during regular active-ticket syncs (never during historical/date-filtered backfill)
        if (!isHistorical && !options.dateFrom && !options.dateTo) {
            ticketsClosed = await deps.dynamoRepo.markAbsentAsResolved(presentIds);
        }

        // Skip Telegram notifications during historical backfills to avoid spamming old tickets
        if (deps.alertsService && !isHistorical && !options.skipAlerts) {
            const presentSet = new Set(presentIds);
            const closedIds =
                presentIds.length > 0
                    ? previousTickets
                          .filter(
                              (item) =>
                                  !presentSet.has(item.id) &&
                                  isActiveTicketStatus(item.status),
                          )
                          .map((item) => item.id)
                    : [];

            const alertSummary = await deps.alertsService.processSyncAlerts({
                previousTickets,
                scrapedTickets: result.tickets,
                closedIds,
                persistAlertState: deps.dynamoRepo.updateAlertState
                    ? (ticketId, state) =>
                          deps.dynamoRepo.updateAlertState!(ticketId, state)
                    : undefined,
                now: result.scrapedAt,
            });
            alertsSent = alertSummary.sent;
        }

        if (!isHistorical && deps.dynamoRepo.saveSyncMeta) {
            await deps.dynamoRepo.saveSyncMeta({
                lastSyncAt: scrapedAtIso,
                lastSuccessAt: scrapedAtIso,
                lastSyncSuccess: true,
                ticketsFound: result.tickets.length,
                ticketsUpserted,
                ticketsClosed,
                alertsSent: alertsSent ?? 0,
                lastError: '',
            });
        }
    }

    return {
        success: true,
        scrapedAt: scrapedAtIso,
        ...(isHistorical ? { mode: 'historical' as const } : {}),
        ticketsFound: result.tickets.length,
        ticketsUpserted,
        ticketsClosed,
        ...(alertsSent !== undefined ? { alertsSent } : {}),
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
            alertsService: new TicketAlertsService(configService),
        };
    }
    return cachedDeps;
}

export const handler: Handler<ScraperLambdaEvent, ScraperLambdaOutput> = async (
    event,
) => {
    const options: ScrapeOptions & { skipAlerts?: boolean } =
        event && typeof event === 'object'
            ? {
                  includeClosed: Boolean(event.includeClosed),
                  includeComments: Boolean(event.includeComments),
                  statusIds: Array.isArray(event.statusIds)
                      ? event.statusIds
                      : undefined,
                  dateFrom: event.dateFrom,
                  dateTo: event.dateTo,
                  maxPages: event.maxPages,
                  includePareceres: Boolean(event.includePareceres),
                  skipAlerts: Boolean(event.skipAlerts),
              }
            : {};
    return runScraperSync(getDefaultDeps(), options);
};
