import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rmdir } from "node:fs/promises";
import { register } from "node:module";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Load the actual plugin and MCP SDK in Node, substituting only Caido's host modules.
const loader = `
export function resolve(name, context, next) {
    if (name === "caido:http") return { shortCircuit: true,
        url: "data:text/javascript,export const {Blob,Request,Response,Headers}=globalThis" };
    if (name === "caido:utils") return { shortCircuit: true,
        url: "data:text/javascript,export class RequestSpecRaw {}" };
    return next(name, context);
}`;
register("data:text/javascript," + encodeURIComponent(loader));
const { McpHttpServer } = await import("../packages/backend/src/mcp.ts");
const { createHttpServer, MAX_BODY_BYTES } = await import("../packages/backend/src/server.ts");
const { checkRequest } = await import("../packages/backend/src/request-guard.ts");

const host = "127.0.0.1";
async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), "caido-transport-"));
    const values = new Map();
    const sdk = {
        meta: { path: () => dir },
        kv: {
            define(key, options) {
                if (key === "mcp-access-tokens") assert.equal(options.exportable, false);
            },
            get: (key) => values.get(key),
            set: (key, value) => values.set(key, value),
            del: (key) => values.delete(key),
        },
        api: { send() {} },
        console,
    };
    const probe = createServer().listen(0, host);
    await once(probe, "listening");
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const server = new McpHttpServer(sdk, { port });
    t.after(async () => {
        await server.stop();
        await rmdir(dir);
    });
    await server.initializeMcpServer();
    const base = "http://" + host + ":" + port;
    const post = (path, body, headers = {}) =>
        fetch(base + path, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                Connection: "close",
                ...headers,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
        });
    const stream = (headers = {}) =>
        fetch(base + "/mcp", {
            headers: { Accept: "text/event-stream", ...headers },
            signal: AbortSignal.timeout(8000),
        });
    const raw = async (request) => {
        const socket = createConnection({ port, host });
        socket.setTimeout(3000, () => socket.destroy(new Error("No response before deadline")));
        socket.write(request.replaceAll("{host}", host + ":" + port));
        let reply = "";
        for await (const chunk of socket) reply += chunk.toString();
        return reply;
    };
    return { server, post, stream, raw, port };
}

const status = { method: "getMcpServerSettings" };
const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const bearer = (token) => ({ authorization: "Bearer " + token });

test("control checks the socket addresses at request time, not on accept", async () => {
    const listener = { host: "0.0.0.0", port: 3333 };
    const server = createHttpServer({
        ...listener,
        listen: false,
        check: ({ headers }, context) =>
            checkRequest("control", headers, context, listener, { accepts: () => false }),
        handler: () => assert.fail("Unauthenticated request reached the handler"),
    });
    for (const [peer, statusCode] of [
        ["127.0.0.1", 401],
        ["192.0.2.1", 403],
        [undefined, 403],
    ]) {
        const socket = new EventEmitter();
        let output = "";
        socket.write = (buf) => {
            output += buf.toString();
        };
        socket.end = socket.destroy = () => socket.emit("close");
        const closed = once(socket, "close");
        server.emit("connection", socket);
        socket.localAddress = host;
        socket.remoteAddress = peer;
        socket.emit(
            "data",
            Buffer.from(
                "POST /control HTTP/1.1\r\nHost: 127.0.0.1:3333\r\nConnection: close\r\n\r\n",
            ),
        );
        await closed;
        assert.ok(output.startsWith("HTTP/1.1 " + statusCode), output);
    }
});

test("control stays local, JSON-only and protected even when MCP is stopped", async (t) => {
    const { server, post, raw } = await fixture(t);
    assert.equal((await post("/control", status)).status, 200);
    assert.equal((await post("/mcp", list)).status, 503);
    const change = { method: "setToolConfirmationTimeout", params: { seconds: 600 } };
    assert.equal(
        (await post("/control", change, { Origin: "https://example.invalid" })).status,
        403,
    );
    assert.equal((await post("/control", change, { "Content-Type": "text/plain" })).status, 415);
    assert.equal(server.getMcpServerSettings().confirmationTimeoutSeconds, 300);
    assert.match(
        await raw("POST /control HTTP/1.1\r\nHost: example.invalid\r\n\r\n"),
        /^HTTP\/1.1 403/,
    );
    assert.equal(
        (await post("/control", change, { "Content-Type": "application/json; charset=utf-8" }))
            .status,
        200,
    );
    assert.equal(server.getMcpServerSettings().confirmationTimeoutSeconds, 600);
    await server.setAuthenticationEnabled(true);
    const control = await server.getAccessToken("control");
    const mcp = await server.getAccessToken("mcp");
    const unauthorized = await post("/control", status);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("www-authenticate"), "Bearer");
    assert.equal((await post("/control", status, bearer(mcp))).status, 401);
    const result = await (await post("/control", status, bearer(control))).json();
    assert.equal(result.result.authenticationEnabled, true);
    for (const token of [mcp, control]) assert.ok(!JSON.stringify(result).includes(token));
    assert.equal(
        (await post("/control", { method: "getAccessToken" }, bearer(control))).status,
        400,
    );
    await server.setMcpServerEnabled(true);
    assert.equal((await post("/mcp", list, bearer(control))).status, 401);
    assert.equal((await post("/mcp", list, { ...bearer(mcp), Origin: "null" })).status, 403);
    assert.equal((await post("/mcp", list, bearer(mcp))).status, 200);
    await server.rotateAccessToken("mcp");
    assert.equal((await post("/mcp", list, bearer(mcp))).status, 401);
    assert.equal((await post("/control", status, bearer(control))).status, 200);
});

test("reject oversized or ambiguous headers before reading a body; accept over 4 MiB", async (t) => {
    const { raw, server, post } = await fixture(t);
    const request = (path, fields) =>
        raw("POST /" + path + " HTTP/1.1\r\nHost: {host}\r\n" + fields + "\r\n\r\n");
    assert.match(await request("mcp", "Content-Length: " + (MAX_BODY_BYTES + 1)), /^HTTP\/1.1 413/);
    assert.match(await request("control", "Content-Length: 65537"), /^HTTP\/1.1 413/);
    assert.match(await request("control", "X-Test: " + "a".repeat(16384)), /^HTTP\/1.1 431/);
    for (const invalid of [
        "Host: {host}",
        "Content-Length: 1.5",
        "Content-Length: 1\r\nContent-Length: 1",
        "X-Test: a\nb",
    ]) {
        assert.match(await request("control", invalid), /^HTTP\/1.1 400/);
    }
    await server.setMcpServerEnabled(true);
    const reply = await post("/mcp", {
        jsonrpc: "2.0",
        id: 2,
        method: "ping",
        params: { _meta: { padding: " ".repeat(5 * 1024 * 1024) } },
    });
    assert.equal(reply.status, 200);
    assert.deepEqual((await reply.json()).result, {});
});

test("keep-alive rechecks credentials after a change, including split requests", async (t) => {
    const { server, raw, port } = await fixture(t);
    const body = JSON.stringify(status);
    const head = [
        "POST /control?client=test HTTP/1.1",
        "Host: " + host + ":" + port,
        "Content-Type: application/json",
        "Content-Length: " + body.length,
    ].join("\r\n");
    const replies = await raw(
        head + "\r\n\r\n" + body + head + "\r\nConnection: close\r\n\r\n" + body,
    );
    assert.equal(replies.match(/HTTP\/1.1 200/g)?.length, 2);
    await server.setAuthenticationEnabled(true);
    const token = await server.getAccessToken("control");
    const socket = createConnection({ port, host });
    t.after(() => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy(new Error("Missing response")));
    await once(socket, "connect");
    socket.write(
        head +
            "\r\nAuthorization: Bearer " +
            token +
            "\r\nConnection: close\r\n\r\n" +
            body.slice(0, 5),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await server.rotateAccessToken("control");
    socket.write(body.slice(5));
    const [response] = await once(socket, "data");
    assert.match(response.toString(), /^HTTP\/1.1 401/);
});

test("Core and Full enforce read-only group membership", async (t) => {
    const { server, post } = await fixture(t);
    await server.setMcpServerEnabled(true);
    const tools = async () =>
        (await (await post("/mcp", list)).json()).result.tools.map(({ name }) => name);
    const core = await tools();
    assert.equal(core.length, 30);
    assert.ok(core.includes("list_scopes"));
    const full = await server.applyToolPermissionProfile("full");
    const all = await tools();
    assert.equal(all.length, 87);
    const writes = full.groups
        .filter(
            (g) =>
                g.id.endsWith("-unsafe") &&
                !["request-unsafe", "proxy-traffic-control-unsafe"].includes(g.id),
        )
        .flatMap((group) => {
            assert.equal(full.states[group.id], "confirm");
            return group.tools.map((tool) => tool.name);
        });
    for (const group of full.groups.filter((g) => g.label.endsWith(" read"))) {
        for (const tool of group.tools)
            assert.match(tool.name, /^(get|list|lookup|check|test|export)_/);
    }
    for (const name of [
        "create_scope",
        "rename_scope",
        "create_tamper_rule_collection",
        "rename_tamper_rule_collection",
        "create_tamper_rule",
        "rename_tamper_rule",
        "toggle_tamper_rule",
        "move_tamper_rule",
        "rank_tamper_rule",
        "set_environment_variable",
        "create_environment",
        "select_environment",
        "create_hosted_file",
        "create_finding",
        "create_filter_preset",
    ]) {
        assert.ok(writes.includes(name) && all.includes(name) && !core.includes(name), name);
    }
});

test("two SSE clients receive notifications independently; rotation revokes existing streams", async (t) => {
    const { server, stream } = await fixture(t);
    await server.setMcpServerEnabled(true);
    await server.setAuthenticationEnabled(true);
    assert.equal((await stream()).status, 401);
    const auth = bearer(await server.getAccessToken("mcp"));
    const first = await stream(auth);
    const second = await stream(auth);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const a = first.body.getReader();
    const b = second.body.getReader();
    await server.setToolGroupPermissionMode("scope-safe", "disabled");
    for (const reader of [a, b]) {
        const event = await reader.read();
        assert.equal(event.done, false);
        assert.match(new TextDecoder().decode(event.value), /notifications\/tools\/list_changed/);
    }
    await a.cancel();
    await server.setToolGroupPermissionMode("scope-safe", "auto");
    assert.equal((await b.read()).done, false);
    await server.rotateAccessToken("mcp");
    // Drain any queued notifications before observing EOF.
    while (!(await b.read()).done) continue;
    assert.equal((await stream(auth)).status, 401);
});

test("SSE capacity is bounded and freed on disconnect", async (t) => {
    const { server, stream } = await fixture(t);
    await server.setMcpServerEnabled(true);
    const clients = await Promise.all(Array.from({ length: 8 }, () => stream()));
    assert.ok(clients.every((client) => client.status === 200));
    assert.equal((await stream()).status, 429);
    await clients[0].body.cancel();
    let replacement;
    for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        replacement = await stream();
        if (replacement.status !== 429) break;
    }
    assert.equal(replacement.status, 200);
    await server.setMcpServerEnabled(false);
    assert.equal((await stream()).status, 503);
});
