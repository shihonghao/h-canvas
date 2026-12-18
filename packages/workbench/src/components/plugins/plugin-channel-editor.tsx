import { useId, useLayoutEffect, useMemo, useState } from "react";
import { channelProviders } from "@infinite-canvas/plugin-sdk/builtin";
import { readonlySnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { PluginScope } from "@infinite-canvas/plugin-sdk/scope";
import { providerConfigSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { workspaceBinding } from "@workbench/lib/plugins/registry";
import { getPluginContributions } from "@workbench/lib/plugins/runtime";
import { usePluginStore } from "@workbench/stores/use-plugin-store";
import { PluginBoundary } from "./plugin-contributions";

type PluginChannelEditorProps = {
    channel: ModelChannel;
    signal: AbortSignal;
    onChange: (patch: Partial<Pick<ModelChannel, "name" | "baseUrl" | "providerConfig">>) => void;
    onCloseSettings: () => void;
};

export function PluginChannelEditor({ channel, signal, onChange, onCloseSettings }: PluginChannelEditorProps) {
    usePluginStore((state) => state.revision);
    const viewId = useId();
    const [scope, setScope] = useState<PluginScope>();
    useLayoutEffect(() => {
        if (signal.aborted) return;
        const view = new PluginScope();
        const close = () => {
            view.cancel();
            void view.close().catch((error) => console.error("[plugins] channel editor cleanup failed", error));
        };
        signal.addEventListener("abort", close, { once: true });
        setScope(view);
        return () => { signal.removeEventListener("abort", close); close(); };
    }, [channel.id, channel.providerId, signal]);

    const binding = useMemo<ScopeBinding | null>(
        () => scope ? { ...workspaceBinding, kind: "view", viewId: `channel-provider:${channel.id}:${viewId}`, signal: scope.signal } : null,
        [scope, channel.id, viewId],
    );
    const snapshot = useMemo(() => readonlySnapshot(channel), [channel]);

    if (!scope || !binding || scope.signal.aborted || !channel.providerId) return null;
    const provider = getPluginContributions(channelProviders, binding, scope).find(({ entry }) => entry.id === channel.providerId);
    if (!provider) return null;

    const Editor = provider.item.Editor;
    const handleChange: PluginChannelEditorProps["onChange"] = (patch) => {
        if (scope.signal.aborted || provider.entry.signal.aborted || signal.aborted) return;
        const safePatch: Partial<Pick<ModelChannel, "name" | "baseUrl" | "providerConfig">> = {};
        if (typeof patch.name === "string") safePatch.name = patch.name;
        if (typeof patch.baseUrl === "string") safePatch.baseUrl = patch.baseUrl;
        if (patch.providerConfig !== undefined) {
            const parsed = providerConfigSchema.safeParse(patch.providerConfig);
            if (!parsed.success) {
                console.error(`[plugins] ${provider.ctx.id} ${provider.entry.id} rejected invalid or sensitive providerConfig`, parsed.error);
                return;
            }
            safePatch.providerConfig = parsed.data;
        }
        onChange(safePatch);
    };
    const handleClose = () => {
        if (scope.signal.aborted || provider.entry.signal.aborted || signal.aborted) return;
        onCloseSettings();
    };

    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
            <PluginBoundary
                resetKey={`${channel.id}:${provider.entry.instanceId}`}
                remountOnReset
                pluginId={provider.ctx.id}
                contributionId={`${provider.entry.point}/${provider.entry.id}`}
                callbackName="Editor"
            >
                <Editor ctx={provider.ctx} channel={snapshot} onChange={handleChange} onCloseSettings={handleClose} />
            </PluginBoundary>
        </div>
    );
}
