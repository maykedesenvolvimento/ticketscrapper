import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { OnApplicationBootstrap } from '@nestjs/common';
import { ScraperService } from '../scraper/scraper.service';
import { TicketsService } from './tickets.service';
import {
    isActiveTicketStatus,
    TicketsDynamoDbRepository,
    type DynamoTicketItem,
} from './tickets-dynamodb.repository';
import { TicketAlertsService } from '../alerts/ticket-alerts.service';

/**
 * Scheduled sync: scrape + persist on the interval defined by SCRAPER_CRON.
 * Also runs once immediately on application bootstrap so the first
 * sync doesn't have to wait for the cron interval.
 */
@Injectable()
export class SyncScheduler implements OnApplicationBootstrap {
    private readonly logger = new Logger(SyncScheduler.name);

    constructor(
        private readonly scraperService: ScraperService,
        private readonly ticketsService: TicketsService,
        @Optional()
        private readonly dynamoRepo?: TicketsDynamoDbRepository,
        @Optional()
        private readonly alertsService?: TicketAlertsService,
    ) { }

    /** Runs once when the application finishes bootstrapping. */
    async onApplicationBootstrap(): Promise<void> {
        this.logger.log('Initial sync on startup...');
        await this.sync();
    }

    @Cron(process.env.SCRAPER_CRON ?? '*/90 * * * * *', {
        name: 'ticket-sync',
    })
    async handleCron(): Promise<void> {
        this.logger.log('Scheduled sync started');
        await this.sync();
    }

    private running = false;

    private async sync(): Promise<void> {
        if (this.running) {
            this.logger.warn('Previous sync still running — skipping');
            return;
        }
        this.running = true;
        try {
            await this.runSync();
        } finally {
            this.running = false;
        }
    }

    private async runSync(): Promise<void> {
        const result = await this.scraperService.scrape();
        const scrapedAtIso = result.scrapedAt.toISOString();

        if (!result.success) {
            this.logger.error(`Sync failed: ${result.error}`);
            if (this.dynamoRepo?.isEnabled()) {
                await this.dynamoRepo
                    .saveSyncMeta({
                        lastSyncAt: scrapedAtIso,
                        lastSyncSuccess: false,
                        ticketsFound: 0,
                        ticketsUpserted: 0,
                        ticketsClosed: 0,
                        alertsSent: 0,
                        lastError: result.error,
                    })
                    .catch(() => undefined);
            }
            return;
        }

        let previousTickets: DynamoTicketItem[] = [];
        if (this.alertsService && this.dynamoRepo?.isEnabled()) {
            previousTickets = await this.dynamoRepo.findAll();
        }

        const upserted = await this.ticketsService.upsertMany(result.tickets);
        const presentIds = result.tickets.map(t => t.id);
        const closed = await this.ticketsService.markAbsentAsResolved(presentIds);

        let alertsSent = 0;
        if (this.alertsService && this.dynamoRepo?.isEnabled()) {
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

            const summary = await this.alertsService.processSyncAlerts({
                previousTickets,
                scrapedTickets: result.tickets,
                closedIds,
                persistAlertState: (id, state) =>
                    this.dynamoRepo!.updateAlertState(id, state),
                now: result.scrapedAt,
            });
            alertsSent = summary.sent;
        }

        if (this.dynamoRepo?.isEnabled()) {
            await this.dynamoRepo
                .saveSyncMeta({
                    lastSyncAt: scrapedAtIso,
                    lastSuccessAt: scrapedAtIso,
                    lastSyncSuccess: true,
                    ticketsFound: result.tickets.length,
                    ticketsUpserted: upserted,
                    ticketsClosed: closed,
                    alertsSent,
                    lastError: '',
                })
                .catch(() => undefined);
        }

        this.logger.log(
            `Sync completed — ${result.tickets.length} scraped, ${upserted} upserted, ${closed} auto-closed, ${alertsSent} alert(s) sent at ${scrapedAtIso}`,
        );
    }
}
