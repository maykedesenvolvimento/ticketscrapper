import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
    DynamoDBDocumentClient,
    GetCommand,
    ScanCommand,
    UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { type RawTicket } from '../scraper/scraper.service';

export interface DynamoTicketItem extends RawTicket {
    createdAt: string;
    updatedAt: string;
}

const ACTIVE_STATUS_TOKENS = ['NOVA', 'ATENDIMENTO', 'ANDAMENTO'];

export function isActiveTicketStatus(status?: string): boolean {
    const upper = (status ?? '').toUpperCase();
    return ACTIVE_STATUS_TOKENS.some((token) => upper.includes(token));
}

@Injectable()
export class TicketsDynamoDbRepository {
    private readonly logger = new Logger(TicketsDynamoDbRepository.name);
    private readonly enabled: boolean;
    private readonly tableName: string;
    private readonly docClient?: DynamoDBDocumentClient;

    constructor(
        private readonly configService: ConfigService,
        docClientOverride?: DynamoDBDocumentClient,
    ) {
        this.enabled = Boolean(this.configService.get<boolean>('aws.dynamodbEnabled'));
        this.tableName =
            this.configService.get<string>('aws.dynamodbTable') ??
            'CticptuTickets-prod';

        if (!this.enabled) {
            return;
        }

        if (docClientOverride) {
            this.docClient = docClientOverride;
            return;
        }

        const region = this.configService.get<string>('aws.region') ?? 'sa-east-1';
        const endpoint = this.configService.get<string>('aws.dynamodbEndpoint');
        const accessKeyId = this.configService.get<string>('aws.accessKeyId');
        const secretAccessKey = this.configService.get<string>('aws.secretAccessKey');

        const client = new DynamoDBClient({
            region,
            ...(endpoint ? { endpoint } : {}),
            ...(accessKeyId && secretAccessKey
                ? { credentials: { accessKeyId, secretAccessKey } }
                : {}),
        });

        this.docClient = DynamoDBDocumentClient.from(client, {
            marshallOptions: {
                removeUndefinedValues: true,
                convertClassInstanceToMap: true,
            },
        });
    }

    isEnabled(): boolean {
        return this.enabled && Boolean(this.docClient);
    }

    getTableName(): string {
        return this.tableName;
    }

    async upsertMany(rawTickets: RawTicket[]): Promise<number> {
        if (!this.isEnabled() || !this.docClient || rawTickets.length === 0) {
            return 0;
        }

        const now = new Date().toISOString();
        let upserted = 0;

        for (const ticket of rawTickets) {
            await this.docClient.send(
                new UpdateCommand({
                    TableName: this.tableName,
                    Key: { id: ticket.id },
                    UpdateExpression:
                        'SET openedAt = :openedAt, #area = :area, #service = :service, team = :team, description = :description, requester = :requester, #unit = :unit, #status = :status, assignee = :assignee, attendedAt = :attendedAt, priority = :priority, waitTime = :waitTime, updatedAt = :updatedAt, createdAt = if_not_exists(createdAt, :createdAt)',
                    ExpressionAttributeNames: {
                        '#area': 'area',
                        '#service': 'service',
                        '#unit': 'unit',
                        '#status': 'status',
                    },
                    ExpressionAttributeValues: {
                        ':openedAt': ticket.openedAt ?? '',
                        ':area': ticket.area ?? '',
                        ':service': ticket.service ?? '',
                        ':team': ticket.team ?? '',
                        ':description': ticket.description ?? '',
                        ':requester': ticket.requester ?? '',
                        ':unit': ticket.unit ?? '',
                        ':status': ticket.status ?? '',
                        ':assignee': ticket.assignee ?? '',
                        ':attendedAt': ticket.attendedAt ?? '',
                        ':priority': ticket.priority ?? '',
                        ':waitTime': ticket.waitTime ?? '',
                        ':updatedAt': now,
                        ':createdAt': now,
                    },
                }),
            );
            upserted += 1;
        }

        this.logger.log(
            `DynamoDB (${this.tableName}): upserted ${upserted} ticket(s)`,
        );
        return upserted;
    }

    async markAbsentAsResolved(presentIds: string[]): Promise<number> {
        if (!this.isEnabled() || !this.docClient || presentIds.length === 0) {
            return 0;
        }

        const presentSet = new Set(presentIds);
        const allItems = await this.findAll();
        const stale = allItems.filter(
            (item) => !presentSet.has(item.id) && isActiveTicketStatus(item.status),
        );

        if (stale.length === 0) return 0;

        const now = new Date().toISOString();
        for (const item of stale) {
            await this.docClient.send(
                new UpdateCommand({
                    TableName: this.tableName,
                    Key: { id: item.id },
                    UpdateExpression: 'SET #status = :status, updatedAt = :updatedAt',
                    ExpressionAttributeNames: { '#status': 'status' },
                    ExpressionAttributeValues: {
                        ':status': 'RESOLVIDA',
                        ':updatedAt': now,
                    },
                }),
            );
        }

        this.logger.log(
            `DynamoDB (${this.tableName}): marked ${stale.length} absent active ticket(s) as RESOLVIDA`,
        );
        return stale.length;
    }

    async findAll(): Promise<DynamoTicketItem[]> {
        if (!this.isEnabled() || !this.docClient) return [];

        const items: DynamoTicketItem[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;

        do {
            const result = await this.docClient.send(
                new ScanCommand({
                    TableName: this.tableName,
                    ExclusiveStartKey: exclusiveStartKey,
                }),
            );
            if (result.Items) {
                items.push(...(result.Items as DynamoTicketItem[]));
            }
            exclusiveStartKey = result.LastEvaluatedKey as
                | Record<string, unknown>
                | undefined;
        } while (exclusiveStartKey);

        return items.sort((a, b) =>
            (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
        );
    }

    async findOne(id: string): Promise<DynamoTicketItem | null> {
        if (!this.isEnabled() || !this.docClient) return null;

        const result = await this.docClient.send(
            new GetCommand({
                TableName: this.tableName,
                Key: { id },
            }),
        );
        return (result.Item as DynamoTicketItem | undefined) ?? null;
    }
}
