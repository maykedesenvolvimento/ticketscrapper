import {
    type DynamoTicketItem,
    type StatusHistoryEntry,
    type TicketSolution,
} from '../tickets/tickets-dynamodb.repository';

export interface WikiArticle {
    id: string;
    category: string;
    area: string;
    service: string;
    team: string;
    unit: string;
    status: string;
    openedAt: string;
    resolvedAt: string;
    problemSummary: string;
    solutionSummary: string;
    solutionSteps?: string;
    solutionSource: 'MANUAL' | 'COMMENTS' | 'NONE';
    tags: string[];
    hasManualSolution: boolean;
    hasCommentsSolution: boolean;
    updatedBy?: string;
    statusHistory: StatusHistoryEntry[];
}

export interface WikiCategorySummary {
    name: string;
    totalArticles: number;
    documentedArticles: number;
    topTags: string[];
}

export interface WikiCatalog {
    generatedAt: string;
    totalTicketsAnalyzed: number;
    totalArticles: number;
    totalDocumented: number;
    categories: WikiCategorySummary[];
    tags: Array<{ tag: string; count: number }>;
    articles: WikiArticle[];
}

export interface WikiQueryFilter {
    q?: string;
    category?: string;
    tag?: string;
    onlyDocumented?: boolean;
}

const RESOLVED_STATUS_TOKENS = [
    'ATENDID',
    'FINALIZ',
    'RESOLV',
    'CONCLU',
    'FECHAD',
];

const NAME_STOPWORDS = new Set([
    'prof',
    'professor',
    'professora',
    'servidor',
    'servidora',
    'aluno',
    'aluna',
    'coordenacao',
    'coord',
    'setor',
    'campus',
    'paracatu',
    'iftm',
    'para',
    'pelo',
    'pela',
    'como',
    'com',
    'dos',
    'das',
    'de',
    'da',
    'do',
]);

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTag(raw: string): string {
    return raw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 32);
}

export function isResolvedForWiki(status?: string): boolean {
    const upper = (status ?? '').trim().toUpperCase();
    if (!upper) return false;
    if (upper.includes('CANCEL') || upper.includes('IMPOSSIBILIDADE')) {
        return false;
    }
    return RESOLVED_STATUS_TOKENS.some((token) => upper.includes(token));
}

/**
 * Removes requester personal data (name, CPF, email, phone, SIAPE/matrícula)
 * from ticket text before publishing into the public/internal CTIC Wiki.
 */
export function anonymizeWikiText(text?: string, requester?: string): string {
    let clean = (text ?? '').trim();
    if (!clean) return '';

    // 1. Emails
    clean = clean.replace(
        /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
        '[e-mail]',
    );

    // 2. CPFs (formatted or 11 raw digits)
    clean = clean.replace(
        /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/g,
        '[CPF]',
    );

    // 3. SIAPE / Matrícula / RA
    clean = clean.replace(
        /\b(siape|matr[ií]cula|registro\s+acad[eê]mico|ra)\s*[:#-]?\s*\d{4,12}\b/gi,
        '$1 [omitido]',
    );

    // 4. Brazilian phone numbers
    clean = clean.replace(
        /(?:\+55\s*)?(?:\(?\d{2}\)?\s*)?(?:9\s*)?\d{4}-\d{4}\b/g,
        '[telefone]',
    );

    // 5. Requester full name & significant tokens
    const reqClean = (requester ?? '').trim();
    if (reqClean.length >= 4) {
        clean = clean.replace(
            new RegExp(escapeRegex(reqClean), 'gi'),
            '[Solicitante]',
        );
        const tokens = reqClean
            .split(/\s+/)
            .map((t) => t.replace(/[^A-Za-zÀ-ÿ]/g, ''))
            .filter(
                (t) =>
                    t.length >= 4 &&
                    !NAME_STOPWORDS.has(
                        t
                            .normalize('NFD')
                            .replace(/[\u0300-\u036f]/g, '')
                            .toLowerCase(),
                    ),
            );
        for (const token of tokens) {
            clean = clean.replace(
                new RegExp(`\\b${escapeRegex(token)}\\b`, 'gi'),
                '[Solicitante]',
            );
        }
    }

    // Collapse repeated [Solicitante] tokens
    clean = clean.replace(/(?:\[Solicitante\]\s*){2,}/g, '[Solicitante] ');
    return clean.replace(/[ \t]{2,}/g, ' ').trim();
}

export function sanitizeSolutionInput(
    payload: Record<string, unknown>,
): TicketSolution | null {
    const summary =
        typeof payload.summary === 'string' ? payload.summary.trim() : '';
    if (!summary) return null;

    const steps =
        typeof payload.steps === 'string' && payload.steps.trim()
            ? payload.steps.trim().slice(0, 4000)
            : undefined;
    const rawTags = Array.isArray(payload.tags)
        ? payload.tags.map((t) => String(t))
        : typeof payload.tags === 'string'
          ? payload.tags.split(',')
          : [];
    const tags = Array.from(
        new Set(rawTags.map((t) => normalizeTag(t)).filter(Boolean)),
    ).slice(0, 12);

    const category =
        typeof payload.category === 'string' && payload.category.trim()
            ? payload.category.trim().slice(0, 80)
            : undefined;
    const updatedBy =
        typeof payload.updatedBy === 'string' && payload.updatedBy.trim()
            ? payload.updatedBy.trim().slice(0, 60)
            : undefined;
    const publishToWiki = payload.publishToWiki !== false;

    return {
        summary: summary.slice(0, 1500),
        ...(steps ? { steps } : {}),
        tags,
        ...(category ? { category } : {}),
        ...(updatedBy ? { updatedBy } : {}),
        updatedAt: new Date().toISOString(),
        publishToWiki,
    };
}

export function buildWikiCatalog(
    tickets: DynamoTicketItem[],
    filter: WikiQueryFilter = {},
): WikiCatalog {
    const allEligible: WikiArticle[] = [];

    for (const ticket of tickets) {
        const hasManual = Boolean(ticket.solution?.summary?.trim());
        if (ticket.solution && ticket.solution.publishToWiki === false) {
            continue;
        }
        if (!hasManual && !isResolvedForWiki(ticket.status)) {
            continue;
        }

        const category = (
            ticket.solution?.category ||
            ticket.service ||
            ticket.area ||
            'Geral'
        ).trim();

        const autoTags = [ticket.service, ticket.area]
            .map((t) => normalizeTag(t ?? ''))
            .filter(Boolean);
        const manualTags = (ticket.solution?.tags ?? [])
            .map((t) => normalizeTag(t))
            .filter(Boolean);
        const tags = Array.from(new Set([...manualTags, ...autoTags])).slice(0, 12);

        const problemSummary = anonymizeWikiText(
            ticket.description || 'Solicitação sem descrição registrada.',
            ticket.requester,
        );

        let extractedCommentSolution = ticket.closingNotes?.trim() || '';
        if (!extractedCommentSolution && Array.isArray(ticket.comments)) {
            const reqNorm = (ticket.requester ?? '').trim().toUpperCase();
            const publicComments = ticket.comments.filter(
                (c) => !c.isTeamOnly && c.text?.trim(),
            );
            const staffComments = reqNorm
                ? publicComments.filter(
                      (c) => (c.author ?? '').trim().toUpperCase() !== reqNorm,
                  )
                : publicComments;
            const chosen = staffComments.length > 0 ? staffComments : publicComments;
            if (chosen.length > 0) {
                extractedCommentSolution = chosen
                    .slice(-2)
                    .map((c) => c.text.trim())
                    .join('\n\n');
            }
        }

        const hasCommentsSolution = !hasManual && Boolean(extractedCommentSolution);
        const solutionSource: WikiArticle['solutionSource'] = hasManual
            ? 'MANUAL'
            : hasCommentsSolution
              ? 'COMMENTS'
              : 'NONE';

        const solutionSummary = anonymizeWikiText(
            ticket.solution?.summary ||
                extractedCommentSolution ||
                'Chamado encerrado no VirtualIF (solução ainda não documentada manualmente).',
            ticket.requester,
        );
        const solutionSteps = ticket.solution?.steps
            ? anonymizeWikiText(ticket.solution.steps, ticket.requester)
            : undefined;

        allEligible.push({
            id: ticket.id,
            category,
            area: ticket.area || 'TI',
            service: ticket.service || category,
            team: ticket.team || 'CTIC Paracatu',
            unit: ticket.unit || 'Campus Paracatu',
            status: ticket.status || 'RESOLVIDA',
            openedAt: ticket.openedAt || '',
            resolvedAt:
                ticket.solution?.updatedAt ||
                ticket.attendedAt ||
                ticket.updatedAt ||
                '',
            problemSummary,
            solutionSummary,
            ...(solutionSteps ? { solutionSteps } : {}),
            solutionSource,
            tags,
            hasManualSolution: hasManual,
            hasCommentsSolution,
            updatedBy: ticket.solution?.updatedBy,
            statusHistory: Array.isArray(ticket.statusHistory)
                ? ticket.statusHistory
                : [],
        });
    }

    // Sort: manually documented first, then comment-extracted solutions, then newest resolvedAt
    const sourceRank = (s: WikiArticle['solutionSource']) =>
        s === 'MANUAL' ? 0 : s === 'COMMENTS' ? 1 : 2;
    allEligible.sort((a, b) => {
        const rankDiff = sourceRank(a.solutionSource) - sourceRank(b.solutionSource);
        if (rankDiff !== 0) return rankDiff;
        return (b.resolvedAt || '').localeCompare(a.resolvedAt || '');
    });

    // Apply query filters
    const q = (filter.q ?? '').trim().toLowerCase();
    const catFilter = (filter.category ?? '').trim().toLowerCase();
    const tagFilter = normalizeTag(filter.tag ?? '');

    const filtered = allEligible.filter((article) => {
        if (filter.onlyDocumented && article.solutionSource === 'NONE') return false;
        if (catFilter && article.category.toLowerCase() !== catFilter) return false;
        if (tagFilter && !article.tags.includes(tagFilter)) return false;
        if (q) {
            const haystack = [
                article.id,
                article.category,
                article.service,
                article.area,
                article.problemSummary,
                article.solutionSummary,
                article.solutionSteps ?? '',
                article.tags.join(' '),
            ]
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(q)) return false;
        }
        return true;
    });

    // Build category summaries and tag histogram from filtered articles
    const catMap = new Map<
        string,
        { total: number; documented: number; tagCounts: Map<string, number> }
    >();
    const globalTags = new Map<string, number>();

    for (const art of filtered) {
        const entry = catMap.get(art.category) ?? {
            total: 0,
            documented: 0,
            tagCounts: new Map<string, number>(),
        };
        entry.total += 1;
        if (art.solutionSource !== 'NONE') entry.documented += 1;
        for (const tag of art.tags) {
            entry.tagCounts.set(tag, (entry.tagCounts.get(tag) ?? 0) + 1);
            globalTags.set(tag, (globalTags.get(tag) ?? 0) + 1);
        }
        catMap.set(art.category, entry);
    }

    const categories: WikiCategorySummary[] = Array.from(catMap.entries())
        .map(([name, info]) => ({
            name,
            totalArticles: info.total,
            documentedArticles: info.documented,
            topTags: Array.from(info.tagCounts.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([t]) => t),
        }))
        .sort((a, b) => b.totalArticles - a.totalArticles);

    const tags = Array.from(globalTags.entries())
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 30);

    return {
        generatedAt: new Date().toISOString(),
        totalTicketsAnalyzed: tickets.length,
        totalArticles: filtered.length,
        totalDocumented: filtered.filter((a) => a.solutionSource !== 'NONE').length,
        categories,
        tags,
        articles: filtered,
    };
}

export function renderWikiMarkdown(catalog: WikiCatalog): string {
    const lines: string[] = [
        '# Wiki da TI — CTIC Paracatu (IFTM)',
        '',
        `> Gerado automaticamente em ${catalog.generatedAt} • ${catalog.totalArticles} artigo(s) (${catalog.totalDocumented} com solução documentada). Dados pessoais de solicitantes anonimizados.`,
        '',
    ];

    if (catalog.categories.length === 0) {
        lines.push('_Nenhum chamado resolvido ou solução documentada até o momento._');
        return lines.join('\n');
    }

    lines.push('## Categorias / Serviços Recorrentes', '');
    for (const cat of catalog.categories) {
        lines.push(
            `- **${cat.name}** — ${cat.totalArticles} caso(s) (${cat.documentedArticles} documentado(s))`,
        );
    }
    lines.push('');

    const byCategory = new Map<string, WikiArticle[]>();
    for (const art of catalog.articles) {
        const list = byCategory.get(art.category) ?? [];
        list.push(art);
        byCategory.set(art.category, list);
    }

    for (const cat of catalog.categories) {
        lines.push(`## ${cat.name}`, '');
        const items = byCategory.get(cat.name) ?? [];
        for (const art of items) {
            const tagsLine = art.tags.length
                ? art.tags.map((t) => `\`#${t}\``).join(' ')
                : '`#geral`';
            lines.push(`### Chamado #${art.id} (${art.status})`);
            lines.push(`- **Tags:** ${tagsLine}`);
            lines.push(`- **Problema (anonimizado):** ${art.problemSummary}`);
            lines.push(`- **Solução aplicada:** ${art.solutionSummary}`);
            if (art.solutionSteps) {
                lines.push(`- **Passo a passo:**\n\n${art.solutionSteps}`);
            }
            if (art.statusHistory.length > 0) {
                const trail = art.statusHistory
                    .map((h) => h.toStatus)
                    .join(' → ');
                lines.push(`- **Histórico:** ${trail}`);
            }
            lines.push('');
        }
    }

    return lines.join('\n');
}
