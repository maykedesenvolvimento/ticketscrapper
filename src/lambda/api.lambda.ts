import { ConfigService } from '@nestjs/config';
import type {
    APIGatewayProxyEventV2,
    APIGatewayProxyStructuredResultV2,
    Handler,
} from 'aws-lambda';
import configuration from '../config/configuration';
import type { ScrapeOptions, ScrapeResult } from '../scraper/scraper.service';
import { TicketsDynamoDbRepository } from '../tickets/tickets-dynamodb.repository';
import {
    buildWikiCatalog,
    renderWikiMarkdown,
    sanitizeSolutionInput,
} from '../wiki/wiki.service';
import {
    DEFAULT_PORTAL_LINKS,
    hashPasswordScrypt,
    normalizePortalEmail,
    PORTAL_USER_PREFIX,
    sanitizePortalLinksInput,
    sanitizeWikiDocInput,
    signPortalJwt,
    toPublicUser,
    verifyPasswordScrypt,
    verifyPortalJwt,
    type PortalTokenPayload,
} from '../portal/portal.service';

export interface ApiLambdaDeps {
    dynamoRepo: Pick<
        TicketsDynamoDbRepository,
        'isEnabled' | 'getTableName' | 'findAll' | 'findOne' | 'upsertMany' | 'markAbsentAsResolved'
    > &
        Partial<
            Pick<
                TicketsDynamoDbRepository,
                | 'getSyncMeta'
                | 'saveSyncMeta'
                | 'saveSolution'
                | 'getPortalLinks'
                | 'savePortalLinks'
                | 'getPortalUser'
                | 'listPortalUsers'
                | 'savePortalUser'
                | 'deletePortalUser'
                | 'listWikiDocs'
                | 'getWikiDoc'
                | 'saveWikiDoc'
                | 'deleteWikiDoc'
            >
        >;
    scraperService?: { scrape(options?: ScrapeOptions): Promise<ScrapeResult> };
    allowedOrigins?: string[];
    scrapeApiToken?: string;
    portalJwtSecret?: string;
}

function jsonResponse(
    statusCode: number,
    body: unknown,
): APIGatewayProxyStructuredResultV2 {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
    };
}

export async function handleApiRequest(
    event: APIGatewayProxyEventV2,
    deps: ApiLambdaDeps,
): Promise<APIGatewayProxyStructuredResultV2> {
    const method = (event.requestContext?.http?.method ?? 'GET').toUpperCase();
    const rawPath = (event.rawPath ?? '/').replace(/\/+$/, '') || '/';
    const headers = event.headers ?? {};
    const jwtSecret =
        deps.portalJwtSecret ||
        process.env.PORTAL_JWT_SECRET ||
        'cticptu-portal-jwt-secret-v1';

    const getAuthUser = (): PortalTokenPayload | null => {
        const authHeader = headers.authorization ?? headers.Authorization;
        return verifyPortalJwt(authHeader, jwtSecret);
    };

    const parseJsonBody = (): Record<string, unknown> | null => {
        if (!event.body) return {};
        try {
            return JSON.parse(event.body) as Record<string, unknown>;
        } catch {
            return null;
        }
    };

    if (method === 'OPTIONS') {
        return {
            statusCode: 204,
            headers: {},
        };
    }

    try {
        // ---- AUTH ----
        if (method === 'POST' && rawPath === '/auth/login') {
            const body = parseJsonBody();
            if (!body) return jsonResponse(400, { message: 'Invalid JSON body' });
            const email = normalizePortalEmail(String(body.email ?? ''));
            const password = String(body.password ?? '');
            if (!email || !password) {
                return jsonResponse(400, { message: 'Informe e-mail e senha.' });
            }
            if (!deps.dynamoRepo.getPortalUser) {
                return jsonResponse(501, { message: 'Auth repository unavailable' });
            }
            const user = await deps.dynamoRepo.getPortalUser(email);
            if (!user || !verifyPasswordScrypt(password, user.passwordHash)) {
                return jsonResponse(401, { message: 'Credenciais inválidas.' });
            }
            const token = signPortalJwt(user, jwtSecret);
            return jsonResponse(200, { token, user: toPublicUser(user) });
        }

        if (method === 'GET' && rawPath === '/auth/me') {
            const authUser = getAuthUser();
            if (!authUser) {
                return jsonResponse(401, { message: 'Não autenticado.' });
            }
            return jsonResponse(200, {
                user: {
                    email: authUser.email,
                    name: authUser.name,
                    role: authUser.role,
                },
            });
        }

        // ---- PORTAL LINKS ----
        if (method === 'GET' && rawPath === '/portal/links') {
            const authUser = getAuthUser();
            const allLinks = deps.dynamoRepo.getPortalLinks
                ? await deps.dynamoRepo.getPortalLinks()
                : [...DEFAULT_PORTAL_LINKS];
            const visibleLinks = authUser
                ? allLinks
                : allLinks.filter((l) => l.visibility !== 'INTERNAL');
            return jsonResponse(200, {
                links: visibleLinks,
                authenticated: Boolean(authUser),
            });
        }

        if (method === 'PUT' && rawPath === '/portal/links') {
            const authUser = getAuthUser();
            if (!authUser) {
                return jsonResponse(401, { message: 'Login necessário para editar links.' });
            }
            const body = parseJsonBody();
            if (!body) return jsonResponse(400, { message: 'Invalid JSON body' });
            const links = sanitizePortalLinksInput(body.links ?? body);
            if (!links || links.length === 0) {
                return jsonResponse(400, { message: 'Envie ao menos um link válido.' });
            }
            if (!deps.dynamoRepo.savePortalLinks) {
                return jsonResponse(501, { message: 'Portal links persistence unavailable' });
            }
            const saved = await deps.dynamoRepo.savePortalLinks(links);
            return jsonResponse(200, { links: saved });
        }

        // ---- WIKI CUSTOM DOCS (PUBLIC & INTERNAL / SENHAS) ----
        if (method === 'GET' && rawPath === '/wiki/docs') {
            const authUser = getAuthUser();
            const allDocs = deps.dynamoRepo.listWikiDocs
                ? await deps.dynamoRepo.listWikiDocs()
                : [];
            const internalDocsCount = allDocs.filter(
                (d) => d.visibility === 'INTERNAL',
            ).length;
            const visibleDocs = authUser
                ? allDocs
                : allDocs.filter((d) => d.visibility !== 'INTERNAL');
            return jsonResponse(200, {
                docs: visibleDocs,
                internalDocsCount,
                authenticated: Boolean(authUser),
            });
        }

        if (method === 'POST' && rawPath === '/wiki/docs') {
            const authUser = getAuthUser();
            if (!authUser) {
                return jsonResponse(401, { message: 'Login necessário.' });
            }
            const body = parseJsonBody();
            if (!body) return jsonResponse(400, { message: 'Invalid JSON body' });
            const doc = sanitizeWikiDocInput(body, null, authUser.name);
            if (!doc) {
                return jsonResponse(400, {
                    message: 'Título e conteúdo são obrigatórios.',
                });
            }
            if (!deps.dynamoRepo.saveWikiDoc) {
                return jsonResponse(501, { message: 'Wiki docs persistence unavailable' });
            }
            const saved = await deps.dynamoRepo.saveWikiDoc(doc);
            return jsonResponse(201, saved);
        }

        if (
            (method === 'PUT' || method === 'PATCH') &&
            rawPath.startsWith('/wiki/docs/')
        ) {
            const authUser = getAuthUser();
            if (!authUser) {
                return jsonResponse(401, { message: 'Login necessário.' });
            }
            const docId = decodeURIComponent(rawPath.slice('/wiki/docs/'.length));
            const body = parseJsonBody();
            if (!body) return jsonResponse(400, { message: 'Invalid JSON body' });
            if (!deps.dynamoRepo.getWikiDoc || !deps.dynamoRepo.saveWikiDoc) {
                return jsonResponse(501, { message: 'Wiki docs persistence unavailable' });
            }
            const existing = await deps.dynamoRepo.getWikiDoc(docId);
            if (!existing) {
                return jsonResponse(404, { message: `Documento ${docId} não encontrado.` });
            }
            const updatedDoc = sanitizeWikiDocInput(body, existing, authUser.name);
            if (!updatedDoc) {
                return jsonResponse(400, {
                    message: 'Título e conteúdo são obrigatórios.',
                });
            }
            const saved = await deps.dynamoRepo.saveWikiDoc(updatedDoc);
            return jsonResponse(200, saved);
        }

        if (method === 'DELETE' && rawPath.startsWith('/wiki/docs/')) {
            const authUser = getAuthUser();
            if (!authUser) {
                return jsonResponse(401, { message: 'Login necessário.' });
            }
            const docId = decodeURIComponent(rawPath.slice('/wiki/docs/'.length));
            if (!deps.dynamoRepo.deleteWikiDoc) {
                return jsonResponse(501, { message: 'Wiki docs persistence unavailable' });
            }
            await deps.dynamoRepo.deleteWikiDoc(docId);
            return jsonResponse(200, { deleted: true, id: docId });
        }

        // ---- ADMIN USERS (EQUIPE TI) ----
        if (method === 'GET' && rawPath === '/admin/users') {
            const authUser = getAuthUser();
            if (!authUser || authUser.role !== 'ADMIN') {
                return jsonResponse(403, { message: 'Acesso restrito a administradores.' });
            }
            const users = deps.dynamoRepo.listPortalUsers
                ? await deps.dynamoRepo.listPortalUsers()
                : [];
            return jsonResponse(200, { users: users.map(toPublicUser) });
        }

        if (method === 'POST' && rawPath === '/admin/users') {
            const authUser = getAuthUser();
            if (!authUser || authUser.role !== 'ADMIN') {
                return jsonResponse(403, { message: 'Acesso restrito a administradores.' });
            }
            const body = parseJsonBody();
            if (!body) return jsonResponse(400, { message: 'Invalid JSON body' });
            const email = normalizePortalEmail(String(body.email ?? ''));
            const name = String(body.name ?? '').trim();
            const password = String(body.password ?? '');
            const role = body.role === 'ADMIN' ? 'ADMIN' : 'STAFF';
            if (!email || !email.includes('@') || !name || password.length < 6) {
                return jsonResponse(400, {
                    message: 'Informe nome, e-mail válido e senha com ao menos 6 caracteres.',
                });
            }
            if (!deps.dynamoRepo.savePortalUser) {
                return jsonResponse(501, { message: 'User persistence unavailable' });
            }
            const now = new Date().toISOString();
            const existing = deps.dynamoRepo.getPortalUser
                ? await deps.dynamoRepo.getPortalUser(email)
                : null;
            const saved = await deps.dynamoRepo.savePortalUser({
                id: `${PORTAL_USER_PREFIX}${email}`,
                email,
                name: name.slice(0, 80),
                role,
                passwordHash: hashPasswordScrypt(password),
                createdAt: existing?.createdAt || now,
                updatedAt: now,
            });
            return jsonResponse(201, { user: toPublicUser(saved) });
        }

        if (method === 'DELETE' && rawPath.startsWith('/admin/users/')) {
            const authUser = getAuthUser();
            if (!authUser || authUser.role !== 'ADMIN') {
                return jsonResponse(403, { message: 'Acesso restrito a administradores.' });
            }
            const email = normalizePortalEmail(
                decodeURIComponent(rawPath.slice('/admin/users/'.length)),
            );
            if (!email || email === authUser.email) {
                return jsonResponse(400, {
                    message: 'Não é possível remover o próprio usuário logado.',
                });
            }
            if (!deps.dynamoRepo.deletePortalUser) {
                return jsonResponse(501, { message: 'User persistence unavailable' });
            }
            await deps.dynamoRepo.deletePortalUser(email);
            return jsonResponse(200, { deleted: true, email });
        }
        if (method === 'GET' && (rawPath === '/' || rawPath === '/health')) {
            const syncMeta = deps.dynamoRepo.getSyncMeta
                ? await deps.dynamoRepo.getSyncMeta()
                : null;
            return jsonResponse(200, {
                status: 'ok',
                service: 'cticptu-api',
                table: deps.dynamoRepo.getTableName(),
                ...(syncMeta ? { syncMeta } : {}),
            });
        }

        if (
            method === 'GET' &&
            (rawPath === '/sync-status' || rawPath === '/tickets/sync-status')
        ) {
            const syncMeta = deps.dynamoRepo.getSyncMeta
                ? await deps.dynamoRepo.getSyncMeta()
                : null;
            return jsonResponse(200, {
                ok: true,
                syncMeta,
            });
        }

        if (method === 'GET' && rawPath === '/wiki') {
            const qs = new URLSearchParams(event.rawQueryString ?? '');
            const tickets = await deps.dynamoRepo.findAll();
            const catalog = buildWikiCatalog(tickets, {
                q: qs.get('q') ?? undefined,
                category: qs.get('category') ?? undefined,
                tag: qs.get('tag') ?? undefined,
                onlyDocumented: qs.get('onlyDocumented') === 'true',
            });
            if (qs.get('format') === 'markdown') {
                return {
                    statusCode: 200,
                    headers: {
                        'Content-Type': 'text/markdown; charset=utf-8',
                        'Content-Disposition':
                            'attachment; filename="wiki-ctic-paracatu.md"',
                    },
                    body: renderWikiMarkdown(catalog),
                };
            }
            return jsonResponse(200, catalog);
        }

        if (method === 'GET' && rawPath === '/wiki/export') {
            const qs = new URLSearchParams(event.rawQueryString ?? '');
            const tickets = await deps.dynamoRepo.findAll();
            const catalog = buildWikiCatalog(tickets, {
                q: qs.get('q') ?? undefined,
                category: qs.get('category') ?? undefined,
                tag: qs.get('tag') ?? undefined,
                onlyDocumented: qs.get('onlyDocumented') === 'true',
            });
            return {
                statusCode: 200,
                headers: {
                    'Content-Type': 'text/markdown; charset=utf-8',
                    'Content-Disposition':
                        'attachment; filename="wiki-ctic-paracatu.md"',
                },
                body: renderWikiMarkdown(catalog),
            };
        }

        if (
            (method === 'PUT' || method === 'PATCH') &&
            rawPath.startsWith('/tickets/') &&
            rawPath.endsWith('/solution')
        ) {
            const authUser = getAuthUser();
            if (!authUser) {
                return jsonResponse(401, {
                    message: 'Faça login da equipe TI para registrar ou editar soluções.',
                });
            }
            const id = decodeURIComponent(
                rawPath.slice('/tickets/'.length, -'/solution'.length),
            ).replace(/\/+$/, '');
            if (!id) {
                return jsonResponse(400, { message: 'Missing ticket id' });
            }
            const payload = parseJsonBody();
            if (!payload) {
                return jsonResponse(400, { message: 'Invalid JSON body' });
            }
            const solution = sanitizeSolutionInput({
                ...payload,
                updatedBy: payload.updatedBy || authUser.name,
            });
            if (!solution) {
                return jsonResponse(400, {
                    message: 'Campo "summary" da solução é obrigatório.',
                });
            }
            if (!deps.dynamoRepo.saveSolution) {
                return jsonResponse(501, {
                    message: 'Solution persistence not available',
                });
            }
            const updated = await deps.dynamoRepo.saveSolution(id, solution);
            if (!updated) {
                return jsonResponse(404, { message: `Ticket ${id} not found` });
            }
            return jsonResponse(200, updated);
        }

        if (method === 'GET' && rawPath === '/tickets') {
            const tickets = await deps.dynamoRepo.findAll();
            return jsonResponse(200, tickets);
        }

        if (method === 'GET' && rawPath.startsWith('/tickets/')) {
            const id = decodeURIComponent(rawPath.slice('/tickets/'.length));
            if (!id) {
                return jsonResponse(400, { message: 'Missing ticket id' });
            }
            const ticket = await deps.dynamoRepo.findOne(id);
            if (!ticket) {
                return jsonResponse(404, { message: `Ticket ${id} not found` });
            }
            return jsonResponse(200, ticket);
        }

        if (method === 'POST' && rawPath === '/tickets/scrape') {
            if (deps.scrapeApiToken) {
                const provided =
                    headers['x-scrape-token'] ?? headers['X-Scrape-Token'];
                if (provided !== deps.scrapeApiToken) {
                    return jsonResponse(401, { message: 'Unauthorized' });
                }
            }
            if (!deps.scraperService) {
                return jsonResponse(501, {
                    message: 'On-demand scrape is not enabled on this endpoint',
                });
            }
            let scrapeOptions: ScrapeOptions = {};
            if (event.body) {
                try {
                    const parsed = JSON.parse(event.body) as ScrapeOptions;
                    scrapeOptions = {
                        includeClosed: Boolean(parsed.includeClosed),
                        statusIds: Array.isArray(parsed.statusIds)
                            ? parsed.statusIds
                            : undefined,
                        dateFrom: parsed.dateFrom,
                        dateTo: parsed.dateTo,
                        maxPages: parsed.maxPages,
                        includePareceres: Boolean(parsed.includePareceres),
                    };
                } catch {
                    // ignore non-JSON body on scrape trigger
                }
            }
            const hasOpts =
                Boolean(scrapeOptions.includeClosed) ||
                Boolean(scrapeOptions.statusIds?.length) ||
                Boolean(scrapeOptions.dateFrom) ||
                Boolean(scrapeOptions.dateTo) ||
                Boolean(scrapeOptions.maxPages);

            const result = hasOpts
                ? await deps.scraperService.scrape(scrapeOptions)
                : await deps.scraperService.scrape();
            if (!result.success) {
                return jsonResponse(200, {
                    success: false,
                    scrapedAt: result.scrapedAt.toISOString(),
                    ticketsFound: 0,
                    ticketsUpserted: 0,
                    ticketsClosed: 0,
                    error: result.error,
                });
            }
            let ticketsUpserted = 0;
            let ticketsClosed = 0;
            if (deps.dynamoRepo.isEnabled()) {
                ticketsUpserted = await deps.dynamoRepo.upsertMany(result.tickets);
                if (!scrapeOptions.includeClosed && !scrapeOptions.dateFrom && !scrapeOptions.dateTo) {
                    ticketsClosed = await deps.dynamoRepo.markAbsentAsResolved(
                        result.tickets.map((t) => t.id),
                    );
                }
            }
            return jsonResponse(200, {
                success: true,
                scrapedAt: result.scrapedAt.toISOString(),
                ticketsFound: result.tickets.length,
                ticketsUpserted,
                ticketsClosed,
            });
        }

        return jsonResponse(404, { message: 'Not Found' });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return jsonResponse(500, { message: 'Internal Server Error', error: message });
    }
}

let cachedDeps: ApiLambdaDeps | null = null;

function getDefaultDeps(): ApiLambdaDeps {
    if (!cachedDeps) {
        process.env.DYNAMODB_ENABLED = process.env.DYNAMODB_ENABLED ?? 'true';
        const configService = new ConfigService(configuration());
        const allowedOrigins = (
            process.env.CORS_ALLOWED_ORIGINS ??
            'https://cticptu.web.app,https://cticptu.firebaseapp.com,http://localhost:3000'
        )
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

        cachedDeps = {
            dynamoRepo: new TicketsDynamoDbRepository(configService),
            allowedOrigins,
            scrapeApiToken: process.env.SCRAPE_API_TOKEN || undefined,
            portalJwtSecret:
                process.env.PORTAL_JWT_SECRET || 'cticptu-portal-jwt-secret-v1',
        };
    }
    return cachedDeps;
}

export const handler: Handler<
    APIGatewayProxyEventV2,
    APIGatewayProxyStructuredResultV2
> = async (event) => {
    return handleApiRequest(event, getDefaultDeps());
};
