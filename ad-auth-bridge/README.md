# AD Auth Bridge — CTIC Paracatu (IFTM)

Micro-serviço local (zero dependências externas) que autentica usuários diretamente no Active Directory do Campus Paracatu (`srv-ptu-dc.iftm.edu.br` • `ldaps://192.168.1.252:636` • `DC=iftm,DC=edu,DC=br`) e classifica automaticamente:
- **`STAFF`** (Equipe TI): membros dos grupos configurados em `AD_TI_GROUPS` ou `AD_TI_USERS` → acesso ao cofre restrito, senhas, switches e edição.
- **`SERVER`** (Servidor IFTM): demais usuários válidos no AD → acesso autenticado à Wiki sem acesso a senhas/cofre/edição.

## 1. Testar direto da rede do campus (mesmo sem ingressar no domínio)

```bash
npm run test:ad
```

O comando pede seu usuário e senha AD (com entrada oculta) e mostra `name`, `email`, `groups` (`memberOf`) e o `role` calculado.

## 2. Subir o bridge no campus + Cloudflare Tunnel (custo R$ 0)

```bash
npm run build:ad-bridge
AD_BRIDGE_SECRET="gere-um-segredo-forte" node ad-auth-bridge/dist/server.js
```

Em outro terminal (ou serviço systemd/Windows no servidor do CPD):

```bash
cloudflared tunnel --url http://127.0.0.1:3080
```

Configure `AD_BRIDGE_URL` (URL HTTPS do túnel) e `AD_BRIDGE_SECRET` na Lambda `cticptu-backend-prod-api`.
