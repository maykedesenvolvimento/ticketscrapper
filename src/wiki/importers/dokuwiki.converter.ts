import * as path from 'path';
import { normalizeWikiSlug, type PortalVisibility } from '../../portal/portal.service';

export interface DokuWikiConvertOptions {
    filePath?: string;
    namespace?: string;
    category?: string;
    summary?: string;
    visibility?: 'PUBLIC' | 'SERVERS' | 'INTERNAL' | 'RESTRICTED';
    tags?: string[];
    mediaBaseUrl?: string;
}

export interface ConvertedWikiDocPayload {
    slug: string;
    title: string;
    category: string;
    summary?: string;
    content: string;
    tags: string[];
    visibility: PortalVisibility;
    source: string;
}

function convertDokuTable(lines: string[]): string[] {
    if (lines.length === 0) return [];
    const parsedRows = lines.map((line) => {
        const trimmed = line.trim();
        const isHeader = trimmed.startsWith('^');
        const cells = trimmed
            .slice(1, trimmed.endsWith('|') || trimmed.endsWith('^') ? -1 : undefined)
            .split(/[|^]/)
            .map((c) => c.trim().replace(/\|/g, '\\|'));
        return { isHeader, cells };
    });

    const maxCols = Math.max(...parsedRows.map((r) => r.cells.length), 1);
    const out: string[] = [];
    parsedRows.forEach((row, idx) => {
        const padded = Array.from({ length: maxCols }, (_, i) => row.cells[i] ?? '');
        out.push(`| ${padded.join(' | ')} |`);
        if (idx === 0) {
            out.push(`| ${padded.map(() => '---').join(' | ')} |`);
        }
    });
    return out;
}

export function dokuWikiToMarkdown(
    raw: string,
    options?: { namespace?: string; mediaBaseUrl?: string },
): {
    markdown: string;
    firstHeading?: string;
} {
    const srcLines = (raw ?? '').replace(/\r\n/g, '\n').split('\n');
    const outLines: string[] = [];
    let firstHeading: string | undefined;
    let inCodeBlock = false;
    let tableBuffer: string[] = [];

    const flushTable = () => {
        if (tableBuffer.length > 0) {
            outLines.push(...convertDokuTable(tableBuffer).map((l) => convertInlineDoku(l, options)));
            tableBuffer = [];
        }
    };

    for (const rawLine of srcLines) {
        const trimmed = rawLine.trim();

        // Strip DokuWiki directives like ~~NOTOC~~, ~~NOCACHE~~
        if (/^~~[A-Z0-9_]+~~$/i.test(trimmed)) {
            continue;
        }

        // <code lang> / <file lang>
        const codeOpen = trimmed.match(/^<(?:code|file)(?:\s+([a-zA-Z0-9_+-]+))?[^>]*>$/i);
        if (codeOpen && !inCodeBlock) {
            flushTable();
            inCodeBlock = true;
            outLines.push(`\`\`\`${codeOpen[1] ?? ''}`);
            continue;
        }
        if (/^<\/(?:code|file)>$/i.test(trimmed) && inCodeBlock) {
            inCodeBlock = false;
            outLines.push('```');
            continue;
        }
        if (inCodeBlock) {
            outLines.push(rawLine);
            continue;
        }

        // Tables (^...|... or |...|)
        if (/^[|^].+[|^]$/.test(trimmed)) {
            tableBuffer.push(trimmed);
            continue;
        }
        flushTable();

        // Headings: ====== H1 ====== down to == H5 ==
        const headingMatch = trimmed.match(/^(={2,6})\s*(.+?)\s*\1$/);
        if (headingMatch) {
            const level = Math.min(6, Math.max(1, 7 - headingMatch[1].length));
            const title = headingMatch[2].trim();
            if (!firstHeading) firstHeading = title;
            outLines.push(`${'#'.repeat(level)} ${title}`);
            continue;
        }

        // Lists: "  * item" or "  - item"
        const ulMatch = rawLine.match(/^(\s{2,})\*\s+(.*)$/);
        if (ulMatch) {
            const indent = '  '.repeat(Math.max(0, Math.floor(ulMatch[1].length / 2) - 1));
            outLines.push(`${indent}- ${convertInlineDoku(ulMatch[2], options)}`);
            continue;
        }
        const olMatch = rawLine.match(/^(\s{2,})-\s+(.*)$/);
        if (olMatch) {
            const indent = '  '.repeat(Math.max(0, Math.floor(olMatch[1].length / 2) - 1));
            outLines.push(`${indent}1. ${convertInlineDoku(olMatch[2], options)}`);
            continue;
        }

        // Horizontal rule
        if (/^----+$/.test(trimmed)) {
            outLines.push('---');
            continue;
        }

        outLines.push(convertInlineDoku(rawLine, options));
    }

    flushTable();
    if (inCodeBlock) outLines.push('```');

    return {
        markdown: outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
        firstHeading,
    };
}

function resolveDokuMediaUrl(rawSrc: string, options?: { namespace?: string; mediaBaseUrl?: string }): string {
    const withoutQuery = rawSrc.trim().split('?')[0].trim();
    if (/^https?:\/\//i.test(withoutQuery)) return withoutQuery;
    if (!options?.mediaBaseUrl) return withoutQuery;

    const base = options.mediaBaseUrl.replace(/\/+$/, '');
    const cleaned = withoutQuery.replace(/^:+/, '');
    if (cleaned.includes(':')) {
        return `${base}/${cleaned.replace(/:/g, '/')}`;
    }
    const nsPath = (options.namespace ?? '')
        .split(/[:/\\]+/)
        .map((p) => p.trim())
        .filter(Boolean)
        .join('/');
    return nsPath ? `${base}/${nsPath}/${cleaned}` : `${base}/${cleaned}`;
}

function convertInlineDoku(
    line: string,
    options?: { namespace?: string; mediaBaseUrl?: string },
): string {
    let text = line;
    // Strip inline ~~NOTOC~~ etc.
    text = text.replace(/~~[A-Z0-9_]+~~/gi, '');
    // Replace DokuWiki encrypted password tags so ciphertext never leaks into RAG/Markdown
    text = text.replace(
        /<decrypt>[\s\S]*?<\/decrypt>/gi,
        '*[senha protegida no DokuWiki — cadastrar no cofre da Wiki]*',
    );
    // <nowiki>...</nowiki>
    text = text.replace(/<\/?nowiki>/gi, '');
    // ''monospace'' -> `monospace`
    text = text.replace(/''([^']+?)''/g, '`$1`');
    // __underline__ -> *underline*
    text = text.replace(/__([^_]+?)__/g, '*$1*');
    // //italic// (preserve http:// and https://)
    text = text.replace(/(^|[^:])\/\/(.+?)\/\//g, '$1*$2*');
    // [[url|label]] or [[page]]
    text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_, target: string, label: string) => {
        const cleanTarget = target.trim();
        const cleanLabel = label.trim();
        if (/^(https?:\/\/|\/|#|mailto:)/i.test(cleanTarget)) {
            return `[${cleanLabel}](${cleanTarget})`;
        }
        const parts = cleanTarget.replace(/^:+/, '').split(':').filter(Boolean);
        const queryTerm = parts[parts.length - 1] === 'start' && parts.length > 1
            ? parts[parts.length - 2]
            : (parts[parts.length - 1] || cleanLabel);
        return `[${cleanLabel}](/wiki.html?tab=docs&q=${encodeURIComponent(queryTerm)})`;
    });
    text = text.replace(/\[\[([^\]]+)\]\]/g, (_, target: string) => {
        const cleanTarget = target.trim();
        if (/^(https?:\/\/|\/|#|mailto:)/i.test(cleanTarget)) {
            return `[${cleanTarget}](${cleanTarget})`;
        }
        const parts = cleanTarget.replace(/^:+/, '').split(':').filter(Boolean);
        const queryTerm = parts[parts.length - 1] || cleanTarget;
        return `[${queryTerm}](/wiki.html?tab=docs&q=${encodeURIComponent(queryTerm)})`;
    });
    // {{media|caption}}
    text = text.replace(/\{\{([^}|]+)(?:\|([^}]+))?\}\}/g, (_, src: string, alt?: string) => {
        const resolvedUrl = resolveDokuMediaUrl(src, options);
        const label = (alt ?? src.split('?')[0]).trim();
        if (/\.(pdf|docx?|xlsx?|csv|zip|txt)$/i.test(resolvedUrl)) {
            return `[${label}](${resolvedUrl})`;
        }
        return `![${label}](${resolvedUrl})`;
    });
    // Line break \\
    text = text.replace(/\\\\\s*/g, '  \n');
    return text;
}

function extractSummary(markdown: string, fallbackTitle: string): string {
    const lines = markdown.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (
            trimmed.startsWith('#') ||
            trimmed.startsWith('|') ||
            trimmed.startsWith('```') ||
            trimmed === '---' ||
            trimmed.startsWith('![')
        ) {
            continue;
        }
        const clean = trimmed
            .replace(/^>\s*/, '')
            .replace(/^[-*]\s+/, '')
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .replace(/\*([^*]+)\*/g, '$1')
            .replace(/`([^`]+)`/g, '$1')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .trim();
        if (clean.length >= 15) {
            return clean.slice(0, 220);
        }
    }
    return fallbackTitle.slice(0, 220);
}

export function convertDokuWikiDocument(
    rawContent: string,
    options: DokuWikiConvertOptions = {},
): ConvertedWikiDocPayload {
    const { markdown, firstHeading } = dokuWikiToMarkdown(rawContent, {
        namespace: options.namespace,
        mediaBaseUrl: options.mediaBaseUrl,
    });
    const baseName = options.filePath
        ? path.basename(options.filePath, path.extname(options.filePath))
        : 'documento';

    const nsParts = (options.namespace ?? '')
        .split(/[:/\\]+/)
        .map((p) => p.trim())
        .filter(Boolean);

    const category =
        options.category?.trim() ||
        (nsParts.length > 0 ? nsParts.join(' / ') : 'DokuWiki');

    const title = firstHeading || baseName.replace(/[_-]+/g, ' ').trim();
    const slug = normalizeWikiSlug(
        `dokuwiki-${nsParts.join('-')}-${baseName}`,
    );

    const rawVis = (options.visibility ?? 'PUBLIC').toUpperCase();
    const visibility: PortalVisibility =
        rawVis === 'INTERNAL' || rawVis === 'RESTRICTED'
            ? 'INTERNAL'
            : rawVis === 'SERVERS'
              ? 'SERVERS'
              : 'PUBLIC';

    const tags = Array.from(
        new Set([
            'dokuwiki',
            ...nsParts.map((p) => normalizeWikiSlug(p)),
            ...(options.tags ?? []).map((t) => normalizeWikiSlug(t)),
        ].filter(Boolean)),
    ).slice(0, 12);

    const summary = options.summary?.trim() || extractSummary(markdown, title);

    return {
        slug,
        title: title.slice(0, 120),
        category: category.slice(0, 80),
        summary: summary.slice(0, 240),
        content: markdown || title,
        tags,
        visibility,
        source: options.filePath ? `dokuwiki:${options.filePath}` : 'dokuwiki',
    };
}
