import {
    anonymizeWikiText,
    buildWikiCatalog,
    isResolvedForWiki,
    renderWikiMarkdown,
    sanitizeSolutionInput,
} from './wiki.service';
import {
    buildVirtualIfQueryUrl,
    extractClosingNotesFromComments,
    htmlToPlainText,
    matchesCampusTicket,
    selectStatusIdsForMode,
    selectTeamIdsForCampus,
} from '../scraper/scraper.service';
import {
    appendStatusHistory,
    type DynamoTicketItem,
} from '../tickets/tickets-dynamodb.repository';

function makeTicket(overrides: Partial<DynamoTicketItem> = {}): DynamoTicketItem {
    return {
        id: '120001',
        openedAt: '01/12/2026 08:30',
        area: 'TI',
        service: 'Impressoras',
        team: 'CTIC Paracatu',
        description:
            'Maria Oliveira (maria.oliveira@iftm.edu.br, CPF 123.456.789-00, tel (38) 99988-7766, SIAPE 1845231) relatou impressora travada na sala 10.',
        requester: 'Maria Oliveira',
        unit: 'Campus Paracatu',
        status: 'FINALIZADA',
        assignee: 'Mayke Santos',
        attendedAt: '01/12/2026 10:00',
        priority: '2',
        waitTime: '1h',
        createdAt: '2026-12-01T11:30:00.000Z',
        updatedAt: '2026-12-01T13:00:00.000Z',
        statusHistory: [
            { toStatus: 'NOVA', at: '2026-12-01T11:30:00.000Z', source: 'SCRAPE' },
            {
                fromStatus: 'NOVA',
                toStatus: 'EM ATENDIMENTO',
                assignee: 'Mayke Santos',
                at: '2026-12-01T12:00:00.000Z',
                source: 'SCRAPE',
            },
            {
                fromStatus: 'EM ATENDIMENTO',
                toStatus: 'FINALIZADA',
                assignee: 'Mayke Santos',
                at: '2026-12-01T13:00:00.000Z',
                source: 'SCRAPE',
            },
        ],
        ...overrides,
    };
}

describe('WikiService — anonymization, catalog & Markdown export', () => {
    it('anonymizes requester name, email, CPF, phone and SIAPE', () => {
        const result = anonymizeWikiText(
            'Maria Oliveira (maria.oliveira@iftm.edu.br, CPF 123.456.789-00, tel (38) 99988-7766, SIAPE 1845231) relatou impressora travada.',
            'Maria Oliveira',
        );

        expect(result).not.toContain('Maria');
        expect(result).not.toContain('Oliveira');
        expect(result).not.toContain('maria.oliveira@iftm.edu.br');
        expect(result).not.toContain('123.456.789-00');
        expect(result).not.toContain('99988-7766');
        expect(result).not.toContain('1845231');
        expect(result).toContain('[Solicitante]');
        expect(result).toContain('[e-mail]');
        expect(result).toContain('[CPF]');
        expect(result).toContain('[telefone]');
        expect(result).toContain('impressora travada');
    });

    it('recognizes resolved statuses and excludes canceled/open ones', () => {
        expect(isResolvedForWiki('ATENDIDA')).toBe(true);
        expect(isResolvedForWiki('FINALIZADA')).toBe(true);
        expect(isResolvedForWiki('RESOLVIDA')).toBe(true);
        expect(isResolvedForWiki('CANCELADA')).toBe(false);
        expect(isResolvedForWiki('NOVA')).toBe(false);
    });

    it('builds grouped anonymized Wiki catalog and exports clean Markdown', () => {
        const tickets: DynamoTicketItem[] = [
            makeTicket({
                id: '200',
                service: 'Impressoras',
                solution: {
                    summary: 'Reiniciado spooler de impressão e reinstalado driver PCL6.',
                    steps: '1. Parar serviço Spooler\n2. Limpar fila\n3. Reiniciar serviço',
                    tags: ['impressora', 'spooler'],
                    category: 'Impressoras',
                    updatedBy: 'Mayke',
                    updatedAt: '2026-12-08T15:00:00.000Z',
                    publishToWiki: true,
                },
            }),
            makeTicket({
                id: '201',
                service: 'Rede Wi-Fi',
                status: 'ATENDIDA',
                description: 'Sem acesso ao eduroam no bloco B.',
                requester: 'João Silva',
            }),
            makeTicket({
                id: '202',
                service: 'Rede Wi-Fi',
                status: 'NOVA', // open without solution -> excluded
            }),
            makeTicket({
                id: '203',
                service: 'Impressoras',
                status: 'CANCELADA', // canceled -> excluded
            }),
        ];

        const catalog = buildWikiCatalog(tickets);
        expect(catalog.totalTicketsAnalyzed).toBe(4);
        expect(catalog.totalArticles).toBe(2);
        expect(catalog.totalDocumented).toBe(1);
        expect(catalog.categories.map((c) => c.name)).toEqual(
            expect.arrayContaining(['Impressoras', 'Rede Wi-Fi']),
        );
        // Documented article comes first and has no requester field
        expect(catalog.articles[0].id).toBe('200');
        expect((catalog.articles[0] as unknown as Record<string, unknown>).requester).toBeUndefined();

        const onlyDoc = buildWikiCatalog(tickets, { onlyDocumented: true });
        expect(onlyDoc.totalArticles).toBe(1);
        expect(onlyDoc.articles[0].id).toBe('200');

        const byTag = buildWikiCatalog(tickets, { tag: 'spooler' });
        expect(byTag.totalArticles).toBe(1);

        const md = renderWikiMarkdown(catalog);
        expect(md).toContain('# Wiki da TI — CTIC Paracatu (IFTM)');
        expect(md).toContain('## Impressoras');
        expect(md).toContain('Chamado #200');
        expect(md).toContain('Reiniciado spooler');
        expect(md).toContain('NOVA → EM ATENDIMENTO → FINALIZADA');
        expect(md).not.toContain('Maria Oliveira');
    });

    it('sanitizes solution input cleanly', () => {
        expect(sanitizeSolutionInput({})).toBeNull();
        const sol = sanitizeSolutionInput({
            summary: '  Troca de cabo HDMI  ',
            tags: 'Projetor, Sala de Aula, projetor',
            updatedBy: 'Mayke',
        });
        expect(sol?.summary).toBe('Troca de cabo HDMI');
        expect(sol?.tags).toEqual(['projetor', 'sala-de-aula']);
        expect(sol?.publishToWiki).toBe(true);
    });
});

describe('Historical scraper filters & statusHistory persistence', () => {
    it('selects all discovered VirtualIF statuses in historical mode and only open statuses in active mode', () => {
        const discovered = [
            { value: '1', label: 'NOVA', checked: true },
            { value: '2', label: 'PENDENTE', checked: true },
            { value: '4', label: 'AGUARDANDO RESPOSTA', checked: true },
            { value: '3', label: 'EM ATENDIMENTO', checked: true },
            { value: '5', label: 'PAUSADO', checked: true },
            { value: '6', label: 'ATENDIDA', checked: false },
            { value: '7', label: 'FINALIZADA', checked: false },
            { value: '8', label: 'CANCELADA', checked: false },
        ];

        const activeIds = selectStatusIdsForMode(discovered, { includeClosed: false });
        expect(activeIds).toEqual(['1', '2', '4', '3', '5']);

        // Even when VirtualIF checkbox labels are empty in DOM, active mode must ONLY use checked checkboxes
        const unlabeledDiscovered = discovered.map((d) => ({ ...d, label: '' }));
        expect(selectStatusIdsForMode(unlabeledDiscovered, { includeClosed: false })).toEqual([
            '1',
            '2',
            '4',
            '3',
            '5',
        ]);

        const allIds = selectStatusIdsForMode(discovered, { includeClosed: true });
        expect(allIds).toEqual(['1', '2', '4', '3', '5', '6', '7', '8']);

        const queryUrl = buildVirtualIfQueryUrl(
            'https://virtualif.iftm.edu.br/VRTL/?menu=2278',
            allIds,
            { dateFrom: '01/01/2025', dateTo: '31/12/2026', includePareceres: true },
        );
        const parsed = new URL(queryUrl);
        expect(parsed.searchParams.getAll('formGssSolicitacaoGerenciamentoStatus[]')).toEqual(
            allIds,
        );
        expect(parsed.searchParams.get('gssQtdRegistros')).toBe('100');
        expect(parsed.searchParams.get('gssSolicitacaoDtGeracao')).toBe('01/01/2025');
        expect(parsed.searchParams.get('gssSolicitacaoDtGeracaoAte')).toBe('31/12/2026');
        expect(parsed.searchParams.get('gssPareceresVinculados')).toBe('1');
        expect(parsed.searchParams.get('gssEncaminhado')).toBe('0');
    });

    it('appends statusHistory transitions without duplicating identical consecutive states', () => {
        const h1 = appendStatusHistory(
            undefined,
            undefined,
            'NOVA',
            '',
            '2026-12-08T10:00:00.000Z',
            'SCRAPE',
        );
        expect(h1).toHaveLength(1);

        const unchanged = appendStatusHistory(
            h1,
            'NOVA',
            'NOVA',
            '',
            '2026-12-08T10:15:00.000Z',
            'SCRAPE',
        );
        expect(unchanged).toBeUndefined();

        const h2 = appendStatusHistory(
            h1,
            'NOVA',
            'EM ATENDIMENTO',
            'Mayke',
            '2026-12-08T10:30:00.000Z',
            'SCRAPE',
        );
        expect(h2).toHaveLength(2);
        expect(h2?.[1]).toMatchObject({
            fromStatus: 'NOVA',
            toStatus: 'EM ATENDIMENTO',
            assignee: 'Mayke',
        });
    });

    it('converts VirtualIF HTML comments to plain text, excludes internal team notes, and anonymizes them in Wiki', () => {
        const plain = htmlToPlainText(
            '<p>Ol&aacute; Josimar,</p>\r\n<p>Configuramos o firewall na rede eduroam.</p>',
        );
        expect(plain).toBe('Olá Josimar,\n\nConfiguramos o firewall na rede eduroam.');

        const comments = [
            {
                id: '1',
                author: 'JOSIMAR VIANA SILVA',
                text: 'Continua sem acesso.',
                createdAt: '07/12/2026 10:00',
                isTeamOnly: false,
            },
            {
                id: '2',
                author: 'DIEGO DE MELO SILVA',
                text: 'Nota interna: senha root do switch XYZ.',
                createdAt: '07/12/2026 11:00',
                isTeamOnly: true,
            },
            {
                id: '3',
                author: 'DIEGO DE MELO SILVA',
                text: 'Olá Josimar, liberamos a porta no firewall e testamos a rede eduroam.',
                createdAt: '07/12/2026 12:42',
                isTeamOnly: false,
            },
        ];

        const closingNotes = extractClosingNotesFromComments(
            comments,
            'JOSIMAR VIANA SILVA',
        );
        expect(closingNotes).toContain('liberamos a porta no firewall');
        expect(closingNotes).not.toContain('Nota interna');

        const catalog = buildWikiCatalog([
            makeTicket({
                id: '159870',
                requester: 'JOSIMAR VIANA SILVA',
                comments,
                closingNotes,
            }),
        ]);

        expect(catalog.totalDocumented).toBe(1);
        expect(catalog.articles[0].solutionSource).toBe('COMMENTS');
        expect(catalog.articles[0].hasCommentsSolution).toBe(true);
        expect(catalog.articles[0].solutionSummary).toContain('liberamos a porta no firewall');
        expect(catalog.articles[0].solutionSummary).not.toContain('Josimar');
        expect(catalog.articles[0].solutionSummary).not.toContain('Nota interna');
    });

    it('filters strictly to Campus Paracatu teams and rejects Reitoria tickets', () => {
        const teams = [
            { value: '-1', label: 'Todas as equipes', selected: true },
            { value: '7', label: 'CTIC - CAMPUS PARACATU', selected: false },
            { value: '323', label: 'SUPORTE ESTUDANTES - CAMPUS PARACATU', selected: false },
            { value: '99', label: 'DTIC - REITORIA', selected: false },
        ];
        expect(selectTeamIdsForCampus(teams)).toEqual(['7', '323']);

        expect(
            matchesCampusTicket({
                unit: 'CAMPUS PARACATU',
                team: 'CTIC - CAMPUS PARACATU',
            }),
        ).toBe(true);
        expect(
            matchesCampusTicket({
                unit: 'CAMPUS PARACATU',
                team: 'Suporte Infraestrutura Reitoria (Alunos)',
            }),
        ).toBe(false);
        expect(
            matchesCampusTicket({
                unit: 'CAMPUS PARACATU',
                team: 'Suporte a Infraestrutura',
            }),
        ).toBe(false);
        expect(
            matchesCampusTicket({
                unit: 'REITORIA',
                team: 'CTIC - CAMPUS PARACATU',
            }),
        ).toBe(false);
        expect(
            matchesCampusTicket({
                unit: 'REITORIA',
                team: 'DTIC - REITORIA',
            }),
        ).toBe(false);
    });
});
