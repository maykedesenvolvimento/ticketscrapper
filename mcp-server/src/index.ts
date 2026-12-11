import * as readline from 'readline';
import { CticApiClient } from './api-client';
import { handleJsonRpcMessage, type JsonRpcRequest } from './server';

const client = new CticApiClient();

const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
});

rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const res = await handleJsonRpcMessage(req, client);
        if (res) {
            process.stdout.write(`${JSON.stringify(res)}\n`);
        }
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stdout.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: `Parse error: ${msg}` },
            })}\n`,
        );
    }
});
