import { CticApiClient } from '../../mcp-server/src/api-client';
import { handleJsonRpcMessage } from '../../mcp-server/src/server';

describe('MCP Server JSON-RPC', () => {
    it('responds to initialize and tools/list with all 8 tools', async () => {
        const client = new CticApiClient({ apiBaseUrl: 'http://localhost:3000', apiKey: 'k' });
        const init = await handleJsonRpcMessage(
            { jsonrpc: '2.0', id: 1, method: 'initialize' },
            client,
        );
        expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
            'cticptu-wiki-mcp',
        );

        const list = await handleJsonRpcMessage(
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
            client,
        );
        const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
        expect(tools.map((t) => t.name)).toEqual(
            expect.arrayContaining([
                'ctic_list_docs',
                'ctic_get_doc',
                'ctic_upsert_doc',
                'ctic_delete_doc',
                'ctic_search_knowledge',
                'ctic_upsert_table',
                'ctic_import_dokuwiki',
                'ctic_import_spreadsheet',
            ]),
        );
    });
});
