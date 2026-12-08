import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Ticket } from './ticket.entity';
import { TicketsService } from './tickets.service';
import { TicketsController } from './tickets.controller';
import { SyncScheduler } from './sync.scheduler';
import { TicketsDynamoDbRepository } from './tickets-dynamodb.repository';
import { ScraperModule } from '../scraper/scraper.module';
import { TicketAlertsService } from '../alerts/ticket-alerts.service';

@Module({
    imports: [
        TypeOrmModule.forFeature([Ticket]),
        ScraperModule,
    ],
    controllers: [TicketsController],
    providers: [
        TicketsDynamoDbRepository,
        TicketAlertsService,
        TicketsService,
        SyncScheduler,
    ],
    exports: [TicketsService, TicketsDynamoDbRepository, TicketAlertsService],
})
export class TicketsModule {}
