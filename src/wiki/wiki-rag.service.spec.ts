import { generateWikiChatAnswer, searchKnowledgeBM25 } from './wiki-rag.service';
import type { WikiDocItem } from '../portal/portal.service';
import type { DynamoTicketItem } from '../tickets/tickets-dynamodb.repository';

describe('wiki-rag.service (BM25 + Chat IA)', () => {
    const tickets: DynamoTicketItem[] = [
        {
            id: '131500',
            openedAt: '08/12/2026 09:00',
            area: 'TI',
            service: 'Rede Wi-Fi',
            team: 'CTIC',
            description: 'Usuário sem acesso ao eduroam no bloco B.',
            requester: 'João',
            unit: 'Campus Paracatu',
            status: 'FINALIZADA',
            assignee: 'Mayke',
            attendedAt: '08/12/2026 10:00',
            priority: '2',
            waitTime: '1h',
            createdAt: '2026-12-08T12:00:00.000Z',
            updatedAt: '2026-12-08T13:00:00.000Z',
            solution: {
                summary: 'Reconfigurar certificado CA e usuário com @iftm.edu.br no eduroam.',
                tags: ['eduroam', 'wifi'],
                updatedAt: '2026-12-08T13:00:00.000Z',
                publishToWiki: true,
            },
        },
    ];

    const docs: WikiDocItem[] = [
        {
            id: 'doc-eduroam',
            title: 'Manual Wi-Fi Eduroam',
            category: 'Rede',
            content: 'Use seu e-mail institucional @iftm.edu.br para conectar no eduroam.',
            tags: ['eduroam', 'wifi'],
            visibility: 'PUBLIC',
            createdAt: '2026-12-08T10:00:00.000Z',
            updatedAt: '2026-12-08T10:00:00.000Z',
        },
        {
            id: 'doc-switch-secret',
            title: 'Senhas dos Switches Core',
            category: 'Infraestrutura',
            content: 'IP 10.10.0.1 VLAN 99',
            secrets: [{ label: 'SW-Core', value: 'senha-ultra-secreta' }],
            tags: ['switch', 'vlan'],
            visibility: 'INTERNAL',
            createdAt: '2026-12-08T10:00:00.000Z',
            updatedAt: '2026-12-08T10:00:00.000Z',
        },
    ];

    it('never leaks INTERNAL docs when authenticated=false', () => {
        const anonResults = searchKnowledgeBM25({
            query: 'switch senha vlan 10.10.0.1',
            tickets,
            docs,
            authenticated: false,
        });
        expect(anonResults.some((r) => r.id === 'doc-switch-secret')).toBe(false);

        const authedResults = searchKnowledgeBM25({
            query: 'switch senha vlan 10.10.0.1',
            tickets,
            docs,
            authenticated: true,
        });
        expect(authedResults.some((r) => r.id === 'doc-switch-secret')).toBe(true);
    });

    it('uses Gemini fetcher when key is provided and falls back to BM25 on failure', async () => {
        const aiRes = await generateWikiChatAnswer({
            question: 'Como resolver eduroam?',
            tickets,
            docs,
            authenticated: false,
            geminiApiKey: 'fake-key',
            fetcher: jest.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [
                        {
                            content: {
                                parts: [{ text: 'Conforme Chamado #131500 e Manual Wi-Fi Eduroam, use @iftm.edu.br.' }],
                            },
                        },
                    ],
                }),
            }),
        });
        expect(aiRes.mode).toBe('AI');
        expect(aiRes.answer).toContain('#131500');

        const fallbackRes = await generateWikiChatAnswer({
            question: 'Como resolver eduroam?',
            tickets,
            docs,
            authenticated: false,
            geminiApiKey: 'fake-key',
            fetcher: jest.fn().mockResolvedValue({
                ok: false,
                status: 429,
                json: async () => ({}),
            }),
        });
        expect(fallbackRes.mode).toBe('FALLBACK');
        expect(fallbackRes.sources.length).toBeGreaterThan(0);
    });

    it('includes full table rows (>600 chars) in Gemini prompt context for authenticated TI queries', async () => {
        const longTable = [
            'Inventário completo de switches gerenciáveis do campus com dados técnicos e observações de operação.',
            '| Marca | Modelo | Hostname | IP |',
            '| --- | --- | --- | --- |',
            ...Array.from({ length: 12 }, (_, i) => `| D-Link | DES-1228 | lab${i + 1}-sw01 | 192.168.1.${i + 1} |`),
            '| Huawei | S5720-28X | biblioteca-sw01 | 192.168.1.19 |',
        ].join('\n');
        const tableDoc: WikiDocItem = {
            id: 'doc-switches-long',
            title: 'Inventário de Switches',
            category: 'Infraestrutura / Rede',
            content: longTable,
            tags: ['switches', 'rede'],
            visibility: 'INTERNAL',
            createdAt: '2026-12-10T10:00:00.000Z',
            updatedAt: '2026-12-10T10:00:00.000Z',
        };
        let capturedBody = '';
        await generateWikiChatAnswer({
            question: 'Qual o IP do biblioteca-sw01?',
            tickets: [],
            docs: [tableDoc],
            authenticated: true,
            geminiApiKey: 'fake-key',
            fetcher: jest.fn().mockImplementation(async (_url, init) => {
                capturedBody = String(init.body ?? '');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        candidates: [{ content: { parts: [{ text: 'IP 192.168.1.19 (Huawei S5720-28X).' }] } }],
                    }),
                };
            }),
        });
        expect(capturedBody).toContain('biblioteca-sw01');
        expect(capturedBody).toContain('192.168.1.19');
    });

    it('matches singular/plural IT terms (switch/switches, ip/ips) when searching inventory docs', () => {
        const inventoryDoc: WikiDocItem = {
            id: 'doc-inventario-switches-campus',
            title: 'Inventário de Switches — IPs e Monitoramento',
            category: 'Infraestrutura / Rede',
            content: '| Hostname | Endereço IP |\n| --- | --- |\n| cpd-sw01 | 192.168.1.1 |',
            tags: ['switches', 'ips', 'rede'],
            visibility: 'INTERNAL',
            createdAt: '2026-12-10T10:00:00.000Z',
            updatedAt: '2026-12-10T10:00:00.000Z',
        };
        const hits = searchKnowledgeBM25({
            query: 'Queria saber o IP do switch principal.',
            tickets,
            docs: [...docs, inventoryDoc],
            authenticated: true,
        });
        expect(hits[0]?.id).toBe('doc-inventario-switches-campus');
    });

    describe('fuzzy matching (typos), domain synonyms, and conversation history', () => {
        const campusDocs: WikiDocItem[] = [
            {
                id: 'doc-wifi-autenticacao-eduroam-cafe-iftm',
                title: 'Autenticação Wi-Fi Eduroam e CAFe IFTM',
                category: 'Rede / Wi-Fi',
                content:
                    'Para conectar na rede sem fio eduroam, utilize seu login institucional @iftm.edu.br e certificado CA. No Android selecione EAP PEAP.',
                tags: ['eduroam', 'wifi', 'android'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
                id: 'doc-impressora-spooler',
                title: 'Procedimento Impressora Offline e Spooler',
                category: 'Impressão',
                content: 'Quando a impressora travar, reinicie o serviço Print Spooler e limpe a fila.',
                tags: ['impressora', 'spooler'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
                id: 'doc-projetor-salas',
                title: 'Manutenção de Projetor em Salas de Aula',
                category: 'Multimídia',
                content: 'Verifique cabo HDMI e fonte de entrada do projetor instalado no teto.',
                tags: ['projetor', 'hdmi'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
                id: 'doc-tela-azul-windows',
                title: 'Diagnóstico de Tela Azul no Windows',
                category: 'Estações de Trabalho',
                content: 'Ao ocorrer tela azul, coletar código de parada e testar memória RAM.',
                tags: ['windows', 'diagnostico'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
                id: 'doc-keycloak-sso',
                title: 'Integração SSO com Keycloak',
                category: 'Sistemas',
                content: 'Configuração de clientes OIDC no servidor Keycloak institucional.',
                tags: ['keycloak', 'sso'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
                id: 'doc-virtualif-chamados',
                title: 'Abertura de Chamados no VirtualIF',
                category: 'Atendimento',
                content: 'Acesse o VirtualIF para abrir solicitações de suporte junto à CTIC.',
                tags: ['virtualif', 'suporte'],
                visibility: 'PUBLIC',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
                id: 'doc-switch-cpd-core',
                title: 'Switch Core do CPD — Topologia e Credenciais',
                category: 'Infraestrutura / Rede',
                content: 'Switch principal do CPD: hostname cpd-sw01, IP 10.10.0.1, VLAN 99.',
                tags: ['switch', 'core', 'cpd'],
                visibility: 'INTERNAL',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
            },
        ];

        it.each([
            ['Como faz pra conectar na Edurom?', 'doc-wifi-autenticacao-eduroam-cafe-iftm', false],
            ['A impresora do bloco parou de imprimir', 'doc-impressora-spooler', false],
            ['O progetor da sala B204 não dá imagem', 'doc-projetor-salas', false],
            ['Qual a configuração do keyclok?', 'doc-keycloak-sso', false],
            ['Acesso ao swith do CPD', 'doc-switch-cpd-core', true],
        ])('recovers expected doc in top 3 for typo query "%s"', (query, expectedId, authenticated) => {
            const hits = searchKnowledgeBM25({
                query,
                tickets: [],
                docs: campusDocs,
                authenticated,
                limit: 3,
            });
            expect(hits.map((h) => h.id)).toContain(expectedId);
            expect(hits[0]?.id).toBe(expectedId);
        });

        it.each([
            ['datashow não liga na sala', 'doc-projetor-salas', false],
            ['computador dando bsod no laboratório', 'doc-tela-azul-windows', false],
            ['como conectar no wi-fi do campus', 'doc-wifi-autenticacao-eduroam-cafe-iftm', false],
            ['onde abrir chamado no gss', 'doc-virtualif-chamados', false],
            ['credencial do switch principal', 'doc-switch-cpd-core', true],
        ])('recovers expected doc in top 3 for synonym query "%s"', (query, expectedId, authenticated) => {
            const hits = searchKnowledgeBM25({
                query,
                tickets: [],
                docs: campusDocs,
                authenticated,
                limit: 3,
            });
            expect(hits.map((h) => h.id)).toContain(expectedId);
        });

        it('never leaks INTERNAL docs via fuzzy or synonym expansion when unauthenticated', () => {
            const hits = searchKnowledgeBM25({
                query: 'credencial do swith principal do cpd',
                tickets: [],
                docs: campusDocs,
                authenticated: false,
            });
            expect(hits.some((h) => h.id === 'doc-switch-cpd-core')).toBe(false);
        });

        it('uses conversation history for short follow-ups and passes history into Gemini prompt', async () => {
            let capturedBody = '';
            const res = await generateWikiChatAnswer({
                question: 'quis dizer eduroam',
                history: [
                    { role: 'user', content: 'Como conectar no Android na rede sem fio?' },
                    { role: 'assistant', content: 'Pode confirmar qual rede deseja configurar?' },
                ],
                tickets: [],
                docs: campusDocs,
                authenticated: false,
                geminiApiKey: 'fake-key',
                fetcher: jest.fn().mockImplementation(async (_url, init) => {
                    capturedBody = String(init.body ?? '');
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            candidates: [
                                {
                                    content: {
                                        parts: [
                                            {
                                                text: 'No Android, selecione EAP PEAP conforme Autenticação Wi-Fi Eduroam e CAFe IFTM.',
                                            },
                                        ],
                                    },
                                },
                            ],
                        }),
                    };
                }),
            });

            expect(res.mode).toBe('AI');
            expect(res.sources[0]?.id).toBe('doc-wifi-autenticacao-eduroam-cafe-iftm');
            expect(capturedBody).toContain('HISTÓRICO RECENTE DA CONVERSA');
            expect(capturedBody).toContain('Como conectar no Android na rede sem fio?');
            expect(capturedBody).toContain('quis dizer eduroam');
        });
    });
});
