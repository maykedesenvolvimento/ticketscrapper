import * as fs from 'fs';
import * as path from 'path';
import { convertDokuWikiDocument, type ConvertedWikiDocPayload } from '../wiki/importers/dokuwiki.converter';
import { convertSpreadsheetBuffer } from '../wiki/importers/spreadsheet.converter';

interface CliArgs {
    target: string;
    visibility: 'PUBLIC' | 'SERVERS' | 'INTERNAL' | 'RESTRICTED';
    category?: string;
    tags: string[];
    mediaBaseUrl: string;
    dryRun: boolean;
}

interface TopicPreset {
    category: string;
    tags: string[];
}

const NAMESPACE_TOPIC_MAP: Record<string, TopicPreset> = {
    'infra/rede/switches': {
        category: 'Rede / Switches',
        tags: ['switch', 'switches', 'rede', 'ip', 'd-link', 'infra'],
    },
    'infra/rede/vlans': {
        category: 'Rede / VLANs',
        tags: ['vlan', 'vlans', 'rede', 'wifi', 'eduroam', 'alunos', 'professores', 'laboratorios'],
    },
    'infra/seguranca/fortigate': {
        category: 'Segurança / Fortigate',
        tags: ['fortigate', 'firewall', 'seguranca', 'dhcp', 'wifi-convidado', 'captive-portal', 'bypass', 'laboratorios'],
    },
    'infra/servidores': {
        category: 'Servidores / Impressoras e GPO',
        tags: ['gpo', 'impressora', 'impressoras', 'windows-server', 'active-directory', 'mapeamento'],
    },
    'infra/gestao': {
        category: 'Gestão / Escala TI',
        tags: ['escala', 'plantao', 'ferias', 'rodizio', 'horarios', 'equipe-ti'],
    },
};

function loadDotEnvIfNeeded(): void {
    const envPath = path.resolve(process.cwd(), '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
        if (!process.env[key]) {
            process.env[key] = val;
        }
    }
}

function parseArgs(argv: string[]): CliArgs {
    const args: CliArgs = {
        target: '',
        visibility: 'PUBLIC',
        tags: [],
        mediaBaseUrl: '/wiki-media',
        dryRun: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dry-run') args.dryRun = true;
        else if (a === '--visibility' && argv[i + 1]) {
            const v = argv[++i].toUpperCase();
            if (v === 'INTERNAL' || v === 'RESTRICTED' || v === 'SERVERS' || v === 'PUBLIC') {
                args.visibility = v;
            }
        } else if (a === '--category' && argv[i + 1]) {
            args.category = argv[++i];
        } else if (a === '--tags' && argv[i + 1]) {
            args.tags = argv[++i].split(',').map((t) => t.trim()).filter(Boolean);
        } else if (a === '--media-base-url' && argv[i + 1]) {
            args.mediaBaseUrl = argv[++i];
        } else if (!a.startsWith('--') && !args.target) {
            args.target = a;
        }
    }
    return args;
}

function resolveTopicPreset(relDir: string, fileName: string): { category?: string; tags: string[] } {
    const normNs = relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    const preset = NAMESPACE_TOPIC_MAP[normNs];
    const extraTags: string[] = [];
    const baseName = path.basename(fileName, path.extname(fileName)).toLowerCase();
    if (baseName && baseName !== 'start') {
        extraTags.push(baseName);
    }
    if (normNs.includes('switches') && baseName.includes('cpd')) {
        extraTags.push('cpd');
    }
    if (normNs.includes('switches') && baseName.includes('labinf')) {
        extraTags.push('labinf', 'laboratorio');
    }
    return {
        category: preset?.category,
        tags: [...(preset?.tags ?? []), ...extraTags],
    };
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
    loadDotEnvIfNeeded();
    const args = parseArgs(process.argv.slice(2));
    if (!args.target) {
        console.error(
            'Uso: import-wiki <arquivo-ou-pasta> [--visibility PUBLIC|SERVERS|INTERNAL|RESTRICTED] [--category "Categoria"] [--tags a,b] [--media-base-url /wiki-media] [--dry-run]',
        );
        process.exit(1);
    }

    const isDirTarget = fs.statSync(args.target).isDirectory();
    const rootDir = isDirTarget
        ? path.resolve(args.target)
        : path.dirname(path.resolve(args.target));
    const files = collectFiles(path.resolve(args.target));
    const payloads: ConvertedWikiDocPayload[] = [];

    for (const file of files) {
        const ext = path.extname(file).toLowerCase();
        if (ext === '.txt') {
            const relDir = path.relative(rootDir, path.dirname(file));
            const baseName = path.basename(file).toLowerCase();
            // Skip DokuWiki navigation/root index files during bulk directory imports
            if (isDirTarget && (baseName === 'sidebar.txt' || (relDir === '' && baseName === 'start.txt'))) {
                continue;
            }
            const raw = fs.readFileSync(file, 'utf8');
            const preset = resolveTopicPreset(relDir, baseName);
            payloads.push(
                convertDokuWikiDocument(raw, {
                    filePath: file,
                    namespace: relDir === '.' ? '' : relDir,
                    category: args.category || preset.category,
                    visibility: args.visibility,
                    tags: [...preset.tags, ...args.tags],
                    mediaBaseUrl: args.mediaBaseUrl,
                }),
            );
        } else if (ext === '.csv' || ext === '.xlsx') {
            const buf = fs.readFileSync(file);
            payloads.push(
                ...convertSpreadsheetBuffer(buf, {
                    filePath: file,
                    category: args.category,
                    visibility: args.visibility === 'SERVERS' ? 'INTERNAL' : args.visibility,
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
