import { readFile, writeFile } from "fs/promises";
import { join } from "path";

import {
    MCP_DEFAULT_CONFIRMATION_TIMEOUT_SECONDS,
    MCP_DEFAULT_HOST,
    MCP_DEFAULT_PORT,
    MCP_MAX_CONFIRMATION_TIMEOUT_SECONDS,
    MCP_MIN_CONFIRMATION_TIMEOUT_SECONDS,
    type McpSettings,
} from "shared";
import { z } from "zod";

import type { MCPSDK } from "./types/sdk";

export type SettingsSnapshot = {
    enabled: boolean;
    host: string;
    port: number;
    confirmationTimeoutSeconds: number;
};

const settingsSchema = z.object({
    enabled: z.boolean().optional(),
    host: z.string().trim().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    confirmationTimeoutSeconds: z
        .number()
        .int()
        .min(MCP_MIN_CONFIRMATION_TIMEOUT_SECONDS)
        .max(MCP_MAX_CONFIRMATION_TIMEOUT_SECONDS)
        .optional(),
});

const SETTINGS_KEY = "mcp-server-settings";

export class McpSettingsStore {
    private readonly sdk: MCPSDK;
    private readonly settingsPath: string;
    private keyDefined = false;
    private persistQueue: Promise<void> = Promise.resolve();
    private state: SettingsSnapshot;

    constructor(sdk: MCPSDK) {
        this.sdk = sdk;
        this.settingsPath = join(this.sdk.meta.path(), "settings.json");
        this.state = {
            enabled: false,
            host: MCP_DEFAULT_HOST,
            port: MCP_DEFAULT_PORT,
            confirmationTimeoutSeconds: MCP_DEFAULT_CONFIRMATION_TIMEOUT_SECONDS,
        };
    }

    getSnapshot(): SettingsSnapshot {
        return { ...this.state };
    }

    applySnapshot(snapshot: SettingsSnapshot) {
        this.state = { ...snapshot };
    }

    get enabled(): boolean {
        return this.state.enabled;
    }

    get host(): string {
        return this.state.host;
    }

    get port(): number {
        return this.state.port;
    }

    get confirmationTimeoutMs(): number {
        return this.state.confirmationTimeoutSeconds * 1000;
    }

    getMcpServerSettings(
        endpointPath: string,
        controlEndpointPath: string,
        authenticationEnabled: boolean,
    ): McpSettings {
        const displayHost = this.state.host === "0.0.0.0" ? "127.0.0.1" : this.state.host;
        return {
            enabled: this.state.enabled,
            authenticationEnabled,
            host: this.state.host,
            port: this.state.port,
            confirmationTimeoutSeconds: this.state.confirmationTimeoutSeconds,
            url: `http://${displayHost.includes(":") ? "[" + displayHost + "]" : displayHost}:${this.state.port}${endpointPath}`,
            controlUrl: `http://127.0.0.1:${this.state.port}${controlEndpointPath}`,
        };
    }

    setMcpServerEnabled(enabled: boolean) {
        this.state = { ...this.state, enabled };
    }

    overrideConfig(input: { host?: string; port?: number }) {
        const host = input.host ?? this.state.host;
        const port = input.port ?? this.state.port;
        const validated = this.validateConfig({ host, port });
        this.state = { ...this.state, ...validated };
    }

    updateMcpServerConfig(input: { host: string; port: number }) {
        const { host, port } = this.validateConfig(input);
        this.state = { ...this.state, host, port };
    }

    setToolConfirmationTimeout(seconds: number) {
        const confirmationTimeoutSeconds = this.validateConfirmationTimeout(seconds);
        this.state = { ...this.state, confirmationTimeoutSeconds };
    }

    async load(): Promise<SettingsSnapshot | undefined> {
        await this.defineKey();
        try {
            const stored = await this.sdk.kv.get(SETTINGS_KEY);
            if (stored !== null && stored !== undefined) {
                const snapshot = this.parseSnapshot(stored);
                await this.clearLegacyFile();
                return snapshot;
            }
        } catch (err) {
            this.sdk.console.error(`Failed to read MCP settings from KV: ${this.message(err)}`);
            throw err;
        }

        try {
            const raw = await readFile(this.settingsPath, { encoding: "utf8" });
            const snapshot = this.parseSnapshot(JSON.parse(String(raw)) as unknown);
            this.state = snapshot;
            await this.save();
            await this.clearLegacyFile();
            return snapshot;
        } catch (err) {
            const message = this.message(err);
            if (!this.isMissingFileError(message)) {
                this.sdk.console.error(`Failed to migrate legacy MCP settings: ${message}`);
            }
            await this.save();
            await this.clearLegacyFile();
            return undefined;
        }
    }

    save(): Promise<void> {
        const operation = this.persistQueue.then(() => this.saveInternal());
        this.persistQueue = operation.catch(() => undefined);
        return operation;
    }

    private async saveInternal(): Promise<void> {
        await this.defineKey();
        await this.sdk.kv.set(SETTINGS_KEY, { ...this.state });
    }

    private async defineKey() {
        if (this.keyDefined) return;
        await this.sdk.kv.define(SETTINGS_KEY, { exportable: true });
        this.keyDefined = true;
    }

    private parseSnapshot(value: unknown): SettingsSnapshot {
        const parsed = settingsSchema.parse(value);
        return {
            enabled: parsed.enabled ?? this.state.enabled,
            host: parsed.host ?? this.state.host,
            port: parsed.port ?? this.state.port,
            confirmationTimeoutSeconds:
                parsed.confirmationTimeoutSeconds ?? this.state.confirmationTimeoutSeconds,
        };
    }

    private async clearLegacyFile() {
        try {
            await readFile(this.settingsPath);
            await writeFile(this.settingsPath, "{}\n");
        } catch (err) {
            const message = this.message(err);
            if (!this.isMissingFileError(message)) {
                this.sdk.console.error(`Failed to clear legacy MCP settings: ${message}`);
            }
        }
    }

    private message(error: unknown) {
        return error instanceof Error ? error.message : String(error);
    }

    private isMissingFileError(message: string) {
        const normalized = message.toLowerCase();
        return normalized.includes("no such file") || normalized.includes("enoent");
    }

    private validateConfig(input: { host: string; port: number }) {
        const nextHost = input.host.trim().replace(/^\[([^\]]+)\]$/, "$1");
        const nextPort = input.port;
        if (!z.union([z.ipv4(), z.ipv6(), z.hostname()]).safeParse(nextHost).success) {
            throw new Error("Use a valid host name or IP address");
        }
        if (!Number.isInteger(nextPort) || nextPort <= 0 || nextPort > 65535) {
            throw new Error("Port must be between 1 and 65535");
        }
        return { host: nextHost, port: nextPort };
    }

    private validateConfirmationTimeout(seconds: number) {
        const value = Math.floor(seconds);
        if (
            !Number.isFinite(value) ||
            value < MCP_MIN_CONFIRMATION_TIMEOUT_SECONDS ||
            value > MCP_MAX_CONFIRMATION_TIMEOUT_SECONDS
        ) {
            throw new Error(
                `Confirmation timeout must be between ${MCP_MIN_CONFIRMATION_TIMEOUT_SECONDS} and ${MCP_MAX_CONFIRMATION_TIMEOUT_SECONDS} seconds`,
            );
        }
        return value;
    }
}
