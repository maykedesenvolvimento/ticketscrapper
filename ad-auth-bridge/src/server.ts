import { timingSafeEqual } from 'crypto';
import * as http from 'http';
import { authenticateAdUser, type AdClientConfig } from './ldap-client';

function getConfigFromEnv(): AdClientConfig & { port: number; bridgeSecret: string } {
    return {
        ldapUrl: process.env.AD_LDAP_URL || 'ldaps://192.168.1.252:636',
        domain: process.env.AD_DOMAIN || 'iftm.edu.br',
        baseDn: process.env.AD_BASE_DN || 'DC=iftm,DC=edu,DC=br',
        tiGroups: (process.env.AD_TI_GROUPS || 'CTIC,DTIC,Domain Admins')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        tiUsers: (process.env.AD_TI_USERS || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        rejectUnauthorized: process.env.AD_TLS_REJECT_UNAUTHORIZED === 'true',
        port: Number(process.env.AD_BRIDGE_PORT || 3080),
        bridgeSecret: (process.env.AD_BRIDGE_SECRET || '').trim(),
    };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
}

function isAuthorized(req: http.IncomingMessage, secret: string): boolean {
    if (!secret) return true;
    const provided = String(req.headers['x-bridge-secret'] ?? '').trim();
    if (!provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(secret);
    return a.length === b.length && timingSafeEqual(a, b);
}

const cfg = getConfigFromEnv();

const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = (req.url ?? '/').split('?')[0];

    if (method === 'GET' && url === '/health') {
        return sendJson(res, 200, {
            ok: true,
            service: 'cticptu-ad-auth-bridge',
            ldapUrl: cfg.ldapUrl,
            domain: cfg.domain,
            tiGroups: cfg.tiGroups,
        });
    }

    if (method === 'POST' && url === '/ad/verify') {
        if (!isAuthorized(req, cfg.bridgeSecret)) {
            return sendJson(res, 401, { ok: false, message: 'Unauthorized bridge request' });
        }

        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        let body: { username?: string; email?: string; password?: string };
        try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
            return sendJson(res, 400, { ok: false, message: 'Invalid JSON' });
        }

        const identifier = String(body.username ?? body.email ?? '').trim();
        const password = String(body.password ?? '');
        if (!identifier || !password) {
            return sendJson(res, 400, { ok: false, message: 'Missing username or password' });
        }

        try {
            const user = await authenticateAdUser(identifier, password, cfg);
            if (!user) {
                return sendJson(res, 401, { ok: false, message: 'Credenciais AD inválidas.' });
            }
            return sendJson(res, 200, {
                ok: true,
                user: {
                    email: user.email,
                    name: user.name,
                    username: user.username,
                    role: user.role,
                    groups: user.groups,
                    authProvider: 'AD',
                },
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error('[ad-auth-bridge] LDAP error:', msg);
            return sendJson(res, 502, { ok: false, message: 'Falha ao consultar AD do campus.' });
        }
    }

    return sendJson(res, 404, { ok: false, message: 'Not Found' });
});

server.listen(cfg.port, '127.0.0.1', () => {
    console.log(
        `[ad-auth-bridge] listening on http://127.0.0.1:${cfg.port} -> ${cfg.ldapUrl} (${cfg.baseDn})`,
    );
});
