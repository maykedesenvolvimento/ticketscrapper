import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { handleApiRequest, type ApiLambdaDeps } from '../lambda/api.lambda';
import { signPortalJwt, type WikiDocItem } from './portal.service';
import {
    buildBindRequest,
    buildSearchRequest,
    extractCnFromDn,
    normalizeAdUsername,
    resolveAdRole,
} from '../../ad-auth-bridge/src/ldap-client';

function makeEvent(
    method: string,
    rawPath: string,
    headers: Record<string, string> = {},
    body?: unknown,
): APIGatewayProxyEventV2 {
    return {
        version: '2.0',
        routeKey: '$default',
        rawPath,
        rawQueryString: '',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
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

describe('AD Auth Bridge & 3-tier RBAC (PUBLIC | SERVERS | INTERNAL)', () => {
    const docs: WikiDocItem[] = [
        {
            id: 'doc-public',
            title: 'Manual Público Eduroam',
            category: 'Wi-Fi',
            content: 'Use CPF@iftm.edu.br',
            tags: ['eduroam'],
            visibility: 'PUBLIC',
            createdAt: '2026-12-10T10:00:00.000Z',
            updatedAt: '2026-12-10T10:00:00.000Z',
        },
        {
            id: 'doc-servers',
            title: 'Manual Interno de Servidores',
            category: 'Servidores',
            content: 'Procedimento exclusivo para servidores IFTM na Sala dos Servidores.',
            tags: ['servidores'],
            visibility: 'SERVERS',
            createdAt: '2026-12-10T10:00:00.000Z',
            updatedAt: '2026-12-10T10:00:00.000Z',
        },
        {
            id: 'doc-ti-secret',
            title: 'Cofre Switches TI',
            category: 'Infraestrutura',
            content: 'Switch Core 192.168.1.1',
            secrets: [{ label: 'SW-Core', value: 'ultra-secreto' }],
            tags: ['switches'],
            visibility: 'INTERNAL',
            createdAt: '2026-12-10T10:00:00.000Z',
            updatedAt: '2026-12-10T10:00:00.000Z',
        },
    ];

    const makeDeps = (overrides: Partial<ApiLambdaDeps> = {}): ApiLambdaDeps => ({
        dynamoRepo: {
            isEnabled: () => true,
            getTableName: () => 'CticptuTickets-prod',
            findAll: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue(null),
            upsertMany: jest.fn().mockResolvedValue(0),
            markAbsentAsResolved: jest.fn().mockResolvedValue(0),
            listWikiDocs: jest.fn().mockResolvedValue(docs),
            getWikiDoc: jest.fn().mockImplementation(async (id: string) =>
                docs.find((d) => d.id === id) ?? null,
            ),
            saveWikiDoc: jest.fn().mockImplementation(async (d: WikiDocItem) => d),
            getPortalUser: jest.fn().mockResolvedValue(null),
        },
        portalJwtSecret: 'test-secret',
        geminiApiKey: '',
        ...overrides,
    });

    it('authenticates AD SERVER user via bridge and strictly blocks INTERNAL docs, secrets, chat leaks and writes', async () => {
        const deps = makeDeps({
            adAuthVerifier: jest.fn().mockResolvedValue({
                email: 'servidor@iftm.edu.br',
                name: 'Maria Servidora',
                role: 'SERVER',
                authProvider: 'AD',
            }),
        });

        const loginRes = await handleApiRequest(
            makeEvent('POST', '/auth/login', {}, { username: 'servidor', password: 'ok' }),
            deps,
        );
        expect(loginRes.statusCode).toBe(200);
        const { token, user, provider } = JSON.parse(loginRes.body ?? '{}');
        expect(provider).toBe('AD');
        expect(user.role).toBe('SERVER');

        // Anonymous sees only PUBLIC (1 doc)
        const anonDocs = JSON.parse(
            (await handleApiRequest(makeEvent('GET', '/wiki/docs'), deps)).body ?? '{}',
        );
        expect(anonDocs.docs.map((d: WikiDocItem) => d.id)).toEqual(['doc-public']);

        // SERVER sees PUBLIC + SERVERS (2 docs), NEVER INTERNAL
        const serverDocs = JSON.parse(
            (
                await handleApiRequest(
                    makeEvent('GET', '/wiki/docs', { authorization: `Bearer ${token}` }),
                    deps,
                )
            ).body ?? '{}',
        );
        expect(serverDocs.docs.map((d: WikiDocItem) => d.id)).toEqual([
            'doc-public',
            'doc-servers',
        ]);
        expect(serverDocs.isTi).toBe(false);

        // SERVER gets 403 on GET /wiki/docs/doc-ti-secret
        const secretGet = await handleApiRequest(
            makeEvent('GET', '/wiki/docs/doc-ti-secret', { authorization: `Bearer ${token}` }),
            deps,
        );
        expect(secretGet.statusCode).toBe(403);

        // SERVER gets 403 on POST /wiki/docs
        const writeRes = await handleApiRequest(
            makeEvent(
                'POST',
                '/wiki/docs',
                { authorization: `Bearer ${token}` },
                { title: 'Hack', content: 'nope' },
            ),
            deps,
        );
        expect(writeRes.statusCode).toBe(403);

        // SERVER Chat NEVER leaks INTERNAL switches/secrets, CAN find SERVERS doc
        const chatSecret = JSON.parse(
            (
                await handleApiRequest(
                    makeEvent(
                        'POST',
                        '/wiki/chat',
                        { authorization: `Bearer ${token}` },
                        { question: 'Cofre Switches TI 192.168.1.1 ultra-secreto' },
                    ),
                    deps,
                )
            ).body ?? '{}',
        );
        expect(chatSecret.scope).toBe('SERVERS');
        expect(chatSecret.sources.some((s: { id: string }) => s.id === 'doc-ti-secret')).toBe(
            false,
        );

        const chatServers = JSON.parse(
            (
                await handleApiRequest(
                    makeEvent(
                        'POST',
                        '/wiki/chat',
                        { authorization: `Bearer ${token}` },
                        { question: 'Manual Interno de Servidores Sala dos Servidores' },
                    ),
                    deps,
                )
            ).body ?? '{}',
        );
        expect(chatServers.sources.some((s: { id: string }) => s.id === 'doc-servers')).toBe(
            true,
        );
    });

    it('allows STAFF (TI) to access all 3 visibility tiers including INTERNAL and secrets', async () => {
        const deps = makeDeps();
        const staffToken = signPortalJwt(
            { email: 'ti@iftm.edu.br', name: 'Tecnico TI', role: 'STAFF' },
            'test-secret',
        );
        const res = await handleApiRequest(
            makeEvent('GET', '/wiki/docs', { authorization: `Bearer ${staffToken}` }),
            deps,
        );
        const body = JSON.parse(res.body ?? '{}');
        expect(body.isTi).toBe(true);
        expect(body.docs).toHaveLength(3);
        const secretDoc = body.docs.find((d: WikiDocItem) => d.id === 'doc-ti-secret');
        expect(secretDoc.secrets[0].value).toBe('ultra-secreto');
    });

    it('normalizes AD usernames, extracts CNs and resolves TI vs SERVER roles', () => {
        expect(normalizeAdUsername('IFTM\\mayke', 'iftm.edu.br')).toEqual({
            sam: 'mayke',
            upn: 'mayke@iftm.edu.br',
        });
        expect(extractCnFromDn('CN=CTIC-Paracatu,OU=Grupos,DC=iftm,DC=edu,DC=br')).toBe(
            'CTIC-Paracatu',
        );
        expect(
            resolveAdRole('mayke', 'mayke@iftm.edu.br', ['CTIC', 'Administrativos'], ['CTIC', 'DTIC']),
        ).toBe('STAFF');
        expect(
            resolveAdRole('docente', 'docente@iftm.edu.br', ['Administrativos', 'Professores'], ['CTIC', 'DTIC']),
        ).toBe('SERVER');
        expect(buildBindRequest(1, 'mayke@iftm.edu.br', 'pass').length).toBeGreaterThan(20);
        expect(
            buildSearchRequest(2, 'DC=iftm,DC=edu,DC=br', 'sAMAccountName', 'mayke', ['memberOf'])
                .length,
        ).toBeGreaterThan(30);
    });
});
