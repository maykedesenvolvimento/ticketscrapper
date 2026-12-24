import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { handleApiRequest, type ApiLambdaDeps } from './api.lambda';
import {
    hashPasswordScrypt,
    signPortalJwt,
    type WikiDocItem,
} from '../portal/portal.service';
import { getPortalJwtSecret } from '../portal/portal-secret';

function makeEvent(
    method: string,
    rawPath: string,
    headers: Record<string, string> = {},
): APIGatewayProxyEventV2 {
    return {
        version: '2.0',
        routeKey: '$default',
        rawPath,
        rawQueryString: '',
        headers,
        requestContext: {
            http: {
                method,
                path: rawPath,
                protocol: 'HTTP/1.1',
                sourceIp: '127.0.0.1',
                userAgent: 'jest',
            },
        },
        isBase64Encoded: false,
    } as APIGatewayProxyEventV2;
}

describe('api.lambda — handleApiRequest', () => {
    const sampleTicket = {
        id: '131032',
        openedAt: '07/12/2026 10:00',
        area: 'TI',
        service: 'Suporte',
        team: 'CTIC',
        description: 'Impressora offline',
        requester: 'Maria',
        unit: 'Campus Paracatu',
        status: 'NOVA',
        assignee: '',
        attendedAt: '',
        priority: '2',
        waitTime: '1h',
        createdAt: '2026-12-07T13:00:00.000Z',
        updatedAt: '2026-12-07T13:00:00.000Z',
    };

    const makeDeps = (overrides: Partial<ApiLambdaDeps> = {}): ApiLambdaDeps => ({
        dynamoRepo: {
            isEnabled: () => true,
            getTableName: () => 'CticptuTickets-prod',
            findAll: jest.fn().mockResolvedValue([sampleTicket]),
            findOne: jest.fn().mockImplementation((id: string) =>
                Promise.resolve(id === sampleTicket.id ? sampleTicket : null),
            ),
            upsertMany: jest.fn().mockResolvedValue(1),
            markAbsentAsResolved: jest.fn().mockResolvedValue(0),
        },
        allowedOrigins: ['https://cticptu.web.app', 'http://localhost:3000'],
        ...overrides,
    });

    it('returns health status without duplicating Function URL CORS headers', async () => {
        const res = await handleApiRequest(
            makeEvent('GET', '/health', { origin: 'https://cticptu.web.app' }),
            makeDeps(),
        );

        expect(res.statusCode).toBe(200);
        expect(res.headers?.['Access-Control-Allow-Origin']).toBeUndefined();
        expect(JSON.parse(res.body ?? '{}')).toEqual({
            status: 'ok',
            service: 'cticptu-api',
            table: 'CticptuTickets-prod',
        });
    });

    it('returns all tickets on GET /tickets', async () => {
        const res = await handleApiRequest(makeEvent('GET', '/tickets'), makeDeps());

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body ?? '[]')).toHaveLength(1);
    });

    it('returns 200 for known ticket and 404 for unknown ticket', async () => {
        const deps = makeDeps();
        const okRes = await handleApiRequest(
            makeEvent('GET', '/tickets/131032'),
            deps,
        );
        expect(okRes.statusCode).toBe(200);
        expect(JSON.parse(okRes.body ?? '{}').id).toBe('131032');

        const missingRes = await handleApiRequest(
            makeEvent('GET', '/tickets/999999'),
            deps,
        );
        expect(missingRes.statusCode).toBe(404);
    });

    it('handles OPTIONS preflight with 204', async () => {
        const res = await handleApiRequest(
            makeEvent('OPTIONS', '/tickets', { origin: 'http://localhost:3000' }),
            makeDeps(),
        );
        expect(res.statusCode).toBe(204);
        expect(res.headers?.['Access-Control-Allow-Origin']).toBeUndefined();
    });

    it('enforces X-Scrape-Token on POST /tickets/scrape when configured', async () => {
        const deps = makeDeps({
            scrapeApiToken: 'secret-token',
            scraperService: {
                scrape: jest.fn().mockResolvedValue({
                    success: true,
                    tickets: [sampleTicket],
                    scrapedAt: new Date('2026-12-07T14:00:00.000Z'),
                }),
            },
        });

        const denied = await handleApiRequest(
            makeEvent('POST', '/tickets/scrape'),
            deps,
        );
        expect(denied.statusCode).toBe(401);

        const allowed = await handleApiRequest(
            makeEvent('POST', '/tickets/scrape', { 'x-scrape-token': 'secret-token' }),
            deps,
        );
        expect(allowed.statusCode).toBe(200);
        expect(JSON.parse(allowed.body ?? '{}').ticketsFound).toBe(1);
    });

    it('returns syncMeta on GET /tickets/sync-status and GET /health', async () => {
        const syncMeta = {
            id: '__SYNC_META__',
            lastSyncAt: '2026-12-08T15:00:00.000Z',
            lastSuccessAt: '2026-12-08T15:00:00.000Z',
            lastSyncSuccess: true,
            ticketsFound: 4,
            ticketsUpserted: 4,
            ticketsClosed: 0,
            alertsSent: 1,
            updatedAt: '2026-12-08T15:00:00.000Z',
        };
        const deps = makeDeps();
        deps.dynamoRepo.getSyncMeta = jest.fn().mockResolvedValue(syncMeta);

        const statusRes = await handleApiRequest(
            makeEvent('GET', '/tickets/sync-status'),
            deps,
        );
        expect(statusRes.statusCode).toBe(200);
        expect(JSON.parse(statusRes.body ?? '{}')).toEqual({
            ok: true,
            syncMeta,
        });

        const healthRes = await handleApiRequest(makeEvent('GET', '/health'), deps);
        expect(healthRes.statusCode).toBe(200);
        expect(JSON.parse(healthRes.body ?? '{}').syncMeta).toEqual(syncMeta);
    });

    it('serves GET /wiki, GET /wiki/export and PUT /tickets/:id/solution', async () => {
        const resolvedTicket = {
            ...sampleTicket,
            id: '131099',
            status: 'FINALIZADA',
            solution: {
                summary: 'Cabo de rede substituído.',
                tags: ['rede'],
                updatedAt: '2026-12-08T16:00:00.000Z',
                publishToWiki: true,
            },
        };
        const deps = makeDeps();
        deps.dynamoRepo.findAll = jest.fn().mockResolvedValue([resolvedTicket]);
        deps.dynamoRepo.saveSolution = jest
            .fn()
            .mockResolvedValue(resolvedTicket);

        const wikiRes = await handleApiRequest(makeEvent('GET', '/wiki'), deps);
        expect(wikiRes.statusCode).toBe(200);
        const catalog = JSON.parse(wikiRes.body ?? '{}');
        expect(catalog.totalArticles).toBe(1);
        expect(catalog.totalDocumented).toBe(1);

        const exportRes = await handleApiRequest(
            makeEvent('GET', '/wiki/export'),
            deps,
        );
        expect(exportRes.statusCode).toBe(200);
        expect(exportRes.body).toContain('# Wiki da TI — CTIC Paracatu');

        const saveEvent = makeEvent('PUT', '/tickets/131099/solution');
        saveEvent.body = JSON.stringify({
            summary: 'Cabo de rede substituído.',
            tags: ['rede'],
        });
        // Without auth -> 401
        const unauthPut = await handleApiRequest(saveEvent, deps);
        expect(unauthPut.statusCode).toBe(401);

        // With valid Bearer token -> 200
        const token = signPortalJwt(
            { email: 'mayke@agidevsolucoes.com.br', name: 'Mayke', role: 'ADMIN' },
            getPortalJwtSecret(),
        );
        const authedPut = await handleApiRequest(
            { ...saveEvent, headers: { authorization: `Bearer ${token}` } },
            deps,
        );
        expect(authedPut.statusCode).toBe(200);
        expect(deps.dynamoRepo.saveSolution).toHaveBeenCalledWith(
            '131099',
            expect.objectContaining({ summary: 'Cabo de rede substituído.' }),
        );
    });

    it('enforces login for INTERNAL Wiki docs (e.g. switch passwords) and portal links editing', async () => {
        const docs: WikiDocItem[] = [
            {
                id: 'doc-pub',
                title: 'Manual Wi-Fi Eduroam',
                category: 'Rede',
                content: 'Configure usando seu e-mail institucional.',
                tags: ['wifi'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-08T10:00:00.000Z',
                updatedAt: '2026-12-08T10:00:00.000Z',
            },
            {
                id: 'doc-secret',
                title: 'Senhas dos Switches',
                category: 'Infraestrutura',
                content: 'Acesso administrativo VLAN 99',
                secrets: [{ label: 'SW-Core', value: 'top-secret' }],
                tags: ['switches'],
                visibility: 'INTERNAL',
                createdAt: '2026-12-08T10:00:00.000Z',
                updatedAt: '2026-12-08T10:00:00.000Z',
            },
        ];

        const deps = makeDeps({ portalJwtSecret: 'test-jwt-secret' });
        deps.dynamoRepo.listWikiDocs = jest.fn().mockResolvedValue(docs);
        deps.dynamoRepo.getPortalUser = jest.fn().mockResolvedValue({
            id: '__USER__#mayke@agidevsolucoes.com.br',
            email: 'mayke@agidevsolucoes.com.br',
            name: 'Mayke',
            role: 'ADMIN',
            passwordHash: hashPasswordScrypt('minha-senha-agidev'),
            createdAt: '2026-12-08T10:00:00.000Z',
            updatedAt: '2026-12-08T10:00:00.000Z',
        });

        // Public visitor sees only PUBLIC docs, but knows 1 internal doc exists
        const publicRes = await handleApiRequest(makeEvent('GET', '/wiki/docs'), deps);
        expect(publicRes.statusCode).toBe(200);
        const pubBody = JSON.parse(publicRes.body ?? '{}');
        expect(pubBody.docs).toHaveLength(1);
        expect(pubBody.docs[0].id).toBe('doc-pub');
        expect(pubBody.internalDocsCount).toBe(1);
        expect(pubBody.authenticated).toBe(false);

        // Login with password
        const loginEvent = makeEvent('POST', '/auth/login');
        loginEvent.body = JSON.stringify({
            email: 'mayke@agidevsolucoes.com.br',
            password: 'minha-senha-agidev',
        });
        const loginRes = await handleApiRequest(loginEvent, deps);
        expect(loginRes.statusCode).toBe(200);
        const { token } = JSON.parse(loginRes.body ?? '{}');
        expect(token).toBeTruthy();

        // Authenticated TI staff sees BOTH public and internal switch-password docs
        const authedRes = await handleApiRequest(
            makeEvent('GET', '/wiki/docs', { authorization: `Bearer ${token}` }),
            deps,
        );
        expect(authedRes.statusCode).toBe(200);
        const authedBody = JSON.parse(authedRes.body ?? '{}');
        expect(authedBody.docs).toHaveLength(2);
        expect(authedBody.authenticated).toBe(true);
    });

    it('supports x-api-key auth, idempotent slug upsert, GET /wiki/docs/:id, /wiki/search and /wiki/chat', async () => {
        const storedDocs = new Map<string, WikiDocItem>();
        const deps = makeDeps({
            mcpApiKey: 'mcp-secret-key',
            geminiApiKey: '',
        });
        deps.dynamoRepo.listWikiDocs = jest.fn(async () => Array.from(storedDocs.values()));
        deps.dynamoRepo.getWikiDoc = jest.fn(async (id: string) => storedDocs.get(id) ?? null);
        deps.dynamoRepo.saveWikiDoc = jest.fn(async (doc: WikiDocItem) => {
            storedDocs.set(doc.id, doc);
            return doc;
        });

        // 1. Create RESTRICTED doc via x-api-key
        const createEv = makeEvent('POST', '/wiki/docs', { 'x-api-key': 'mcp-secret-key' });
        createEv.body = JSON.stringify({
            slug: 'switches-bloco-a',
            title: 'Switches Bloco A',
            category: 'Infraestrutura',
            content: 'IP 10.0.1.1',
            visibility: 'RESTRICTED',
            tags: ['switch'],
        });
        const createRes = await handleApiRequest(createEv, deps);
        expect(createRes.statusCode).toBe(201);
        const created = JSON.parse(createRes.body ?? '{}');
        expect(created.id).toBe('doc-switches-bloco-a');
        expect(created.visibility).toBe('INTERNAL');

        // 2. Idempotent upsert with same slug -> 200
        const upsertRes = await handleApiRequest(createEv, deps);
        expect(upsertRes.statusCode).toBe(200);

        // 3. GET /wiki/docs/:id blocked without auth, allowed with x-api-key
        const anonGet = await handleApiRequest(
            makeEvent('GET', '/wiki/docs/doc-switches-bloco-a'),
            deps,
        );
        expect(anonGet.statusCode).toBe(401);

        const authedGet = await handleApiRequest(
            makeEvent('GET', '/wiki/docs/doc-switches-bloco-a', { 'x-api-key': 'mcp-secret-key' }),
            deps,
        );
        expect(authedGet.statusCode).toBe(200);

        // 4. /wiki/chat anonymous never leaks INTERNAL doc; authenticated finds it
        const anonChat = makeEvent('POST', '/wiki/chat');
        anonChat.body = JSON.stringify({ question: 'Switches Bloco A 10.0.1.1' });
        const anonChatRes = await handleApiRequest(anonChat, deps);
        expect(anonChatRes.statusCode).toBe(200);
        const anonChatBody = JSON.parse(anonChatRes.body ?? '{}');
        expect(anonChatBody.mode).toBe('FALLBACK');
        expect(anonChatBody.sources.some((s: { id: string }) => s.id === 'doc-switches-bloco-a')).toBe(false);

        const authedChat = makeEvent('POST', '/wiki/chat', { 'x-api-key': 'mcp-secret-key' });
        authedChat.body = JSON.stringify({ question: 'Switches Bloco A 10.0.1.1' });
        const authedChatRes = await handleApiRequest(authedChat, deps);
        expect(authedChatRes.statusCode).toBe(200);
        const authedChatBody = JSON.parse(authedChatRes.body ?? '{}');
        expect(authedChatBody.sources.some((s: { id: string }) => s.id === 'doc-switches-bloco-a')).toBe(true);
    });

    it('restricts /portal/schedule to TI and syncs schedule updates to the INTERNAL Wiki doc', async () => {
        let storedSchedule: any = null;
        const docsStore: any[] = [];
        const deps = {
            dynamoRepo: {
                isEnabled: () => true,
                getTableName: () => 'tickets-test',
                findAll: async () => [],
                findOne: async () => null,
                upsertMany: async () => 0,
                markAbsentAsResolved: async () => 0,
                getTiSchedule: async () => storedSchedule,
                saveTiSchedule: async (s: any) => {
                    storedSchedule = s;
                    return s;
                },
                getWikiDoc: async (id: string) => docsStore.find((d) => d.id === id) ?? null,
                saveWikiDoc: async (doc: any) => {
                    const idx = docsStore.findIndex((d) => d.id === doc.id);
                    if (idx >= 0) docsStore[idx] = doc;
                    else docsStore.push(doc);
                    return doc;
                },
            },
            mcpApiKey: 'mcp-secret-key',
        };

        const unauthRes = await handleApiRequest(makeEvent('GET', '/portal/schedule'), deps);
        expect(unauthRes.statusCode).toBe(401);

        const putEv = makeEvent('PUT', '/portal/schedule', { 'x-api-key': 'mcp-secret-key' });
        putEv.body = JSON.stringify({
            schedule: {
                sector: 'Coordenação de TIC',
                period: '2º Semestre de 2026',
                validUntil: '31/12/2026',
                regular: [
                    { shift: 'Manhã', monday: 'Diego', tuesday: 'Diego', wednesday: 'Diego', thursday: 'Diego', friday: 'Mayke' },
                ],
                vacations: [],
                fridayRotation: [{ date: '14/08/2026', member: 'Igor' }],
                notes: ['Trocas combinadas entre colegas.'],
            },
        });
        const putRes = await handleApiRequest(putEv, deps);
        expect(putRes.statusCode).toBe(200);
        expect(storedSchedule?.period).toBe('2º Semestre de 2026');
        expect(docsStore).toHaveLength(1);
        expect(docsStore[0].id).toBe('doc-dokuwiki-infra-gestao-escala-trabalho');
        expect(docsStore[0].visibility).toBe('INTERNAL');
        expect(docsStore[0].content).toContain('2º Semestre de 2026');
        expect(docsStore[0].content).toContain('14/08/2026');
    });
});
