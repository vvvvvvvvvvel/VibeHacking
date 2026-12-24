# Vibe Hacking

A Caido MCP plugin that exposes a clean, safe, and well-documented tool surface for agents. It standardizes tool schemas, descriptions, and behaviors across requests, Automate, Replay, filters, scopes, traffic control, Tamper rules, and WebSocket history.

## Highlights

- **MCP-native**: exposes an MCP server over Streamable HTTP inside Caido.
- **Tool governance**: start with a focused `Core` profile, switch to `Full`, or customize each group with `auto`, `confirm`, and `disabled` modes.
- **Clear UX**: user‑friendly tool names in the UI (no SDK internals).
- **History-first output**: request and WebSocket tools use stable list/get envelopes, Caido-native filters, field projection, and bounded body serialization.

![Overview](./assets/screenshot-overview.png)

## Install

1. Build the plugin in this repo.
2. Load it in Caido as a local plugin.

> If you already have a dev flow, just build and load as usual.

## Compatibility

- **Caido**: v0.59.0+

## Usage

- Open the plugin page in Caido.
- Keep the focused **Core** profile for normal agent work, or switch to **Full** when the peripheral Caido APIs are needed.
- Use the **Tools** section to set each group to `auto`, `confirm`, or `disabled`.
- Call tools from your agent and rely on consistent JSON outputs.

The repository also includes agent workflow guides under [`skills/`](./skills/). The canonical
guide is [`skills/caido-mcp/SKILL.md`](./skills/caido-mcp/SKILL.md); each skill keeps its own
references inside its bundle.

## Access and limits

**Require bearer tokens** is off by default. Without it, any local process can change
settings through control, even when MCP is stopped. Keep the default loopback binding.
Anyone who can reach an enabled MCP endpoint can use the tools allowed by its profile.
Bearer tokens do not encrypt HTTP traffic.

Enable the switch in Server to generate separate MCP and control tokens. Copy or rotate
each token there. Clients send `Authorization: Bearer <token>`. The setup examples use
`CAIDO_MCP_TOKEN` and `CAIDO_CONTROL_TOKEN` respectively. Do not give the control token
to MCP clients. Tokens are stored in non-exportable Caido KV, never returned by either
HTTP endpoint. Disabling authentication deletes both tokens.

Both endpoints require the listener's Host and port and reject requests with Origin.
They are intended for native clients, not direct calls from web pages. Control requires
JSON and a loopback peer even with a valid token.

| Limit                                             | Value  |
| ------------------------------------------------- | ------ |
| MCP request body                                  | 16 MiB |
| Control request body                              | 64 KiB |
| Request line and headers                          | 16 KiB |
| In-flight body budget per listener                | 64 MiB |
| Connections per listener                          | 128    |
| Time to read a request, including idle keep-alive | 30 s   |
| Concurrent SSE subscriptions                      | 8      |

The read deadline does not run while waiting for confirmation or streaming events.
Changing authentication or rotating the MCP token closes active subscriptions and
cancels pending approvals. Confirmation details show a bounded preview, not raw bodies.

Environment, filter, finding, file, scope and Tamper changes now use their **Manage**
groups. Core hides those operations, including scope creation and renaming. Full asks for
confirmation by default. Existing custom group modes still apply.

## API Control

The plugin exposes a localhost-only control endpoint at `http://127.0.0.1:<port>/control`.
When MCP also listens on a local host, both endpoints share one server. When MCP listens on
another interface, control stays local on the same port.

```bash
curl -sS -X POST "$CONTROL_URL" \
  -H "content-type: application/json" \
  -d '{"method":"setMcpServerEnabled","params":{"enabled":true}}'
```

Control requests are accepted only when the TCP peer is loopback, for example `127.0.0.1`
or `::1`. If MCP is bound to `0.0.0.0`, the control route is still served by that listener,
but non-loopback peers receive `403`.

Supported methods: `getMcpServerSettings`, `setMcpServerEnabled`,
`updateMcpServerConfig`, `setToolConfirmationTimeout`, `getToolGroupPermissionModes`,
`applyToolPermissionProfile`, `setToolGroupPermissionMode`, and
`setAllToolGroupPermissionModes`.

## Tooling Notes

- Some tools accept arrays even when the name is singular — this is intentional to support batch operations while keeping UI labels simple.
- Discovery tools are not scope-limited by default: `list_requests` returns all traffic (annotating `in_scope`), and Sitemap/WebSocket lists only filter by scope when an explicit `scope_id` is passed. Since Caido scopes are often broad (e.g. `.+`), narrow by host with HTTPQL (`req.host.eq` / `req.host.regex`) instead.
- Broad history discovery should start with `list_requests` / `list_websocket_messages` and tight `fields`; exact follow-up should use `get_requests_by_ids` / `get_websocket_messages_by_ids`.
- `list_requests` uses native Caido cursor pagination; feed `page_info.end_cursor`/`start_cursor` back as `cursor`.
- `list_requests.filter` is a raw HTTPQL string for method, host, status, port, time, path, raw, and row constraints.
- `list_websocket_streams.filter` is a raw StreamQL string applied by Caido before cursor pagination and counting.
- HTTP body output uses `{ encoding, size, text|base64, omitted_reason }`. Raw request/response bytes are returned only when requested through `fields`.
- `list_requests.serialization.include_body=false` by default for broad discovery; set it to `true` or request body/raw paths explicitly through `fields`.
- Sitemap tools expose Caido's deduplicated Sitemap tree; use `list_sitemap_roots` / `list_sitemap_descendants` for tree discovery and `list_sitemap_entry_requests` for cursor-paginated requests attached to one entry.
- Sitemap entry lists use offset pagination and return `has_more` / `next_offset`; they do not expose unusable GraphQL cursors.
- Sitemap entry lists use `request_limit=0` by default, which returns request counts without samples; set `request_limit>0` when projecting `requests.items.*`.
- Nested Sitemap `requests` include only `count` and optional sampled `items`; use `list_sitemap_entry_requests` for request pagination cursors.
- `list_sitemap_entry_requests` returns concrete HTTP history-shaped items and supports the same `serialization`, `regex_excerpt`, `fields`, and `exclude_fields` controls as `list_requests`.
- `fields` and `exclude_fields` project item payloads while preserving envelopes such as `page_info`, `items`, `requested`, `found`, and `results`.

## Core Tool Catalog

Request history:

- `list_requests`
- `get_requests_by_ids`
- `match_requests`
- `send_requests`
- `send_raw_requests`
- `check_requests_scope`
- `summarize_request_cookies`
- `summarize_request_auth_headers`

WebSocket/SSE:

- `list_websocket_streams`
- `get_websocket_streams_by_ids`
- `list_websocket_messages`
- `get_websocket_messages_by_ids`
- `get_websocket_message_edits_by_ids`

Automate:

- `list_automate_sessions`
- `get_automate_session`
- `get_automate_entry`
- `list_automate_entry_requests`

Sitemap:

- `list_sitemap_roots`
- `list_sitemap_descendants`
- `get_sitemap_entries_by_ids`
- `list_sitemap_entry_requests`

Environment:

- `list_environments`
- `get_environment`
- `get_environment_context`
- `create_environment`
- `update_environment`
- `delete_environment`
- `select_environment`
- `get_environment_variable`
- `list_environment_variables`
- `set_environment_variable`

Proxy traffic control:

- `get_proxy_traffic_control`
- `set_proxy_traffic_control`

Other existing groups cover Replay, Tamper rules, scopes, findings, hosted files, and project/runtime info.

Example request discovery:

```json
{
    "limit": 50,
    "filter": "req.host.eq:\"example.com\" AND req.method.eq:\"POST\" AND (resp.code.eq:200 OR resp.code.eq:401)",
    "fields": ["cursor", "id", "time", "request.method", "request.url", "response.status_code"]
}
```

## Development

```bash
pnpm install
pnpm check
pnpm build
```

Watch mode:

```bash
pnpm watch
```

## License

MIT
