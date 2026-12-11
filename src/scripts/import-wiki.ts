import * as fs from 'fs';
import * as path from 'path';
import { convertDokuWikiDocument, type ConvertedWikiDocPayload } from '../wiki/importers/dokuwiki.converter';
import { convertSpreadsheetBuffer } from '../wiki/importers/spreadsheet.converter';

interface CliArgs {
    target: string;
    visibility: 'PUBLIC' | 'INTERNAL' | 'RESTRICTED';
    category?: string;
    tags: string[];
    dryRun: boolean;
}

function parseArgs(argv: string[]): CliArgs {
    const args: CliArgs = {
        target: '',
        visibility: 'PUBLIC',
        tags: [],
        dryRun: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dry-run') args.dryRun = true;
        else if (a === '--visibility' && argv[i + 1]) {
            const v = argv[++i].toUpperCase();
            if (v === 'INTERNAL' || v === 'RESTRICTED' || v === 'PUBLIC') {
                args.visibility = v;
            }
        } else if (a === '--category' && argv[i + 1]) {
            args.category = argv[++i];
        } else if (a === '--tags' && argv[i + 1]) {
            args.tags = argv[++i].split(',').map((t) => t.trim()).filter(Boolean);
        } else if (!a.startsWith('--') && !args.target) {
            args.target = a;
        }
    }
    return args;
}

function collectFiles(targetPath: string): string[] {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) return [targetPath];
    const results: string[] = [];
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
        const full = path.join(targetPath, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectFiles(full));
        } else if (/\.(txt|csv|xlsx)$/i.test(entry.name)) {
            results.push(full);
        }
    }
    return results;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.target) {
        console.error(
            'Uso: import-wiki <arquivo-ou-pasta> [--visibility PUBLIC|RESTRICTED] [--category "Categoria"] [--tags a,b] [--dry-run]',
        );
        process.exit(1);
    }

    const rootDir = fs.statSync(args.target).isDirectory()
        ? path.resolve(args.target)
        : path.dirname(path.resolve(args.target));
    const files = collectFiles(path.resolve(args.target));
    const payloads: ConvertedWikiDocPayload[] = [];

    for (const file of files) {
        const ext = path.extname(file).toLowerCase();
        if (ext === '.txt') {
            const relDir = path.relative(rootDir, path.dirname(file));
            const raw = fs.readFileSync(file, 'utf8');
            payloads.push(
                convertDokuWikiDocument(raw, {
                    filePath: file,
                    namespace: relDir === '.' ? '' : relDir,
                    category: args.category,
                    visibility: args.visibility,
                    tags: args.tags,
                }),
            );
        } else if (ext === '.csv' || ext === '.xlsx') {
            const buf = fs.readFileSync(file);
            payloads.push(
                ...convertSpreadsheetBuffer(buf, {
                    filePath: file,
                    category: args.category,
                    visibility: args.visibility,
                    tags: args.tags,
                }),
            );
        }
    }

    if (args.dryRun) {
        console.log(JSON.stringify({ dryRun: true, count: payloads.length, docs: payloads }, null, 2));
        return;
    }

    const apiBase = (
        process.env.CTIC_API_URL ||
        'https://5ihj2cq56mcnohqkbz64ih5zu40ymqxe.lambda-url.sa-east-1.on.aws'
    ).replace(/\/+$/, '');
    const apiKey = process.env.CTIC_MCP_API_KEY;
    const token = process.env.CTIC_API_TOKEN;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers['x-api-key'] = apiKey;
    else if (token) headers['Authorization'] = `Bearer ${token}`;

    for (const doc of payloads) {
        const res = await fetch(`${apiBase}/wiki/docs`, {
            method: 'POST',
            headers,
            body: JSON.stringify(doc),
        });
        if (!res.ok) {
            throw new Error(`Falha ao importar ${doc.slug}: HTTP ${res.status}`);
        }
        console.log(`✓ Importado [${doc.visibility}] ${doc.slug} — ${doc.title}`);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
