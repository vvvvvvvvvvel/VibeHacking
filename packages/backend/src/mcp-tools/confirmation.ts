import { Buffer } from "buffer";

import { isLoopbackAddress } from "../request-guard";

import { rawHttpRequestConnection, type RawHttpRequestInput } from "./raw-request";

const MAX_ITEMS = 10;
const compact = (value: string) =>
    value.slice(0, 160).replace(/[\s\u202a-\u202e\u2066-\u2069]/g, " ") +
    (value.length > 160 ? "..." : "");

function describeTarget(input: RawHttpRequestInput) {
    const { host, port, isTls } = rawHttpRequestConnection(input);
    const prefix =
        "raw_text" in input
            ? input.raw_text.slice(0, 512)
            : Buffer.from(input.raw_base64.slice(0, 684), "base64").toString("latin1");
    const [method = "", target = ""] = prefix.split(/\s+/, 2);
    const verb = method && /^[A-Z]{1,16}$/.test(method) ? method : "HTTP";
    const path = target.startsWith("/") ? compact(target.split(/[?#]/, 1)[0] ?? "") : "";
    const local = isLoopbackAddress(host) || host === "0.0.0.0" || host === "::";
    return (
        (local ? "Local address: " : "") +
        verb +
        " " +
        (isTls ? "https://" : "http://") +
        compact(host) +
        ":" +
        port +
        path
    );
}

// Only forward review metadata to the UI. Raw input, headers and free-form values may contain secrets.
function preview(value: unknown, key = "", depth = 0): unknown {
    if (depth > 4) return "[...]";
    if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ITEMS).map((item) => preview(item, key, depth + 1));
        if (value.length > MAX_ITEMS) items.push("+" + (value.length - MAX_ITEMS) + " more");
        return items;
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value)
                .slice(0, 24)
                .map(([name, item]) => [compact(name), preview(item, name, depth + 1)]),
        );
    }
    if (typeof value !== "string") return value;
    return /^(?:.*_)?ids?$|^(?:name|host|operation|target|part|mode|type|method|direction)$/.test(
        key,
    )
        ? compact(value)
        : "[hidden]";
}

export function formatConfirmation(tool: string, params: Record<string, unknown>) {
    if (tool === "send_raw_requests" && Array.isArray(params.items) && params.items.length) {
        const requests = params.items as RawHttpRequestInput[];
        const targets = requests.slice(0, MAX_ITEMS).map(describeTarget);
        const local = requests.some(
            ({ host }) => isLoopbackAddress(host) || host === "0.0.0.0" || host === "::",
        );
        const summary =
            requests.length === 1
                ? targets[0]!
                : requests.length + " HTTP requests" + (local ? " (includes a local address)" : "");
        if (requests.length > MAX_ITEMS)
            targets.push("+" + (requests.length - MAX_ITEMS) + " more");
        return {
            summary,
            details:
                targets.join("\n") +
                "\nSave: " +
                String((params.options as { save?: boolean } | undefined)?.save ?? false),
        };
    }
    const items = Object.values(params).find(Array.isArray);
    const summary = items ? items.length + (items.length === 1 ? " item" : " items") : "";
    const details = Object.keys(params).length ? JSON.stringify(preview(params), null, 2) : "";
    return { summary, details: details.length > 4096 ? details.slice(0, 4096) + "\n..." : details };
}
