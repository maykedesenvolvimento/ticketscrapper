import {
    hashPasswordScrypt,
    sanitizePortalLinksInput,
    sanitizeWikiDocInput,
    signPortalJwt,
    verifyPasswordScrypt,
    verifyPortalJwt,
} from './portal.service';

describe('portal.service — auth, links & Wiki docs', () => {
    it('hashes and verifies passwords with scrypt (AgidevOS compatible format)', () => {
        const hash = hashPasswordScrypt('S3nhaForte!2026');
        expect(hash.split(':')).toHaveLength(2);
        expect(verifyPasswordScrypt('S3nhaForte!2026', hash)).toBe(true);
        expect(verifyPasswordScrypt('senha-errada', hash)).toBe(false);
    });

    it('signs and verifies HS256 JWT tokens and rejects tampered or expired ones', () => {
        const secret = 'unit-test-secret';
        const token = signPortalJwt(
            { email: 'mayke@agidevsolucoes.com.br', name: 'Mayke', role: 'ADMIN' },
            secret,
            3600,
        );
        const payload = verifyPortalJwt(`Bearer ${token}`, secret);
        expect(payload).toMatchObject({
            email: 'mayke@agidevsolucoes.com.br',
            name: 'Mayke',
            role: 'ADMIN',
        });

        expect(verifyPortalJwt(token, 'wrong-secret')).toBeNull();
        const expired = signPortalJwt(
            { email: 'mayke@agidevsolucoes.com.br', name: 'Mayke', role: 'ADMIN' },
            secret,
            -10,
        );
        expect(verifyPortalJwt(expired, secret)).toBeNull();
    });

    it('sanitizes portal links and blocks javascript: URLs', () => {
        const links = sanitizePortalLinksInput([
            {
                id: 'tv',
                title: 'Chamados TV',
                url: '/tv.html',
                icon: '📺',
                color: '#3b82f6',
                visibility: 'PUBLIC',
            },
            {
                id: 'bad',
                title: 'XSS',
                url: 'javascript:alert(1)',
            },
            {
                id: 'switches',
                title: 'Gerência Switches',
                url: 'https://10.0.0.2',
                visibility: 'INTERNAL',
                openInNewTab: true,
            },
        ]);

        expect(links).toHaveLength(2);
        expect(links?.[0].url).toBe('/tv.html');
        expect(links?.[1].visibility).toBe('INTERNAL');
    });

    it('sanitizes internal Wiki docs with switch credentials', () => {
        const doc = sanitizeWikiDocInput(
            {
                title: 'Switches Bloco A',
                category: 'Rede / Switches',
                content: 'Acesso SSH na VLAN de gerência 99.',
                visibility: 'INTERNAL',
                tags: 'Switch, VLAN 99',
                secrets: [
                    { label: 'Core SW01 (admin)', value: 'secret-123', note: '10.0.99.2' },
                ],
            },
            null,
            'Mayke',
        );

        expect(doc).not.toBeNull();
        expect(doc?.visibility).toBe('INTERNAL');
        expect(doc?.tags).toEqual(['switch', 'vlan-99']);
        expect(doc?.secrets).toHaveLength(1);
    });
});
