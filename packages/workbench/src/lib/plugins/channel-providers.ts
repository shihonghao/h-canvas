import { useSyncExternalStore } from "react";
import type { ChannelExecutionProgress, ChannelProviderImageInput, ChannelProviderModel, PluginChannelProvider } from "@infinite-canvas/plugin-sdk";
import { channelProviders } from "@infinite-canvas/plugin-sdk/builtin";
import { readonlySnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import type { RegisteredContribution } from "@infinite-canvas/plugin-sdk/runtime";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { pluginRegistry, workspaceBinding } from "./registry";

const PROVIDER_GROUP_PREFIX = "__provider__:";
const GROUP_MODEL_SEPARATOR = "::";

type ProviderEntry = RegisteredContribution<PluginChannelProvider>;

let revision = 0;
const subscribers = new Set<() => void>();
const providerUnsubs = new Map<ProviderEntry, () => void>();
let registryUnsub: (() => void) | null = null;
let currentHostChannels: readonly ModelChannel[] = [];
const syncedProviders = new WeakSet<ProviderEntry>();

function notifyProviderChannels(entry: ProviderEntry, allChannels: readonly ModelChannel[]) {
    if (!entry.value.onChannelsSync || entry.signal.aborted) return;
    const owned = allChannels.filter((channel) => channel.providerId === entry.id);
    try {
        entry.value.onChannelsSync(readonlySnapshot(owned));
    } catch (error) {
        console.error(`[plugins] ${entry.pluginId} ${entry.id} onChannelsSync failed`, error);
    }
}

export function syncChannelProviderHosts(channels: readonly ModelChannel[]) {
    currentHostChannels = channels;
    for (const entry of listActiveChannelProviders()) {
        syncedProviders.add(entry);
        notifyProviderChannels(entry, currentHostChannels);
    }
}

pluginRegistry.subscribe(channelProviders, workspaceBinding, () => {
    for (const entry of listActiveChannelProviders()) {
        if (syncedProviders.has(entry)) continue;
        syncedProviders.add(entry);
        notifyProviderChannels(entry, currentHostChannels);
    }
});

function emit() {
    revision += 1;
    for (const listener of [...subscribers]) listener();
}

function syncProviderSubscriptions() {
    const active = new Set(listActiveChannelProviders());
    for (const [entry, unsubscribe] of [...providerUnsubs]) {
        if (!active.has(entry)) {
            providerUnsubs.delete(entry);
            try { unsubscribe(); } catch (error) { console.error(`[plugins] ${entry.pluginId} ${entry.id} subscribe cleanup failed`, error); }
        }
    }
    for (const entry of active) {
        if (providerUnsubs.has(entry) || !entry.value.subscribe) continue;
        try {
            const unsubscribe = entry.value.subscribe(() => {
                if (providerUnsubs.has(entry) && !entry.signal.aborted) emit();
            });
            providerUnsubs.set(entry, typeof unsubscribe === "function" ? unsubscribe : () => {});
        } catch (error) {
            console.error(`[plugins] ${entry.pluginId} ${entry.id} subscribe failed`, error);
        }
    }
}

function ensureSubscribed() {
    if (registryUnsub) return;
    registryUnsub = pluginRegistry.subscribe(channelProviders, workspaceBinding, () => {
        syncProviderSubscriptions();
        emit();
    });
    syncProviderSubscriptions();
}

export function subscribeChannelProviders(listener: () => void) {
    ensureSubscribed();
    subscribers.add(listener);
    return () => {
        subscribers.delete(listener);
        if (!subscribers.size && registryUnsub) {
            registryUnsub();
            registryUnsub = null;
            for (const [entry, unsubscribe] of [...providerUnsubs]) {
                providerUnsubs.delete(entry);
                try { unsubscribe(); } catch (error) { console.error(`[plugins] ${entry.pluginId} ${entry.id} subscribe cleanup failed`, error); }
            }
        }
    };
}

export function getChannelProviderRevision() {
    return revision;
}

export function useChannelProviderRevision() {
    return useSyncExternalStore(subscribeChannelProviders, getChannelProviderRevision, getChannelProviderRevision);
}

export function encodeProviderGroupId(channelId: string) {
    return `${PROVIDER_GROUP_PREFIX}${channelId}`;
}

export function decodeProviderGroupId(groupId: string) {
    if (!groupId.startsWith(PROVIDER_GROUP_PREFIX)) return null;
    const channelId = groupId.slice(PROVIDER_GROUP_PREFIX.length);
    return channelId || null;
}

export function encodeProviderModel(channelId: string, modelId: string) {
    return `${encodeProviderGroupId(channelId)}${GROUP_MODEL_SEPARATOR}${modelId}`;
}

export function decodeProviderModel(value: string) {
    const index = value.indexOf(GROUP_MODEL_SEPARATOR);
    if (index < 0) return null;
    const channelId = decodeProviderGroupId(value.slice(0, index));
    const modelId = value.slice(index + GROUP_MODEL_SEPARATOR.length);
    return channelId && modelId ? { channelId, modelId } : null;
}

export function isProviderModelValue(value: string | undefined) {
    return Boolean(value && decodeProviderModel(value));
}

export function listActiveChannelProviders(): readonly ProviderEntry[] {
    return pluginRegistry.query(channelProviders, workspaceBinding);
}

export function getChannelProvider(providerId: string | undefined): ProviderEntry | undefined {
    if (!providerId) return undefined;
    return listActiveChannelProviders().find((entry) => entry.id === providerId);
}

export function isChannelVisible(channel: ModelChannel) {
    if (!channel.providerId) return true;
    return Boolean(getChannelProvider(channel.providerId));
}

export function listProviderModels(channel: ModelChannel): readonly ChannelProviderModel[] {
    if (!channel.providerId) return [];
    const entry = getChannelProvider(channel.providerId);
    if (!entry) return [];
    try {
        const models = entry.value.listModels(readonlySnapshot(channel));
        if (!Array.isArray(models)) return [];
        const seen = new Set<string>();
        return models.filter((item): item is ChannelProviderModel => {
            if (!item || typeof item.id !== "string" || !item.id || item.id.includes(GROUP_MODEL_SEPARATOR) || typeof item.label !== "string" || !item.label) return false;
            if (seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        });
    } catch (error) {
        console.error(`[plugins] ${entry.pluginId} ${entry.id} listModels failed`, error);
        return [];
    }
}

export function listSelectableProviderModels(channels: readonly ModelChannel[], capability?: ModelCapability) {
    return channels.flatMap((channel) => {
        if (!channel.providerId) return [];
        return listProviderModels(channel)
            .filter((model) => !capability || model.capability === capability)
            .map((model) => encodeProviderModel(channel.id, model.id));
    });
}

export type ProviderModelIndexEntry = {
    value: string;
    channel: ModelChannel;
    model: ChannelProviderModel;
    subtitle: string;
};

export function buildProviderModelIndex(channels: readonly ModelChannel[]): ReadonlyMap<string, ProviderModelIndexEntry> {
    const index = new Map<string, ProviderModelIndexEntry>();
    for (const channel of channels) {
        if (!channel.providerId) continue;
        for (const model of listProviderModels(channel)) {
            const value = encodeProviderModel(channel.id, model.id);
            index.set(value, {
                value,
                channel,
                model,
                subtitle: model.groupLabel ? `${channel.name} · ${model.groupLabel}` : channel.name,
            });
        }
    }
    return index;
}

export function findProviderModel(channels: readonly ModelChannel[], value: string) {
    const decoded = decodeProviderModel(value);
    if (!decoded) return undefined;
    const channel = channels.find((item) => item.id === decoded.channelId);
    if (!channel || !channel.providerId) return undefined;
    const provider = getChannelProvider(channel.providerId);
    if (!provider) return { channel, provider: undefined, model: undefined, modelId: decoded.modelId };
    const model = listProviderModels(channel).find((item) => item.id === decoded.modelId);
    return { channel, provider, model, modelId: decoded.modelId };
}

export function supportsNegativePrompt(channels: readonly ModelChannel[], value: string) {
    const model = findProviderModel(channels, value)?.model;
    return model?.capability === "image" && model.supportsNegativePrompt === true;
}

export function providerModelSubtitle(channels: readonly ModelChannel[], value: string) {
    const target = findProviderModel(channels, value);
    if (!target?.provider || !target.model) return null;
    return target.model.groupLabel ? `${target.channel.name} · ${target.model.groupLabel}` : target.channel.name;
}

export function validateProviderModel(channel: ModelChannel, modelId: string): string | null {
    const entry = getChannelProvider(channel.providerId);
    if (!entry) return `渠道「${channel.name}」所属插件未启用或已卸载，请重新启用插件或在生成面板切换模型。`;
    if (!entry.value.validateModel) return null;
    try {
        const result = entry.value.validateModel(readonlySnapshot(channel), modelId);
        return typeof result === "string" && result.trim() ? result.trim() : null;
    } catch (error) {
        console.error(`[plugins] ${entry.pluginId} ${entry.id} validateModel failed`, error);
        return `渠道「${channel.name}」校验失败，请检查渠道配置。`;
    }
}

export async function executeProviderImages(
    channels: readonly ModelChannel[],
    request: {
        call: ModelCall;
        prompt: string;
        negativePrompt?: string;
        images: string[];
        options: ChannelProviderImageInput["options"];
    },
    execution?: { signal?: AbortSignal; onProgress?: (progress: ChannelExecutionProgress) => void },
): Promise<string[]> {
    const channel = channels.find((item) => item.id === request.call.channelId && item.providerId === request.call.providerId);
    if (!channel) throw new ModelExecutionError("MODEL_CONFIG_MISSING", "渠道不存在，请重新选择模型。");
    const entry = getChannelProvider(request.call.providerId);
    if (!entry) throw new ModelExecutionError("MODEL_CONFIG_MISSING", `渠道「${channel.name}」所属插件未启用或已卸载，请重新启用插件或切换模型。`);
    if (!entry.value.generateImages) throw new ModelExecutionError("MODEL_FAILED", `渠道「${channel.name}」不支持图片生成。`);
    const signal = execution?.signal ? AbortSignal.any([entry.signal, execution.signal]) : entry.signal;
    signal.throwIfAborted();
    let settled = false;
    const onProgress = execution?.onProgress
        ? (progress: ChannelExecutionProgress) => {
            if (settled || signal.aborted) return;
            try { execution.onProgress?.(progress); } catch (error) { console.error(`[plugins] ${entry.pluginId} ${entry.id} onProgress failed`, error); }
        }
        : undefined;
    try {
        return await pluginRegistry.track(entry, async () => {
            entry.assertActive();
            const images = await entry.value.generateImages!({
                channel: readonlySnapshot(channel),
                modelId: request.call.model,
                prompt: request.prompt,
                ...(typeof request.negativePrompt === "string" && supportsNegativePrompt(channels, encodeProviderModel(channel.id, request.call.model))
                    ? { negativePrompt: request.negativePrompt } : {}),
                systemPrompt: request.call.systemPrompt || undefined,
                images: request.images,
                options: request.options,
                signal,
                onProgress,
            });
            signal.throwIfAborted();
            entry.assertActive();
            if (!Array.isArray(images) || !images.length || images.some((item) => typeof item !== "string" || !item)) {
                throw new ModelExecutionError("MODEL_RESULT_MISSING");
            }
            return images;
        });
    } catch (error) {
        if (signal.aborted) {
            if (execution?.signal?.aborted) throw execution.signal.reason ?? new ModelExecutionError("MODEL_TASK_CANCELLED");
            throw new PluginError("PLUGIN_INACTIVE", { cause: error });
        }
        if (error instanceof ModelExecutionError || error instanceof PluginError) throw error;
        const message = error instanceof Error && error.message.trim() ? error.message.trim() : undefined;
        throw new ModelExecutionError("MODEL_FAILED", message);
    } finally {
        settled = true;
    }
}
