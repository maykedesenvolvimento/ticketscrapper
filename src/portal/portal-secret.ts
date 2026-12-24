import { randomBytes } from 'node:crypto';

/** Valor que já esteve publicado no repositório: nunca pode assinar logins. */
const LEAKED_SECRET = 'cticptu-portal-jwt-secret-v1';

const processSecret = randomBytes(32).toString('hex');

/**
 * Chave que assina os logins do portal. Sem uma chave própria configurada, usa uma
 * aleatória do processo: nenhum token forjado é aceito e a API pública segue no ar.
 */
export function getPortalJwtSecret(
    env: NodeJS.ProcessEnv = process.env,
): string {
    const secret = env.PORTAL_JWT_SECRET?.trim();
    return secret && secret !== LEAKED_SECRET ? secret : processSecret;
}
