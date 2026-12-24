import type { Headers } from "caido:http";
import type { AccessEndpoint } from "shared";

import type { AccessTokens } from "./access-tokens";
import type { HttpRequestContext } from "./server";

export const isLoopbackAddress = (address?: string) => {
    const host = address
        ?.toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/^::ffff:/, "");
    return (
        host === "localhost" ||
        host === "::1" ||
        host === "0:0:0:0:0:0:0:1" ||
        /^127(?:\.\d{1,3}){3}$/.test(host ?? "")
    );
};

const validHost = (host: string, bind: string, port: number, localAddress?: string) => {
    const authority = host.toLowerCase();
    const matches = (name: string) => {
        const literal = name.includes(":") ? "[" + name + "]" : name.toLowerCase();
        return authority === literal + ":" + port || (port === 80 && authority === literal);
    };
    // A wildcard bind does not authorize arbitrary DNS names.
    return (
        matches(bind) ||
        (localAddress !== undefined && matches(localAddress)) ||
        ((isLoopbackAddress(bind) || isLoopbackAddress(localAddress)) && matches("localhost"))
    );
};

export function checkRequest(
    endpoint: AccessEndpoint,
    headers: Pick<Headers, "get" | "has">,
    context: HttpRequestContext,
    listener: { host: string; port: number },
    access: AccessTokens,
): number | undefined {
    if (endpoint === "control" && !isLoopbackAddress(context.remoteAddress)) return 403;
    if (!validHost(headers.get("host") ?? "", listener.host, listener.port, context.localAddress))
        return 403;
    // These are native-client endpoints, not browser APIs. Reject even Origin: null.
    if (headers.has("origin") || headers.get("sec-fetch-site") === "cross-site") return 403;
    if (!access.accepts(endpoint, headers.get("authorization") ?? "")) return 401;
    return undefined;
}
