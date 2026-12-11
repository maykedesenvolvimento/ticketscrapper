import * as path from 'path';
import * as zlib from 'zlib';
import { normalizeWikiSlug, type PortalVisibility } from '../../portal/portal.service';
import type { ConvertedWikiDocPayload } from './dokuwiki.converter';

export interface SpreadsheetConvertOptions {
    filePath: string;
    category?: string;
    visibility?: 'PUBLIC' | 'INTERNAL' | 'RESTRICTED';
    tags?: string[];
    titlePrefix?: string;
}

function detectDelimiter(sample: string): string {
    const firstLine = sample.split(/\r?\n/)[0] ?? '';
    const counts = {
        ';': (firstLine.match(/;/g) ?? []).length,
        ',': (firstLine.match(/,/g) ?? []).length,
        '\t': (firstLine.match(/\t/g) ?? []).length,
    };
    if (counts[';'] >= counts[','] && counts[';'] >= counts['\t'] && counts[';'] > 0) {
        return ';';
    }
    if (counts['\t'] > counts[','] && counts['\t'] > 0) {
        return '\t';
    }
    return ',';
}

export function parseCsvRows(rawText: string): string[][] {
    const text = rawText.replace(/^\uFEFF/, '');
    if (!text.trim()) return [];
    const delim = detectDelimiter(text);
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];

        if (inQuotes) {
            if (ch === '"' && next === '"') {
                cell += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                cell += ch;
            }
            continue;
        }

        if (ch === '"') {
            inQuotes = true;
        } else if (ch === delim) {
            row.push(cell.trim());
            cell = '';
        } else if (ch === '\r' && next === '\n') {
            row.push(cell.trim());
            rows.push(row);
            row = [];
            cell = '';
            i++;
        } else if (ch === '\n' || ch === '\r') {
            row.push(cell.trim());
            rows.push(row);
            row = [];
            cell = '';
        } else {
            cell += ch;
        }
    }

    if (cell.length > 0 || row.length > 0) {
        row.push(cell.trim());
        rows.push(row);
    }

    return rows.filter((r) => r.some((c) => c !== ''));
}

function rowsToMarkdownTable(rows: string[][]): string {
    if (rows.length === 0) return '_Planilha vazia._';
    const maxCols = Math.max(...rows.map((r) => r.length), 1);
    const escCell = (v: string) =>
        (v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

    const header = Array.from({ length: maxCols }, (_, i) =>
        escCell(rows[0][i] ?? `Coluna ${i + 1}`),
    );
    const lines = [
        `| ${header.join(' | ')} |`,
        `| ${header.map(() => '---').join(' | ')} |`,
    ];

    for (let r = 1; r < rows.length; r++) {
        const cells = Array.from({ length: maxCols }, (_, i) =>
            escCell(rows[r][i] ?? ''),
        );
        lines.push(`| ${cells.join(' | ')} |`);
    }
    return lines.join('\n');
}

// ---- Minimal pure-Node ZIP + XLSX XML parser (zero external dependencies) ----

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
    const entries = new Map<string, Buffer>();
    let offset = 0;
    while (offset + 30 <= buffer.length) {
        const sig = buffer.readUInt32LE(offset);
        if (sig !== 0x04034b50) break; // Local file header signature
        const compression = buffer.readUInt16LE(offset + 8);
        const compressedSize = buffer.readUInt32LE(offset + 18);
        const fileNameLen = buffer.readUInt16LE(offset + 26);
        const extraLen = buffer.readUInt16LE(offset + 28);
        const nameStart = offset + 30;
        const dataStart = nameStart + fileNameLen + extraLen;
        const fileName = buffer.toString('utf8', nameStart, nameStart + fileNameLen);
        const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

        if (compression === 0) {
            entries.set(fileName, compressed);
        } else if (compression === 8) {
            entries.set(fileName, zlib.inflateRawSync(compressed));
        }
        offset = dataStart + compressedSize;
    }
    return entries;
}

function decodeXmlEntities(str: string): string {
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

function colRefToIndex(ref: string): number {
    const letters = ref.replace(/[0-9]/g, '').toUpperCase();
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
        idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return Math.max(0, idx - 1);
}

function parseSharedStrings(xml: string): string[] {
    const strings: string[] = [];
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    while ((m = siRegex.exec(xml)) !== null) {
        const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tMatch: RegExpExecArray | null;
        let combined = '';
        while ((tMatch = tRegex.exec(m[1])) !== null) {
            combined += decodeXmlEntities(tMatch[1]);
        }
        strings.push(combined);
    }
    return strings;
}

function parseSheetXml(xml: string, sharedStrings: string[]): string[][] {
    const rows: string[][] = [];
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rMatch: RegExpExecArray | null;
    while ((rMatch = rowRegex.exec(xml)) !== null) {
        const row: string[] = [];
        const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
        let cMatch: RegExpExecArray | null;
        while ((cMatch = cellRegex.exec(rMatch[1])) !== null) {
            const attrs = cMatch[1];
            const inner = cMatch[2];
            const refMatch = attrs.match(/\br="([A-Z]+\d+)"/i);
            const typeMatch = attrs.match(/\bt="([^"]+)"/);
            const colIdx = refMatch ? colRefToIndex(refMatch[1]) : row.length;
            const cellType = typeMatch ? typeMatch[1] : '';

            let val = '';
            if (cellType === 'inlineStr') {
                const tM = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/);
                val = tM ? decodeXmlEntities(tM[1]) : '';
            } else {
                const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
                const rawVal = vM ? decodeXmlEntities(vM[1]) : '';
                if (cellType === 's') {
                    val = sharedStrings[Number(rawVal)] ?? rawVal;
                } else {
                    val = rawVal;
                }
            }
            while (row.length <= colIdx) row.push('');
            row[colIdx] = val.trim();
        }
        if (row.some((c) => c !== '')) {
            rows.push(row);
        }
    }
    return rows;
}

export function parseXlsxSheets(
    buffer: Buffer,
): Array<{ name: string; rows: string[][] }> {
    const entries = readZipEntries(buffer);
    const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
    const sharedStrings = ssXml ? parseSharedStrings(ssXml) : [];

    const wbXml = entries.get('xl/workbook.xml')?.toString('utf8') ?? '';
    const sheetNames: string[] = [];
    const sheetRegex = /<sheet\b[^>]*\bname="([^"]+)"/g;
    let sMatch: RegExpExecArray | null;
    while ((sMatch = sheetRegex.exec(wbXml)) !== null) {
        sheetNames.push(decodeXmlEntities(sMatch[1]));
    }

    const sheetFiles = Array.from(entries.keys())
        .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    return sheetFiles.map((file, idx) => {
        const xml = entries.get(file)?.toString('utf8') ?? '';
        return {
            name: sheetNames[idx] ?? `Aba ${idx + 1}`,
            rows: parseSheetXml(xml, sharedStrings),
        };
    });
}

export function convertSpreadsheetBuffer(
    buffer: Buffer,
    options: SpreadsheetConvertOptions,
): ConvertedWikiDocPayload[] {
    const ext = path.extname(options.filePath).toLowerCase();
    const baseName = path.basename(options.filePath, ext);
    const rawVis = (options.visibility ?? 'PUBLIC').toUpperCase();
    const visibility: PortalVisibility =
        rawVis === 'INTERNAL' || rawVis === 'RESTRICTED' ? 'INTERNAL' : 'PUBLIC';
    const category = options.category?.trim() || 'Inventário / Planilhas';

    const sheets: Array<{ name?: string; rows: string[][] }> =
        ext === '.xlsx'
            ? parseXlsxSheets(buffer)
            : [{ rows: parseCsvRows(buffer.toString('utf8')) }];

    return sheets.map((sheet) => {
        const sheetSuffix = sheet.name ? ` — ${sheet.name}` : '';
        const titleBase = options.titlePrefix?.trim() || baseName.replace(/[_-]+/g, ' ');
        const title = `${titleBase}${sheetSuffix}`.slice(0, 120);
        const slug = normalizeWikiSlug(
            `sheet-${baseName}${sheet.name ? `-${sheet.name}` : ''}`,
        );
        const tableMd = rowsToMarkdownTable(sheet.rows);
        const tags = Array.from(
            new Set([
                'planilha',
                ext.replace('.', ''),
                ...(options.tags ?? []).map((t) => normalizeWikiSlug(t)),
            ].filter(Boolean)),
        ).slice(0, 12);

        return {
            slug,
            title,
            category,
            content: tableMd,
            tags,
            visibility,
            source: `spreadsheet:${options.filePath}${sheet.name ? `#${sheet.name}` : ''}`,
        };
    });
}
