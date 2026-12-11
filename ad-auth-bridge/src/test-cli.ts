import * as readline from 'readline';
import { authenticateAdUser } from './ldap-client';

function prompt(question: string, hidden = false): Promise<string> {
    return new Promise((resolve) => {
        if (!hidden) {
            const rl = readline.createInterface({
                input: process.stdin,
                output: process.stdout,
            });
            rl.question(question, (ans) => {
                rl.close();
                resolve(ans.trim());
            });
            return;
        }
        process.stdout.write(question);
        const stdin = process.stdin;
        stdin.resume();
        if (stdin.isTTY) stdin.setRawMode(true);
        let value = '';
        const onData = (buf: Buffer) => {
            const ch = buf.toString('utf8');
            if (ch === '\r' || ch === '\n') {
                if (stdin.isTTY) stdin.setRawMode(false);
                stdin.pause();
                stdin.removeListener('data', onData);
                process.stdout.write('\n');
                resolve(value);
            } else if (ch === '\u0003') {
                if (stdin.isTTY) stdin.setRawMode(false);
                process.exit(1);
            } else if (ch === '\u007f' || ch === '\b') {
                value = value.slice(0, -1);
            } else {
                value += ch;
            }
        };
        stdin.on('data', onData);
    });
}

async function main() {
    const ldapUrl = process.env.AD_LDAP_URL || 'ldaps://192.168.1.252:636';
    const domain = process.env.AD_DOMAIN || 'iftm.edu.br';
    const baseDn = process.env.AD_BASE_DN || 'DC=iftm,DC=edu,DC=br';
    const tiGroups = (process.env.AD_TI_GROUPS || 'CTIC,DTIC,Domain Admins')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    console.log(`\n🔌 Teste AD IFTM — ${ldapUrl} (${baseDn})`);
    const username = process.argv[2] || (await prompt('Usuário AD (ex: mayke ou mayke@iftm.edu.br): '));
    const password = await prompt('Senha AD (oculta): ', true);

    const user = await authenticateAdUser(username, password, {
        ldapUrl,
        domain,
        baseDn,
        tiGroups,
    });

    if (!user) {
        console.error('❌ Autenticação falhou (usuário ou senha inválidos).');
        process.exit(1);
    }

    console.log('\n✅ Autenticado no AD com sucesso!');
    console.log(JSON.stringify(user, null, 2));
}

main().catch((err) => {
    console.error('❌ Erro ao conectar no AD:', err instanceof Error ? err.message : err);
    process.exit(1);
});
