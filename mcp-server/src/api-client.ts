export interface CticApiClientConfig {
    apiBaseUrl: string;
    apiKey?: string;
    token?: string;
    email?: string;
    password?: string;
}

export class CticApiClient {
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private token?: string;
    private readonly email?: string;
    private readonly password?: string;

    constructor(config?: Partial<CticApiClientConfig>) {
        const rawUrl =
            config?.apiBaseUrl ||
            process.env.CTIC_API_URL ||
            'https://5ihj2cq56mcnohqkbz64ih5zu40ymqxe.lambda-url.sa-east-1.on.aws';
        this.baseUrl = rawUrl.replace(/\/+$/, '');
        this.apiKey = config?.apiKey ?? process.env.CTIC_MCP_API_KEY;
        this.token = config?.token ?? process.env.CTIC_API_TOKEN;
        this.email = config?.email ?? process.env.CTIC_API_EMAIL;
        this.password = config?.password ?? process.env.CTIC_API_PASSWORD;
    }

    private async loginIfPossible(): Promise<string | undefined> {
        if (!this.email || !this.password) return undefined;
        const res = await fetch(`${this.baseUrl}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: this.email, password: this.password }),
        });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(`Falha no login MCP (${res.status}): ${txt}`);
        }
        const data = (await res.json()) as { token?: string };
        if (data.token) {
            this.token = data.token;
        }
        return this.token;
    }

    private async buildHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...extra,
        };
        if (this.apiKey) {
            headers['x-api-key'] = this.apiKey;
        } else {
            if (!this.token && this.email && this.password) {
                await this.loginIfPossible();
            }
            if (this.token) {
                headers['Authorization'] = `Bearer ${this.token}`;
            }
        }
        return headers;
    }

    async request<T = unknown>(
        method: string,
        path: string,
        body?: unknown,
        retryOnAuth = true,
    ): Promise<T> {
        const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
        const headers = await this.buildHeaders();
        const res = await fetch(url, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

        if (
            res.status === 401 &&
            retryOnAuth &&
            !this.apiKey &&
            this.email &&
            this.password
        ) {
            this.token = undefined;
            await this.loginIfPossible();
            return this.request<T>(method, path, body, false);
        }

        const text = await res.text();
        let parsed: unknown = text;
        try {
            parsed = text ? JSON.parse(text) : {};
        } catch {
            // keep text
        }

        if (!res.ok) {
            const msg =
                typeof parsed === 'object' && parsed && 'message' in parsed
                    ? String((parsed as { message: unknown }).message)
                    : text || `HTTP ${res.status}`;
            throw new Error(`${method} ${path} falhou (${res.status}): ${msg}`);
        }

        return parsed as T;
    }
}
