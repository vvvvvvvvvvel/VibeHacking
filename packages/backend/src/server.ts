import { Buffer } from "buffer";
import * as net from "net";

import { Blob, Headers, Request, Response } from "caido:http";
import { MCP_CONTROL_ENDPOINT_PATH } from "shared";

declare module "net" {
    interface Socket {
        destroyed?: boolean;
    }
}

export type HandlerResult = {
    response: Response;
    keepOpen?: boolean;
    onSocket?: (socket: net.Socket) => void;
};

export type HttpRequestContext = {
    path: string;
    remoteAddress?: string;
    localAddress?: string;
};

export type HttpHandler = (
    request: Request,
    context: HttpRequestContext,
) => Promise<Response | HandlerResult>;

type ServerOptions = {
    host: string;
    port: number;
    handler: HttpHandler;
    check: RequestCheck;
    listen?: boolean;
};

export const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const MAX_CONNECTIONS = 128;
const READ_TIMEOUT_MS = 30_000;

type RequestHead = {
    method: string;
    path: string;
    url: string;
    headers: Headers;
    length: number;
};

export type RequestCheck = (head: RequestHead, context: HttpRequestContext) => number | undefined;

const singletonHeaders = new Set([
    "host",
    "authorization",
    "content-length",
    "content-type",
    "origin",
]);

function parseHead(bytes: Uint8Array): RequestHead | number {
    const lines = Buffer.from(bytes).toString("latin1").split("\r\n");
    const start = /^([A-Z]+) (\/[^\s#\\]*) HTTP\/1\.[01]$/.exec(lines.shift() ?? "");
    const method = start?.[1];
    const target = start?.[2];
    if (method === undefined || target === undefined) return 400;
    const headers = new Headers();
    for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon < 1 || /[\r\n\0]/.test(line)) return 400;
        const key = line.slice(0, colon).toLowerCase();
        if (!/^[!#$%&'*+.^_|~0-9a-z-]+$/.test(key)) return 400;
        if (singletonHeaders.has(key) && headers.has(key)) return 400;
        headers.append(key, line.slice(colon + 1).trim());
    }
    const host = headers.get("host");
    if (host === null || host === "") return 400;
    if (headers.has("transfer-encoding")) return headers.has("content-length") ? 400 : 501;
    const rawLength = headers.get("content-length") ?? "0";
    if (!/^\d+$/.test(rawLength)) return 400;
    const length = Number(rawLength);
    const path = target.split("?", 1)[0] ?? "";
    if (length > (path === MCP_CONTROL_ENDPOINT_PATH ? MAX_CONTROL_BYTES : MAX_BODY_BYTES)) {
        return 413;
    }
    if (method === "GET" && length > 0) return 400;
    return { method, path, headers, url: "http://" + host + target, length };
}

const errors: Record<number, string> = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    413: "payload_too_large",
    431: "headers_too_large",
    501: "transfer_encoding_unsupported",
    503: "server_busy",
};

function rejection(status: number) {
    const code = errors[status] ?? "internal_error";
    const headers = new Headers({
        "content-type": "application/json",
        "cache-control": "no-store",
    });
    if (status === 401) headers.set("www-authenticate", "Bearer");
    return new Response(
        new Blob([
            JSON.stringify({ ok: false, error: { code, message: code.replaceAll("_", " ") } }),
        ]),
        { status, headers },
    );
}

class HeaderReader {
    private readonly bytes = new Uint8Array(MAX_HEADER_BYTES);
    private size = 0;

    read(chunk: Uint8Array, offset: number) {
        while (offset < chunk.length) {
            this.bytes[this.size++] = chunk[offset++]!;
            if (
                this.size >= 4 &&
                this.bytes[this.size - 4] === 13 &&
                this.bytes[this.size - 3] === 10 &&
                this.bytes[this.size - 2] === 13 &&
                this.bytes[this.size - 1] === 10
            ) {
                const head = parseHead(this.bytes.subarray(0, this.size - 4));
                this.size = 0;
                return { head, offset };
            }
            if (this.size === MAX_HEADER_BYTES) return { head: 431, offset };
        }
        return undefined;
    }
}

function shouldKeepAliveByRequest(request: Request): boolean {
    const conn = request.headers.get("connection");
    return !(conn !== null && conn.toLowerCase().includes("close"));
}

type BodyStream = {
    getReader: () => {
        read: () => Promise<{
            done: boolean;
            value?: Uint8Array | ArrayBuffer | string;
        }>;
    };
};

function isBodyStream(body: unknown): body is BodyStream {
    if (body === null || body === undefined) return false;
    return typeof (body as BodyStream).getReader === "function";
}

async function writeResponse(socket: net.Socket, response: Response, keepOpen: boolean) {
    const bodyAny = (response as { body?: unknown }).body;
    const headers = new Headers(response.headers);
    const contentType = headers.get("content-type") ?? "";
    const isSse = contentType.includes("text/event-stream");
    // SSE is close-delimited; ordinary responses need a length for HTTP keep-alive.
    headers.set("connection", keepOpen && !isSse ? "keep-alive" : "close");
    headers.delete("transfer-encoding");
    const bodyBuf = isSse ? undefined : Buffer.from(await response.arrayBuffer());
    if (isSse) {
        headers.delete("content-length");
    } else {
        headers.set("content-length", String(bodyBuf?.length ?? 0));
    }

    let headerText = `HTTP/1.1 ${response.status} ${response.statusText || ""}\r\n`;
    headers.forEach((value, key) => {
        headerText += `${key}: ${value}\r\n`;
    });
    headerText += "\r\n";
    socket.write(Buffer.from(headerText, "utf8"));

    if (bodyBuf !== undefined) {
        if (bodyBuf.length > 0) socket.write(bodyBuf);
        if (!keepOpen) socket.end();
        return;
    }

    if (isBodyStream(bodyAny)) {
        const reader = bodyAny.getReader();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk: unknown = value;
            if (chunk === undefined) continue;
            if (ArrayBuffer.isView(chunk)) {
                socket.write(
                    Buffer.from(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
                );
                continue;
            }
            if (chunk instanceof ArrayBuffer) {
                socket.write(Buffer.from(new Uint8Array(chunk)));
                continue;
            }
            if (typeof chunk === "string") {
                socket.write(Buffer.from(chunk, "utf8"));
                continue;
            }
            if (chunk !== null && typeof chunk === "object") {
                if ("data" in chunk) {
                    const v = chunk as {
                        event?: string;
                        data?: unknown;
                        id?: string;
                        retry?: number;
                    };
                    let out = "";
                    if (typeof v.event === "string") out += `event: ${v.event}\n`;
                    if (typeof v.id === "string") out += `id: ${v.id}\n`;
                    if (typeof v.retry === "number") out += `retry: ${v.retry}\n`;
                    const dataStr =
                        typeof v.data === "string" ? v.data : JSON.stringify(v.data ?? "");
                    out += `data: ${dataStr}\n\n`;
                    socket.write(Buffer.from(out, "utf8"));
                    continue;
                }
                socket.write(Buffer.from(JSON.stringify(chunk), "utf8"));
                continue;
            }
            if (
                typeof chunk === "number" ||
                typeof chunk === "boolean" ||
                typeof chunk === "bigint"
            ) {
                socket.write(Buffer.from(String(chunk), "utf8"));
            }
        }
        if (socket.destroyed !== true) socket.end();
    }
}

export function createHttpServer({ host, port, handler, check, listen = true }: ServerOptions) {
    let connections = 0;
    let reserved = 0;
    const server = net.createServer((socket) => {
        socket.on("error", () => socket.destroy());
        if (connections >= MAX_CONNECTIONS) {
            socket.destroy();
            return;
        }
        connections++;
        // Caido can populate the peer addresses after the connection callback.
        const requestContext = (path: string): HttpRequestContext => ({
            path,
            remoteAddress: socket.remoteAddress,
            localAddress: socket.localAddress,
        });
        const reader = new HeaderReader();
        let current:
            { head: RequestHead; body: Uint8Array<ArrayBuffer>; filled: number } | undefined;
        let busy = false;
        let closed = false;
        let streaming = false;
        let queuedBytes = 0;
        const queue: Uint8Array[] = [];
        const startTimer = () => setTimeout(() => socket.destroy(), READ_TIMEOUT_MS);
        let timer = startTimer();

        const releaseBody = () => {
            reserved -= current?.head.length ?? 0;
            current = undefined;
        };

        socket.once("close", () => {
            closed = true;
            connections--;
            clearTimeout(timer);
            if (!busy) releaseBody();
            queue.length = 0;
        });

        const reject = async (status: number) => {
            closed = true;
            clearTimeout(timer);
            await writeResponse(socket, rejection(status), false);
        };

        const serve = async (request: Request, context: HttpRequestContext) => {
            let result: Response | HandlerResult;
            try {
                result = await handler(request, context);
            } catch {
                await reject(500);
                return;
            }
            const reply = "response" in result ? result : { response: result };
            const keepOpen = reply.keepOpen ?? shouldKeepAliveByRequest(request);
            if (keepOpen && reply.onSocket) {
                streaming = true;
                reply.onSocket(socket);
            }
            if (closed) return;
            if (!keepOpen) closed = true;
            await writeResponse(socket, reply.response, keepOpen);
        };

        const drain = async () => {
            if (busy) return;
            busy = true;
            try {
                while (!closed && queue.length > 0) {
                    const chunk = queue.shift()!;
                    queuedBytes -= chunk.length;
                    let offset = 0;
                    while (!closed && offset < chunk.length) {
                        if (!current) {
                            const parsed = reader.read(chunk, offset);
                            if (!parsed) break;
                            const { head } = parsed;
                            if (typeof head === "number") return await reject(head);
                            offset = parsed.offset;
                            const denial = check(head, requestContext(head.path));
                            if (denial !== undefined) return await reject(denial);
                            if (reserved + head.length > MAX_BUFFERED_BYTES)
                                return await reject(503);
                            current = { head, body: new Uint8Array(head.length), filled: 0 };
                            reserved += head.length;
                        }
                        const { head, body } = current;
                        const size = Math.min(head.length - current.filled, chunk.length - offset);
                        body.set(chunk.subarray(offset, offset + size), current.filled);
                        offset += size;
                        current.filled += size;
                        if (current.filled < head.length) continue;

                        clearTimeout(timer);
                        // Credentials may have changed since the headers arrived.
                        const context = requestContext(head.path);
                        const denial = check(head, context);
                        if (denial !== undefined) return await reject(denial);
                        const req = new Request(head.url, {
                            method: head.method,
                            headers: head.headers,
                            body: head.length > 0 ? new Blob([body.buffer]) : undefined,
                        });
                        await serve(req, context);
                        releaseBody();
                        if (closed || streaming) return;
                        timer = startTimer();
                    }
                }
            } finally {
                busy = false;
                if (closed) releaseBody();
            }
        };

        socket.on("data", (chunk: Uint8Array) => {
            if (closed) return;
            // Do not queue unbounded pipelined input behind an approval or a live SSE response.
            if (
                streaming ||
                (busy && (queuedBytes + chunk.length > 64 * 1024 || queue.length >= 64))
            ) {
                socket.destroy();
                return;
            }
            queuedBytes += chunk.length;
            queue.push(chunk);
            void drain().catch(() => socket.destroy());
        });
    });

    if (listen) server.listen({ port, host });
    return server;
}
