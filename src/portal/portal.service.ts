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
export const PORTAL_USER_PREFIX = '__USER__#';
export const WIKI_DOC_PREFIX = '__WIKI_DOC__#';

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
