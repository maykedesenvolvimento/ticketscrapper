/** Decodes a base64-encoded string; falls back to plain text for local dev convenience. */
function decodePassword(raw = ''): string {
    try {
        const decoded = Buffer.from(raw, 'base64').toString('utf8');
        // If re-encoding matches original, it was valid base64
        if (Buffer.from(decoded).toString('base64') === raw) return decoded;
    } catch { /* ignore */ }
    return raw;
}

export default () => ({
    port: parseInt(process.env.PORT ?? '3000', 10),
    virtualif: {
        loginUrl: process.env.VIRTUALIF_LOGIN_URL,
        ticketsUrl: process.env.VIRTUALIF_TICKETS_URL,
        username: process.env.VIRTUALIF_USERNAME,
        password: decodePassword(process.env.VIRTUALIF_PASSWORD),
    },
    scraper: {
        cron: process.env.SCRAPER_CRON ?? '*/90 * * * * *',
    },
    aws: {
        region: process.env.AWS_REGION ?? 'sa-east-1',
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        sessionToken: process.env.AWS_SESSION_TOKEN,
        dynamodbEndpoint: process.env.DYNAMODB_ENDPOINT,
        dynamodbTable: process.env.DYNAMODB_TABLE_TICKETS ?? 'CticptuTickets-prod',
        dynamodbEnabled:
            (process.env.DYNAMODB_ENABLED ?? '').toLowerCase() !== 'false' &&
            ((process.env.DYNAMODB_ENABLED ?? '').toLowerCase() === 'true' ||
                Boolean(process.env.DYNAMODB_TABLE_TICKETS)),
    },
    alerts: {
        telegramBotToken: process.env.TELEGRAM_BOT_TOKEN?.trim() || '',
        telegramChatId: process.env.TELEGRAM_CHAT_ID?.trim() || '',
        webhookUrl: process.env.ALERT_WEBHOOK_URL?.trim() || '',
        slaHours: parseFloat(process.env.ALERT_SLA_HOURS ?? '24') || 24,
        businessHoursOnly:
            (process.env.ALERT_BUSINESS_HOURS_ONLY ?? 'false').toLowerCase() ===
            'true',
        businessStartHour: parseInt(process.env.ALERT_BUSINESS_START_HOUR ?? '7', 10),
        businessEndHour: parseInt(process.env.ALERT_BUSINESS_END_HOUR ?? '19', 10),
        timezone: process.env.ALERT_TIMEZONE ?? 'America/Sao_Paulo',
        appBaseUrl: (process.env.CTICPTU_APP_URL ?? 'https://cticptu.web.app').replace(
            /\/+$/,
            '',
        ),
        notifyOnBootstrap:
            (process.env.ALERT_NOTIFY_ON_BOOTSTRAP ?? 'false').toLowerCase() ===
            'true',
    },
});
