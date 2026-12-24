import { getPortalJwtSecret } from './portal-secret';
import { signPortalJwt, verifyPortalJwt } from './portal.service';

describe('getPortalJwtSecret', () => {
    const user = { email: 'a@exemplo.test', name: 'A', role: 'ADMIN' as const };
    const leaked = 'cticptu-portal-jwt-secret-v1';

    it('usa a chave configurada', () => {
        expect(getPortalJwtSecret({ PORTAL_JWT_SECRET: 'chave-propria' })).toBe(
            'chave-propria',
        );
    });

    it.each([undefined, '', '  ', leaked])(
        'recusa token assinado com a chave publicada quando a configuração é %p',
        (value) => {
            const secret = getPortalJwtSecret({ PORTAL_JWT_SECRET: value });
            const forged = `Bearer ${signPortalJwt(user, leaked)}`;
            expect(verifyPortalJwt(forged, secret)).toBeNull();
            const valid = `Bearer ${signPortalJwt(user, secret)}`;
            expect(verifyPortalJwt(valid, secret)?.email).toBe(user.email);
        },
    );
});
