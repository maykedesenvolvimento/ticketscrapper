import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type RawTicket } from '../scraper/scraper.service';
import {
    type DynamoTicketItem,
    type TicketAlertState,
} from '../tickets/tickets-dynamodb.repository';

export type TicketAlertEventType =
    | 'NEW_TICKET'
    | 'STATUS_CHANGED'
    | 'ASSIGNEE_CHANGED'
    | 'REOPENED'
    | 'SLA_BREACHED';

export interface TicketAlertEvent {
    type: TicketAlertEventType;
    eventKey: string;
    ticket: RawTicket;
    previousStatus?: string;
    previousAssignee?: string;
    ageHours?: number;
    slaHours?: number;
}

export interface AlertProcessSummary {
    detected: number;
    sent: number;
    skippedByBusinessHours: boolean;
    channelsConfigured: boolean;
}

export interface TicketAlertsConfig {
    telegramBotToken: string;
    telegramChatId: string;
    webhookUrl: string;
    slaHours: number;
    businessHoursOnly: boolean;
    businessStartHour: number;
    businessEndHour: number;
    timezone: string;
    appBaseUrl: string;
    notifyOnBootstrap: boolean;
}

export type FetchLike = (
    input: string,
    init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
    },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function normalizeToken(value?: string): string {
    return (value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
}

function isNovaStatus(status?: string): boolean {
    return normalizeToken(status).includes('NOVA');
}

function isClosedStatus(status?: string): boolean {
    const s = normalizeToken(status);
    return (
        s.includes('ATENDID') ||
        s.includes('FINALIZ') ||
        s.includes('RESOLV') ||
        s.includes('FECHA') ||
        s.includes('CONCLU') ||
        s.includes('CANCEL') ||
        s.includes('IMPOSSIBILIDADE') ||
        s.includes('SEM RESPOSTA')
    );
}

/**
 * Parses VirtualIF openedAt strings like "07/12/2026 09:30" (BRT, UTC-3)
 * or ISO timestamps into a Date object.
 */
export function parseOpenedAtToDate(openedAt?: string): Date | null {
    const raw = (openedAt ?? '').trim();
    if (!raw) return null;

    const brMatch = raw.match(
        /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
    );
    if (brMatch) {
        const [, dd, mm, yyyy, hh = '00', min = '00', sec = '00'] = brMatch;
        const iso = `${yyyy}-${mm}-${dd}T${hh}:${min}:${sec}-03:00`;
        const parsed = new Date(iso);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Parses waitTime strings like "2d 5h", "3 dias", "18h", "45min" into hours.
 */
export function parseWaitTimeHours(waitTime?: string): number | null {
    const raw = (waitTime ?? '').trim().toLowerCase();
    if (!raw) return null;

    let totalHours = 0;
    let matched = false;

    const days = raw.match(/(\d+)\s*(?:d(?:ia)?s?)\b/);
    if (days) {
        totalHours += parseInt(days[1], 10) * 24;
        matched = true;
    }

    const hours = raw.match(/(\d+)\s*(?:h(?:ora)?s?)\b/);
    if (hours) {
        totalHours += parseInt(hours[1], 10);
        matched = true;
    }

    const mins = raw.match(/(\d+)\s*(?:min(?:uto)?s?|m)\b/);
    if (mins) {
        totalHours += parseInt(mins[1], 10) / 60;
        matched = true;
    }

    return matched ? totalHours : null;
}

export function getTicketAgeHours(
    ticket: Pick<RawTicket, 'openedAt' | 'waitTime'>,
    now = new Date(),
): number | null {
    const opened = parseOpenedAtToDate(ticket.openedAt);
    if (opened) {
        const diffHours = (now.getTime() - opened.getTime()) / 3_600_000;
        if (Number.isFinite(diffHours) && diffHours >= 0) {
            return diffHours;
        }
    }
    return parseWaitTimeHours(ticket.waitTime);
}

export function isWithinBusinessHours(
    now: Date,
    startHour = 7,
    endHour = 19,
    timeZone = 'America/Sao_Paulo',
): boolean {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'short',
        hour: 'numeric',
        hour12: false,
    }).formatToParts(now);

    const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
    const hourRaw = parts.find((p) => p.type === 'hour')?.value ?? '0';
    const hour = parseInt(hourRaw, 10) % 24;

    const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
    return isWeekday && hour >= startHour && hour < endHour;
}

function truncateText(text: string, max = 180): string {
    const clean = text.trim().replace(/\s+/g, ' ');
    if (clean.length <= max) return clean;
    return `${clean.slice(0, max - 1).trim()}…`;
}

function formatAgeLabel(ageHours?: number, fallbackWait?: string): string {
    if (typeof ageHours === 'number' && Number.isFinite(ageHours)) {
        if (ageHours >= 24) {
            const days = Math.floor(ageHours / 24);
            const remHours = Math.round(ageHours % 24);
            return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
        }
        return `${Math.max(1, Math.round(ageHours))}h`;
    }
    return fallbackWait?.trim() || '—';
}

export function formatTelegramMessage(
    event: TicketAlertEvent,
    appBaseUrl = 'https://cticptu.web.app',
): string {
    const { ticket } = event;
    const id = escapeHtml(ticket.id);
    const requester = escapeHtml(ticket.requester || '—');
    const areaService = escapeHtml(
        [ticket.area, ticket.service].filter(Boolean).join(' • ') || '—',
    );
    const assignee = escapeHtml(ticket.assignee || 'Sem atendente');
    const summary = escapeHtml(
        truncateText(ticket.description || 'Sem descrição', 180),
    );
    const openedAt = escapeHtml(ticket.openedAt || '—');
    const waitLabel = escapeHtml(formatAgeLabel(event.ageHours, ticket.waitTime));
    const link = `${appBaseUrl.replace(/\/+$/, '')}/?ticket=${encodeURIComponent(ticket.id)}`;

    let header = `🎫 <b>Chamado #${id}</b>`;
    const details: string[] = [];

    switch (event.type) {
        case 'NEW_TICKET':
            header = `🆕 <b>Novo chamado aberto — #${id}</b>`;
            details.push(`📌 <b>Status:</b> ${escapeHtml(ticket.status || 'NOVA')}`);
            break;
        case 'REOPENED':
            header = `♻️ <b>Chamado reaberto — #${id}</b>`;
            details.push(
                `📌 <b>Status:</b> ${escapeHtml(event.previousStatus || '—')} → <b>${escapeHtml(ticket.status || '—')}</b>`,
            );
            break;
        case 'STATUS_CHANGED':
            header = `🔄 <b>Atualização do chamado #${id}</b>`;
            details.push(
                `📌 <b>Status:</b> ${escapeHtml(event.previousStatus || '—')} → <b>${escapeHtml(ticket.status || '—')}</b>`,
            );
            break;
        case 'ASSIGNEE_CHANGED':
            header = `👤 <b>Atendente atualizado — #${id}</b>`;
            details.push(
                `🧑‍💻 <b>Responsável:</b> ${
                    event.previousAssignee
                        ? `${escapeHtml(event.previousAssignee)} → <b>${assignee}</b>`
                        : `<b>${assignee}</b>`
                }`,
            );
            details.push(`📌 <b>Status:</b> ${escapeHtml(ticket.status || '—')}`);
            break;
        case 'SLA_BREACHED':
            header = `🚨 <b>SLA Estourado (&gt;${event.slaHours ?? 24}h) — #${id}</b>`;
            details.push(`⏱ <b>Tempo de espera:</b> <b>${waitLabel}</b>`);
            details.push(`📌 <b>Status:</b> ${escapeHtml(ticket.status || 'NOVA')}`);
            break;
    }

    details.push(`🙋 <b>Solicitante:</b> ${requester}`);
    details.push(`🗂 <b>Área / Serviço:</b> ${areaService}`);
    if (event.type !== 'ASSIGNEE_CHANGED' && ticket.assignee?.trim()) {
        details.push(`🧑‍💻 <b>Responsável:</b> ${assignee}`);
    }
    details.push(`📝 <b>Resumo:</b> ${summary}`);
    details.push(
        `📅 <b>Abertura:</b> ${openedAt}${event.type !== 'SLA_BREACHED' && waitLabel !== '—' ? ` (⏱ ${waitLabel})` : ''}`,
    );
    details.push(`🔗 <a href="${escapeHtml(link)}">Abrir chamado no Painel CTICPTU</a>`);

    return `${header}\n\n${details.join('\n')}`;
}

export function detectTicketAlertEvents(params: {
    previousTickets: DynamoTicketItem[];
    scrapedTickets: RawTicket[];
    closedIds?: string[];
    slaHours: number;
    now?: Date;
    notifyOnBootstrap?: boolean;
}): {
    events: TicketAlertEvent[];
    nextStates: Map<string, TicketAlertState>;
} {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const previousById = new Map(params.previousTickets.map((t) => [t.id, t]));
    const isBootstrap = params.previousTickets.length === 0;
    const allowBootstrapNotifications = Boolean(params.notifyOnBootstrap);

    const events: TicketAlertEvent[] = [];
    const nextStates = new Map<string, TicketAlertState>();

    const recordState = (
        id: string,
        prevState: TicketAlertState | undefined,
        patch: Partial<TicketAlertState>,
        newKey?: string,
    ): TicketAlertState => {
        const base = nextStates.get(id) ?? { ...(prevState ?? {}) };
        const keys = new Set(base.sentEventKeys ?? []);
        if (newKey) keys.add(newKey);
        const merged: TicketAlertState = {
            ...base,
            ...patch,
            sentEventKeys: Array.from(keys).slice(-25),
        };
        nextStates.set(id, merged);
        return merged;
    };

    for (const ticket of params.scrapedTickets) {
        const prev = previousById.get(ticket.id);
        const prevState = prev?.alertState;
        const sentKeys = new Set(prevState?.sentEventKeys ?? []);
        const ageHours = getTicketAgeHours(ticket, now) ?? undefined;

        if (!prev) {
            const eventKey = `NEW:${ticket.id}`;
            if ((!isBootstrap || allowBootstrapNotifications) && !sentKeys.has(eventKey)) {
                events.push({
                    type: 'NEW_TICKET',
                    eventKey,
                    ticket,
                    ageHours,
                });
                recordState(
                    ticket.id,
                    prevState,
                    {
                        notifiedNewAt: nowIso,
                        lastNotifiedStatus: ticket.status,
                        lastNotifiedAssignee: ticket.assignee,
                    },
                    eventKey,
                );
            } else {
                // Silent baseline during initial bootstrap so we don't spam backlog
                recordState(ticket.id, prevState, {
                    lastNotifiedStatus: ticket.status,
                    lastNotifiedAssignee: ticket.assignee,
                });
            }
        } else {
            const prevStatusNorm = normalizeToken(prev.status);
            const currStatusNorm = normalizeToken(ticket.status);
            const prevAssigneeNorm = normalizeToken(prev.assignee);
            const currAssigneeNorm = normalizeToken(ticket.assignee);

            if (prevStatusNorm !== currStatusNorm) {
                if (isClosedStatus(prev.status) && !isClosedStatus(ticket.status)) {
                    const eventKey = `REOPEN:${ticket.id}:${currStatusNorm}:${nowIso.slice(0, 10)}`;
                    if (!sentKeys.has(eventKey)) {
                        events.push({
                            type: 'REOPENED',
                            eventKey,
                            ticket,
                            previousStatus: prev.status,
                            ageHours,
                        });
                        recordState(
                            ticket.id,
                            prevState,
                            {
                                lastNotifiedStatus: ticket.status,
                                lastNotifiedAssignee: ticket.assignee,
                                slaAlertedAt: undefined,
                            },
                            eventKey,
                        );
                    }
                } else {
                    const eventKey = `STATUS:${ticket.id}:${prevStatusNorm}->${currStatusNorm}`;
                    if (!sentKeys.has(eventKey)) {
                        events.push({
                            type: 'STATUS_CHANGED',
                            eventKey,
                            ticket,
                            previousStatus: prev.status,
                            ageHours,
                        });
                        recordState(
                            ticket.id,
                            prevState,
                            {
                                lastNotifiedStatus: ticket.status,
                                lastNotifiedAssignee: ticket.assignee,
                            },
                            eventKey,
                        );
                    }
                }
            }

            if (
                currAssigneeNorm &&
                currAssigneeNorm !== prevAssigneeNorm &&
                normalizeToken(prevState?.lastNotifiedAssignee) !== currAssigneeNorm
            ) {
                const eventKey = `ASSIGNEE:${ticket.id}:${currAssigneeNorm}`;
                if (!sentKeys.has(eventKey)) {
                    events.push({
                        type: 'ASSIGNEE_CHANGED',
                        eventKey,
                        ticket,
                        previousAssignee: prev.assignee || undefined,
                        ageHours,
                    });
                    recordState(
                        ticket.id,
                        prevState,
                        {
                            lastNotifiedStatus: ticket.status,
                            lastNotifiedAssignee: ticket.assignee,
                        },
                        eventKey,
                    );
                }
            }
        }

        // SLA breach check: ticket still in NOVA without attendance for >= slaHours
        if (
            isNovaStatus(ticket.status) &&
            typeof ageHours === 'number' &&
            ageHours >= params.slaHours
        ) {
            const slaKey = `SLA:${ticket.id}:${params.slaHours}h`;
            const currentState = nextStates.get(ticket.id) ?? prevState;
            const currentSent = new Set(currentState?.sentEventKeys ?? []);
            if (
                (!isBootstrap || allowBootstrapNotifications) &&
                !currentState?.slaAlertedAt &&
                !currentSent.has(slaKey)
            ) {
                events.push({
                    type: 'SLA_BREACHED',
                    eventKey: slaKey,
                    ticket,
                    ageHours,
                    slaHours: params.slaHours,
                });
                recordState(
                    ticket.id,
                    currentState,
                    {
                        slaAlertedAt: nowIso,
                        lastNotifiedStatus: ticket.status,
                        lastNotifiedAssignee: ticket.assignee,
                    },
                    slaKey,
                );
            }
        }
    }

    for (const closedId of params.closedIds ?? []) {
        const prev = previousById.get(closedId);
        if (!prev || isClosedStatus(prev.status)) continue;

        const prevState = prev.alertState;
        const sentKeys = new Set(prevState?.sentEventKeys ?? []);
        const eventKey = `STATUS:${closedId}:${normalizeToken(prev.status)}->RESOLVIDA`;
        if (!sentKeys.has(eventKey)) {
            events.push({
                type: 'STATUS_CHANGED',
                eventKey,
                ticket: { ...prev, status: 'RESOLVIDA' },
                previousStatus: prev.status,
                ageHours: getTicketAgeHours(prev, now) ?? undefined,
            });
            recordState(
                closedId,
                prevState,
                {
                    lastNotifiedStatus: 'RESOLVIDA',
                    lastNotifiedAssignee: prev.assignee,
                },
                eventKey,
            );
        }
    }

    return { events, nextStates };
}

@Injectable()
export class TicketAlertsService {
    private readonly logger = new Logger(TicketAlertsService.name);
    private readonly cfg: TicketAlertsConfig;
    private readonly fetchFn: FetchLike;

    constructor(
        private readonly configService: ConfigService,
        fetchOverride?: FetchLike,
    ) {
        this.cfg = {
            telegramBotToken:
                this.configService.get<string>('alerts.telegramBotToken') ?? '',
            telegramChatId:
                this.configService.get<string>('alerts.telegramChatId') ?? '',
            webhookUrl:
                this.configService.get<string>('alerts.webhookUrl') ?? '',
            slaHours: this.configService.get<number>('alerts.slaHours') ?? 24,
            businessHoursOnly: Boolean(
                this.configService.get<boolean>('alerts.businessHoursOnly'),
            ),
            businessStartHour:
                this.configService.get<number>('alerts.businessStartHour') ?? 7,
            businessEndHour:
                this.configService.get<number>('alerts.businessEndHour') ?? 19,
            timezone:
                this.configService.get<string>('alerts.timezone') ??
                'America/Sao_Paulo',
            appBaseUrl:
                this.configService.get<string>('alerts.appBaseUrl') ??
                'https://cticptu.web.app',
            notifyOnBootstrap: Boolean(
                this.configService.get<boolean>('alerts.notifyOnBootstrap'),
            ),
        };
        this.fetchFn =
            fetchOverride ??
            ((input, init) =>
                fetch(input, init) as Promise<{
                    ok: boolean;
                    status: number;
                    text(): Promise<string>;
                }>);
    }

    hasChannelsConfigured(): boolean {
        const hasTelegram = Boolean(
            this.cfg.telegramBotToken && this.cfg.telegramChatId,
        );
        const hasWebhook = Boolean(this.cfg.webhookUrl);
        return hasTelegram || hasWebhook;
    }

    async sendEvent(event: TicketAlertEvent): Promise<boolean> {
        let delivered = false;
        const messageHtml = formatTelegramMessage(event, this.cfg.appBaseUrl);

        if (this.cfg.telegramBotToken && this.cfg.telegramChatId) {
            try {
                const url = `https://api.telegram.org/bot${this.cfg.telegramBotToken}/sendMessage`;
                const res = await this.fetchFn(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: this.cfg.telegramChatId,
                        text: messageHtml,
                        parse_mode: 'HTML',
                        disable_web_page_preview: true,
                    }),
                });
                if (res.ok) {
                    delivered = true;
                } else {
                    const body = await res.text();
                    this.logger.error(
                        `Telegram sendMessage failed (${res.status}): ${body.slice(0, 200)}`,
                    );
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.logger.error(`Telegram alert error: ${msg}`);
            }
        }

        if (this.cfg.webhookUrl) {
            try {
                const res = await this.fetchFn(this.cfg.webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        source: 'cticptu',
                        eventType: event.type,
                        eventKey: event.eventKey,
                        ticket: event.ticket,
                        previousStatus: event.previousStatus,
                        previousAssignee: event.previousAssignee,
                        ageHours: event.ageHours,
                        slaHours: event.slaHours,
                        messageHtml,
                        sentAt: new Date().toISOString(),
                    }),
                });
                if (res.ok) {
                    delivered = true;
                } else {
                    const body = await res.text();
                    this.logger.error(
                        `Webhook alert failed (${res.status}): ${body.slice(0, 200)}`,
                    );
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.logger.error(`Webhook alert error: ${msg}`);
            }
        }

        return delivered;
    }

    async processSyncAlerts(params: {
        previousTickets: DynamoTicketItem[];
        scrapedTickets: RawTicket[];
        closedIds?: string[];
        persistAlertState?: (
            ticketId: string,
            state: TicketAlertState,
        ) => Promise<void>;
        now?: Date;
    }): Promise<AlertProcessSummary> {
        const now = params.now ?? new Date();
        const channelsConfigured = this.hasChannelsConfigured();

        const { events, nextStates } = detectTicketAlertEvents({
            previousTickets: params.previousTickets,
            scrapedTickets: params.scrapedTickets,
            closedIds: params.closedIds,
            slaHours: this.cfg.slaHours,
            now,
            notifyOnBootstrap: this.cfg.notifyOnBootstrap,
        });

        if (!channelsConfigured) {
            if (events.length > 0) {
                this.logger.debug(
                    `${events.length} alert event(s) detected, but no Telegram/Webhook channel is configured.`,
                );
            }
            return {
                detected: events.length,
                sent: 0,
                skippedByBusinessHours: false,
                channelsConfigured: false,
            };
        }

        if (
            this.cfg.businessHoursOnly &&
            !isWithinBusinessHours(
                now,
                this.cfg.businessStartHour,
                this.cfg.businessEndHour,
                this.cfg.timezone,
            )
        ) {
            this.logger.log(
                `Outside business hours (${this.cfg.businessStartHour}h–${this.cfg.businessEndHour}h ${this.cfg.timezone}) — skipping ${events.length} alert(s).`,
            );
            return {
                detected: events.length,
                sent: 0,
                skippedByBusinessHours: true,
                channelsConfigured: true,
            };
        }

        const deliveredTicketIds = new Set<string>();
        let sent = 0;

        for (const event of events) {
            const ok = await this.sendEvent(event);
            if (ok) {
                sent += 1;
                deliveredTicketIds.add(event.ticket.id);
            }
        }

        // Persist alertState for tickets whose alerts were delivered (or silent bootstrap baselines)
        const isBootstrap = params.previousTickets.length === 0;
        if (params.persistAlertState) {
            for (const [ticketId, state] of nextStates.entries()) {
                if (deliveredTicketIds.has(ticketId) || isBootstrap) {
                    try {
                        await params.persistAlertState(ticketId, state);
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        this.logger.error(
                            `Failed to persist alertState for ticket ${ticketId}: ${msg}`,
                        );
                    }
                }
            }
        }

        return {
            detected: events.length,
            sent,
            skippedByBusinessHours: false,
            channelsConfigured: true,
        };
    }
}
