import { ConfigService } from '@nestjs/config';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
    isActiveTicketStatus,
    TicketsDynamoDbRepository,
} from './tickets-dynamodb.repository';
import { TicketsService } from './tickets.service';
import { type RawTicket } from '../scraper/scraper.service';

function makeRawTicket(id: string, status = 'NOVA'): RawTicket {
    return {
        id,
        openedAt: '07/12/2026 10:00',
        area: 'TI',
        service: 'Suporte',
        team: 'CTIC',
        description: `Chamado ${id}`,
        requester: 'Servidor IFTM',
        unit: 'Campus Paracatu',
        status,
        assignee: '',
        attendedAt: '',
        priority: '1',
        waitTime: '2h',
    };
}

function makeConfig(values: Record<string, unknown>): ConfigService {
    return {
        get: <T>(key: string) => values[key] as T,
    } as ConfigService;
}

describe('TicketsDynamoDbRepository', () => {
    it('is disabled when aws.dynamodbEnabled is false', async () => {
        const send = jest.fn();
        const repo = new TicketsDynamoDbRepository(
            makeConfig({ 'aws.dynamodbEnabled': false }),
            { send } as unknown as DynamoDBDocumentClient,
        );

        expect(repo.isEnabled()).toBe(false);
        expect(await repo.upsertMany([makeRawTicket('1')])).toBe(0);
        expect(await repo.markAbsentAsResolved(['1'])).toBe(0);
        expect(send).not.toHaveBeenCalled();
    });

    it('upserts tickets via UpdateCommand with if_not_exists(createdAt)', async () => {
        const send = jest.fn().mockResolvedValue({});
        const repo = new TicketsDynamoDbRepository(
            makeConfig({
                'aws.dynamodbEnabled': true,
                'aws.dynamodbTable': 'CticptuTickets-test',
            }),
            { send } as unknown as DynamoDBDocumentClient,
        );

        const count = await repo.upsertMany([
            makeRawTicket('101'),
            makeRawTicket('102', 'EM ATENDIMENTO'),
        ]);

        expect(count).toBe(2);
        expect(send).toHaveBeenCalledTimes(2);
        const firstCmd = send.mock.calls[0][0] as UpdateCommand;
        expect(firstCmd).toBeInstanceOf(UpdateCommand);
        expect(firstCmd.input.TableName).toBe('CticptuTickets-test');
        expect(firstCmd.input.Key).toEqual({ id: '101' });
        expect(firstCmd.input.UpdateExpression).toContain(
            'createdAt = if_not_exists(createdAt, :createdAt)',
        );
    });

    it('marks only absent active tickets as RESOLVIDA', async () => {
        const send = jest.fn().mockImplementation((cmd: unknown) => {
            if (cmd instanceof ScanCommand) {
                return Promise.resolve({
                    Items: [
                        { id: '101', status: 'NOVA', updatedAt: '2026-12-07T10:00:00.000Z' },
                        { id: '102', status: 'EM ATENDIMENTO', updatedAt: '2026-12-07T11:00:00.000Z' },
                        { id: '103', status: 'RESOLVIDA', updatedAt: '2026-12-07T09:00:00.000Z' },
                    ],
                });
            }
            return Promise.resolve({});
        });

        const repo = new TicketsDynamoDbRepository(
            makeConfig({
                'aws.dynamodbEnabled': true,
                'aws.dynamodbTable': 'CticptuTickets-test',
            }),
            { send } as unknown as DynamoDBDocumentClient,
        );

        const closed = await repo.markAbsentAsResolved(['101']);

        expect(closed).toBe(1);
        const updateCalls = send.mock.calls.filter(([c]) => c instanceof UpdateCommand);
        expect(updateCalls).toHaveLength(1);
        expect((updateCalls[0][0] as UpdateCommand).input.Key).toEqual({ id: '102' });
        expect(
            (updateCalls[0][0] as UpdateCommand).input.ExpressionAttributeValues?.[':status'],
        ).toBe('RESOLVIDA');
    });

    it('keeps SQLite upsert working even when DynamoDB throws', async () => {
        const sqliteRepo = {
            upsert: jest.fn().mockResolvedValue({ generatedMaps: [] }),
        };
        const failingDynamo = {
            isEnabled: () => true,
            upsertMany: jest.fn().mockRejectedValue(new Error('DynamoDB throttled')),
        } as unknown as TicketsDynamoDbRepository;

        const service = new TicketsService(sqliteRepo as never, failingDynamo);
        const count = await service.upsertMany([makeRawTicket('500')]);

        expect(count).toBe(1);
        expect(sqliteRepo.upsert).toHaveBeenCalledTimes(1);
        expect(failingDynamo.upsertMany).toHaveBeenCalledTimes(1);
    });

    it('recognizes active ticket statuses', () => {
        expect(isActiveTicketStatus('NOVA')).toBe(true);
        expect(isActiveTicketStatus('Em Atendimento')).toBe(true);
        expect(isActiveTicketStatus('Em Andamento')).toBe(true);
        expect(isActiveTicketStatus('RESOLVIDA')).toBe(false);
    });
});
