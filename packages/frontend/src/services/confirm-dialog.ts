import { showQDialog } from "@/services/dialog";
import type { FrontendSDK } from "@/types";

let stopConfirmEvent: (() => void) | undefined;

export const registerConfirmDialog = (sdk: FrontendSDK) => {
    if (stopConfirmEvent !== undefined) return;
    const dialogs = new Map<number, { close: () => void }>();
    const requested = sdk.backend.onEvent(
        "vibe-hacking:tool-action-confirmation-requested",
        (tool, details, id, summary) => {
            const answer = (confirmed: boolean) => {
                if (!dialogs.delete(id)) return;
                void sdk.backend
                    .resolveToolActionConfirmation(id, confirmed)
                    .then((accepted) => {
                        if (!accepted)
                            sdk.window.showToast("Confirmation already closed.", {
                                variant: "info",
                            });
                    })
                    .catch(() =>
                        sdk.window.showToast("Could not submit confirmation.", {
                            variant: "error",
                        }),
                    );
            };
            const dialog = showQDialog(sdk, {
                title: tool,
                kicker: "MCP confirmation",
                message: summary,
                detailsTitle: "Details",
                details,
                okText: "Approve",
                cancelText: "Deny",
                closeOnMask: false,
                onOk: () => answer(true),
                onCancel: () => answer(false),
            });
            dialogs.set(id, dialog);
        },
    );
    const closed = sdk.backend.onEvent("vibe-hacking:tool-action-confirmation-closed", (id) => {
        const dialog = dialogs.get(id);
        dialogs.delete(id);
        dialog?.close();
    });
    stopConfirmEvent = () => {
        requested.stop();
        closed.stop();
        for (const dialog of dialogs.values()) dialog.close();
        dialogs.clear();
    };
};
