import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';

export type PortalUserRole = 'ADMIN' | 'STAFF' | 'SERVER';
export type PortalVisibility = 'PUBLIC' | 'SERVERS' | 'INTERNAL';

export function isTiUser(
    user: Pick<PortalTokenPayload, 'role'> | null | undefined,
): boolean {
    return Boolean(user && (user.role === 'ADMIN' || user.role === 'STAFF'));
}

export function canViewVisibility(
    visibility: PortalVisibility | string | undefined,
    user: Pick<PortalTokenPayload, 'role'> | null | undefined,
): boolean {
    if (visibility === 'INTERNAL') return isTiUser(user);
    if (visibility === 'SERVERS') return Boolean(user);
    return true;
}

export interface PortalUserRecord {
    id: string; // __USER__#<email>
    email: string;
    name: string;
    role: PortalUserRole;
    passwordHash: string;
    createdAt: string;
    updatedAt: string;
}

export interface PublicPortalUser {
    email: string;
    name: string;
    role: PortalUserRole;
    createdAt: string;
    updatedAt: string;
}

export interface PortalLinkItem {
    id: string;
    title: string;
    description?: string;
    url: string;
    icon?: string;
    color?: string;
    visibility: PortalVisibility;
    openInNewTab?: boolean;
    order: number;
}

export interface WikiDocItem {
    id: string; // doc-<uuid/slug>
    slug?: string;
    source?: string;
    title: string;
    category: string;
    summary?: string;
    content: string;
    secrets?: Array<{ label: string; value: string; note?: string }>;
    tags: string[];
    visibility: PortalVisibility;
    updatedBy?: string;
    createdAt: string;
    updatedAt: string;
}

export interface PortalTokenPayload {
    sub: string;
    email: string;
    name: string;
    role: PortalUserRole;
    iat: number;
    exp: number;
}

export const PORTAL_LINKS_RECORD_ID = '__PORTAL_LINKS__';
export const TI_SCHEDULE_RECORD_ID = '__TI_SCHEDULE__';
export const TI_SCHEDULE_WIKI_SLUG = 'dokuwiki-infra-gestao-escala-trabalho';
export const PORTAL_USER_PREFIX = '__USER__#';
export const WIKI_DOC_PREFIX = '__WIKI_DOC__#';

export interface TiScheduleRegularRow {
    shift: string;
    monday: string;
    tuesday: string;
    wednesday: string;
    thursday: string;
    friday: string;
}

export interface TiScheduleVacationRow {
    member: string;
    morning: string;
    afternoon: string;
    night: string;
    special?: boolean;
}

export interface TiScheduleFridayRow {
    date: string;
    member: string;
}

export interface TiScheduleConfig {
    sector: string;
    period: string;
    validUntil: string;
    regular: TiScheduleRegularRow[];
    vacations: TiScheduleVacationRow[];
    fridayRotation: TiScheduleFridayRow[];
    notes: string[];
    updatedBy?: string;
    updatedAt?: string;
}

export const DEFAULT_TI_SCHEDULE: TiScheduleConfig = {
    sector: 'Coordenação de TIC',
    period: '1º Semestre de 2026',
    validUntil: '31/07/2026',
    regular: [
        {
            shift: 'Manhã',
            monday: 'Diego',
            tuesday: 'Diego',
            wednesday: 'Diego',
            thursday: 'Diego',
            friday: 'Diego ou Mayke',
        },
        {
            shift: 'Tarde',
            monday: 'Mayke / Raiane',
            tuesday: 'Mayke / Raiane',
            wednesday: 'Mayke / Raiane',
            thursday: 'Mayke / Raiane',
            friday: 'Igor e (Mayke ou Raiane)',
        },
        {
            shift: 'Noite (15h-21h)',
            monday: 'Igor',
            tuesday: 'Igor',
            wednesday: 'Igor',
            thursday: 'Igor',
            friday: 'Rodízio (Ver abaixo)',
        },
    ],
    vacations: [
        { member: 'Diego', morning: 'Mayke', afternoon: 'Raiane', night: 'Igor', special: false },
        { member: 'Igor', morning: 'Diego', afternoon: 'Mayke', night: 'Raiane', special: false },
        { member: 'Raiane', morning: 'Diego', afternoon: 'Mayke', night: 'Igor', special: false },
        { member: 'Mayke', morning: 'Diego', afternoon: 'Raiane', night: 'Igor', special: false },
        { member: 'Diego (Férias Especial)', morning: 'Igor', afternoon: 'Raiane', night: 'Mayke', special: true },
        { member: 'Igor (Férias Especial)', morning: 'Diego', afternoon: 'Mayke', night: 'Raiane', special: true },
    ],
    fridayRotation: [
        { date: '17/04/2026', member: 'Mayke' },
        { date: '24/04/2026', member: 'Raiane' },
        { date: '01/05/2026', member: 'FERIADO' },
        { date: '08/05/2026', member: 'Diego' },
        { date: '15/05/2026', member: 'Mayke' },
        { date: '22/05/2026', member: 'Raiane' },
        { date: '29/05/2026', member: 'Diego' },
        { date: '05/06/2026', member: 'RECESSO' },
        { date: '12/06/2026', member: 'Raiane' },
        { date: '19/06/2026', member: 'Mayke' },
        { date: '26/06/2026', member: 'Diego' },
        { date: '03/07/2026', member: 'Raiane' },
        { date: '10/07/2026', member: 'Mayke' },
        { date: '17/07/2026', member: 'FÉRIAS ALUNOS' },
        { date: '24/07/2026', member: 'FÉRIAS ALUNOS' },
        { date: '31/07/2026', member: 'FÉRIAS ALUNOS' },
    ],
    notes: [
        'Em caso de troca pontual de horário, a tratativa deve ser feita diretamente com o colega alocado para o horário pretendido.',
        'Alterações permanentes devem ser comunicadas à coordenação.',
    ],
};

export const DEFAULT_PORTAL_LINKS: PortalLinkItem[] = [
    {
        id: 'link-tv',
        title: 'Chamados para TV',
        description: 'Painel em tempo real de chamados abertos, SLA e métricas da CTIC',
        url: '/tv.html',
        icon: '📺',
        color: '#3b82f6',
        visibility: 'PUBLIC',
        openInNewTab: false,
        order: 1,
    },
    {
        id: 'link-wiki',
        title: 'Wiki da TI',
        description: 'Base de conhecimento pública, soluções de chamados e cofre interno da equipe',
        url: '/wiki.html',
        icon: '📚',
        color: '#6366f1',
        visibility: 'PUBLIC',
        openInNewTab: false,
        order: 2,
    },
];

export function hashPasswordScrypt(password: string): string {
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

export function verifyPasswordScrypt(
    password: string,
    storedHash: string,
): boolean {
    const [salt, key] = (storedHash ?? '').split(':');
    if (!salt || !key) return false;
    try {
        const keyBuffer = Buffer.from(key, 'hex');
        const derivedBuffer = scryptSync(password, salt, 64);
        if (keyBuffer.length !== derivedBuffer.length) return false;
        return timingSafeEqual(keyBuffer, derivedBuffer);
    } catch {
        return false;
    }
}

function base64UrlEncode(input: string | Buffer): string {
    return Buffer.from(input)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

export function signPortalJwt(
    user: Pick<PortalUserRecord, 'email' | 'name' | 'role'>,
    secret: string,
    ttlSeconds = 60 * 60 * 24 * 7,
): string {
    const now = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload: PortalTokenPayload = {
        sub: user.email,
        email: user.email,
        name: user.name,
        role: user.role,
        iat: now,
        exp: now + ttlSeconds,
    };
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const sig = createHmac('sha256', secret)
        .update(`${header}.${encodedPayload}`)
        .digest();
    return `${header}.${encodedPayload}.${base64UrlEncode(sig)}`;
}

export function verifyPortalJwt(
    token: string | undefined,
    secret: string,
): PortalTokenPayload | null {
    if (!token) return null;
    const raw = token.replace(/^Bearer\s+/i, '').trim();
    const parts = raw.split('.');
    if (parts.length !== 3) return null;

    const [header, payloadB64, sigB64] = parts;
    const expectedSig = base64UrlEncode(
        createHmac('sha256', secret).update(`${header}.${payloadB64}`).digest(),
    );
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return null;
    }

    try {
        const parsed = JSON.parse(base64UrlDecode(payloadB64)) as PortalTokenPayload;
        const now = Math.floor(Date.now() / 1000);
        if (!parsed.email || !parsed.exp || parsed.exp < now) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

export function normalizePortalEmail(email: string): string {
    return (email ?? '').trim().toLowerCase();
}

export function toPublicUser(user: PortalUserRecord): PublicPortalUser {
    return {
        email: user.email,
        name: user.name,
        role: user.role,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
    };
}

export function sanitizePortalLinksInput(
    rawLinks: unknown,
): PortalLinkItem[] | null {
    if (!Array.isArray(rawLinks)) return null;
    const cleaned: PortalLinkItem[] = [];

    for (let i = 0; i < rawLinks.length; i++) {
        const item = rawLinks[i] as Record<string, unknown> | null;
        if (!item || typeof item !== 'object') continue;
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        if (!title || !url) continue;

        // Disallow javascript: URLs
        if (/^\s*javascript:/i.test(url)) continue;

        const id =
            typeof item.id === 'string' && item.id.trim()
                ? item.id.trim().slice(0, 64)
                : `link-${Date.now()}-${i}`;
        const rawLinkVis = typeof item.visibility === 'string' ? item.visibility.toUpperCase() : '';
        const visibility: PortalVisibility =
            rawLinkVis === 'INTERNAL' || rawLinkVis === 'RESTRICTED'
                ? 'INTERNAL'
                : rawLinkVis === 'SERVERS' || rawLinkVis === 'SERVIDORES'
                  ? 'SERVERS'
                  : 'PUBLIC';

        cleaned.push({
            id,
            title: title.slice(0, 80),
            description:
                typeof item.description === 'string' && item.description.trim()
                    ? item.description.trim().slice(0, 220)
                    : undefined,
            url: url.slice(0, 500),
            icon:
                typeof item.icon === 'string' && item.icon.trim()
                    ? item.icon.trim().slice(0, 12)
                    : '🔗',
            color:
                typeof item.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(item.color.trim())
                    ? item.color.trim()
                    : '#6366f1',
            visibility,
            openInNewTab: Boolean(item.openInNewTab),
            order: i + 1,
        });
    }

    return cleaned;
}

export function normalizeWikiSlug(raw: string): string {
    return (raw ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 96);
}

export function sanitizeWikiDocInput(
    payload: Record<string, unknown>,
    existing?: WikiDocItem | null,
    updatedBy?: string,
): WikiDocItem | null {
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    const content =
        typeof payload.content === 'string' ? payload.content.trim() : '';
    if (!title || !content) return null;

    const category =
        typeof payload.category === 'string' && payload.category.trim()
            ? payload.category.trim().slice(0, 80)
            : 'Infraestrutura / Geral';
    const summary =
        typeof payload.summary === 'string' && payload.summary.trim()
            ? payload.summary.trim().slice(0, 260)
            : undefined;
    const rawVis = typeof payload.visibility === 'string' ? payload.visibility.toUpperCase() : '';
    const visibility: PortalVisibility =
        rawVis === 'INTERNAL' || rawVis === 'RESTRICTED'
            ? 'INTERNAL'
            : rawVis === 'SERVERS' || rawVis === 'SERVIDORES'
              ? 'SERVERS'
              : 'PUBLIC';

    const rawTags = Array.isArray(payload.tags)
        ? payload.tags.map((t) => String(t))
        : typeof payload.tags === 'string'
          ? payload.tags.split(',')
          : [];
    const tags = Array.from(
        new Set(
            rawTags
                .map((t) =>
                    t
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .toLowerCase()
                        .replace(/[^a-z0-9-]+/g, '-')
                        .replace(/(^-|-$)/g, '')
                        .slice(0, 32),
                )
                .filter(Boolean),
        ),
    ).slice(0, 12);

    const secrets = Array.isArray(payload.secrets)
        ? payload.secrets
              .filter(
                  (s): s is Record<string, unknown> =>
                      Boolean(s && typeof s === 'object'),
              )
              .map((s) => ({
                  label: typeof s.label === 'string' ? s.label.trim().slice(0, 80) : '',
                  value: typeof s.value === 'string' ? s.value.trim().slice(0, 240) : '',
                  note:
                      typeof s.note === 'string' && s.note.trim()
                          ? s.note.trim().slice(0, 160)
                          : undefined,
              }))
              .filter((s) => Boolean(s.label && s.value))
              .slice(0, 30)
        : undefined;

    const now = new Date().toISOString();
    const rawSlug =
        typeof payload.slug === 'string' && payload.slug.trim()
            ? normalizeWikiSlug(payload.slug)
            : existing?.slug
              ? normalizeWikiSlug(existing.slug)
              : '';
    const source =
        typeof payload.source === 'string' && payload.source.trim()
            ? payload.source.trim().slice(0, 80)
            : existing?.source;

    const id =
        existing?.id ||
        (rawSlug
            ? `doc-${rawSlug}`
            : `doc-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);

    return {
        id,
        ...(rawSlug ? { slug: rawSlug } : {}),
        ...(source ? { source } : {}),
        title: title.slice(0, 120),
        category,
        ...(summary ? { summary } : {}),
        content: content.slice(0, 64000),
        ...(secrets && secrets.length > 0 ? { secrets } : {}),
        tags,
        visibility,
        updatedBy: updatedBy || existing?.updatedBy,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
    };
}

export function sanitizeTiScheduleInput(
    raw: unknown,
    updatedBy?: string,
): TiScheduleConfig | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const cleanStr = (v: unknown, max = 120, fallback = ''): string =>
        typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fallback;

    const regular: TiScheduleRegularRow[] = Array.isArray(obj.regular)
        ? obj.regular
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .map((r) => ({
                  shift: cleanStr(r.shift, 60),
                  monday: cleanStr(r.monday, 80, '—'),
                  tuesday: cleanStr(r.tuesday, 80, '—'),
                  wednesday: cleanStr(r.wednesday, 80, '—'),
                  thursday: cleanStr(r.thursday, 80, '—'),
                  friday: cleanStr(r.friday, 80, '—'),
              }))
              .filter((r) => Boolean(r.shift))
              .slice(0, 12)
        : [];

    if (regular.length === 0) return null;

    const vacations: TiScheduleVacationRow[] = Array.isArray(obj.vacations)
        ? obj.vacations
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .map((r) => ({
                  member: cleanStr(r.member, 80),
                  morning: cleanStr(r.morning, 80, '—'),
                  afternoon: cleanStr(r.afternoon, 80, '—'),
                  night: cleanStr(r.night, 80, '—'),
                  special: Boolean(r.special),
              }))
              .filter((r) => Boolean(r.member))
              .slice(0, 30)
        : [];

    const fridayRotation: TiScheduleFridayRow[] = Array.isArray(obj.fridayRotation)
        ? obj.fridayRotation
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .map((r) => ({
                  date: cleanStr(r.date, 30),
                  member: cleanStr(r.member, 80),
              }))
              .filter((r) => Boolean(r.date && r.member))
              .slice(0, 60)
        : [];

    const notes: string[] = Array.isArray(obj.notes)
        ? obj.notes
              .map((n) => cleanStr(n, 300))
              .filter(Boolean)
              .slice(0, 20)
        : typeof obj.notes === 'string'
          ? obj.notes
                .split('\n')
                .map((n) => n.trim().slice(0, 300))
                .filter(Boolean)
                .slice(0, 20)
          : [];

    return {
        sector: cleanStr(obj.sector, 80, 'Coordenação de TIC'),
        period: cleanStr(obj.period, 80, 'Escala Atual'),
        validUntil: cleanStr(obj.validUntil, 40, 'Indeterminado'),
        regular,
        vacations,
        fridayRotation,
        notes,
        updatedBy,
        updatedAt: new Date().toISOString(),
    };
}

export function renderTiScheduleMarkdown(schedule: TiScheduleConfig): string {
    const lines: string[] = [];
    lines.push(`# Escala de Trabalho – ${schedule.period}`);
    lines.push('');
    lines.push(`> ⚠️ **Vigência:** Até ${schedule.validUntil} | **Setor:** ${schedule.sector}`);
    lines.push('');
    lines.push('## 📅 Horários Semanais (Período Regular)');
    lines.push('| Horário | Segunda | Terça | Quarta | Quinta | Sexta |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const r of schedule.regular) {
        lines.push(`| **${r.shift}** | ${r.monday} | ${r.tuesday} | ${r.wednesday} | ${r.thursday} | ${r.friday} |`);
    }

    if (schedule.vacations.length > 0) {
        lines.push('');
        lines.push('## 🏖️ Escalas de Substituição (Férias)');
        lines.push('| Ausência / Cenário | Manhã | Tarde | Noite (15h-21h) |');
        lines.push('| --- | --- | --- | --- |');
        for (const v of schedule.vacations) {
            lines.push(`| **${v.member}** | ${v.morning} | ${v.afternoon} | ${v.night} |`);
        }
    }

    if (schedule.fridayRotation.length > 0) {
        lines.push('');
        lines.push('## 🔄 Rodízio de Sextas-feiras (Noite)');
        lines.push('| Data | Servidor Responsável |');
        lines.push('| --- | --- |');
        for (const f of schedule.fridayRotation) {
            lines.push(`| ${f.date} | ${f.member} |`);
        }
    }

    if (schedule.notes.length > 0) {
        lines.push('');
        lines.push('## Observações');
        for (const n of schedule.notes) {
            lines.push(`- ${n}`);
        }
    }

    return lines.join('\n');
}

export function buildTiScheduleWikiDoc(
    schedule: TiScheduleConfig,
    existing?: WikiDocItem,
): WikiDocItem {
    const now = new Date().toISOString();
    const content = renderTiScheduleMarkdown(schedule);
    return {
        id: existing?.id || `doc-${TI_SCHEDULE_WIKI_SLUG}`,
        slug: TI_SCHEDULE_WIKI_SLUG,
        source: 'portal:schedule',
        title: `Escala de Trabalho – ${schedule.period}`.slice(0, 120),
        category: 'Gestão / Escala TI',
        summary: `Escala de trabalho da ${schedule.sector} (${schedule.period}, vigente até ${schedule.validUntil}): horários regulares, substituições de férias e rodízio de sextas-feiras.`,
        content,
        tags: ['escala', 'plantao', 'ferias', 'rodizio', 'horarios', 'equipe-ti', 'gestao'],
        visibility: 'INTERNAL',
        updatedBy: schedule.updatedBy || existing?.updatedBy,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
    };
}
