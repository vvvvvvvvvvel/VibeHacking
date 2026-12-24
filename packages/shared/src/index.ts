export type McpSettings = {
    enabled: boolean;
    authenticationEnabled: boolean;
    host: string;
    port: number;
    confirmationTimeoutSeconds: number;
    url: string;
    controlUrl: string;
};

export type McpConfigInput = {
    host: string;
    port: number;
};

export type ToolPermissionProfile = "core" | "full";
export type AccessEndpoint = "mcp" | "control";

export type McpServerState = {
    settings: McpSettings;
    toolPermissions: ToolPermissions;
};

export type BackendAPI = {
    getMcpServerState: () => Promise<McpServerState>;
    getMcpServerSettings: () => Promise<McpSettings>;
    setMcpServerEnabled: (enabled: boolean) => Promise<McpSettings>;
    setAuthenticationEnabled: (enabled: boolean) => Promise<McpSettings>;
    getAccessToken: (endpoint: AccessEndpoint) => Promise<string>;
    rotateAccessToken: (endpoint: AccessEndpoint) => Promise<void>;
    updateMcpServerConfig: (config: McpConfigInput) => Promise<McpSettings>;
    setToolConfirmationTimeout: (seconds: number) => Promise<McpSettings>;
    getToolGroupPermissionModes: () => Promise<ToolPermissions>;
    setToolGroupPermissionMode: (groupId: string, mode: ToolGroupMode) => Promise<ToolPermissions>;
    setAllToolGroupPermissionModes: (mode: ToolGroupMode) => Promise<ToolPermissions>;
    applyToolPermissionProfile: (profile: ToolPermissionProfile) => Promise<ToolPermissions>;
    resolveToolActionConfirmation: (id: number, confirmed: boolean) => Promise<boolean>;
};

export type BackendEvents = {
    "vibe-hacking:tool-action-confirmation-requested": (
        action: string,
        details: string,
        id: number,
        summary: string,
    ) => void;
    "vibe-hacking:tool-action-confirmation-closed": (id: number) => void;
    "vibe-hacking:mcp-server-settings-changed": (settings: McpSettings) => void;
    "vibe-hacking:tool-group-permission-modes-changed": (permissions: ToolPermissions) => void;
};

export type ToolGroupMode = "auto" | "confirm" | "disabled";

export type ToolGroupTool = {
    name: string;
    action: string;
};

export type ToolGroup = {
    id: string;
    label: string;
    tools: ToolGroupTool[];
};

export type ToolPermissions = {
    groups: ToolGroup[];
    states: Record<string, ToolGroupMode>;
    profile: ToolPermissionProfile | "custom";
};

export const MCP_DEFAULT_HOST = "127.0.0.1";
export const MCP_DEFAULT_PORT = 3333;
export const MCP_DEFAULT_CONFIRMATION_TIMEOUT_SECONDS = 5 * 60;
export const MCP_MIN_CONFIRMATION_TIMEOUT_SECONDS = 5;
export const MCP_MAX_CONFIRMATION_TIMEOUT_SECONDS = 3600;
export const MCP_ENDPOINT_PATH = "/mcp";
export const MCP_CONTROL_ENDPOINT_PATH = "/control";
export const MCP_PLUGIN_VERSION = "4.1.0";
