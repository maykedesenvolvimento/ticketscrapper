import * as path from 'path';
import { normalizeWikiSlug, type PortalVisibility } from '../../portal/portal.service';

export interface DokuWikiConvertOptions {
    filePath?: string;
    namespace?: string;
    category?: string;
    visibility?: 'PUBLIC' | 'INTERNAL' | 'RESTRICTED';
    tags?: string[];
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

export function dokuWikiToMarkdown(raw: string): {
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
            outLines.push(...convertDokuTable(tableBuffer));
            tableBuffer = [];
        }
    };

    for (const rawLine of srcLines) {
        const trimmed = rawLine.trim();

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
            outLines.push(`${indent}- ${convertInlineDoku(ulMatch[2])}`);
            continue;
        }
        const olMatch = rawLine.match(/^(\s{2,})-\s+(.*)$/);
        if (olMatch) {
            const indent = '  '.repeat(Math.max(0, Math.floor(olMatch[1].length / 2) - 1));
            outLines.push(`${indent}1. ${convertInlineDoku(olMatch[2])}`);
            continue;
        }

        // Horizontal rule
        if (/^----+$/.test(trimmed)) {
            outLines.push('---');
            continue;
        }

        outLines.push(convertInlineDoku(rawLine));
    }

    flushTable();
    if (inCodeBlock) outLines.push('```');

    return {
        markdown: outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
        firstHeading,
    };
}

function convertInlineDoku(line: string): string {
    let text = line;
    // <nowiki>...</nowiki>
    text = text.replace(/<\/?nowiki>/gi, '');
    // ''monospace'' -> `monospace`
    text = text.replace(/''([^']+?)''/g, '`$1`');
    // __underline__ -> *underline*
    text = text.replace(/__([^_]+?)__/g, '*$1*');
    // //italic// (preserve http:// and https://)
    text = text.replace(/(^|[^:])\/\/(.+?)\/\//g, '$1*$2*');
    // [[url|label]] or [[page]]
    text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '[$2]($1)');
    text = text.replace(/\[\[([^\]]+)\]\]/g, '[$1]($1)');
    // {{media|caption}}
    text = text.replace(/\{\{([^}|]+)(?:\|([^}]+))?\}\}/g, (_, src, alt) =>
        `![${(alt ?? src).trim()}](${src.trim()})`,
    );
    // Line break \\
    text = text.replace(/\\\\\s*/g, '  \n');
    return text;
}

export function convertDokuWikiDocument(
    rawContent: string,
    options: DokuWikiConvertOptions = {},
): ConvertedWikiDocPayload {
    const { markdown, firstHeading } = dokuWikiToMarkdown(rawContent);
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
        rawVis === 'INTERNAL' || rawVis === 'RESTRICTED' ? 'INTERNAL' : 'PUBLIC';

    const tags = Array.from(
        new Set([
            'dokuwiki',
            ...nsParts.map((p) => normalizeWikiSlug(p)),
            ...(options.tags ?? []).map((t) => normalizeWikiSlug(t)),
        ].filter(Boolean)),
    ).slice(0, 12);

    return {
        slug,
        title: title.slice(0, 120),
        category: category.slice(0, 80),
        content: markdown || title,
        tags,
        visibility,
        source: options.filePath ? `dokuwiki:${options.filePath}` : 'dokuwiki',
    };
}
