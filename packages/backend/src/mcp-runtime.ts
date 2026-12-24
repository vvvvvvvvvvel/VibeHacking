import { Buffer } from "buffer";
import type { Socket } from "net";

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Blob, Request as CaidoRequest, Response as CaidoResponse, Headers } from "caido:http";
import { MCP_PLUGIN_VERSION } from "shared";

import type { ConfirmActionStore } from "./confirm-actions";
import { registerMcpTools } from "./mcp-tools";
import { type HandlerResult, type HttpHandler, MAX_BODY_BYTES } from "./server";
import type { ToolPermissionsStore } from "./tool-permissions";
import type { MCPSDK } from "./types/sdk";

const MAX_SSE_STREAMS = 8;

type SseStream = {
    server: McpServer;
    transport: WebStandardStreamableHTTPServerTransport;
    socket?: Socket;
};

export class McpRuntime {
    private readonly sdk: MCPSDK;
    private readonly confirmStore: ConfirmActionStore;
    private readonly permissionsStore: ToolPermissionsStore;
    private registry: McpServer | undefined;
    private readonly streams = new Set<SseStream>();

    constructor(
        sdk: MCPSDK,
        confirmStore: ConfirmActionStore,
        permissionsStore: ToolPermissionsStore,
    ) {
        this.sdk = sdk;
        this.confirmStore = confirmStore;
        this.permissionsStore = permissionsStore;
    }

    initializeTools() {
        // Populate the permissions UI even before the first MCP client connects.
        this.registry ??= this.createRequestServer();
    }

    applyToolPermissions() {
        // GET transports carry notifications only. POSTs get a fresh tool registry.
        for (const stream of this.streams) {
            stream.server.sendToolListChanged();
        }
    }

    private applyToolPermissionsTo(toolsByAction: Map<string, RegisteredTool>) {
        for (const [action, tool] of toolsByAction.entries()) {
            const mode = this.permissionsStore.getModeForAction(action);
            if (tool.enabled === (mode !== "disabled")) continue;
            if (mode === "disabled") {
                tool.disable();
            } else {
                tool.enable();
            }
        }
    }

    private createTransport() {
        return new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
            maxRequestBodySize: MAX_BODY_BYTES,
        });
    }

    private createRequestServer() {
        const server = new McpServer(
            {
                name: "vibe-hacking-server",
                version: MCP_PLUGIN_VERSION,
            },
            {
                capabilities: {
                    tools: {},
                },
            },
        );
        const registry = registerMcpTools(
            server,
            this.sdk,
            this.confirmStore,
            this.permissionsStore,
        );
        this.applyToolPermissionsTo(registry.toolsByAction);
        return server;
    }

    private async handleTransportRequest(
        transport: WebStandardStreamableHTTPServerTransport,
        req: CaidoRequest,
    ): Promise<CaidoResponse> {
        let parsedBody: unknown;
        if (req.method === "POST") {
            const contentLength = Number(req.headers.get("content-length") ?? 0);
            if (contentLength <= MAX_BODY_BYTES) {
                try {
                    // caido:http bodies are not Web ReadableStreams. Supplying parsedBody lets the
                    // MCP transport retain its protocol validation without reading body.getReader().
                    parsedBody = await req.clone().json();
                } catch {
                    // Let the transport produce its standard JSON-RPC parse error response.
                }
            }
        }
        const options = parsedBody === undefined ? undefined : { parsedBody };
        return (await transport.handleRequest(req as unknown as Request, options)) as CaidoResponse;
    }

    private ensureGlobals() {
        type GlobalShim = {
            Response?: unknown;
            Request?: unknown;
            Headers?: unknown;
            TextEncoder?: unknown;
            TextDecoder?: unknown;
        };
        const g = globalThis as unknown as GlobalShim;

        if (g.Response === undefined) g.Response = CaidoResponse;
        if (g.Request === undefined) g.Request = CaidoRequest;
        if (g.Headers === undefined) g.Headers = Headers;
        if (g.TextEncoder === undefined) {
            class SimpleTextEncoder {
                encode(input: string): Uint8Array<ArrayBuffer> {
                    return Buffer.from(input, "utf8") as unknown as Uint8Array<ArrayBuffer>;
                }
            }
            void SimpleTextEncoder.prototype.encode;
            g.TextEncoder = SimpleTextEncoder;
        }
        if (g.TextDecoder === undefined) {
            class SimpleTextDecoder {
                decode(input?: Uint8Array): string {
                    if (input === undefined) return "";
                    return Buffer.from(input).toString("utf8");
                }
            }
            void SimpleTextDecoder.prototype.decode;
            g.TextDecoder = SimpleTextDecoder;
        }
    }

    createHandler(): HttpHandler {
        this.ensureGlobals();
        this.initializeTools();

        return async (req: CaidoRequest): Promise<CaidoResponse | HandlerResult> =>
            await this.handleHttpRequest(req);
    }

    private async handleHttpRequest(req: CaidoRequest): Promise<CaidoResponse | HandlerResult> {
        if (req.method !== "POST" && req.method !== "GET") {
            return new CaidoResponse(new Blob(["Method Not Allowed"]), {
                status: 405,
            });
        }
        if (req.method === "GET") return await this.openSse(req);
        let mcpServer: McpServer | undefined;
        let mcpTransport: WebStandardStreamableHTTPServerTransport | undefined;
        try {
            mcpServer = this.createRequestServer();
            mcpTransport = this.createTransport();
            await mcpServer.connect(mcpTransport);
            return await this.handleTransportRequest(mcpTransport, req);
        } catch (err) {
            this.sdk.console.error(`MCP handleRequest failed: ${err}`);
            return new CaidoResponse(new Blob(["Internal Server Error"]), {
                status: 500,
            });
        } finally {
            await this.closeRequestResources(mcpServer, mcpTransport);
        }
    }

    private async openSse(req: CaidoRequest): Promise<CaidoResponse | HandlerResult> {
        if (this.streams.size >= MAX_SSE_STREAMS) {
            return new CaidoResponse(new Blob(["Too many SSE clients"]), { status: 429 });
        }
        // Reserve a slot before connecting so concurrent GETs cannot exceed the limit.
        const stream: SseStream = {
            server: this.createRequestServer(),
            transport: this.createTransport(),
        };
        this.streams.add(stream);
        try {
            await stream.server.connect(stream.transport);
            const response = await this.handleTransportRequest(stream.transport, req);
            if (response.headers.get("content-type")?.includes("text/event-stream") !== true) {
                await this.closeSse(stream);
                return response;
            }
            if (!this.streams.has(stream)) {
                await this.closeRequestResources(stream.server, stream.transport);
                return new CaidoResponse(new Blob(["Stream closed"]), { status: 503 });
            }
            return {
                response,
                keepOpen: true,
                onSocket: (socket) => {
                    if (!this.streams.has(stream) || socket.destroyed === true) {
                        socket.destroy();
                        void this.closeSse(stream);
                        return;
                    }
                    stream.socket = socket;
                    socket.once("close", () => void this.closeSse(stream));
                },
            };
        } catch (err) {
            await this.closeSse(stream);
            this.sdk.console.error(`MCP SSE handleRequest failed: ${err}`);
            return new CaidoResponse(new Blob(["Internal Server Error"]), { status: 500 });
        }
    }

    async stop() {
        this.confirmStore.cancelAll();
        await Promise.all(Array.from(this.streams, (stream) => this.closeSse(stream)));
    }

    private async closeSse(stream: SseStream) {
        if (!this.streams.delete(stream)) return;
        try {
            stream.socket?.destroy();
        } catch {
            // The peer may have already disconnected.
        }
        await this.closeRequestResources(stream.server, stream.transport);
    }

    private async closeRequestResources(
        server: McpServer | undefined,
        transport: WebStandardStreamableHTTPServerTransport | undefined,
    ) {
        try {
            transport?.closeStandaloneSSEStream();
            await transport?.close();
        } catch {
            // Ignore transport close errors.
        }
        try {
            await server?.close();
        } catch {
            // Ignore MCP server close errors.
        }
    }
}
