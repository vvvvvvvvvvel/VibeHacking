import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ZodType } from "zod";

import type { ConfirmActionStore } from "../confirm-actions";
import type { GraphqlExecutor } from "../graphql";
import type { ToolGroupId, ToolPermissionsStore } from "../tool-permissions";
import type { MCPSDK } from "../types/sdk";

import { formatConfirmation } from "./confirmation";
import type { ActionPayload, ToolResult } from "./shared";
import { isToolResult } from "./shared";

export type ToolContext = {
    server: McpServer;
    sdk: MCPSDK;
    graphql: GraphqlExecutor;
    store: ConfirmActionStore;
    permissions: ToolPermissionsStore;
};

const toolActionRegistries = new WeakMap<McpServer, Map<string, RegisteredTool>>();

export const attachToolActionRegistry = (
    server: McpServer,
    toolsByAction: Map<string, RegisteredTool>,
) => {
    toolActionRegistries.set(server, toolsByAction);
};

const executeAction = async (
    sdk: MCPSDK,
    store: ConfirmActionStore,
    permissions: ToolPermissionsStore,
    payload: ActionPayload,
): Promise<ToolResult> => {
    const mode = permissions.getModeForAction(payload.action);
    if (mode === "disabled") {
        throw new Error("Tool disabled");
    }
    const needsConfirm = mode === "confirm";
    if (needsConfirm) {
        const { summary, details } = formatConfirmation(payload.toolName, payload.params);
        const { id, promise } = store.createPendingAction(
            payload.action,
            payload.params,
            async () => {
                if (permissions.getModeForAction(payload.action) === "disabled") {
                    throw new Error("Tool disabled");
                }
                const result = await store.runAction(payload.action, payload.params);
                if (isToolResult(result)) return result;
                return { content: [{ type: "text", text: "ok" }] };
            },
        );
        sdk.api.send(
            "vibe-hacking:tool-action-confirmation-requested",
            payload.toolName,
            details,
            id,
            summary,
        );
        const result = await promise;
        if (result.error !== undefined) {
            sdk.console.error(`MCP action failed: ${result.action} id=${id} error=${result.error}`);
            return {
                content: [{ type: "text", text: `error: ${result.error}` }],
                isError: true,
            };
        }
        if (!result.confirmed) {
            return {
                content: [{ type: "text", text: `User rejected action ${payload.action}` }],
                isError: true,
            };
        }
        return (
            (result.result as ToolResult) ?? {
                content: [{ type: "text", text: "ok" }],
            }
        );
    }
    const result = await store.runAction(payload.action, payload.params);
    if (isToolResult(result)) return result;
    return { content: [{ type: "text", text: "ok" }] };
};

export const registerToolAction = (
    server: McpServer,
    sdk: MCPSDK,
    store: ConfirmActionStore,
    permissions: ToolPermissionsStore,
    config: {
        action: string;
        group: ToolGroupId;
        toolName: string;
        description: string;
        inputSchema: ZodType;
        handler: (params: Record<string, unknown>) => unknown;
        annotations?: Partial<ToolAnnotations>;
        confirm?: never;
    },
): RegisteredTool => {
    const annotations: ToolAnnotations = {
        ...config.annotations,
    };
    store.registerAction(config.action, config.handler);
    permissions.registerTool(config.action, config.group, config.toolName);
    const tool = server.registerTool(
        config.toolName,
        {
            description: config.description,
            inputSchema: config.inputSchema,
            annotations,
        },
        async (input: unknown) => {
            const payload: ActionPayload = {
                toolName: config.toolName,
                action: config.action,
                params: input as Record<string, unknown>,
            };
            return await executeAction(sdk, store, permissions, payload);
        },
    );
    toolActionRegistries.get(server)?.set(config.action, tool);
    return tool;
};
