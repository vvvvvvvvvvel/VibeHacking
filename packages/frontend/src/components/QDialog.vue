<template>
    <div class="mcp-dialog">
        <div class="mcp-dialog__header">
            <p class="mcp-dialog__kicker">{{ kicker }}</p>
            <h2 class="mcp-dialog__title">{{ title }}</h2>
        </div>
        <p v-if="message" class="mcp-dialog__text mcp-dialog__action">
            {{ message }}
        </p>
        <details v-if="details" class="mcp-dialog__details">
            <summary class="mcp-dialog__details-toggle">{{ detailsTitle }}</summary>
            <pre class="mcp-dialog__details-body">{{ details }}</pre>
        </details>
        <div class="mcp-dialog__actions">
            <button
                v-if="showCancel"
                class="mcp-dialog__btn"
                type="button"
                @click="$emit('cancel')"
            >
                {{ cancelText }}
            </button>
            <button class="mcp-dialog__btn primary" type="button" @click="$emit('ok')">
                {{ okText }}
            </button>
        </div>
    </div>
</template>

<script setup lang="ts">
const {
    title = "Test dialog",
    message = "",
    kicker = "Prompt",
    details = "",
    detailsTitle = "Details",
    okText = "OK",
    cancelText = "Cancel",
    showCancel = true,
} = defineProps<{
    title?: string;
    message?: string;
    kicker?: string;
    details?: string;
    detailsTitle?: string;
    okText?: string;
    cancelText?: string;
    showCancel?: boolean;
}>();
defineEmits<{ ok: []; cancel: [] }>();
</script>

<style src="../styles/dialog.css"></style>
