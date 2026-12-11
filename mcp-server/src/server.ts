import { CticApiClient } from './api-client';
import { executeMcpTool, MCP_TOOLS } from './tools';

export interface JsonRpcRequest {
    jsonrpc: '2.0';
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
    jsonrpc: '2.0';
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string };
}

export async function handleJsonRpcMessage(
    req: JsonRpcRequest,
    client: CticApiClient,
): Promise<JsonRpcResponse | null> {
    if (req.id === undefined) {
        return null; // notification
    }
    const id = req.id ?? null;

    switch (req.method) {
        case 'initialize':
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: '2024-11-05',
                    capabilities: { tools: {} },
                    serverInfo: {
                        name: 'cticptu-wiki-mcp',
                        version: '1.0.0',
                    },
                },
            };

        case 'ping':
            return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
            return {
                jsonrpc: '2.0',
                id,
                result: { tools: MCP_TOOLS },
            };

        case 'tools/call': {
            const params = req.params ?? {};
            const toolName = String(params.name ?? '');
            const toolArgs =
                params.arguments && typeof params.arguments === 'object'
                    ? (params.arguments as Record<string, unknown>)
                    : {};
            const result = await executeMcpTool(toolName, toolArgs, client);
            return { jsonrpc: '2.0', id, result };
        }

        default:
            return {
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Method not found: ${req.method}` },
            };
    }
}
