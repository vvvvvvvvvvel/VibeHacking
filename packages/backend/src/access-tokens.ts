import { createHash, randomBytes } from "crypto";

import type { KVSDK } from "caido:plugin";
import type { AccessEndpoint } from "shared";
import { z } from "zod";

const KEY = "mcp-access-tokens";
const token = z.string().regex(/^[a-f0-9]{64}$/);
const tokenPair = z.object({ mcp: token, control: token }).strict();
const generateToken = () => randomBytes(32).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export class AccessTokens {
    private tokens?: z.infer<typeof tokenPair>;
    private loaded = false;

    constructor(private readonly kv: Pick<KVSDK, "define" | "get" | "set" | "del">) {}

    async load() {
        this.loaded = false;
        await this.kv.define(KEY, { exportable: false });
        const stored = await this.kv.get(KEY);
        const parsed = tokenPair.optional().safeParse(stored ?? undefined);
        if (!parsed.success || (parsed.data && parsed.data.mcp === parsed.data.control)) {
            throw new Error("Invalid stored access tokens. Refusing to start HTTP listeners.");
        }
        this.tokens = parsed.data;
        this.loaded = true;
    }

    get enabled() {
        return this.tokens !== undefined;
    }

    async setEnabled(enabled: boolean) {
        if (typeof enabled !== "boolean") throw new Error("Invalid authentication setting");
        if (this.enabled === enabled) return;
        if (enabled) {
            const next = { mcp: generateToken(), control: generateToken() };
            await this.kv.set(KEY, next);
            this.tokens = next;
        } else {
            await this.kv.del(KEY);
            this.tokens = undefined;
        }
    }

    get(endpoint: AccessEndpoint) {
        if (endpoint !== "mcp" && endpoint !== "control") throw new Error("Invalid endpoint");
        if (!this.tokens) throw new Error("Authentication is disabled");
        return this.tokens[endpoint];
    }

    async rotate(endpoint: AccessEndpoint) {
        if (!this.tokens) throw new Error("Authentication is disabled");
        if (endpoint !== "mcp" && endpoint !== "control") throw new Error("Invalid endpoint");
        const next = { ...this.tokens, [endpoint]: generateToken() };
        await this.kv.set(KEY, next);
        this.tokens = next;
    }

    accepts(endpoint: AccessEndpoint, authorization: string) {
        if (!this.loaded) return false;
        if (!this.tokens) return true;
        const value = /^Bearer +([a-f0-9]{64})$/i.exec(authorization)?.[1];
        // QuickJS has no timingSafeEqual. Compare fixed-size digests, not token prefixes.
        return value !== undefined && digest(value) === digest(this.tokens[endpoint]);
    }
}
