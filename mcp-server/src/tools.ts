import * as fs from 'fs';
import { CticApiClient } from './api-client';
import { convertDokuWikiDocument } from '../../src/wiki/importers/dokuwiki.converter';
import { convertSpreadsheetBuffer } from '../../src/wiki/importers/spreadsheet.converter';

export interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
}

export const MCP_TOOLS: McpToolDefinition[] = [
    {
        name: 'ctic_list_docs',
        description:
            'Lista documentos e manuais da Wiki CTIC PTU (públicos e restritos se autenticado).',
        inputSchema: {
            type: 'object',
            properties: {
                visibility: {
                    type: 'string',
                    enum: ['ALL', 'PUBLIC', 'INTERNAL', 'RESTRICTED'],
                    description: 'Filtrar por visibilidade (opcional).',
                },
                category: {
                    type: 'string',
                    description: 'Filtrar por categoria (opcional).',
                },
                q: {
                    type: 'string',
                    description: 'Texto de busca no título/conteúdo/tags (opcional).',
                },
            },
        },
    },
    {
        name: 'ctic_get_doc',
        description: 'Lê o conteúdo completo de um documento da Wiki pelo ID ou slug.',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'ID do documento (ex: doc-eduroam) ou slug.',
                },
            },
            required: ['id'],
        },
    },
    {
        name: 'ctic_upsert_doc',
        description:
            'Cria ou atualiza (idempotente via slug) um artigo/manual em Markdown na Wiki CTIC PTU.',
        inputSchema: {
            type: 'object',
            properties: {
                slug: {
                    type: 'string',
                    description: 'Identificador único para upsert idempotente (ex: manual-eduroam).',
                },
                title: { type: 'string', description: 'Título do documento.' },
                category: {
                    type: 'string',
                    description: 'Categoria (ex: Rede, Impressoras, Infraestrutura).',
                },
                summary: { type: 'string', description: 'Resumo curto (opcional).' },
                content: { type: 'string', description: 'Conteúdo em Markdown.' },
                tags: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Lista de tags.',
                },
                visibility: {
                    type: 'string',
                    enum: ['PUBLIC', 'RESTRICTED', 'INTERNAL'],
                    description: 'PUBLIC (visível a todos) ou RESTRICTED/INTERNAL (apenas equipe TI).',
                },
                secrets: {
                    type: 'array',
                    description: 'Credenciais/senhas opcionais para docs RESTRICTED/INTERNAL.',
                    items: {
                        type: 'object',
                        properties: {
                            label: { type: 'string' },
                            value: { type: 'string' },
                            note: { type: 'string' },
                        },
                        required: ['label', 'value'],
                    },
                },
            },
            required: ['title', 'content'],
        },
    },
    {
        name: 'ctic_delete_doc',
        description: 'Remove um documento obsoleto da Wiki pelo ID.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'ID do documento (ex: doc-antigo).' },
            },
            required: ['id'],
        },
    },
    {
        name: 'ctic_search_knowledge',
        description:
            'Busca rápida na base de conhecimento (chamados anonimizados + documentos da Wiki).',
        inputSchema: {
            type: 'object',
            properties: {
                q: { type: 'string', description: 'Termo ou pergunta de busca.' },
                limit: {
                    type: 'number',
                    description: 'Quantidade máxima de resultados (padrão 8).',
                },
            },
            required: ['q'],
        },
    },
    {
        name: 'ctic_upsert_table',
        description:
            'Transforma linhas e colunas (inventário, IPs, ramais, switches) em documento Markdown estruturado na Wiki.',
        inputSchema: {
            type: 'object',
            properties: {
                slug: { type: 'string', description: 'Slug idempotente da tabela.' },
                title: { type: 'string', description: 'Título do documento.' },
                category: { type: 'string', description: 'Categoria na Wiki.' },
                columns: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Nomes das colunas.',
                },
                rows: {
                    type: 'array',
                    items: {
                        type: 'array',
                        items: { type: 'string' },
                    },
                    description: 'Linhas da tabela.',
                },
                tags: {
                    type: 'array',
                    items: { type: 'string' },
                },
                visibility: {
                    type: 'string',
                    enum: ['PUBLIC', 'RESTRICTED', 'INTERNAL'],
                },
                intro: {
                    type: 'string',
                    description: 'Texto introdutório opcional acima da tabela.',
                },
            },
            required: ['title', 'columns', 'rows'],
        },
    },
    {
        name: 'ctic_import_dokuwiki',
        description:
            'Converte e importa um arquivo .txt do DokuWiki para Markdown na Wiki CTIC PTU (idempotente via slug).',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Caminho do arquivo .txt do DokuWiki.' },
                content: { type: 'string', description: 'Conteúdo DokuWiki bruto (alternativa a filePath).' },
                namespace: { type: 'string', description: 'Namespace/categoria (ex: redes:wifi).' },
                category: { type: 'string', description: 'Categoria explícita na Wiki.' },
                visibility: { type: 'string', enum: ['PUBLIC', 'RESTRICTED', 'INTERNAL'] },
                tags: { type: 'array', items: { type: 'string' } },
            },
        },
    },
    {
        name: 'ctic_import_spreadsheet',
        description:
            'Importa uma planilha CSV ou XLSX para a Wiki CTIC PTU como tabela Markdown pesquisável.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Caminho local do arquivo .csv ou .xlsx.' },
                category: { type: 'string', description: 'Categoria na Wiki.' },
                visibility: { type: 'string', enum: ['PUBLIC', 'RESTRICTED', 'INTERNAL'] },
                tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['filePath'],
        },
    },
];

function okText(data: unknown): McpToolResult {
    return {
        content: [
            {
                type: 'text',
                text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
            },
        ],
    };
}

function buildMarkdownTable(columns: string[], rows: string[][]): string {
    const escCell = (v: unknown) =>
        String(v ?? '')
            .replace(/\|/g, '\\|')
            .replace(/\r?\n/g, ' ')
            .trim();
    const header = `| ${columns.map(escCell).join(' | ')} |`;
    const sep = `| ${columns.map(() => '---').join(' | ')} |`;
    const body = rows.map(
        (row) => `| ${columns.map((_, idx) => escCell(row[idx] ?? '')).join(' | ')} |`,
    );
    return [header, sep, ...body].join('\n');
}

export async function executeMcpTool(
    name: string,
    args: Record<string, unknown>,
    client: CticApiClient,
): Promise<McpToolResult> {
    try {
        switch (name) {
            case 'ctic_list_docs': {
                const res = await client.request<{
                    docs: Array<Record<string, unknown>>;
                    internalDocsCount: number;
                    authenticated: boolean;
                }>('GET', '/wiki/docs');
                let docs = res.docs ?? [];
                const vis = String(args.visibility ?? 'ALL').toUpperCase();
                if (vis === 'PUBLIC') {
                    docs = docs.filter((d) => d.visibility === 'PUBLIC');
                } else if (vis === 'INTERNAL' || vis === 'RESTRICTED') {
                    docs = docs.filter((d) => d.visibility === 'INTERNAL');
                }
                if (typeof args.category === 'string' && args.category.trim()) {
                    const cat = args.category.trim().toLowerCase();
                    docs = docs.filter((d) =>
                        String(d.category ?? '').toLowerCase().includes(cat),
                    );
                }
                if (typeof args.q === 'string' && args.q.trim()) {
                    const q = args.q.trim().toLowerCase();
                    docs = docs.filter((d) =>
                        [d.title, d.category, d.summary, d.content, (d.tags as string[] | undefined)?.join(' ')]
                            .join(' ')
                            .toLowerCase()
                            .includes(q),
                    );
                }
                return okText({
                    authenticated: res.authenticated,
                    total: docs.length,
                    internalDocsCount: res.internalDocsCount,
                    docs: docs.map((d) => ({
                        id: d.id,
                        slug: d.slug,
                        title: d.title,
                        category: d.category,
                        visibility: d.visibility,
                        tags: d.tags,
                        updatedAt: d.updatedAt,
                    })),
                });
            }

            case 'ctic_get_doc': {
                const rawId = String(args.id ?? '').trim();
                const id = rawId.startsWith('doc-') ? rawId : `doc-${rawId}`;
                try {
                    const doc = await client.request('GET', `/wiki/docs/${encodeURIComponent(id)}`);
                    return okText(doc);
                } catch {
                    const doc = await client.request('GET', `/wiki/docs/${encodeURIComponent(rawId)}`);
                    return okText(doc);
                }
            }

            case 'ctic_upsert_doc': {
                const payload = {
                    slug: args.slug,
                    title: args.title,
                    category: args.category,
                    summary: args.summary,
                    content: args.content,
                    tags: args.tags,
                    visibility: args.visibility ?? 'PUBLIC',
                    secrets: args.secrets,
                    source: 'mcp',
                };
                const saved = await client.request('POST', '/wiki/docs', payload);
                return okText(saved);
            }

            case 'ctic_delete_doc': {
                const id = String(args.id ?? '').trim();
                const res = await client.request('DELETE', `/wiki/docs/${encodeURIComponent(id)}`);
                return okText(res);
            }

            case 'ctic_search_knowledge': {
                const q = String(args.q ?? '').trim();
                const limit = typeof args.limit === 'number' ? args.limit : 8;
                try {
                    const rag = await client.request(
                        'GET',
                        `/wiki/search?q=${encodeURIComponent(q)}&limit=${limit}`,
                    );
                    return okText(rag);
                } catch {
                    const catalog = await client.request<{ articles?: unknown[] }>(
                        'GET',
                        `/wiki?q=${encodeURIComponent(q)}`,
                    );
                    return okText({
                        fallback: true,
                        articles: (catalog.articles ?? []).slice(0, limit),
                    });
                }
            }

            case 'ctic_upsert_table': {
                const columns = Array.isArray(args.columns) ? args.columns.map(String) : [];
                const rows = Array.isArray(args.rows)
                    ? args.rows.map((r) => (Array.isArray(r) ? r.map(String) : []))
                    : [];
                const tableMd = buildMarkdownTable(columns, rows);
                const intro =
                    typeof args.intro === 'string' && args.intro.trim()
                        ? `${args.intro.trim()}\n\n`
                        : '';
                const saved = await client.request('POST', '/wiki/docs', {
                    slug: args.slug,
                    title: args.title,
                    category: args.category ?? 'Inventário / Planilhas',
                    content: `${intro}${tableMd}`,
                    tags: args.tags ?? ['tabela', 'inventario'],
                    visibility: args.visibility ?? 'PUBLIC',
                    source: 'mcp-table',
                });
                return okText(saved);
            }

            case 'ctic_import_dokuwiki': {
                const filePath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
                const raw =
                    typeof args.content === 'string' && args.content.trim()
                        ? args.content
                        : filePath
                          ? fs.readFileSync(filePath, 'utf8')
                          : '';
                if (!raw) {
                    return {
                        content: [{ type: 'text', text: 'Informe filePath ou content.' }],
                        isError: true,
                    };
                }
                const doc = convertDokuWikiDocument(raw, {
                    filePath: filePath || undefined,
                    namespace: typeof args.namespace === 'string' ? args.namespace : undefined,
                    category: typeof args.category === 'string' ? args.category : undefined,
                    visibility: (args.visibility as 'PUBLIC' | 'INTERNAL' | 'RESTRICTED') ?? 'PUBLIC',
                    tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
                });
                const saved = await client.request('POST', '/wiki/docs', doc);
                return okText(saved);
            }

            case 'ctic_import_spreadsheet': {
                const filePath = String(args.filePath ?? '').trim();
                const buf = fs.readFileSync(filePath);
                const docs = convertSpreadsheetBuffer(buf, {
                    filePath,
                    category: typeof args.category === 'string' ? args.category : undefined,
                    visibility: (args.visibility as 'PUBLIC' | 'INTERNAL' | 'RESTRICTED') ?? 'PUBLIC',
                    tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
                });
                const results: unknown[] = [];
                for (const doc of docs) {
                    results.push(await client.request('POST', '/wiki/docs', doc));
                }
                return okText({ imported: results.length, docs: results });
            }

            default:
                return {
                    content: [{ type: 'text', text: `Tool desconhecida: ${name}` }],
                    isError: true,
                };
        }
    } catch (error) {
        return {
            content: [
                {
                    type: 'text',
                    text: error instanceof Error ? error.message : String(error),
                },
            ],
            isError: true,
        };
    }
}
