# Servidor MCP — CTIC PTU Wiki

Servidor MCP local (`stdio`, zero dependências externas) para gerenciar artigos, manuais, planilhas e base de conhecimento da Wiki do CTIC Paracatu diretamente pelo chat do Antigravity.

## Build

```bash
npm run build:mcp
```

Gera `mcp-server/dist/index.js`.

## Configuração no `mcp_config.json`

Cole no seu `mcp_config.json` (ajuste o caminho absoluto e a chave `CTIC_MCP_API_KEY` ou e-mail/senha de operador TI):

```json
{
  "mcpServers": {
    "cticptu-wiki": {
      "command": "node",
      "args": [
        "/Users/maykesantos/Desktop/Projects/AgiDev/CticPtu/mcp-server/dist/index.js"
      ],
      "env": {
        "CTIC_API_URL": "https://5ihj2cq56mcnohqkbz64ih5zu40ymqxe.lambda-url.sa-east-1.on.aws",
        "CTIC_MCP_API_KEY": "sua-chave-secreta-aqui"
      }
    }
  }
}
```

> Alternativa sem `CTIC_MCP_API_KEY`: informe `CTIC_API_EMAIL` e `CTIC_API_PASSWORD` no `env` para login automático com refresh de JWT.
