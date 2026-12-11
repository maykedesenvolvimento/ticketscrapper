import * as net from 'net';
import * as tls from 'tls';

export interface AdClientConfig {
    ldapUrl: string; // e.g. ldaps://192.168.1.252:636
    domain: string; // e.g. iftm.edu.br
    baseDn: string; // e.g. DC=iftm,DC=edu,DC=br
    tiGroups: string[];
    tiUsers?: string[];
    rejectUnauthorized?: boolean;
    timeoutMs?: number;
}

export interface AdVerifiedUser {
    username: string;
    email: string;
    name: string;
    role: 'STAFF' | 'SERVER';
    groups: string[];
    department?: string;
    title?: string;
}

// ---- Minimal ASN.1 BER helpers for LDAPv3 (zero external dependencies) ----

function encodeLength(len: number): Buffer {
    if (len < 0x80) return Buffer.from([len]);
    const bytes: number[] = [];
    let n = len;
    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encodeTlv(tag: number, content: Buffer): Buffer {
    return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

function encodeInt(value: number, tag = 0x02): Buffer {
    if (value === 0) return encodeTlv(tag, Buffer.from([0]));
    const bytes: number[] = [];
    let n = value;
    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }
    if (bytes[0] & 0x80) bytes.unshift(0x00);
    return encodeTlv(tag, Buffer.from(bytes));
}

function encodeOctetString(str: string, tag = 0x04): Buffer {
    return encodeTlv(tag, Buffer.from(str, 'utf8'));
}

function encodeBool(val: boolean): Buffer {
    return encodeTlv(0x01, Buffer.from([val ? 0xff : 0x00]));
}

export function buildBindRequest(messageId: number, dn: string, password: string): Buffer {
    const bindBody = Buffer.concat([
        encodeInt(3), // LDAPv3
        encodeOctetString(dn),
        encodeOctetString(password, 0x80), // Simple auth context-specific [0]
    ]);
    const msg = Buffer.concat([
        encodeInt(messageId),
        encodeTlv(0x60, bindBody), // APPLICATION 0 = BindRequest
    ]);
    return encodeTlv(0x30, msg);
}

export function escapeLdapFilterValue(val: string): string {
    return val
        .replace(/\\/g, '\\5c')
        .replace(/\*/g, '\\2a')
        .replace(/\(/g, '\\28')
        .replace(/\)/g, '\\29')
        .replace(/\0/g, '\\00');
}

export function buildSearchRequest(
    messageId: number,
    baseDn: string,
    attrName: string,
    attrValue: string,
    attributes: string[],
): Buffer {
    // EqualityMatch filter [3]: (attrName=attrValue)
    const filter = encodeTlv(
        0xa3,
        Buffer.concat([
            encodeOctetString(attrName),
            encodeOctetString(attrValue),
        ]),
    );
    const attrSeq = encodeTlv(
        0x30,
        Buffer.concat(attributes.map((a) => encodeOctetString(a))),
    );
    const searchBody = Buffer.concat([
        encodeOctetString(baseDn),
        encodeInt(2, 0x0a), // scope: wholeSubtree (2)
        encodeInt(0, 0x0a), // derefAliases: never (0)
        encodeInt(5), // sizeLimit: 5
        encodeInt(5), // timeLimit: 5s
        encodeBool(false), // typesOnly: false
        filter,
        attrSeq,
    ]);
    const msg = Buffer.concat([
        encodeInt(messageId),
        encodeTlv(0x63, searchBody), // APPLICATION 3 = SearchRequest
    ]);
    return encodeTlv(0x30, msg);
}

export function buildUnbindRequest(messageId: number): Buffer {
    return encodeTlv(
        0x30,
        Buffer.concat([encodeInt(messageId), encodeTlv(0x42, Buffer.alloc(0))]),
    );
}

interface BerElement {
    tag: number;
    value: Buffer;
    nextOffset: number;
}

function readBerElement(buf: Buffer, offset = 0): BerElement | null {
    if (offset + 2 > buf.length) return null;
    const tag = buf[offset];
    const firstLen = buf[offset + 1];
    let len = 0;
    let valueStart = offset + 2;

    if ((firstLen & 0x80) === 0) {
        len = firstLen;
    } else {
        const numBytes = firstLen & 0x7f;
        if (numBytes === 0 || offset + 2 + numBytes > buf.length) return null;
        for (let i = 0; i < numBytes; i++) {
            len = (len << 8) | buf[offset + 2 + i];
        }
        valueStart = offset + 2 + numBytes;
    }

    if (valueStart + len > buf.length) return null;
    return {
        tag,
        value: buf.subarray(valueStart, valueStart + len),
        nextOffset: valueStart + len,
    };
}

function readAllChildren(buf: Buffer): BerElement[] {
    const items: BerElement[] = [];
    let offset = 0;
    while (offset < buf.length) {
        const el = readBerElement(buf, offset);
        if (!el) break;
        items.push(el);
        offset = el.nextOffset;
    }
    return items;
}

function decodeInt(buf: Buffer): number {
    let val = 0;
    for (const b of buf) val = (val << 8) | b;
    return val;
}

export function parseLdapMessage(buf: Buffer): {
    messageId: number;
    opTag: number;
    resultCode?: number;
    entryAttrs?: Record<string, string[]>;
} | null {
    const seq = readBerElement(buf, 0);
    if (!seq || seq.tag !== 0x30) return null;
    const children = readAllChildren(seq.value);
    if (children.length < 2) return null;
    const messageId = decodeInt(children[0].value);
    const op = children[1];

    // BindResponse (0x61) or SearchResultDone (0x65)
    if (op.tag === 0x61 || op.tag === 0x65) {
        const opChildren = readAllChildren(op.value);
        const resultCode = opChildren[0] ? decodeInt(opChildren[0].value) : -1;
        return { messageId, opTag: op.tag, resultCode };
    }

    // SearchResultEntry (0x64)
    if (op.tag === 0x64) {
        const opChildren = readAllChildren(op.value);
        const attrs: Record<string, string[]> = {};
        if (opChildren[1] && opChildren[1].tag === 0x30) {
            for (const partialAttr of readAllChildren(opChildren[1].value)) {
                const pair = readAllChildren(partialAttr.value);
                if (pair.length >= 2) {
                    const attrName = pair[0].value.toString('utf8');
                    const vals = readAllChildren(pair[1].value).map((v) =>
                        v.value.toString('utf8'),
                    );
                    attrs[attrName.toLowerCase()] = vals;
                }
            }
        }
        return { messageId, opTag: op.tag, entryAttrs: attrs };
    }

    return { messageId, opTag: op.tag };
}

export function extractCnFromDn(dn: string): string {
    const m = dn.match(/^CN=([^,]+)/i);
    return m ? m[1].trim() : dn.trim();
}

export function normalizeAdUsername(identifier: string, domain: string): {
    sam: string;
    upn: string;
} {
    let clean = (identifier ?? '').trim();
    if (clean.includes('\\')) {
        clean = clean.split('\\').pop() ?? clean;
    }
    const sam = clean.includes('@') ? clean.split('@')[0].trim() : clean;
    const upn = clean.includes('@') ? clean : `${sam}@${domain}`;
    return { sam, upn };
}

export function resolveAdRole(
    sam: string,
    email: string,
    groups: string[],
    tiGroups: string[],
    tiUsers: string[] = [],
): 'STAFF' | 'SERVER' {
    const normTiGroups = new Set(tiGroups.map((g) => g.trim().toLowerCase()).filter(Boolean));
    const normTiUsers = new Set(tiUsers.map((u) => u.trim().toLowerCase()).filter(Boolean));

    if (normTiUsers.has(sam.toLowerCase()) || normTiUsers.has(email.toLowerCase())) {
        return 'STAFF';
    }
    for (const g of groups) {
        if (normTiGroups.has(g.trim().toLowerCase())) return 'STAFF';
    }
    return 'SERVER';
}

export async function authenticateAdUser(
    identifier: string,
    password: string,
    config: AdClientConfig,
): Promise<AdVerifiedUser | null> {
    if (!identifier?.trim() || !password) return null;

    const url = new URL(config.ldapUrl);
    const isTls = url.protocol === 'ldaps:';
    const host = url.hostname;
    const port = Number(url.port) || (isTls ? 636 : 389);
    const timeoutMs = config.timeoutMs ?? 6000;
    const { sam, upn } = normalizeAdUsername(identifier, config.domain);
    if (!sam) return null;

    return new Promise<AdVerifiedUser | null>((resolve, reject) => {
        let settled = false;
        const finish = (val: AdVerifiedUser | null, err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                socket.end(buildUnbindRequest(3));
            } catch {
                // ignore
            }
            socket.destroy();
            if (err) reject(err);
            else resolve(val);
        };

        const socket: net.Socket = isTls
            ? tls.connect({
                  host,
                  port,
                  rejectUnauthorized: config.rejectUnauthorized ?? false,
                  ...(!net.isIP(host) ? { servername: host } : {}),
              })
            : net.connect({ host, port });

        const timer = setTimeout(() => {
            finish(null, new Error(`LDAP timeout connecting to ${host}:${port}`));
        }, timeoutMs);

        let rxBuf = Buffer.alloc(0);
        let foundAttrs: Record<string, string[]> | null = null;

        socket.on('error', (err) => finish(null, err));

        socket.on(isTls ? 'secureConnect' : 'connect', () => {
            socket.write(buildBindRequest(1, upn, password));
        });

        socket.on('data', (chunk: Buffer) => {
            rxBuf = Buffer.concat([rxBuf, chunk]);
            while (rxBuf.length > 0) {
                const frame = readBerElement(rxBuf, 0);
                if (!frame) break;
                const msgBuf = rxBuf.subarray(0, frame.nextOffset);
                rxBuf = rxBuf.subarray(frame.nextOffset);
                const parsed = parseLdapMessage(msgBuf);
                if (!parsed) continue;

                // BindResponse
                if (parsed.messageId === 1 && parsed.opTag === 0x61) {
                    if (parsed.resultCode !== 0) {
                        return finish(null);
                    }
                    // Bind succeeded -> search user entry for displayName, mail, memberOf
                    socket.write(
                        buildSearchRequest(2, config.baseDn, 'sAMAccountName', sam, [
                            'displayName',
                            'cn',
                            'mail',
                            'userPrincipalName',
                            'memberOf',
                            'department',
                            'title',
                        ]),
                    );
                }

                // SearchResultEntry
                if (parsed.messageId === 2 && parsed.opTag === 0x64 && parsed.entryAttrs) {
                    foundAttrs = parsed.entryAttrs;
                }

                // SearchResultDone
                if (parsed.messageId === 2 && parsed.opTag === 0x65) {
                    const attrs = foundAttrs ?? {};
                    const email = (
                        attrs.mail?.[0] ||
                        attrs.userprincipalname?.[0] ||
                        upn
                    ).toLowerCase();
                    const name = attrs.displayname?.[0] || attrs.cn?.[0] || sam;
                    const groups = (attrs.memberof ?? []).map(extractCnFromDn);
                    const role = resolveAdRole(
                        sam,
                        email,
                        groups,
                        config.tiGroups,
                        config.tiUsers ?? [],
                    );
                    return finish({
                        username: sam,
                        email,
                        name,
                        role,
                        groups,
                        department: attrs.department?.[0],
                        title: attrs.title?.[0],
                    });
                }
            }
        });
    });
}
