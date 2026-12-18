import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
    DeleteCommand,
    DynamoDBDocumentClient,
    GetCommand,
    PutCommand,
    ScanCommand,
    UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { type RawTicket } from '../scraper/scraper.service';
import {
    DEFAULT_PORTAL_LINKS,
    DEFAULT_TI_SCHEDULE,
    normalizePortalEmail,
    PORTAL_LINKS_RECORD_ID,
    TI_SCHEDULE_RECORD_ID,
    PORTAL_USER_PREFIX,
    WIKI_DOC_PREFIX,
    type PortalLinkItem,
    type PortalUserRecord,
    type TiScheduleConfig,
    type WikiDocItem,
} from '../portal/portal.service';

export interface StatusHistoryEntry {
    fromStatus?: string;
    toStatus: string;
    assignee?: string;
    at: string;
    source: 'SCRAPE' | 'AUTO_CLOSE' | 'MANUAL';
}

export interface TicketSolution {
    summary: string;
    steps?: string;
    tags: string[];
    category?: string;
    updatedBy?: string;
    updatedAt: string;
    publishToWiki: boolean;
}

export interface TicketAlertState {
    notifiedNewAt?: string;
    lastNotifiedStatus?: string;
    lastNotifiedAssignee?: string;
    slaAlertedAt?: string;
    sentEventKeys?: string[];
}

export interface DynamoTicketItem extends RawTicket {
    createdAt: string;
    updatedAt: string;
    alertState?: TicketAlertState;
    statusHistory?: StatusHistoryEntry[];
    solution?: TicketSolution;
}

export interface UpsertManyOptions {
    previousTickets?: DynamoTicketItem[];
}

export interface SyncMetaItem {
    id: string;
    lastSyncAt: string;
    lastSuccessAt?: string;
    lastSyncSuccess: boolean;
    ticketsFound: number;
    ticketsUpserted: number;
    ticketsClosed: number;
    alertsSent?: number;
    lastError?: string;
    updatedAt: string;
}

export const SYNC_META_ID = '__SYNC_META__';

export function appendStatusHistory(
    existingHistory: StatusHistoryEntry[] | undefined,
    previousStatus: string | undefined,
    nextStatus: string,
    assignee: string | undefined,
    at: string,
    source: StatusHistoryEntry['source'],
): StatusHistoryEntry[] | undefined {
    const prevNorm = (previousStatus ?? '').trim().toUpperCase();
    const nextNorm = (nextStatus ?? '').trim().toUpperCase();
    const current = Array.isArray(existingHistory) ? [...existingHistory] : [];

    if (!nextNorm) return current.length > 0 ? current : undefined;

    if (current.length === 0) {
        if (prevNorm && prevNorm !== nextNorm) {
            current.push({
                fromStatus: previousStatus,
                toStatus: nextStatus,
                assignee: assignee?.trim() || undefined,
                at,
                source,
            });
        } else {
            current.push({
                toStatus: nextStatus,
                assignee: assignee?.trim() || undefined,
                at,
                source,
            });
        }
        return current;
    }

    const last = current[current.length - 1];
    const lastNorm = (last?.toStatus ?? '').trim().toUpperCase();
    if (lastNorm !== nextNorm) {
        current.push({
            fromStatus: previousStatus || last?.toStatus,
            toStatus: nextStatus,
            assignee: assignee?.trim() || undefined,
            at,
            source,
        });
        return current.slice(-30);
    }

    return undefined;
}

const ACTIVE_STATUS_TOKENS = ['NOVA', 'ATENDIMENTO', 'ANDAMENTO', 'PENDENTE', 'AGUARDANDO', 'PAUSADO'];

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
        const isLambda = Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
        const accessKeyId = this.configService.get<string>('aws.accessKeyId');
        const secretAccessKey = this.configService.get<string>('aws.secretAccessKey');
        const sessionToken = this.configService.get<string>('aws.sessionToken');

        const client = new DynamoDBClient({
            region,
            ...(endpoint ? { endpoint } : {}),
            ...(!isLambda && accessKeyId && secretAccessKey
                ? {
                      credentials: {
                          accessKeyId,
                          secretAccessKey,
                          ...(sessionToken ? { sessionToken } : {}),
                      },
                  }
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

    async upsertMany(
        rawTickets: RawTicket[],
        options: UpsertManyOptions = {},
    ): Promise<number> {
        if (!this.isEnabled() || !this.docClient || rawTickets.length === 0) {
            return 0;
        }

        const previousById = new Map(
            (options.previousTickets ?? []).map((item) => [item.id, item]),
        );
        const now = new Date().toISOString();
        let upserted = 0;

        for (const ticket of rawTickets) {
            const prev = previousById.get(ticket.id);
            const nextHistory = appendStatusHistory(
                prev?.statusHistory,
                prev?.status,
                ticket.status,
                ticket.assignee,
                now,
                'SCRAPE',
            );

            let updateExpression =
                'SET openedAt = :openedAt, #area = :area, #service = :service, team = :team, description = :description, requester = :requester, #unit = :unit, #status = :status, assignee = :assignee, attendedAt = :attendedAt, priority = :priority, waitTime = :waitTime, updatedAt = :updatedAt, createdAt = if_not_exists(createdAt, :createdAt)';
            const expressionAttributeValues: Record<string, unknown> = {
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
            };

            if (ticket.closingNotes?.trim()) {
                updateExpression += ', closingNotes = :closingNotes';
                expressionAttributeValues[':closingNotes'] =
                    ticket.closingNotes.trim();
            }

            if (Array.isArray(ticket.comments) && ticket.comments.length > 0) {
                updateExpression += ', comments = :comments';
                expressionAttributeValues[':comments'] = ticket.comments.slice(-20);
            }

            if (nextHistory && options.previousTickets) {
                updateExpression += ', statusHistory = :statusHistory';
                expressionAttributeValues[':statusHistory'] = nextHistory;
            } else if (!options.previousTickets) {
                updateExpression +=
                    ', statusHistory = if_not_exists(statusHistory, :initialHistory)';
                expressionAttributeValues[':initialHistory'] = [
                    {
                        toStatus: ticket.status ?? '',
                        assignee: ticket.assignee?.trim() || undefined,
                        at: now,
                        source: 'SCRAPE',
                    },
                ];
            }

            await this.docClient.send(
                new UpdateCommand({
                    TableName: this.tableName,
                    Key: { id: ticket.id },
                    UpdateExpression: updateExpression,
                    ExpressionAttributeNames: {
                        '#area': 'area',
                        '#service': 'service',
                        '#unit': 'unit',
                        '#status': 'status',
                    },
                    ExpressionAttributeValues: expressionAttributeValues,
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
            const nextHistory =
                appendStatusHistory(
                    item.statusHistory,
                    item.status,
                    'RESOLVIDA',
                    item.assignee,
                    now,
                    'AUTO_CLOSE',
                ) ?? item.statusHistory;

            await this.docClient.send(
                new UpdateCommand({
                    TableName: this.tableName,
                    Key: { id: item.id },
                    UpdateExpression:
                        'SET #status = :status, updatedAt = :updatedAt' +
                        (nextHistory ? ', statusHistory = :statusHistory' : ''),
                    ExpressionAttributeNames: { '#status': 'status' },
                    ExpressionAttributeValues: {
                        ':status': 'RESOLVIDA',
                        ':updatedAt': now,
                        ...(nextHistory ? { ':statusHistory': nextHistory } : {}),
                    },
                }),
            );
        }

        this.logger.log(
            `DynamoDB (${this.tableName}): marked ${stale.length} absent active ticket(s) as RESOLVIDA`,
        );
        return stale.length;
    }

    async saveSolution(
        id: string,
        solution: TicketSolution,
    ): Promise<DynamoTicketItem | null> {
        if (!this.isEnabled() || !this.docClient) return null;

        const existing = await this.findOne(id);
        if (!existing) return null;

        const now = new Date().toISOString();
        await this.docClient.send(
            new UpdateCommand({
                TableName: this.tableName,
                Key: { id },
                UpdateExpression: 'SET solution = :solution, updatedAt = :updatedAt',
                ExpressionAttributeValues: {
                    ':solution': solution,
                    ':updatedAt': now,
                },
            }),
        );

        return {
            ...existing,
            solution,
            updatedAt: now,
        };
    }

    /**
     * Deletes ticket items (never touches __USER__, __PORTAL_LINKS__, __WIKI_DOC__, or __SYNC_META__).
     */
    async deleteTicketIds(ids: string[]): Promise<number> {
        if (!this.isEnabled() || !this.docClient || ids.length === 0) return 0;
        let deleted = 0;
        for (const id of ids) {
            if (!id || id.startsWith('__')) continue;
            await this.docClient.send(
                new DeleteCommand({
                    TableName: this.tableName,
                    Key: { id },
                }),
            );
            deleted += 1;
        }
        return deleted;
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

        return items
            .filter((item) => item.id && !item.id.startsWith('__'))
            .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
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

    async updateAlertState(
        id: string,
        alertState: TicketAlertState,
    ): Promise<void> {
        if (!this.isEnabled() || !this.docClient) return;

        await this.docClient.send(
            new UpdateCommand({
                TableName: this.tableName,
                Key: { id },
                UpdateExpression: 'SET alertState = :alertState',
                ExpressionAttributeValues: {
                    ':alertState': alertState,
                },
            }),
        );
    }

    async saveSyncMeta(
        meta: Omit<SyncMetaItem, 'id' | 'updatedAt'>,
    ): Promise<void> {
        if (!this.isEnabled() || !this.docClient) return;

        const now = new Date().toISOString();
        await this.docClient.send(
            new UpdateCommand({
                TableName: this.tableName,
                Key: { id: SYNC_META_ID },
                UpdateExpression:
                    'SET lastSyncAt = :lastSyncAt, lastSyncSuccess = :lastSyncSuccess, ticketsFound = :ticketsFound, ticketsUpserted = :ticketsUpserted, ticketsClosed = :ticketsClosed, alertsSent = :alertsSent, lastError = :lastError, updatedAt = :updatedAt' +
                    (meta.lastSuccessAt ? ', lastSuccessAt = :lastSuccessAt' : ''),
                ExpressionAttributeValues: {
                    ':lastSyncAt': meta.lastSyncAt,
                    ':lastSyncSuccess': meta.lastSyncSuccess,
                    ':ticketsFound': meta.ticketsFound,
                    ':ticketsUpserted': meta.ticketsUpserted,
                    ':ticketsClosed': meta.ticketsClosed,
                    ':alertsSent': meta.alertsSent ?? 0,
                    ':lastError': meta.lastError ?? '',
                    ':updatedAt': now,
                    ...(meta.lastSuccessAt
                        ? { ':lastSuccessAt': meta.lastSuccessAt }
                        : {}),
                },
            }),
        );
    }

    async getSyncMeta(): Promise<SyncMetaItem | null> {
        if (!this.isEnabled() || !this.docClient) return null;

        const result = await this.docClient.send(
            new GetCommand({
                TableName: this.tableName,
                Key: { id: SYNC_META_ID },
            }),
        );
        return (result.Item as SyncMetaItem | undefined) ?? null;
    }

    // ---- PORTAL LINKS, USERS & WIKI DOCS (reusing single DynamoDB table via __ prefixes) ----

    async getPortalLinks(): Promise<PortalLinkItem[]> {
        if (!this.isEnabled() || !this.docClient) {
            return [...DEFAULT_PORTAL_LINKS];
        }
        const result = await this.docClient.send(
            new GetCommand({
                TableName: this.tableName,
                Key: { id: PORTAL_LINKS_RECORD_ID },
            }),
        );
        const item = result.Item as { links?: PortalLinkItem[] } | undefined;
        if (item && Array.isArray(item.links) && item.links.length > 0) {
            return [...item.links].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        }
        return [...DEFAULT_PORTAL_LINKS];
    }

    async savePortalLinks(links: PortalLinkItem[]): Promise<PortalLinkItem[]> {
        if (!this.isEnabled() || !this.docClient) return links;
        const now = new Date().toISOString();
        await this.docClient.send(
            new PutCommand({
                TableName: this.tableName,
                Item: {
                    id: PORTAL_LINKS_RECORD_ID,
                    links,
                    updatedAt: now,
                },
            }),
        );
        return links;
    }

    async getTiSchedule(): Promise<TiScheduleConfig> {
        if (!this.isEnabled() || !this.docClient) {
            return { ...DEFAULT_TI_SCHEDULE };
        }
        const result = await this.docClient.send(
            new GetCommand({
                TableName: this.tableName,
                Key: { id: TI_SCHEDULE_RECORD_ID },
            }),
        );
        const item = result.Item as { schedule?: TiScheduleConfig } | undefined;
        if (item && item.schedule && Array.isArray(item.schedule.regular)) {
            return item.schedule;
        }
        return { ...DEFAULT_TI_SCHEDULE };
    }

    async saveTiSchedule(schedule: TiScheduleConfig): Promise<TiScheduleConfig> {
        if (!this.isEnabled() || !this.docClient) return schedule;
        const now = new Date().toISOString();
        const saved: TiScheduleConfig = { ...schedule, updatedAt: now };
        await this.docClient.send(
            new PutCommand({
                TableName: this.tableName,
                Item: {
                    id: TI_SCHEDULE_RECORD_ID,
                    schedule: saved,
                    updatedAt: now,
                },
            }),
        );
        return saved;
    }

    async getPortalUser(email: string): Promise<PortalUserRecord | null> {
        if (!this.isEnabled() || !this.docClient) return null;
        const normalized = normalizePortalEmail(email);
        const result = await this.docClient.send(
            new GetCommand({
                TableName: this.tableName,
                Key: { id: `${PORTAL_USER_PREFIX}${normalized}` },
            }),
        );
        return (result.Item as PortalUserRecord | undefined) ?? null;
    }

    async listPortalUsers(): Promise<PortalUserRecord[]> {
        if (!this.isEnabled() || !this.docClient) return [];
        const items: PortalUserRecord[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;

        do {
            const result = await this.docClient.send(
                new ScanCommand({
                    TableName: this.tableName,
                    FilterExpression: 'begins_with(id, :prefix)',
                    ExpressionAttributeValues: { ':prefix': PORTAL_USER_PREFIX },
                    ExclusiveStartKey: exclusiveStartKey,
                }),
            );
            if (result.Items) {
                items.push(...(result.Items as PortalUserRecord[]));
            }
            exclusiveStartKey = result.LastEvaluatedKey as
                | Record<string, unknown>
                | undefined;
        } while (exclusiveStartKey);

        return items.sort((a, b) => a.email.localeCompare(b.email));
    }

    async savePortalUser(user: PortalUserRecord): Promise<PortalUserRecord> {
        if (!this.isEnabled() || !this.docClient) return user;
        await this.docClient.send(
            new PutCommand({
                TableName: this.tableName,
                Item: user,
            }),
        );
        return user;
    }

    async deletePortalUser(email: string): Promise<void> {
        if (!this.isEnabled() || !this.docClient) return;
        const normalized = normalizePortalEmail(email);
        await this.docClient.send(
            new DeleteCommand({
                TableName: this.tableName,
                Key: { id: `${PORTAL_USER_PREFIX}${normalized}` },
            }),
        );
    }

    async listWikiDocs(): Promise<WikiDocItem[]> {
        if (!this.isEnabled() || !this.docClient) return [];
        const items: Array<WikiDocItem & { docId?: string }> = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;

        do {
            const result = await this.docClient.send(
                new ScanCommand({
                    TableName: this.tableName,
                    FilterExpression: 'begins_with(id, :prefix)',
                    ExpressionAttributeValues: { ':prefix': WIKI_DOC_PREFIX },
                    ExclusiveStartKey: exclusiveStartKey,
                }),
            );
            if (result.Items) {
                items.push(...(result.Items as Array<WikiDocItem & { docId?: string }>));
            }
            exclusiveStartKey = result.LastEvaluatedKey as
                | Record<string, unknown>
                | undefined;
        } while (exclusiveStartKey);

        return items
            .map((raw) => ({
                ...raw,
                id: raw.docId || raw.id.replace(WIKI_DOC_PREFIX, ''),
            }))
            .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    }

    async getWikiDoc(docId: string): Promise<WikiDocItem | null> {
        if (!this.isEnabled() || !this.docClient) return null;
        const cleanId = docId.replace(WIKI_DOC_PREFIX, '');
        const result = await this.docClient.send(
            new GetCommand({
                TableName: this.tableName,
                Key: { id: `${WIKI_DOC_PREFIX}${cleanId}` },
            }),
        );
        const raw = result.Item as (WikiDocItem & { docId?: string }) | undefined;
        if (!raw) return null;
        return {
            ...raw,
            id: raw.docId || cleanId,
        };
    }

    async saveWikiDoc(doc: WikiDocItem): Promise<WikiDocItem> {
        if (!this.isEnabled() || !this.docClient) return doc;
        const cleanId = doc.id.replace(WIKI_DOC_PREFIX, '');
        await this.docClient.send(
            new PutCommand({
                TableName: this.tableName,
                Item: {
                    ...doc,
                    id: `${WIKI_DOC_PREFIX}${cleanId}`,
                    docId: cleanId,
                },
            }),
        );
        return { ...doc, id: cleanId };
    }

    async deleteWikiDoc(docId: string): Promise<void> {
        if (!this.isEnabled() || !this.docClient) return;
        const cleanId = docId.replace(WIKI_DOC_PREFIX, '');
        await this.docClient.send(
            new DeleteCommand({
                TableName: this.tableName,
                Key: { id: `${WIKI_DOC_PREFIX}${cleanId}` },
            }),
        );
    }
}
