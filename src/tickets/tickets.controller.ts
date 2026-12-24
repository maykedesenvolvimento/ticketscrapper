import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    Header,
    Headers,
    HttpCode,
    HttpStatus,
    NotFoundException,
    Optional,
    Param,
    Post,
    Put,
    Query,
    UnauthorizedException,
} from '@nestjs/common';
import { TicketsService } from './tickets.service';
import { ScraperService, type ScrapeOptions } from '../scraper/scraper.service';
import { Ticket } from './ticket.entity';
import {
    type DynamoTicketItem,
    TicketsDynamoDbRepository,
} from './tickets-dynamodb.repository';
import {
    buildWikiCatalog,
    renderWikiMarkdown,
    sanitizeSolutionInput,
} from '../wiki/wiki.service';
import {
    DEFAULT_PORTAL_LINKS,
    hashPasswordScrypt,
    normalizePortalEmail,
    PORTAL_USER_PREFIX,
    sanitizePortalLinksInput,
    sanitizeWikiDocInput,
    signPortalJwt,
    toPublicUser,
    verifyPasswordScrypt,
    verifyPortalJwt,
} from '../portal/portal.service';
import { getPortalJwtSecret } from '../portal/portal-secret';

@Controller()
export class TicketsController {
    private readonly jwtSecret = getPortalJwtSecret();

    constructor(
        private readonly ticketsService: TicketsService,
        private readonly scraperService: ScraperService,
        @Optional()
        private readonly dynamoRepo?: TicketsDynamoDbRepository,
    ) { }

    private getAuth(authHeader?: string) {
        return verifyPortalJwt(authHeader, this.jwtSecret);
    }

    private requireAuth(authHeader?: string) {
        const user = this.getAuth(authHeader);
        if (!user) throw new UnauthorizedException('Faça login para continuar.');
        return user;
    }

    private requireAdmin(authHeader?: string) {
        const user = this.requireAuth(authHeader);
        if (user.role !== 'ADMIN') {
            throw new ForbiddenException('Acesso restrito a administradores.');
        }
        return user;
    }

    @Post('auth/login')
    @HttpCode(HttpStatus.OK)
    async login(@Body() body: Record<string, unknown>) {
        const email = normalizePortalEmail(String(body?.email ?? ''));
        const password = String(body?.password ?? '');
        if (!email || !password) {
            throw new BadRequestException('Informe e-mail e senha.');
        }
        const user = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.getPortalUser(email)
            : null;
        if (!user || !verifyPasswordScrypt(password, user.passwordHash)) {
            throw new UnauthorizedException('Credenciais inválidas.');
        }
        return {
            token: signPortalJwt(user, this.jwtSecret),
            user: toPublicUser(user),
        };
    }

    @Get('auth/me')
    me(@Headers('authorization') authHeader?: string) {
        const user = this.requireAuth(authHeader);
        return { user: { email: user.email, name: user.name, role: user.role } };
    }

    @Get('portal/links')
    async getPortalLinks(@Headers('authorization') authHeader?: string) {
        const authUser = this.getAuth(authHeader);
        const allLinks = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.getPortalLinks()
            : [...DEFAULT_PORTAL_LINKS];
        return {
            links: authUser
                ? allLinks
                : allLinks.filter((l) => l.visibility !== 'INTERNAL'),
            authenticated: Boolean(authUser),
        };
    }

    @Put('portal/links')
    async savePortalLinks(
        @Headers('authorization') authHeader: string | undefined,
        @Body() body: Record<string, unknown>,
    ) {
        this.requireAuth(authHeader);
        const links = sanitizePortalLinksInput(body?.links ?? body);
        if (!links || links.length === 0) {
            throw new BadRequestException('Envie ao menos um link válido.');
        }
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException('DynamoDB desabilitado.');
        }
        return { links: await this.dynamoRepo.savePortalLinks(links) };
    }

    @Get('wiki/docs')
    async listWikiDocs(@Headers('authorization') authHeader?: string) {
        const authUser = this.getAuth(authHeader);
        const allDocs = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.listWikiDocs()
            : [];
        const internalDocsCount = allDocs.filter(
            (d) => d.visibility === 'INTERNAL',
        ).length;
        return {
            docs: authUser
                ? allDocs
                : allDocs.filter((d) => d.visibility !== 'INTERNAL'),
            internalDocsCount,
            authenticated: Boolean(authUser),
        };
    }

    @Post('wiki/docs')
    async createWikiDoc(
        @Headers('authorization') authHeader: string | undefined,
        @Body() body: Record<string, unknown>,
    ) {
        const authUser = this.requireAuth(authHeader);
        const doc = sanitizeWikiDocInput(body ?? {}, null, authUser.name);
        if (!doc) {
            throw new BadRequestException('Título e conteúdo são obrigatórios.');
        }
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException('DynamoDB desabilitado.');
        }
        return this.dynamoRepo.saveWikiDoc(doc);
    }

    @Put('wiki/docs/:id')
    async updateWikiDoc(
        @Headers('authorization') authHeader: string | undefined,
        @Param('id') id: string,
        @Body() body: Record<string, unknown>,
    ) {
        const authUser = this.requireAuth(authHeader);
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException('DynamoDB desabilitado.');
        }
        const existing = await this.dynamoRepo.getWikiDoc(id);
        if (!existing) {
            throw new NotFoundException(`Documento ${id} não encontrado.`);
        }
        const doc = sanitizeWikiDocInput(body ?? {}, existing, authUser.name);
        if (!doc) {
            throw new BadRequestException('Título e conteúdo são obrigatórios.');
        }
        return this.dynamoRepo.saveWikiDoc(doc);
    }

    @Delete('wiki/docs/:id')
    async deleteWikiDoc(
        @Headers('authorization') authHeader: string | undefined,
        @Param('id') id: string,
    ) {
        this.requireAuth(authHeader);
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException('DynamoDB desabilitado.');
        }
        await this.dynamoRepo.deleteWikiDoc(id);
        return { deleted: true, id };
    }

    @Get('admin/users')
    async listUsers(@Headers('authorization') authHeader?: string) {
        this.requireAdmin(authHeader);
        const users = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.listPortalUsers()
            : [];
        return { users: users.map(toPublicUser) };
    }

    @Post('admin/users')
    async createUser(
        @Headers('authorization') authHeader: string | undefined,
        @Body() body: Record<string, unknown>,
    ) {
        this.requireAdmin(authHeader);
        const email = normalizePortalEmail(String(body?.email ?? ''));
        const name = String(body?.name ?? '').trim();
        const password = String(body?.password ?? '');
        const role = body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF';
        if (!email || !email.includes('@') || !name || password.length < 6) {
            throw new BadRequestException(
                'Informe nome, e-mail válido e senha com ao menos 6 caracteres.',
            );
        }
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException('DynamoDB desabilitado.');
        }
        const now = new Date().toISOString();
        const existing = await this.dynamoRepo.getPortalUser(email);
        const saved = await this.dynamoRepo.savePortalUser({
            id: `${PORTAL_USER_PREFIX}${email}`,
            email,
            name: name.slice(0, 80),
            role,
            passwordHash: hashPasswordScrypt(password),
            createdAt: existing?.createdAt || now,
            updatedAt: now,
        });
        return { user: toPublicUser(saved) };
    }

    @Delete('admin/users/:email')
    async deleteUser(
        @Headers('authorization') authHeader: string | undefined,
        @Param('email') rawEmail: string,
    ) {
        const authUser = this.requireAdmin(authHeader);
        const email = normalizePortalEmail(rawEmail);
        if (!email || email === authUser.email) {
            throw new BadRequestException(
                'Não é possível remover o próprio usuário logado.',
            );
        }
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException('DynamoDB desabilitado.');
        }
        await this.dynamoRepo.deletePortalUser(email);
        return { deleted: true, email };
    }

    /** GET /tickets — all persisted tickets */
    @Get('tickets')
    findAll(): Promise<Ticket[]> {
        return this.ticketsService.findAll();
    }

    /** GET /tickets/sync-status — latest sync metadata for TV watchdog */
    @Get('tickets/sync-status')
    async syncStatus() {
        const syncMeta = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.getSyncMeta()
            : null;
        return { ok: true, syncMeta };
    }

    /** GET /wiki — anonymized knowledge-base catalog grouped by service */
    @Get('wiki')
    async getWiki(
        @Query('q') q?: string,
        @Query('category') category?: string,
        @Query('tag') tag?: string,
        @Query('onlyDocumented') onlyDocumented?: string,
    ) {
        const tickets = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.findAll()
            : ((await this.ticketsService.findAll()) as unknown as DynamoTicketItem[]);
        return buildWikiCatalog(tickets, {
            q,
            category,
            tag,
            onlyDocumented: onlyDocumented === 'true',
        });
    }

    /** GET /wiki/export — export anonymized Wiki as Markdown */
    @Get('wiki/export')
    @Header('Content-Type', 'text/markdown; charset=utf-8')
    @Header('Content-Disposition', 'attachment; filename="wiki-ctic-paracatu.md"')
    async exportWiki(
        @Query('q') q?: string,
        @Query('category') category?: string,
        @Query('tag') tag?: string,
        @Query('onlyDocumented') onlyDocumented?: string,
    ): Promise<string> {
        const tickets = this.dynamoRepo?.isEnabled()
            ? await this.dynamoRepo.findAll()
            : ((await this.ticketsService.findAll()) as unknown as DynamoTicketItem[]);
        const catalog = buildWikiCatalog(tickets, {
            q,
            category,
            tag,
            onlyDocumented: onlyDocumented === 'true',
        });
        return renderWikiMarkdown(catalog);
    }

    /** PUT /tickets/:id/solution — record applied solution & category tags */
    @Put('tickets/:id/solution')
    async saveSolution(
        @Headers('authorization') authHeader: string | undefined,
        @Param('id') id: string,
        @Body() body: Record<string, unknown>,
    ) {
        const authUser = this.requireAuth(authHeader);
        const solution = sanitizeSolutionInput({
            ...(body ?? {}),
            updatedBy: body?.updatedBy || authUser.name,
        });
        if (!solution) {
            throw new BadRequestException(
                'Campo "summary" da solução é obrigatório.',
            );
        }
        if (!this.dynamoRepo?.isEnabled()) {
            throw new BadRequestException(
                'DynamoDB precisa estar habilitado para salvar soluções na Wiki.',
            );
        }
        const updated = await this.dynamoRepo.saveSolution(id, solution);
        if (!updated) {
            throw new NotFoundException(`Ticket ${id} not found`);
        }
        return updated;
    }

    /** GET /tickets/:id — single ticket */
    @Get('tickets/:id')
    findOne(@Param('id') id: string): Promise<Ticket> {
        return this.ticketsService.findOne(id);
    }

    /** POST /tickets/scrape — trigger an on-demand scrape (active or historical) */
    @Post('tickets/scrape')
    @HttpCode(HttpStatus.OK)
    async triggerScrape(@Body() body?: ScrapeOptions) {
        const hasOpts =
            body &&
            (body.includeClosed ||
                body.statusIds?.length ||
                body.dateFrom ||
                body.dateTo ||
                body.maxPages);
        const result = hasOpts
            ? await this.scraperService.scrape(body)
            : await this.scraperService.scrape();

        if (!result.success) {
            return { success: false, error: result.error, scrapedAt: result.scrapedAt };
        }

        const upserted = await this.ticketsService.upsertMany(result.tickets);
        return {
            success: true,
            scrapedAt: result.scrapedAt,
            ticketsFound: result.tickets.length,
            ticketsUpserted: upserted,
        };
    }
}
