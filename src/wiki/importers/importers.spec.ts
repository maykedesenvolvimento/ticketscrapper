import { convertDokuWikiDocument, dokuWikiToMarkdown } from './dokuwiki.converter';
import { convertSpreadsheetBuffer, parseCsvRows } from './spreadsheet.converter';

describe('Wiki Importers (DokuWiki & Spreadsheets)', () => {
    it('converts DokuWiki headings, formatting, links, code blocks and tables to Markdown', () => {
        const raw = [
            '====== Manual Eduroam ======',
            'Acesse https://portal.iftm.edu.br e use //credenciais institucionais//.',
            '  * Item 1 com **negrito** e \'\'codigo\'\'',
            '  - Passo ordenado',
            '[[https://wiki.iftm.edu.br|Wiki Oficial]]',
            '<code bash>',
            'nmcli connection up eduroam',
            '</code>',
            '^ Bloco ^ VLAN ^',
            '| Predio A | 10 |',
        ].join('\n');

        const { markdown, firstHeading } = dokuWikiToMarkdown(raw);
        expect(firstHeading).toBe('Manual Eduroam');
        expect(markdown).toContain('# Manual Eduroam');
        expect(markdown).toContain('https://portal.iftm.edu.br');
        expect(markdown).toContain('*credenciais institucionais*');
        expect(markdown).toContain('- Item 1 com **negrito** e `codigo`');
        expect(markdown).toContain('[Wiki Oficial](https://wiki.iftm.edu.br)');
        expect(markdown).toContain('```bash\nnmcli connection up eduroam\n```');
        expect(markdown).toContain('| Bloco | VLAN |\n| --- | --- |\n| Predio A | 10 |');

        const doc = convertDokuWikiDocument(raw, {
            filePath: '/tmp/redes/eduroam.txt',
            namespace: 'redes:wifi',
            visibility: 'PUBLIC',
        });
        expect(doc.slug).toBe('dokuwiki-redes-wifi-eduroam');
        expect(doc.category).toBe('redes / wifi');
        expect(doc.visibility).toBe('PUBLIC');
    });

    it('strips ~~NOTOC~~, redacts <decrypt> tags, rewrites internal links and resolves media URLs', () => {
        const raw = [
            '~~NOTOC~~',
            '====== Switch cpd-sw01 ======',
            'Documentação do switch principal do CPD.',
            '^ Usuário ^ Senha ^',
            '| admin | <decrypt>U2FsdGVkX1/secret</decrypt> |',
            'Veja [[:infra:rede:switches:start|Mapa de Switches]] e {{bypass.png?600|Tela}} e {{:infra:gestao:escala.pdf|PDF}}.',
        ].join('\n');

        const doc = convertDokuWikiDocument(raw, {
            filePath: '/tmp/infra/rede/switches/cpd-sw01.txt',
            namespace: 'infra/rede/switches',
            category: 'Rede / Switches',
            visibility: 'INTERNAL',
            mediaBaseUrl: '/wiki-media',
        });

        expect(doc.content).not.toContain('~~NOTOC~~');
        expect(doc.content).not.toContain('U2FsdGVkX1/secret');
        expect(doc.content).toContain('senha protegida no DokuWiki');
        expect(doc.content).toContain('[Mapa de Switches](/wiki.html?tab=docs&q=switches)');
        expect(doc.content).toContain('![Tela](/wiki-media/infra/rede/switches/bypass.png)');
        expect(doc.content).toContain('[PDF](/wiki-media/infra/gestao/escala.pdf)');
        expect(doc.summary).toContain('Documentação do switch principal do CPD.');
    });

    it('parses CSV with semicolon/BOM and converts to RESTRICTED/INTERNAL Markdown table', () => {
        const csv = '\uFEFFSwitch;IP;Senha\nSW-Core;10.0.0.1;segredo123\nSW-Lab;10.0.0.2;segredo456\n';
        const rows = parseCsvRows(csv);
        expect(rows).toHaveLength(3);
        expect(rows[1]).toEqual(['SW-Core', '10.0.0.1', 'segredo123']);

        const docs = convertSpreadsheetBuffer(Buffer.from(csv, 'utf8'), {
            filePath: 'switches_campus.csv',
            visibility: 'RESTRICTED',
            tags: ['switches', 'rede'],
        });
        expect(docs).toHaveLength(1);
        expect(docs[0].slug).toBe('sheet-switches-campus');
        expect(docs[0].visibility).toBe('INTERNAL');
        expect(docs[0].content).toContain('| Switch | IP | Senha |');
        expect(docs[0].content).toContain('| SW-Core | 10.0.0.1 | segredo123 |');
    });
});
