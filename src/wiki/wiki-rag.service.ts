import type { WikiDocItem } from '../portal/portal.service';
import type { DynamoTicketItem } from '../tickets/tickets-dynamodb.repository';
import { buildWikiCatalog, type WikiArticle } from './wiki.service';

export type KnowledgeScope = 'PUBLIC' | 'SERVERS' | 'TI';

export interface KnowledgeSource {
    kind: 'TICKET' | 'DOC';
    id: string;
    title: string;
    category: string;
    visibility: 'PUBLIC' | 'SERVERS' | 'INTERNAL';
    snippet: string;
    tags: string[];
    score: number;
    urlHint: string;
}

export interface ChatHistoryMessage {
    role: 'user' | 'assistant';
    content: string;
}

export interface ChatResponsePayload {
    answer: string;
    mode: 'AI' | 'FALLBACK';
    model?: string;
    authenticated: boolean;
    scope?: KnowledgeScope;
    sources: KnowledgeSource[];
}

export interface GeminiChatFetcher {
    (url: string, init: RequestInit): Promise<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
    }>;
}

const PT_STOPWORDS = new Set([
    'a', 'o', 'as', 'os', 'um', 'uma', 'uns', 'umas', 'de', 'da', 'do', 'das', 'dos',
    'em', 'na', 'no', 'nas', 'nos', 'por', 'para', 'com', 'sem', 'sob', 'sobre',
    'e', 'ou', 'mas', 'que', 'se', 'como', 'qual', 'quais', 'quando', 'onde',
    'ao', 'aos', 'a', 'is', 'the', 'to', 'of', 'in', 'for', 'nao', 'sim', 'esta',
    'este', 'isto', 'isso', 'aquilo', 'meu', 'minha', 'seu', 'sua', 'ter', 'ser',
    'estar', 'fazer', 'foi', 'sao', 'era', 'tem', 'como', 'preciso', 'ajuda',
]);

export function normalizePtText(input: string): string {
    return (input ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

const PRESERVE_S_TOKENS = new Set([
    'dns', 'bios', 'cmos', 'ups', 'nfs', 'smb', 'ssh', 'tls', 'https', 'windows', 'hirens', 'zabbix',
]);

function lightStemPt(token: string): string {
    if (token.length <= 2 || /\d/.test(token) || PRESERVE_S_TOKENS.has(token)) {
        return token;
    }
    if (token.length === 3 && token.endsWith('s') && !token.endsWith('ss')) {
        return token.slice(0, -1); // ips -> ip, pcs -> pc, hds -> hd, aps -> ap
    }
    if (token.length <= 4) {
        return token.endsWith('s') && !token.endsWith('ss') ? token.slice(0, -1) : token;
    }
    return token
        .replace(/(acoes|oes|aes)$/, 'ao')
        .replace(/(ais)$/, 'al')
        .replace(/(ch|sh|x|z|r|n)es$/, '$1') // switches -> switch, servidores -> servidor, projetores -> projetor
        .replace(/(mente|adora|ador|ando|endo|indo|adas|ados|idas|idos)$/, '')
        .replace(/(s)$/, '');
}

export function tokenizePt(input: string): string[] {
    const norm = normalizePtText(input);
    const raw = norm.match(/[a-z0-9._-]+/g) ?? [];
    const tokens: string[] = [];
    for (const t of raw) {
        const clean = t.replace(/^[._-]+|[._-]+$/g, '');
        if (clean.length < 2 || PT_STOPWORDS.has(clean)) continue;
        tokens.push(lightStemPt(clean));
    }
    return tokens;
}

interface SynonymGroup {
    terms: string[];
    phrases?: string[];
}

const DOMAIN_SYNONYM_GROUPS: SynonymGroup[] = [
    { terms: ['wifi', 'wi-fi', 'wireless', 'wlan'], phrases: ['rede sem fio'] },
    { terms: ['projetor', 'datashow', 'multimidia'], phrases: ['data show'] },
    { terms: ['bsod'], phrases: ['tela azul', 'blue screen'] },
    { terms: ['impressora', 'spooler', 'impressao', 'multifuncional'] },
    { terms: ['carteirinha', 'carteira', 'cracha'] },
    { terms: ['virtualif', 'gss'], phrases: ['virtual if'] },
    { terms: ['principal', 'core', 'cpd'] },
    { terms: ['senha', 'credencial', 'password'] },
];

const STEMMED_SYNONYM_GROUPS = DOMAIN_SYNONYM_GROUPS.map((g) => ({
    tokens: Array.from(new Set(g.terms.map((t) => lightStemPt(normalizePtText(t))))),
    phrases: (g.phrases ?? []).map((p) => normalizePtText(p)),
    phraseTokens: (g.phrases ?? []).map((p) => Array.from(new Set(tokenizePt(p)))),
}));

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein) distance.
 * Counts single-character insertion, deletion, substitution, or adjacent transposition as 1 edit.
 * Returns maxDist + 1 early when distance exceeds maxDist.
 */
export function damerauLevenshteinBounded(
    a: string,
    b: string,
    maxDist: number,
): number {
    if (a === b) return 0;
    const alen = a.length;
    const blen = b.length;
    if (Math.abs(alen - blen) > maxDist) return maxDist + 1;
    if (alen === 0) return blen <= maxDist ? blen : maxDist + 1;
    if (blen === 0) return alen <= maxDist ? alen : maxDist + 1;

    let prevPrev = new Array<number>(blen + 1).fill(0);
    let prev = Array.from({ length: blen + 1 }, (_, j) => j);
    let curr = new Array<number>(blen + 1).fill(0);

    for (let i = 1; i <= alen; i++) {
        curr[0] = i;
        let rowMin = curr[0];
        const aChar = a.charCodeAt(i - 1);
        for (let j = 1; j <= blen; j++) {
            const cost = aChar === b.charCodeAt(j - 1) ? 0 : 1;
            let val = Math.min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost,
            );
            if (
                i > 1 &&
                j > 1 &&
                aChar === b.charCodeAt(j - 2) &&
                a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
            ) {
                val = Math.min(val, prevPrev[j - 2] + 1);
            }
            curr[j] = val;
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist) return maxDist + 1;
        const tmp = prevPrev;
        prevPrev = prev;
        prev = curr;
        curr = tmp;
    }
    return prev[blen] <= maxDist ? prev[blen] : maxDist + 1;
}

export function sanitizeChatHistory(
    history: unknown,
    maxMessages = 4,
): ChatHistoryMessage[] {
    if (!Array.isArray(history)) return [];
    const cleaned: ChatHistoryMessage[] = [];
    for (const item of history) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const role = rec.role === 'assistant' ? 'assistant' : rec.role === 'user' ? 'user' : null;
        const content = typeof rec.content === 'string' ? rec.content.trim() : '';
        if (!role || !content) continue;
        cleaned.push({ role, content: content.slice(0, 500) });
    }
    return cleaned.slice(-maxMessages);
}

interface IndexedEntry {
    kind: 'TICKET' | 'DOC';
    id: string;
    title: string;
    category: string;
    visibility: 'PUBLIC' | 'SERVERS' | 'INTERNAL';
    tags: string[];
    snippet: string;
    fullText: string;
    normFullText: string;
    contextBody: string;
    titleTokens: Set<string>;
    tagTokens: Set<string>;
    tf: Map<string, number>;
    docLen: number;
    qualityBoost: number;
    urlHint: string;
}

interface CacheBucket {
    expiresAt: number;
    entries: IndexedEntry[];
    vocabDf: Map<string, number>;
}

const CACHE_TTL_MS = 60_000;
const cacheByScope = new Map<KnowledgeScope, CacheBucket>();

export function clearKnowledgeCache(): void {
    cacheByScope.clear();
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function checkChatRateLimit(
    key: string,
    maxRequests = 20,
    windowMs = 60_000,
): boolean {
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
        rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
        return true;
    }
    if (bucket.count >= maxRequests) {
        return false;
    }
    bucket.count += 1;
    return true;
}

function buildEntryFromTicket(art: WikiArticle): IndexedEntry {
    const title = `Chamado #${art.id} — ${art.category}`;
    const fullText = [
        title,
        art.service,
        art.area,
        art.problemSummary,
        art.solutionSummary,
        art.solutionSteps ?? '',
        art.tags.join(' '),
    ].join('\n');

    const tokens = tokenizePt(fullText);
    const tf = new Map<string, number>();
    for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }

    const snippet = [
        `Problema: ${art.problemSummary.slice(0, 220)}`,
        `Solução: ${art.solutionSummary.slice(0, 320)}`,
        art.solutionSteps ? `Passos: ${art.solutionSteps.slice(0, 260)}` : '',
    ]
        .filter(Boolean)
        .join(' | ');

    return {
        kind: 'TICKET',
        id: art.id,
        title,
        category: art.category,
        visibility: 'PUBLIC',
        tags: art.tags,
        snippet,
        fullText,
        normFullText: normalizePtText(fullText),
        contextBody: [
            `Problema: ${art.problemSummary.slice(0, 500)}`,
            `Solução: ${art.solutionSummary.slice(0, 700)}`,
            art.solutionSteps ? `Passos:\n${art.solutionSteps.slice(0, 900)}` : '',
        ]
            .filter(Boolean)
            .join('\n'),
        titleTokens: new Set(tokenizePt(`${title} ${art.service}`)),
        tagTokens: new Set(art.tags.flatMap((t) => tokenizePt(t))),
        tf,
        docLen: Math.max(tokens.length, 1),
        qualityBoost: art.hasManualSolution ? 1.25 : art.hasCommentsSolution ? 1.1 : 0.95,
        urlHint: `/wiki.html?tab=tickets&q=${encodeURIComponent(art.id)}`,
    };
}

function buildEntryFromDoc(doc: WikiDocItem, includeSecrets: boolean): IndexedEntry {
    const secretsText =
        includeSecrets && Array.isArray(doc.secrets)
            ? doc.secrets.map((s) => `${s.label}: ${s.value} ${s.note ?? ''}`).join('\n')
            : '';
    const fullText = [
        doc.title,
        doc.category,
        doc.summary ?? '',
        doc.content,
        secretsText,
        (doc.tags ?? []).join(' '),
    ].join('\n');

    const tokens = tokenizePt(fullText);
    const tf = new Map<string, number>();
    for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }

    const snippetBase = doc.summary?.trim() || doc.content.slice(0, 360);
    const snippet = secretsText
        ? `${snippetBase}\nCredenciais: ${secretsText.slice(0, 280)}`
        : snippetBase;

    const visibility: 'PUBLIC' | 'SERVERS' | 'INTERNAL' =
        doc.visibility === 'INTERNAL'
            ? 'INTERNAL'
            : doc.visibility === 'SERVERS'
              ? 'SERVERS'
              : 'PUBLIC';

    return {
        kind: 'DOC',
        id: doc.id,
        title: doc.title,
        category: doc.category,
        visibility,
        tags: doc.tags ?? [],
        snippet: snippet.slice(0, 600),
        fullText,
        normFullText: normalizePtText(fullText),
        contextBody: secretsText
            ? `${doc.content.slice(0, 2600)}\n\nCredenciais:\n${secretsText.slice(0, 800)}`
            : doc.content.slice(0, 3000),
        titleTokens: new Set(tokenizePt(`${doc.title} ${doc.category}`)),
        tagTokens: new Set((doc.tags ?? []).flatMap((t) => tokenizePt(t))),
        tf,
        docLen: Math.max(tokens.length, 1),
        qualityBoost: visibility === 'INTERNAL' ? 1.65 : 1.45,
        urlHint: `/wiki.html?tab=docs&q=${encodeURIComponent(doc.title)}`,
    };
}

function resolveScope(authenticated: boolean, scope?: KnowledgeScope): KnowledgeScope {
    if (scope) return scope;
    return authenticated ? 'TI' : 'PUBLIC';
}

function buildVocabDf(entries: IndexedEntry[]): Map<string, number> {
    const vocabDf = new Map<string, number>();
    for (const entry of entries) {
        for (const tok of entry.tf.keys()) {
            vocabDf.set(tok, (vocabDf.get(tok) ?? 0) + 1);
        }
    }
    return vocabDf;
}

function getIndexedCorpus(
    tickets: DynamoTicketItem[],
    docs: WikiDocItem[],
    scope: KnowledgeScope,
    useCache = true,
): { entries: IndexedEntry[]; vocabDf: Map<string, number> } {
    const now = Date.now();
    if (useCache) {
        const cached = cacheByScope.get(scope);
        if (cached && cached.expiresAt > now) {
            return { entries: cached.entries, vocabDf: cached.vocabDf };
        }
    }

    const catalog = buildWikiCatalog(tickets);
    const ticketEntries = catalog.articles.map(buildEntryFromTicket);

    // Security filter BEFORE indexing/scoring:
    // - PUBLIC: only PUBLIC docs (never SERVERS or INTERNAL)
    // - SERVERS: PUBLIC + SERVERS docs (NEVER INTERNAL or secrets)
    // - TI: all docs including INTERNAL
    const allowedDocs = docs.filter((d) => {
        if (d.visibility === 'INTERNAL') return scope === 'TI';
        if (d.visibility === 'SERVERS') return scope === 'TI' || scope === 'SERVERS';
        return true;
    });
    const docEntries = allowedDocs.map((d) => buildEntryFromDoc(d, scope === 'TI'));

    const entries = [...docEntries, ...ticketEntries];
    const vocabDf = buildVocabDf(entries);
    if (useCache) {
        cacheByScope.set(scope, { expiresAt: now + CACHE_TTL_MS, entries, vocabDf });
    }
    return { entries, vocabDf };
}

function extractFocusedContext(entry: IndexedEntry, qTokens: string[], maxLen = 2400): string {
    const body = entry.contextBody || entry.snippet;
    if (body.length <= maxLen || qTokens.length === 0) {
        return body.slice(0, maxLen);
    }
    const lines = body.split('\n');
    const selected: string[] = [];
    let len = 0;
    // Always preserve top header lines (title/intro/table header)
    for (let i = 0; i < Math.min(6, lines.length); i++) {
        selected.push(lines[i]);
        len += lines[i].length + 1;
    }
    // Add lines matching any query token
    for (let i = 6; i < lines.length; i++) {
        const norm = normalizePtText(lines[i]);
        if (qTokens.some((tok) => norm.includes(tok))) {
            if (len + lines[i].length + 1 > maxLen) break;
            selected.push(lines[i]);
            len += lines[i].length + 1;
        }
    }
    if (selected.length <= 6) {
        return body.slice(0, maxLen);
    }
    return selected.join('\n');
}

function addWeightedToken(
    map: Map<string, number>,
    tok: string,
    weight: number,
): void {
    if (!tok || weight <= 0) return;
    const prev = map.get(tok) ?? 0;
    if (weight > prev) {
        map.set(tok, weight);
    }
}

function expandQueryTokens(
    rawQuery: string,
    vocabDf: Map<string, number>,
    corpusSize: number,
    history?: ChatHistoryMessage[],
): {
    tokenWeights: Map<string, number>;
    expandedPhrases: string[];
    qNorm: string;
} {
    const qNorm = normalizePtText(rawQuery);
    const primaryTokens = Array.from(new Set(tokenizePt(rawQuery)));
    const tokenWeights = new Map<string, number>();
    const expandedPhrases = new Set<string>();

    for (const tok of primaryTokens) {
        addWeightedToken(tokenWeights, tok, 1.0);
    }

    // Short conversation history carryover (prior user messages with lower weight)
    const cleanHistory = sanitizeChatHistory(history, 4);
    const priorUserMsgs = cleanHistory.filter((m) => m.role === 'user').slice(-2);
    if (priorUserMsgs.length > 0) {
        const historyWeight = primaryTokens.length <= 4 ? 0.5 : 0.3;
        for (const msg of priorUserMsgs) {
            for (const tok of tokenizePt(msg.content)) {
                addWeightedToken(tokenWeights, tok, historyWeight);
            }
        }
    }

    // 1. Fuzzy / Levenshtein expansion for low/zero-DF tokens (typos like edurom, impresora, swith, progetor, keyclok)
    const fuzzyResolvedTokens: Array<{ tok: string; weight: number }> = [];
    for (const [tok, baseWeight] of Array.from(tokenWeights.entries())) {
        if (tok.length < 4 || /\d/.test(tok)) continue;
        const tokDf = vocabDf.get(tok) ?? 0;
        const shouldFuzzy = tokDf === 0 || (tokDf === 1 && corpusSize >= 10);
        if (!shouldFuzzy) continue;

        const maxDist = tok.length >= 7 ? 2 : 1;
        const candidates: Array<{ term: string; dist: number; df: number }> = [];
        for (const [cand, candDf] of vocabDf.entries()) {
            if (cand === tok || cand.length < 4 || /\d/.test(cand)) continue;
            if (tokDf > 0 && candDf <= tokDf) continue;
            if (Math.abs(cand.length - tok.length) > maxDist) continue;
            // For 4-char tokens, require same leading character to avoid noisy false positives
            if (tok.length === 4 && cand[0] !== tok[0]) continue;
            const dist = damerauLevenshteinBounded(tok, cand, maxDist);
            if (dist <= maxDist) {
                candidates.push({ term: cand, dist, df: candDf });
            }
        }
        candidates.sort((a, b) => a.dist - b.dist || b.df - a.df);
        for (const c of candidates.slice(0, 3)) {
            const fuzzyFactor = c.dist === 1 ? 0.75 : 0.55;
            const w = Number((baseWeight * fuzzyFactor).toFixed(4));
            addWeightedToken(tokenWeights, c.term, w);
            fuzzyResolvedTokens.push({ tok: c.term, weight: w });
        }
    }

    // 2. Domain synonym & equivalence expansion
    const allTextsToCheck = [qNorm, ...priorUserMsgs.map((m) => normalizePtText(m.content))];
    for (const group of STEMMED_SYNONYM_GROUPS) {
        let matchedWeight = 0;

        for (const tok of group.tokens) {
            const w = tokenWeights.get(tok);
            if (w && w > matchedWeight) matchedWeight = w;
        }
        for (const phrase of group.phrases) {
            if (allTextsToCheck[0]?.includes(phrase)) {
                matchedWeight = Math.max(matchedWeight, 1.0);
            } else if (allTextsToCheck.slice(1).some((t) => t.includes(phrase))) {
                matchedWeight = Math.max(matchedWeight, 0.45);
            }
        }

        if (matchedWeight > 0) {
            const synWeight = Number((matchedWeight * 0.75).toFixed(4));
            for (const synTok of group.tokens) {
                addWeightedToken(tokenWeights, synTok, synWeight);
            }
            for (let i = 0; i < group.phrases.length; i++) {
                expandedPhrases.add(group.phrases[i]);
                // For multi-word technical phrases like "tela azul" or "virtual if", add distinctive tokens gently
                const pTokens = group.phraseTokens[i];
                if (pTokens.length === 2) {
                    const subWeight = Number((matchedWeight * 0.45).toFixed(4));
                    for (const pt of pTokens) {
                        if (pt.length >= 3) {
                            addWeightedToken(tokenWeights, pt, subWeight);
                        }
                    }
                }
            }
        }
    }

    // Keep references to fuzzyResolvedTokens used for clarity (already merged in tokenWeights)
    void fuzzyResolvedTokens;

    return {
        tokenWeights,
        expandedPhrases: Array.from(expandedPhrases),
        qNorm,
    };
}

export function searchKnowledgeBM25(params: {
    query: string;
    tickets: DynamoTicketItem[];
    docs: WikiDocItem[];
    authenticated: boolean;
    scope?: KnowledgeScope;
    history?: ChatHistoryMessage[];
    limit?: number;
    useCache?: boolean;
}): KnowledgeSource[] {
    return searchKnowledgeInternal(params).map((r) => r.source);
}

function searchKnowledgeInternal(params: {
    query: string;
    tickets: DynamoTicketItem[];
    docs: WikiDocItem[];
    authenticated: boolean;
    scope?: KnowledgeScope;
    history?: ChatHistoryMessage[];
    limit?: number;
    useCache?: boolean;
}): Array<{ source: KnowledgeSource; context: string }> {
    const q = (params.query ?? '').trim();
    if (!q) return [];
    const limit = Math.min(Math.max(params.limit ?? 8, 1), 20);
    const scope = resolveScope(params.authenticated, params.scope);
    const { entries, vocabDf } = getIndexedCorpus(
        params.tickets,
        params.docs,
        scope,
        params.useCache ?? false,
    );
    if (entries.length === 0) return [];

    const { tokenWeights, expandedPhrases, qNorm } = expandQueryTokens(
        q,
        vocabDf,
        entries.length,
        params.history,
    );
    const qTokens = Array.from(tokenWeights.keys());
    if (qTokens.length === 0 && !qNorm) return [];

    const N = entries.length;
    const avgdl =
        entries.reduce((sum, e) => sum + e.docLen, 0) / Math.max(N, 1);

    const k1 = 1.5;
    const b = 0.75;
    const scored: Array<{ entry: IndexedEntry; score: number }> = [];

    for (const entry of entries) {
        let bm25 = 0;
        for (const [tok, weight] of tokenWeights.entries()) {
            const freq = entry.tf.get(tok) ?? 0;
            if (freq === 0) continue;
            const nq = vocabDf.get(tok) ?? 0;
            const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
            const num = freq * (k1 + 1);
            const den = freq + k1 * (1 - b + b * (entry.docLen / avgdl));
            bm25 += weight * idf * (num / den);
        }

        let boost = 0;
        for (const [tok, weight] of tokenWeights.entries()) {
            if (entry.titleTokens.has(tok)) boost += 1.2 * weight;
            if (entry.tagTokens.has(tok)) boost += 0.8 * weight;
        }
        if (qNorm.length >= 3 && entry.normFullText.includes(qNorm)) {
            boost += 2.0;
        }
        for (const phrase of expandedPhrases) {
            if (phrase.length >= 4 && entry.normFullText.includes(phrase)) {
                boost += 1.5;
            }
        }

        const total = (bm25 + boost) * entry.qualityBoost;
        if (total > 0) {
            scored.push({ entry, score: Number(total.toFixed(4)) });
        }
    }

    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, limit).map(({ entry, score }) => ({
        source: {
            kind: entry.kind,
            id: entry.id,
            title: entry.title,
            category: entry.category,
            visibility: entry.visibility,
            snippet: entry.snippet,
            tags: entry.tags,
            score,
            urlHint: entry.urlHint,
        },
        context: extractFocusedContext(entry, qTokens),
    }));
}

function formatFallbackMarkdown(query: string, sources: KnowledgeSource[]): string {
    if (sources.length === 0) {
        return `Não encontrei registros na base de conhecimento para **"${query}"**. Tente usar outros termos (ex.: \`eduroam\`, \`impressora\`, \`switch\`, \`ramal\`).`;
    }
    const lines = [
        `Encontrei **${sources.length}** referência(s) na base de conhecimento para **"${query}"** (modo busca direta BM25):`,
        '',
    ];
    for (const s of sources) {
        const badge = s.visibility === 'INTERNAL' ? '🔒 Restrito TI' : '🌐 Público';
        const ref = s.kind === 'TICKET' ? `Chamado #${s.id}` : s.title;
        lines.push(`- **${ref}** (${s.category} • ${badge})\n  ${s.snippet}`);
    }
    return lines.join('\n');
}

export async function generateWikiChatAnswer(params: {
    question: string;
    tickets: DynamoTicketItem[];
    docs: WikiDocItem[];
    authenticated: boolean;
    scope?: KnowledgeScope;
    history?: ChatHistoryMessage[];
    geminiApiKey?: string;
    geminiModel?: string;
    fetcher?: GeminiChatFetcher;
    useCache?: boolean;
}): Promise<ChatResponsePayload> {
    const scope = resolveScope(params.authenticated, params.scope);
    const cleanHistory = sanitizeChatHistory(params.history, 4);
    const hits = searchKnowledgeInternal({
        query: params.question,
        tickets: params.tickets,
        docs: params.docs,
        authenticated: params.authenticated,
        scope,
        history: cleanHistory,
        limit: 7,
        useCache: params.useCache,
    });
    const sources = hits.map((h) => h.source);

    const apiKey = (params.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    const model =
        (params.geminiModel ?? process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite').trim() ||
        'gemini-3.5-flash-lite';

    if (!apiKey || sources.length === 0) {
        return {
            answer: formatFallbackMarkdown(params.question, sources),
            mode: 'FALLBACK',
            authenticated: params.authenticated,
            scope,
            sources,
        };
    }

    const contextText = hits
        .map(({ source: s, context }, idx) => {
            const label = s.kind === 'TICKET' ? `Chamado #${s.id}` : `Doc "${s.title}" (${s.id})`;
            return `[${idx + 1}] ${label} [${s.category} | ${s.visibility}]\n${context}`;
        })
        .join('\n\n');

    const historySection =
        cleanHistory.length > 0
            ? [
                  'HISTÓRICO RECENTE DA CONVERSA:',
                  ...cleanHistory.map(
                      (m) => `${m.role === 'user' ? 'Usuário' : 'Assistente'}: ${m.content}`,
                  ),
                  '',
              ]
            : [];

    const prompt = [
        'Você é o DRIM (acrônimo para Diego, Raiane, Igor e Mayke), Assistente Técnico da Wiki do CTIC Paracatu (IFTM).',
        'Responda em português do Brasil, de forma objetiva e prática, usando EXCLUSIVAMENTE os trechos da base de conhecimento abaixo.',
        'Regras obrigatórias:',
        '1. Sempre cite as fontes usadas pelo número do chamado (#ID) ou título do documento.',
        '2. Se os trechos não tiverem a resposta, diga claramente que não encontrou na base.',
        '3. Nunca invente comandos, IPs ou senhas que não estejam nos trechos.',
        '4. Se o usuário corrigiu um termo ou deu continuidade a uma pergunta anterior no histórico, responda mantendo a intenção original.',
        '',
        ...historySection,
        `PERGUNTA: ${params.question}`,
        '',
        'BASE DE CONHECIMENTO:',
        contextText,
    ].join('\n');

    const fetcher: GeminiChatFetcher =
        params.fetcher ??
        ((url, init) => fetch(url, init) as Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);

    try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetcher(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.2,
                    maxOutputTokens: 900,
                },
            }),
            signal: controller.signal,
        });

        if (!res.ok) {
            throw new Error(`Gemini HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
            candidates?: Array<{
                content?: { parts?: Array<{ text?: string }> };
            }>;
        };
        const answerText =
            data.candidates?.[0]?.content?.parts
                ?.map((p) => p.text ?? '')
                .join('')
                .trim() ?? '';

        if (!answerText) {
            throw new Error('Empty Gemini response');
        }

        return {
            answer: answerText,
            mode: 'AI',
            model,
            authenticated: params.authenticated,
            scope,
            sources,
        };
    } catch {
        return {
            answer: formatFallbackMarkdown(params.question, sources),
            mode: 'FALLBACK',
            authenticated: params.authenticated,
            scope,
            sources,
        };
    } finally {
        clearTimeout(timer);
    }
}
