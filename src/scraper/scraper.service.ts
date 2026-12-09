import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { chromium, Browser, Page } from 'playwright';

export interface TicketComment {
    id: string;
    author: string;
    text: string;
    createdAt: string;
    isTeamOnly: boolean;
}

export interface RawTicket {
    id: string;
    openedAt: string;
    area: string;
    service: string;
    team: string;
    description: string;
    requester: string;
    unit: string;
    status: string;
    assignee: string;
    attendedAt: string;
    priority: string;
    waitTime: string;
    closingNotes?: string;
    comments?: TicketComment[];
}

export interface ScrapeOptions {
    /** When true, queries ALL VirtualIF statuses (including ATENDIDA, FINALIZADA, CANCELADA, etc.) */
    includeClosed?: boolean;
    /** Explicit VirtualIF status checkbox IDs (overrides automatic discovery) */
    statusIds?: string[];
    /** Explicit VirtualIF team IDs (defaults to Campus Paracatu teams: 7, 323) */
    teamIds?: string[];
    /** Optional start date filter (DD/MM/YYYY) for historical backfill */
    dateFrom?: string;
    /** Optional end date filter (DD/MM/YYYY) for historical backfill */
    dateTo?: string;
    /** Cap total pages fetched (100 tickets/page) to avoid Lambda timeout */
    maxPages?: number;
    /** Include "Pareceres vinculados" option when supported by VirtualIF */
    includePareceres?: boolean;
    /** Fetch comments from consultarSolicitacaoComentario.php for each scraped ticket */
    includeComments?: boolean;
}

export interface DiscoveredSelectOption {
    value: string;
    label: string;
    selected: boolean;
}

export interface ScrapeResult {
    success: boolean;
    tickets: RawTicket[];
    scrapedAt: Date;
    mode?: 'active' | 'historical';
    pagesFetched?: number;
    totalReported?: number;
    statusIdsUsed?: string[];
    error?: string;
}

export interface DiscoveredStatusOption {
    value: string;
    label: string;
    checked: boolean;
}

const TICKETS_API_ENDPOINT =
    '/GSS/controlador/gssSolicitacaoGerenciamento/consultarGssSolicitacaoGerenciamento2.php';
const COMMENTS_API_ENDPOINT =
    '/GSS/controlador/gssSolicitacaoGerenciamento/consultarSolicitacaoComentario.php';

const HTML_ENTITY_MAP: Record<string, string> = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&aacute;': 'á', '&Aacute;': 'Á',
    '&agrave;': 'à', '&Agrave;': 'À',
    '&acirc;': 'â', '&Acirc;': 'Â',
    '&atilde;': 'ã', '&Atilde;': 'Ã',
    '&eacute;': 'é', '&Eacute;': 'É',
    '&ecirc;': 'ê', '&Ecirc;': 'Ê',
    '&iacute;': 'í', '&Iacute;': 'Í',
    '&oacute;': 'ó', '&Oacute;': 'Ó',
    '&ocirc;': 'ô', '&Ocirc;': 'Ô',
    '&otilde;': 'õ', '&Otilde;': 'Õ',
    '&uacute;': 'ú', '&Uacute;': 'Ú',
    '&ccedil;': 'ç', '&Ccedil;': 'Ç',
    '&ordm;': 'º', '&ordf;': 'ª',
    '&ndash;': '–', '&mdash;': '—',
    '&ldquo;': '“', '&rdquo;': '”',
};

export function htmlToPlainText(rawHtml?: string): string {
    if (!rawHtml) return '';
    let text = rawHtml
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
        .replace(/<li[^>]*>/gi, '• ')
        .replace(/<[^>]+>/g, '');

    text = text.replace(/&[a-zA-Z]+;|&#\d+;|&#x[0-9a-fA-F]+;/g, (entity) => {
        if (HTML_ENTITY_MAP[entity]) return HTML_ENTITY_MAP[entity];
        if (entity.startsWith('&#x') || entity.startsWith('&#X')) {
            const code = parseInt(entity.slice(3, -1), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
        }
        if (entity.startsWith('&#')) {
            const code = parseInt(entity.slice(2, -1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
        }
        return entity;
    });

    return text
        .replace(/\r/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

export function extractClosingNotesFromComments(
    comments: TicketComment[],
    requester?: string,
): string | undefined {
    const publicComments = comments.filter(
        (c) => !c.isTeamOnly && c.text.trim().length > 0,
    );
    if (publicComments.length === 0) return undefined;

    const reqNorm = (requester ?? '').trim().toUpperCase();
    const staffComments = reqNorm
        ? publicComments.filter((c) => c.author.trim().toUpperCase() !== reqNorm)
        : publicComments;

    const chosen = staffComments.length > 0 ? staffComments : publicComments;
    // Combine up to the last 2 staff responses (chronological) so the full resolution context is preserved
    const selected = chosen.slice(-2);
    const combined = selected
        .map((c) => (selected.length > 1 && c.createdAt ? `[${c.createdAt}] ${c.text}` : c.text))
        .join('\n\n')
        .trim();

    return combined ? combined.slice(0, 2500) : undefined;
}
export const DEFAULT_OPEN_STATUS_IDS = ['1', '2', '9', '3', '17']; // NOVA, PENDENTE, AGUARDANDO RESPOSTA, EM ATENDIMENTO, PAUSADO
export const DEFAULT_CAMPUS_TEAM_IDS = ['7', '323']; // 7 = CTIC - CAMPUS PARACATU, 323 = SUPORTE ESTUDANTES - CAMPUS PARACATU
export const DEFAULT_CAMPUS_FILTER = 'PARACATU';
export const FALLBACK_ALL_STATUS_IDS = [
    '1',
    '2',
    '9',
    '3',
    '17',
    '4',
    '5',
    '6',
    '7',
    '8',
    '18',
];

export function selectTeamIdsForCampus(
    discoveredTeams: DiscoveredSelectOption[],
    explicitTeamIds?: string[],
    campusKeyword = DEFAULT_CAMPUS_FILTER,
): string[] {
    if (explicitTeamIds && explicitTeamIds.length > 0) {
        return Array.from(new Set(explicitTeamIds.map((t) => t.trim()).filter(Boolean)));
    }

    const keyword = campusKeyword.trim().toUpperCase();
    if (discoveredTeams.length > 0) {
        const matched = discoveredTeams
            .filter(
                (t) =>
                    t.value &&
                    t.value !== '-1' &&
                    (!keyword || t.label.toUpperCase().includes(keyword)),
            )
            .map((t) => t.value);
        if (matched.length > 0) {
            return Array.from(new Set(matched));
        }
    }

    return [...DEFAULT_CAMPUS_TEAM_IDS];
}

export function matchesCampusTicket(
    ticket: Pick<RawTicket, 'unit' | 'team'>,
    campusKeyword = DEFAULT_CAMPUS_FILTER,
): boolean {
    const keyword = campusKeyword.trim().toUpperCase();
    if (!keyword) return true;
    const unitNorm = (ticket.unit ?? '').trim().toUpperCase();
    const teamNorm = (ticket.team ?? '').trim().toUpperCase();
    if (unitNorm.includes('REITORIA') || teamNorm.includes('REITORIA')) {
        return false;
    }
    // Prioritize the assigned team so tickets forwarded to Reitoria teams are never accepted
    if (teamNorm) {
        return teamNorm.includes(keyword);
    }
    if (unitNorm) {
        return unitNorm.includes(keyword);
    }
    return false;
}

const CLOSED_STATUS_KEYWORDS = [
    'ATENDID',
    'FINALIZ',
    'RESOLV',
    'CONCLU',
    'CANCEL',
    'IMPOSSIBILIDADE',
    'SEM RESPOSTA',
];

export function selectStatusIdsForMode(
    discovered: DiscoveredStatusOption[],
    options: Pick<ScrapeOptions, 'includeClosed' | 'statusIds'> = {},
): string[] {
    if (options.statusIds && options.statusIds.length > 0) {
        return Array.from(new Set(options.statusIds.map((s) => s.trim()).filter(Boolean)));
    }

    if (discovered.length > 0) {
        if (options.includeClosed) {
            return Array.from(new Set(discovered.map((opt) => opt.value).filter(Boolean)));
        }
        // Active mode: prefer VirtualIF's default checked open statuses (NOVA, PENDENTE, AGUARDANDO RESPOSTA, EM ATENDIMENTO, PAUSADO)
        const checkedFromDom = discovered
            .filter((opt) => opt.checked)
            .map((opt) => opt.value)
            .filter(Boolean);
        if (checkedFromDom.length > 0 && checkedFromDom.length < discovered.length) {
            return Array.from(new Set(checkedFromDom));
        }

        const activeByLabel = discovered
            .filter(
                (opt) =>
                    opt.label.trim().length > 0 &&
                    !CLOSED_STATUS_KEYWORDS.some((kw) =>
                        opt.label.toUpperCase().includes(kw),
                    ),
            )
            .map((opt) => opt.value)
            .filter(Boolean);
        if (activeByLabel.length > 0) {
            return Array.from(new Set(activeByLabel));
        }
    }

    return options.includeClosed
        ? [...FALLBACK_ALL_STATUS_IDS]
        : [...DEFAULT_OPEN_STATUS_IDS];
}

export function buildVirtualIfQueryUrl(
    ticketsUrl: string,
    statusIds: string[],
    options: Pick<
        ScrapeOptions,
        'dateFrom' | 'dateTo' | 'includePareceres'
    > & { teamId?: string } = {},
): string {
    const baseUrl = new URL(TICKETS_API_ENDPOINT, ticketsUrl);
    baseUrl.searchParams.set('gssSolicitacaoId', '');
    baseUrl.searchParams.set('gssSolicitacaoAreaFkId', '-999');
    baseUrl.searchParams.set('gssSolicitacaoEquipeFkId', options.teamId || '-1');
    for (const statusId of statusIds) {
        baseUrl.searchParams.append(
            'formGssSolicitacaoGerenciamentoStatus[]',
            statusId,
        );
    }
    if (options.dateFrom?.trim()) {
        baseUrl.searchParams.set('gssSolicitacaoDtGeracao', options.dateFrom.trim());
    }
    if (options.dateTo?.trim()) {
        baseUrl.searchParams.set('gssSolicitacaoDtGeracaoAte', options.dateTo.trim());
    }
    if (options.includePareceres) {
        baseUrl.searchParams.set('gssPareceresVinculados', '1');
    }
    baseUrl.searchParams.set('gssOrdenacaoTipo', 'status-desc');
    baseUrl.searchParams.set('gssExibicao', 'tabela');
    baseUrl.searchParams.set('gssQtdRegistros', '100');
    // Crucial: VirtualIF treats gssEncaminhado='' as forwarded tickets (Reitoria teams); '0' restricts to local team queue
    baseUrl.searchParams.set('gssEncaminhado', '0');
    return baseUrl.toString();
}

interface VirtualIfApiResponse {
    status: string;
    obj: {
        propriedades: {
            paginaAtual: number;
            qtdRegistrosPorPagina: string;
            qtdRegistrosTotal: number;
            qtdPaginasTotal: number;
        };
        registros: string;
    };
}

@Injectable()
export class ScraperService {
    private readonly logger = new Logger(ScraperService.name);

    constructor(private readonly configService: ConfigService) { }

    async scrape(options: ScrapeOptions = {}): Promise<ScrapeResult> {
        const scrapedAt = new Date();
        const mode: 'active' | 'historical' = options.includeClosed
            ? 'historical'
            : 'active';
        let browser: Browser | null = null;

        try {
            browser = await this.launchBrowser();
            const context = await browser.newContext();
            const page = await context.newPage();
            page.setDefaultTimeout(90_000);
            page.setDefaultNavigationTimeout(90_000);
            await page.route('**/*', (route) => {
                const type = route.request().resourceType();
                if (['image', 'font', 'media', 'stylesheet'].includes(type)) {
                    return route.abort();
                }
                return route.continue();
            });

            await this.login(page);
            const { tickets, pagesFetched, totalReported, statusIdsUsed } =
                await this.fetchTickets(page, options);

            this.logger.log(
                `Scrape (${mode}) completed — ${tickets.length} ticket(s) across ${pagesFetched} page(s) [statusIds=${statusIdsUsed.join(',')}]`,
            );
            return {
                success: true,
                tickets,
                scrapedAt,
                mode,
                pagesFetched,
                totalReported,
                statusIdsUsed,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.error(`Scrape (${mode}) failed: ${message}`);
            return { success: false, tickets: [], scrapedAt, mode, error: message };
        } finally {
            if (browser) await browser.close();
        }
    }

    // ---------------------------------------------------------------------------
    // Private helpers
    // ---------------------------------------------------------------------------

    private async launchBrowser(): Promise<Browser> {
        const customExecutable = process.env.CHROMIUM_EXECUTABLE_PATH;
        if (customExecutable) {
            this.logger.debug(`Launching Chromium via CHROMIUM_EXECUTABLE_PATH: ${customExecutable}`);
            return chromium.launch({
                headless: true,
                executablePath: customExecutable,
                args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
            });
        }

        const isLambda =
            Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME) ||
            process.env.USE_SPARTICUZ_CHROMIUM === 'true';

        if (isLambda) {
            this.logger.debug('Launching Chromium via @sparticuz/chromium for AWS Lambda');
            const sparticuz = (await import('@sparticuz/chromium')).default;
            return chromium.launch({
                headless: true,
                executablePath: await sparticuz.executablePath(),
                args: sparticuz.args,
            });
        }

        return chromium.launch({ headless: true });
    }

    private async login(page: Page): Promise<void> {
        const loginUrl = this.configService.get<string>('virtualif.loginUrl');
        const username = this.configService.get<string>('virtualif.username');
        const password = this.configService.get<string>('virtualif.password');

        if (!loginUrl || !username || !password) {
            throw new Error('Missing VirtualIF credentials in environment variables.');
        }

        const homeUrl = new URL('/home/', loginUrl).toString();
        this.logger.debug(`Navigating to login page via: ${homeUrl}`);
        await page.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForSelector('#username', { timeout: 60_000 });
        await page.fill('#username', username);
        await page.fill('#password', password);
        await page.click('#kc-login', { noWaitAfter: true });

        const loginError = page.locator('#input-error, .alert-error, .kc-feedback-text').first();
        const urlPromise = page.waitForURL(
            (url) => !url.href.includes('/auth/') && !url.searchParams.has('code'),
            { waitUntil: 'commit', timeout: 60_000 },
        );
        const errorPromise = loginError.waitFor({ state: 'visible', timeout: 60_000 });
        urlPromise.catch(() => undefined);
        errorPromise.catch(() => undefined);

        try {
            const outcome = await Promise.race([
                urlPromise.then(() => 'redirected' as const),
                errorPromise.then(() => 'error' as const),
            ]);
            if (outcome === 'error') {
                const errorText = (await loginError.innerText()).trim();
                throw new Error(`Keycloak login failed at ${page.url()}: ${errorText}`);
            }
        } catch (error) {
            const currentUrl = page.url();
            const title = await page.title().catch(() => '');
            this.logger.error(`Login did not complete (url=${currentUrl}, title=${title})`);
            throw error;
        }

        this.logger.debug(`Login successful (${page.url()})`);
    }

    /**
     * Reads status checkboxes AND team options from VirtualIF's Gerenciamento form (?menu=2278)
     * so we filter strictly to Campus Paracatu teams (e.g. CTIC - CAMPUS PARACATU,
     * SUPORTE ESTUDANTES - CAMPUS PARACATU) and discover real status IDs dynamically.
     */
    private async discoverFormOptions(
        page: Page,
        ticketsUrl: string,
    ): Promise<{
        statuses: DiscoveredStatusOption[];
        teams: DiscoveredSelectOption[];
    }> {
        try {
            await page.goto(ticketsUrl, {
                waitUntil: 'domcontentloaded',
                timeout: 60_000,
            });
            await page
                .waitForSelector('input[name="formGssSolicitacaoGerenciamentoStatus[]"]', {
                    timeout: 15_000,
                })
                .catch(() => undefined);

            const discovered = await page.evaluate((): {
                statuses: DiscoveredStatusOption[];
                teams: DiscoveredSelectOption[];
            } => {
                const inputs = Array.from(
                    document.querySelectorAll<HTMLInputElement>(
                        'input[name="formGssSolicitacaoGerenciamentoStatus[]"]',
                    ),
                );
                const statuses = inputs
                    .map((input) => {
                        const labelEl =
                            input.closest('label') ||
                            (input.id
                                ? document.querySelector(`label[for="${input.id}"]`)
                                : null);
                        const labelText = (
                            labelEl?.textContent ||
                            input.nextSibling?.textContent ||
                            input.parentElement?.textContent ||
                            ''
                        )
                            .replace(/\s+/g, ' ')
                            .trim();
                        return {
                            value: input.value.trim(),
                            label: labelText,
                            checked: Boolean(input.checked),
                        };
                    })
                    .filter((item) => Boolean(item.value));

                const teamSelect = document.querySelector<HTMLSelectElement>(
                    'select[name="gssSolicitacaoEquipeFkId"]',
                );
                const teams = teamSelect
                    ? Array.from(teamSelect.options)
                          .map((opt) => ({
                              value: opt.value.trim(),
                              label: (opt.textContent || '').replace(/\s+/g, ' ').trim(),
                              selected: Boolean(opt.selected),
                          }))
                          .filter((opt) => Boolean(opt.value))
                    : [];

                return { statuses, teams };
            });

            if (discovered.statuses.length > 0) {
                this.logger.debug(
                    `Discovered ${discovered.statuses.length} VirtualIF status checkbox(es) and ${discovered.teams.length} team(s)`,
                );
            }
            return discovered;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.warn(
                `Could not dynamically inspect Gerenciamento form (${msg}); falling back to default IDs.`,
            );
            return { statuses: [], teams: [] };
        }
    }

    /**
     * In the GSS module:
     *  1. Visit /VRTL/?modulo=GSS to establish the legacy PHP session via Keycloak SSO
     *  2. Discover status & team IDs from Gerenciamento (?menu=2278)
     *  3. Query consultarGssSolicitacaoGerenciamento2.php per Campus Paracatu team (e.g. 7, 323)
     *  4. Filter strictly to Campus Paracatu and optionally enrich with VirtualIF comments
     */
    private async fetchTickets(
        page: Page,
        options: ScrapeOptions = {},
    ): Promise<{
        tickets: RawTicket[];
        pagesFetched: number;
        totalReported: number;
        statusIdsUsed: string[];
    }> {
        const ticketsUrl = this.configService.get<string>('virtualif.ticketsUrl');
        if (!ticketsUrl) throw new Error('VIRTUALIF_TICKETS_URL is not configured');

        const gssModuleUrl = new URL('/VRTL/?modulo=GSS', ticketsUrl).toString();
        this.logger.debug(`Establishing VRTL/GSS PHP session: ${gssModuleUrl}`);
        await page.goto(gssModuleUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
        this.logger.debug(`VRTL/GSS session ready (${page.url()})`);

        const configuredOpenIds = (process.env.SCRAPER_OPEN_STATUS_IDS ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const configuredTeamIds = (process.env.SCRAPER_TEAM_IDS ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const campusKeyword = (
            process.env.SCRAPER_CAMPUS_FILTER ?? DEFAULT_CAMPUS_FILTER
        ).trim();

        const discovered = await this.discoverFormOptions(page, ticketsUrl);

        const statusIdsUsed = selectStatusIdsForMode(discovered.statuses, {
            includeClosed: options.includeClosed,
            statusIds:
                options.statusIds && options.statusIds.length > 0
                    ? options.statusIds
                    : !options.includeClosed && configuredOpenIds.length > 0
                      ? configuredOpenIds
                      : undefined,
        });

        const teamIdsUsed = selectTeamIdsForCampus(
            discovered.teams,
            options.teamIds && options.teamIds.length > 0
                ? options.teamIds
                : configuredTeamIds.length > 0
                  ? configuredTeamIds
                  : undefined,
            campusKeyword,
        );

        this.logger.debug(
            `Querying VirtualIF for teams=[${teamIdsUsed.join(',')}] campusFilter="${campusKeyword}" statusIds=[${statusIdsUsed.join(',')}]`,
        );

        const ticketsById = new Map<string, RawTicket>();
        let pagesFetched = 0;
        let totalReported = 0;

        for (const teamId of teamIdsUsed) {
            const baseUrl = buildVirtualIfQueryUrl(ticketsUrl, statusIdsUsed, {
                ...options,
                teamId,
            });

            const firstPageJson = await this.fetchPageDirect(page, baseUrl, 1);
            const { qtdRegistrosTotal, qtdPaginasTotal } =
                firstPageJson.obj.propriedades;
            totalReported += qtdRegistrosTotal;
            const pageLimit =
                options.maxPages && options.maxPages > 0
                    ? Math.min(qtdPaginasTotal, options.maxPages)
                    : qtdPaginasTotal;

            this.logger.debug(
                `Team ${teamId}: API returned ${qtdRegistrosTotal} ticket(s) across ${qtdPaginasTotal} page(s) (fetching up to ${pageLimit})`,
            );

            pagesFetched += 1;
            if (qtdRegistrosTotal > 0 && firstPageJson.obj.registros?.trim()) {
                const firstBatch = await this.parseTicketsHtml(
                    page,
                    firstPageJson.obj.registros,
                );
                for (const t of firstBatch) {
                    if (t.id && matchesCampusTicket(t, campusKeyword)) {
                        ticketsById.set(t.id, t);
                    }
                }
            }

            if (pageLimit > 1) {
                for (let pagina = 2; pagina <= pageLimit; pagina++) {
                    this.logger.debug(`Team ${teamId}: fetching page ${pagina}/${pageLimit}`);
                    const pageJson = await this.fetchPageDirect(page, baseUrl, pagina);
                    const pageTickets = await this.parseTicketsHtml(
                        page,
                        pageJson.obj.registros,
                    );
                    pagesFetched += 1;
                    for (const t of pageTickets) {
                        if (t.id && matchesCampusTicket(t, campusKeyword)) {
                            ticketsById.set(t.id, t);
                        }
                    }
                }
            }
        }

        const tickets = Array.from(ticketsById.values());

        if (options.includeComments && tickets.length > 0) {
            await this.enrichTicketsWithComments(page, ticketsUrl, tickets);
        }

        return {
            tickets,
            pagesFetched,
            totalReported,
            statusIdsUsed,
        };
    }

    /**
     * Fetches comments for each ticket in controlled parallel batches reusing the
     * authenticated browser session cookies.
     */
    private async enrichTicketsWithComments(
        page: Page,
        ticketsUrl: string,
        tickets: RawTicket[],
    ): Promise<void> {
        const endpointBase = new URL(COMMENTS_API_ENDPOINT, ticketsUrl).toString();
        const batchSize = 12;
        let withComments = 0;

        this.logger.log(
            `Fetching VirtualIF comments for ${tickets.length} ticket(s) (batch=${batchSize})...`,
        );

        for (let i = 0; i < tickets.length; i += batchSize) {
            const batch = tickets.slice(i, i + batchSize);
            const batchIds = batch.map((t) => t.id);

            const rawBatchResults = await page.evaluate(
                async ({
                    base,
                    ids,
                }: {
                    base: string;
                    ids: string[];
                }): Promise<
                    Array<{
                        id: string;
                        items: Array<{
                            solicitacao_comentario_id?: number | string;
                            ds_comentario?: string;
                            ds_nome?: string;
                            dt_comentario?: string;
                            bl_equipe?: number | boolean | string;
                        }>;
                    }>
                > => {
                    return Promise.all(
                        ids.map(async (id) => {
                            try {
                                const url = `${base}?gssSolicitacaoId=${encodeURIComponent(id)}&retorno=json`;
                                const res = await fetch(url, { credentials: 'include' });
                                const json = (await res.json()) as {
                                    status?: string;
                                    obj?: unknown;
                                };
                                const items =
                                    json.status === 'ok' && Array.isArray(json.obj)
                                        ? json.obj
                                        : [];
                                return { id, items };
                            } catch {
                                return { id, items: [] };
                            }
                        }),
                    );
                },
                { base: endpointBase, ids: batchIds },
            );

            for (let j = 0; j < batch.length; j++) {
                const ticket = batch[j];
                const rawItems = rawBatchResults[j]?.items ?? [];
                const parsedComments: TicketComment[] = rawItems
                    .map((c, idx) => ({
                        id: String(c.solicitacao_comentario_id ?? `${ticket.id}-${idx}`),
                        author: String(c.ds_nome ?? '').trim(),
                        text: htmlToPlainText(c.ds_comentario),
                        createdAt: String(c.dt_comentario ?? '').trim(),
                        isTeamOnly:
                            c.bl_equipe === 1 ||
                            c.bl_equipe === '1' ||
                            c.bl_equipe === true,
                    }))
                    .filter((c) => Boolean(c.text));

                if (parsedComments.length > 0) {
                    ticket.comments = parsedComments;
                    ticket.closingNotes = extractClosingNotesFromComments(
                        parsedComments,
                        ticket.requester,
                    );
                    withComments += 1;
                }
            }
        }

        this.logger.log(
            `Comment enrichment completed — ${withComments}/${tickets.length} ticket(s) had comments`,
        );
    }

    /**
     * Fetches a page of tickets directly from the GSS PHP endpoint,
     * reusing the browser session (cookies) via page.evaluate→fetch.
     */
    private async fetchPageDirect(
        page: Page,
        baseApiUrl: string,
        pagina: number,
    ): Promise<VirtualIfApiResponse> {
        const url = new URL(baseApiUrl);
        url.searchParams.set('pagina', String(pagina));
        const targetUrl = url.toString();

        const json = await page.evaluate(async (href: string) => {
            const res = await fetch(href, { credentials: 'include' });
            return res.json();
        }, targetUrl) as VirtualIfApiResponse;

        if (json.status !== 'ok' || typeof json.obj?.registros !== 'string') {
            throw new Error(`Unexpected API response on page ${pagina}: ${JSON.stringify(json).slice(0, 200)}`);
        }
        return json;
    }

    /**
     * Injects the HTML fragment into a hidden div in the current page,
     * then uses page.evaluate to extract structured rows from the table.
     */
    private async parseTicketsHtml(page: Page, html: string): Promise<RawTicket[]> {
        return page.evaluate((registrosHtml: string): RawTicket[] => {
            const container = document.createElement('div');
            container.style.display = 'none';
            container.innerHTML = registrosHtml;
            document.body.appendChild(container);

            const rows = Array.from(container.querySelectorAll('tbody tr'));

            const tickets: RawTicket[] = rows.map((row) => {
                const cells = Array.from(row.querySelectorAll('td'));
                const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

                // Ticket ID is also stored in the button's data attribute — fallback to cell text
                const btn = row.querySelector('button[data-solicitacao_id]');
                const id = btn?.getAttribute('data-solicitacao_id') ?? text(cells[0]);

                // cell[2] has title attr = full description, and inner HTML:
                // <strong>- Área</strong><br>Serviço<br><i>Equipe</i>
                const description = cells[2]?.getAttribute('title') ?? '';
                const areaStrong = text(cells[2]?.querySelector('strong') ?? null).replace(
                    /^-\s*/,
                    '',
                );
                const teamItalic = text(cells[2]?.querySelector('i') ?? null);
                const cell2Lines = (cells[2]?.innerHTML ?? '')
                    .split(/<br\s*\/?>/i)
                    .map((chunk) =>
                        chunk
                            .replace(/<[^>]+>/g, '')
                            .replace(/&nbsp;/g, ' ')
                            .replace(/\s+/g, ' ')
                            .trim(),
                    )
                    .filter(Boolean);
                const area =
                    areaStrong || (cell2Lines[0] ?? '').replace(/^-\s*/, '');
                const service =
                    cell2Lines.length >= 2
                        ? cell2Lines[1]
                        : '';
                const team =
                    teamItalic || (cell2Lines.length >= 3 ? cell2Lines[2] : '');

                // cell[3] has wrapper <div> containing:
                //   div[0] (font-weight: bolder) = Requester name
                //   div[1] = Campus / Unit (e.g. CAMPUS PARACATU or REITORIA)
                const requesterEl = cells[3]?.querySelector(
                    '[style*="font-weight: bolder"]',
                );
                const requester = text(requesterEl ?? cells[3]);
                const innerDivs = Array.from(
                    cells[3]?.querySelectorAll(':scope > div > div') ?? [],
                );
                const unit =
                    innerDivs.length >= 2
                        ? text(innerDivs[1])
                        : '';

                // Status is inside span.label
                const statusEl = cells[4]?.querySelector('span.label');

                return {
                    id,
                    openedAt: text(cells[1]),
                    area,
                    service,
                    team,
                    description,
                    requester,
                    unit,
                    status: text(statusEl ?? cells[4]),
                    assignee: text(cells[5]),
                    attendedAt: text(cells[6]),
                    priority: text(cells[7]).split(/\s+/)[0] ?? '',
                    waitTime: text(cells[7]).replace(/^\S+\s*/, '').trim(),
                };
            });

            document.body.removeChild(container);
            return tickets;
        }, html);
    }
}
