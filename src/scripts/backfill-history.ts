import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import configuration from '../config/configuration';
import { ScraperService } from '../scraper/scraper.service';
import { TicketsDynamoDbRepository } from '../tickets/tickets-dynamodb.repository';
import { runScraperSync } from '../lambda/scraper.lambda';

/**
 * CLI backfill script to import historical/closed tickets from VirtualIF
 * (ATENDIDA, FINALIZADA, CANCELADA, etc.) into DynamoDB to populate the CTIC Wiki.
 *
 * Usage:
 *   npm run sync:history
 *   npm run sync:history -- --max-pages=20 --from=01/01/2025 --to=31/12/2026 --pareceres
 */
async function main() {
    const args = process.argv.slice(2);
    const getArg = (prefix: string): string | undefined => {
        const found = args.find((a) => a.startsWith(prefix));
        return found ? found.slice(prefix.length) : undefined;
    };

    const maxPagesRaw = getArg('--max-pages=');
    const maxPages = maxPagesRaw ? parseInt(maxPagesRaw, 10) : undefined;
    const dateFrom = getArg('--from=');
    const dateTo = getArg('--to=');
    const statusIdsRaw = getArg('--status-ids=');
    const statusIds = statusIdsRaw
        ? statusIdsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
    const includePareceres = args.includes('--pareceres');
    const skipComments = args.includes('--no-comments');
    const includeComments = !skipComments;
    const purgeFirst = args.includes('--purge');

    process.env.DYNAMODB_ENABLED = process.env.DYNAMODB_ENABLED ?? 'true';
    const configService = new ConfigService(configuration());
    const scraperService = new ScraperService(configService);
    const dynamoRepo = new TicketsDynamoDbRepository(configService);

    if (purgeFirst) {
        const existing = await dynamoRepo.findAll();
        const removed = await dynamoRepo.deleteTicketIds(existing.map((t) => t.id));
        console.log(
            `[backfill-history] Purged ${removed} existing ticket record(s) from ${dynamoRepo.getTableName()} (portal users/links/docs preserved).`,
        );
    }

    console.log(
        `[backfill-history] Starting historical VirtualIF scrape -> DynamoDB (${dynamoRepo.getTableName()})`,
        {
            includeClosed: true,
            includeComments,
            maxPages,
            dateFrom,
            dateTo,
            statusIds,
            includePareceres,
        },
    );

    const output = await runScraperSync(
        { scraperService, dynamoRepo },
        {
            includeClosed: true,
            includeComments,
            statusIds,
            dateFrom,
            dateTo,
            maxPages: Number.isFinite(maxPages) ? maxPages : undefined,
            includePareceres,
            skipAlerts: true,
        },
    );

    console.log('[backfill-history] Finished:', JSON.stringify(output, null, 2));
    if (!output.success) {
        process.exit(1);
    }
}

main().catch((err) => {
    console.error('[backfill-history] Fatal error:', err);
    process.exit(1);
});
