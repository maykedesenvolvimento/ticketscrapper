---
name: ticketscrapper-architecture
description: Guia de arquitetura para criar novos endpoints, entidades SQLite/TypeORM e telas estáticas no ticketscrapper (NestJS 11 + TypeORM + SQLite + Playwright) sem precisar ler outros módulos.
---

# ticketscrapper — Arquitetura e Padrões

**Stack:** NestJS 11, Express (serve arquivos estáticos de `public/` via `useStaticAssets`), SQLite (`better-sqlite3` em `data/tickets.sqlite`) via TypeORM 0.3 (`synchronize: true`), `playwright` 1.58, `@nestjs/schedule` 6, `@nestjs/config` (`src/config/configuration.ts`). Não há auth/guards nem `ValidationPipe` global configurados.

**Estrutura:**
- `src/main.ts` (CORS + static assets em `public/`, porta `PORT ?? 3000`)
- `src/app.module.ts` (`TypeOrmModule.forRoot` com lista explícita de `entities`)
- `src/tickets/` (`ticket.entity.ts`, `tickets.controller.ts`, `tickets.service.ts`, `tickets.module.ts`, `sync.scheduler.ts`, `*.spec.ts`)
- `src/scraper/` (`scraper.module.ts`, `scraper.service.ts`, `scraper.scheduler.ts`, `scraper.service.spec.ts`)
- `public/` (interface HTML/JS servida pelo Express)

**Novo Endpoint:**
1. **Entity (se nova tabela):** crie `<nome>.entity.ts` com `@Entity()`, `@PrimaryColumn()` / `@Column()`, adicione em `entities: [...]` no `TypeOrmModule.forRoot` (`src/app.module.ts`) e em `TypeOrmModule.forFeature([...])` no módulo.
2. **Service:** injete `@InjectRepository(Entidade)` em `<recurso>.service.ts`.
3. **Controller:** adicione rotas em `<recurso>.controller.ts` com `@Controller()`, `@Get()` / `@Post()`, `@Param()` / `@Body()`, `@HttpCode()`.
4. **Módulo:** registre em `<recurso>.module.ts` e importe em `src/app.module.ts`.

**Nova Tela / UI:** adicione ou atualize os arquivos estáticos em `public/` consumindo a API REST via `fetch`.

**Comandos:** `yarn start:dev` | `yarn build` | `yarn lint` | `yarn format` | `yarn test` | `yarn test:scraper` | `yarn test:tickets`
