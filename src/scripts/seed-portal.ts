import 'dotenv/config';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { ConfigService } from '@nestjs/config';
import configuration from '../config/configuration';
import { TicketsDynamoDbRepository } from '../tickets/tickets-dynamodb.repository';
import {
    DEFAULT_PORTAL_LINKS,
    hashPasswordScrypt,
    normalizePortalEmail,
    PORTAL_USER_PREFIX,
} from '../portal/portal.service';

/**
 * Seeds default portal links and the initial ADMIN user (Mayke) in CticptuTickets-prod,
 * copying the existing scrypt passwordHash directly from AgidevOS's DynamoDB table
 * (AgidevOperators-prod / AgidevOperators-dev) without exposing plaintext credentials.
 */
async function main() {
    process.env.DYNAMODB_ENABLED = process.env.DYNAMODB_ENABLED ?? 'true';
    const configService = new ConfigService(configuration());
    const repo = new TicketsDynamoDbRepository(configService);

    const region = configService.get<string>('aws.region') ?? 'sa-east-1';
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

    const targetEmail = normalizePortalEmail(
        process.env.PORTAL_ADMIN_EMAIL || 'mayke@agidevsolucoes.com.br',
    );
    const agidevTables = [
        process.env.AGIDEV_OPERATORS_TABLE,
        'AgidevOperators-prod',
        'AgidevOperators-dev',
    ].filter((t): t is string => Boolean(t));

    let passwordHash: string | null = null;
    let displayName = 'Mayke';
    let sourceTable = '';

    for (const tableName of agidevTables) {
        try {
            const res = await ddb.send(
                new GetCommand({
                    TableName: tableName,
                    Key: { email: targetEmail },
                }),
            );
            const item = res.Item as
                | { passwordHash?: string; name?: string }
                | undefined;
            if (item?.passwordHash) {
                passwordHash = item.passwordHash;
                if (item.name) displayName = item.name;
                sourceTable = tableName;
                break;
            }
        } catch {
            // Try next candidate table
        }
    }

    if (!passwordHash && process.env.PORTAL_ADMIN_PASSWORD) {
        passwordHash = hashPasswordScrypt(process.env.PORTAL_ADMIN_PASSWORD);
        sourceTable = 'env:PORTAL_ADMIN_PASSWORD';
    }

    if (!passwordHash) {
        throw new Error(
            `Could not locate passwordHash for ${targetEmail} in [${agidevTables.join(', ')}] and PORTAL_ADMIN_PASSWORD is not set.`,
        );
    }

    const now = new Date().toISOString();
    const existing = await repo.getPortalUser(targetEmail);
    await repo.savePortalUser({
        id: `${PORTAL_USER_PREFIX}${targetEmail}`,
        email: targetEmail,
        name: displayName,
        role: 'ADMIN',
        passwordHash,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
    });

    const currentLinks = await repo.getPortalLinks();
    await repo.savePortalLinks(
        currentLinks.length > 0 ? currentLinks : [...DEFAULT_PORTAL_LINKS],
    );

    console.log(
        `[seed-portal] Seeded ADMIN user "${targetEmail}" (hash synced from ${sourceTable}) and default portal links in ${repo.getTableName()}.`,
    );
}

main().catch((err) => {
    console.error('[seed-portal] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
});
