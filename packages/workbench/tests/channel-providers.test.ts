import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React, { act } from "react";
import { renderToString } from "react-dom/server";
import localforage from "localforage";
import * as points from "@infinite-canvas/plugin-sdk/builtin";
import type { CanvasNodeContext, ChannelExecutionProgress, ChannelProviderModel, PluginChannelProvider } from "@infinite-canvas/plugin-sdk";
import { channelsSchema, providerConfigSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { PluginPackage } from "@infinite-canvas/shared/plugins";
import type { AiConfig } from "../src/stores/use-config-store";
import { createMemoryCollection, createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";
import { installTestDom } from "./helpers/dom";

const requireFromWorkbench = createRequire(import.meta.url);
const dedupedReact = new Map<string, string>(
    ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client", "react-dom/server"]
        .map((id) => [id, pathToFileURL(requireFromWorkbench.resolve(id)).href]),
);

registerHooks({
    resolve(specifier, context, nextResolve) {
        const target = dedupedReact.get(specifier);
        if (target) return { url: target, shortCircuit: true };
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url.endsWith(".css")) {
            return { format: "module", source: "export default new Proxy({}, { get: (_, k) => String(k) });", shortCircuit: true };
        }
        if (/\.(svg|png|webp|jpg|jpeg)$/.test(url)) {
            return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
        }
        if (url.includes("/file-saver/")) {
            return {
                format: "module",
                source: "export function saveAs(blob, name) { globalThis.__lastSavedBlob = { blob, name }; } export default saveAs;",
                shortCircuit: true,
            };
        }
        return nextLoad(url, context);
    },
});

const testDoc = installTestDom();
const { createRoot } = await import("react-dom/client");

import { initializeStorage } from "../src/services/storage/runtime";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { initializeModels } from "../src/services/api/models/runtime";

const memoryStorage = createMemoryStorage();
initializeStorage(memoryStorage);
initializeWorkspaceConfig(createMemoryWorkspaceConfig());
initializeNetwork({ kind: "browser", url: (url) => url });

let persistedChannels: ModelChannel[] | null = null;
initializeChannels({
    async load() { return persistedChannels ? structuredClone(persistedChannels) : null; },
    async save(value) { persistedChannels = structuredClone(value); return value; },
    async listModels() { return []; },
});

const imagePreviews = createMemoryCollection();
const createInstance = localforage.createInstance;
localforage.createInstance = (options) => options?.storeName === "image_previews"
    ? imagePreviews as ReturnType<typeof createInstance>
    : createInstance.call(localforage, options);
after(() => { localforage.createInstance = createInstance; });

const { activatePlugin, deactivatePlugin, setPluginCanvas } = await import("../src/lib/plugins/runtime");
const { executeCommand } = await import("../src/lib/plugins/commands");
const { hostActions } = await import("../src/lib/canvas/host-actions");
const { CanvasSession } = await import("../src/lib/canvas/canvas-session");
const { registerBuiltinNodes } = await import("../src/components/canvas/nodes/builtin-nodes");
registerBuiltinNodes();

const {
    decodeProviderModel,
    encodeProviderGroupId,
    encodeProviderModel,
    executeProviderImages,
    findProviderModel,
    getChannelProvider,
    getChannelProviderRevision,
    isChannelVisible,
    listActiveChannelProviders,
    providerModelSubtitle,
    subscribeChannelProviders,
} = await import("../src/lib/plugins/channel-providers");
const {
    createModelChannel,
    createModelGroup,
    defaultConfig,
    encodeGroupModel,
    findGroupModel,
    getModelConfigIssue,
    modelOptionLabel,
    resolveModelRequestConfig,
    selectableModelsByCapability,
    updateChannels,
    useConfigStore,
} = await import("../src/stores/use-config-store");
const { listCallScripts } = await import("../src/stores/use-call-script-store");
const { createBrowserModels } = await import("../src/services/api/models/browser");
const { createHttpModels } = await import("../src/services/api/models/http");
const httpModelsSingleton = createHttpModels();
const taskSpy: {
    read?: () => Promise<any>;
    wait?: () => Promise<any>;
    cancel?: () => Promise<any>;
} = {};
initializeModels({
    ...httpModelsSingleton,
    tasks: {
        read: (id, signal) => taskSpy.read ? taskSpy.read() : httpModelsSingleton.tasks!.read(id, signal),
        wait: (id, opts) => taskSpy.wait ? taskSpy.wait() : httpModelsSingleton.tasks!.wait(id, opts),
        cancel: (id, target, signal) => taskSpy.cancel ? taskSpy.cancel() : httpModelsSingleton.tasks!.cancel(id, target, signal),
    },
});
const { ConfigChannels } = await import("../src/components/layout/config-channels");
const { PluginChannelEditor } = await import("../src/components/plugins/plugin-channel-editor");
const { ModelPicker } = await import("../src/components/model-picker");
const {
    clearNodeGenerationProgress,
    createImageGenerationRequestOptions,
    formatGenerationProgress,
    getNodeGenerationProgress,
    setNodeGenerationProgress,
    shouldCreateImageOutputNode,
    subscribeNodeGenerationProgress,
} = await import("../src/lib/canvas/node-generation-state");
const { ImageContent } = await import("../src/components/canvas/nodes/image");
const { canvasThemes } = await import("../src/lib/canvas-theme");
const { useNodeGeneration } = await import("../src/pages/canvas/hooks/use-node-generation");
const { useCreateGeneration } = await import("../src/pages/create/use-create-generation");
const { readGenerationRecords, readWorkbenchStatus } = await import("../src/services/generation-records");
const { exportAppConfig, importAppConfig } = await import("../src/services/config-file");
const { useCanvasStore } = await import("../src/stores/canvas/use-canvas-store");

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function activateSource(pkg: PluginPackage, source: string) {
    const original = URL.createObjectURL;
    URL.createObjectURL = () => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${Math.random()}`;
    try { await activatePlugin(pkg, source); } finally { URL.createObjectURL = original; }
}

function registerMockProvider(id: string, providerId: string, provider: PluginChannelProvider) {
    const key = `__mockChannelProvider_${id.replace(/[^a-z0-9]/gi, "_")}_${Math.random().toString(36).slice(2)}`;
    (globalThis as Record<string, unknown>)[key] = { point: points.channelProviders, id: providerId, value: provider };
    const pkg: PluginPackage = {
        name: `canvas-plugin-${id}`,
        version: "1.0.0",
        infiniteCanvas: { id, name: `模拟插件 ${id}`, client: "dist/client.js" },
    };
    const source = `export default { contributions: [globalThis[${JSON.stringify(key)}]] };`;
    return {
        pkg,
        activate: () => activateSource(pkg, source),
        cleanup: async () => {
            await deactivatePlugin(id);
            delete (globalThis as Record<string, unknown>)[key];
        },
    };
}

function makeStandardChannels(): ModelChannel[] {
    return [
        createModelChannel({
            id: "ch-openai",
            name: "OpenAI 官方",
            baseUrl: "https://api.openai.com",
            groups: [
                createModelGroup({
                    id: "grp-openai",
                    name: "默认分组",
                    apiKey: "sk-test-openai",
                    hasApiKey: true,
                    models: [
                        { name: "gpt-image-1", capability: "image", scriptId: "openai-image" },
                        { name: "gpt-4.1", capability: "text", scriptId: "openai-text" },
                    ],
                }),
            ],
        }),
        createModelChannel({
            id: "ch-gemini",
            name: "Gemini 官方",
            baseUrl: "https://generativelanguage.googleapis.com",
            groups: [
                createModelGroup({
                    id: "grp-gemini",
                    name: "个人密钥",
                    apiKey: "AIza-test-gemini",
                    hasApiKey: true,
                    models: [
                        { name: "gemini-2.5-flash-image", capability: "image", scriptId: "gemini-image" },
                        { name: "gemini-2.5-pro", capability: "text", scriptId: "gemini-text" },
                    ],
                }),
            ],
        }),
    ];
}

function makeConfig(channels: ModelChannel[]): AiConfig {
    return {
        ...defaultConfig,
        channels,
        models: channels.flatMap((c) => c.providerId ? [] : c.groups.flatMap((g) => g.models.map((m) => encodeGroupModel(g.id, m.name)))),
    };
}

function createCanvasSessionFixture(id: string, nodes: CanvasNodeData[]) {
    const project = {
        schemaVersion: 1 as const,
        id,
        title: "测试画布",
        nodes,
        connections: [],
        viewport: { x: 0, y: 0, k: 1 },
        backgroundMode: "lines" as const,
        showImageInfo: false,
        chatSessions: [],
        activeChatId: null,
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
    };
    const saveListeners = new Set<(receipt: { projectId: string; status: "saved"; snapshot: typeof project }) => void>();
    const session = new CanvasSession({
        project,
        store: {
            openProject: (projectId) => projectId === id ? project : null,
            updateProject(_projectId, patch) {
                Object.assign(project, patch);
            },
            flush: async () => {
                for (const fn of saveListeners) fn({ projectId: id, status: "saved", snapshot: project });
            },
            subscribeSaves: (fn) => {
                saveListeners.add(fn as never);
                return () => { saveListeners.delete(fn as never); };
            },
        },
    });
    return { session, project };
}

async function mountClient(element: React.ReactElement) {
    const container = testDoc.createElement("div");
    testDoc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => { root.render(element); });
    return {
        container,
        rerender: async (next: React.ReactElement) => {
            await act(async () => { root.render(next); });
        },
        unmount: async () => {
            await act(async () => { root.unmount(); });
            if (container.parentNode) container.parentNode.removeChild(container);
        },
    };
}

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

test("回归：既有 OpenAI 与 Gemini 标准渠道创建、校验、模型列表、持久化与请求解析完全不受影响", async () => {
    const stdChannels = makeStandardChannels();
    const config = makeConfig(stdChannels);

    assert.equal(channelsSchema.safeParse(stdChannels).success, true);
    assert.deepEqual(selectableModelsByCapability(config, "image"), [
        encodeGroupModel("grp-openai", "gpt-image-1"),
        encodeGroupModel("grp-gemini", "gemini-2.5-flash-image"),
    ]);
    assert.deepEqual(selectableModelsByCapability(config, "text"), [
        encodeGroupModel("grp-openai", "gpt-4.1"),
        encodeGroupModel("grp-gemini", "gemini-2.5-pro"),
    ]);

    const foundOpenAI = findGroupModel(config, encodeGroupModel("grp-openai", "gpt-image-1"));
    assert.equal(foundOpenAI?.channel.id, "ch-openai");
    assert.equal(foundOpenAI?.group.id, "grp-openai");
    assert.equal(foundOpenAI?.model?.name, "gpt-image-1");
    assert.equal(modelOptionLabel(config, encodeGroupModel("grp-openai", "gpt-image-1")), "gpt-image-1（OpenAI 官方 / 默认分组）");

    const scripts = listCallScripts();
    assert.equal(getModelConfigIssue(config, encodeGroupModel("grp-openai", "gpt-image-1"), scripts), null);
    assert.equal(getModelConfigIssue(config, encodeGroupModel("grp-gemini", "gemini-2.5-flash-image"), scripts), null);

    const noKeyConfig = makeConfig([
        createModelChannel({
            id: "ch-no-key",
            name: "无密钥渠道",
            baseUrl: "https://api.openai.com",
            groups: [createModelGroup({ id: "grp-no-key", name: "空组", apiKey: "", hasApiKey: false, models: [{ name: "gpt-image-1", capability: "image", scriptId: "openai-image" }] })],
        }),
    ]);
    assert.match(getModelConfigIssue(noKeyConfig, encodeGroupModel("grp-no-key", "gpt-image-1"), scripts)?.message ?? "", /未填写密钥/);

    const call = resolveModelRequestConfig(config, encodeGroupModel("grp-openai", "gpt-image-1"));
    assert.equal(call.groupId, "grp-openai");
    assert.equal(call.model, "gpt-image-1");
    assert.equal(call.apiKey, "sk-test-openai");
    assert.equal(call.providerId, undefined);
    assert.equal(call.channelId, undefined);

    const pluginChannel = createModelChannel({
        id: "ch-plugin-roundtrip",
        name: "自定义引擎",
        baseUrl: "http://127.0.0.1:9000",
        providerId: "mock-engine:provider",
        providerConfig: { authMode: "none", timeoutSec: 600, tags: ["local", "gpu"] },
        groups: [],
    });
    await updateChannels([...stdChannels, pluginChannel]);
    const saved = useConfigStore.getState().config.channels;
    assert.equal(saved.length, 3);
    assert.equal(saved[2].providerId, "mock-engine:provider");
    assert.deepEqual(saved[2].providerConfig, { authMode: "none", timeoutSec: 600, tags: ["local", "gpu"] });
});

test("B1 反例：providerConfig 拒绝嵌套敏感凭据写入 Web 存储、导入与真实 exportAppConfig -> importAppConfig 往返", async () => {
    // 1. Schema 拒绝嵌套 token/apiKey/secret/password 等键，放行 authMode/authType 等非敏感键
    assert.equal(providerConfigSchema.safeParse({ authMode: "bearer", authType: "header", timeoutSec: 600 }).success, true);
    assert.equal(providerConfigSchema.safeParse({ auth: { token: "test-marker-nested" } }).success, false);
    assert.equal(providerConfigSchema.safeParse({ apiKey: "test-marker-key" }).success, false);
    assert.equal(providerConfigSchema.safeParse({ x_api_key: "test-marker-xkey" }).success, false);
    assert.equal(providerConfigSchema.safeParse({ nested: [{ clientSecret: "test-marker-secret" }] }).success, false);
    assert.equal(providerConfigSchema.safeParse({ password: "test-marker-pwd" }).success, false);
    assert.equal(channelsSchema.safeParse([{ id: "c", name: "n", baseUrl: "", providerId: "p:1", providerConfig: { auth: { token: "test-marker" } }, groups: [] }]).success, false);

    // 2. updateChannels 拒绝写入含敏感键的 providerConfig，且不污染存储
    const std = makeStandardChannels();
    const cleanPlugin = createModelChannel({
        id: "ch-clean-plugin",
        name: "停用插件渠道",
        baseUrl: "http://127.0.0.1:8188",
        providerId: "disabled-plugin:provider",
        providerConfig: { authMode: "bearer", timeoutSec: 600 },
        groups: [],
    });
    await updateChannels([...std, cleanPlugin]);
    await assert.rejects(
        () => updateChannels([...std, { ...cleanPlugin, providerConfig: { authMode: "bearer", auth: { token: "test-marker-store" } } }]),
        { code: "STORAGE_INVALID" },
    );
    assert.equal(JSON.stringify(persistedChannels).includes("test-marker-store"), false);

    // 3. 纵深防御：即便内存中有历史脏字段，真实 exportAppConfig 生成的 Blob 也不含敏感标记，同时完整保留合法公开配置（含停用插件）
    const dirtyStoreChannels = [
        ...std,
        { ...cleanPlugin, providerConfig: { authMode: "bearer", timeoutSec: 600, auth: { token: "test-marker-dirty-export", header: "X-Auth" } } },
    ];
    useConfigStore.setState({ config: makeConfig(dirtyStoreChannels) });
    (globalThis as Record<string, unknown>).__lastSavedBlob = undefined;
    await exportAppConfig();
    const savedExport = (globalThis as Record<string, unknown>).__lastSavedBlob as { blob: Blob; name: string } | undefined;
    assert.ok(savedExport?.blob);
    const exportedText = await savedExport.blob.text();
    assert.equal(exportedText.includes("test-marker-dirty-export"), false);
    assert.match(exportedText, /"authMode": "bearer"/);
    assert.match(exportedText, /"timeoutSec": 600/);

    // 4. 真实导出产物再喂给 importAppConfig 完整往返（保留标准渠道与停用插件渠道的合法 providerConfig）
    const roundtripFile = new File([exportedText], savedExport.name, { type: "application/json" });
    await importAppConfig(roundtripFile);
    const imported = useConfigStore.getState().config.channels;
    const importedPlugin = imported.find((c) => c.id === "ch-clean-plugin");
    assert.equal(importedPlugin?.providerId, "disabled-plugin:provider");
    assert.deepEqual(importedPlugin?.providerConfig, { authMode: "bearer", timeoutSec: 600, auth: { header: "X-Auth" } });

    // 5. importAppConfig 遇到手工篡改含敏感字段的导入文件必须直接拒绝
    const tampered = JSON.parse(exportedText);
    tampered.config.channels[2].providerConfig = { authMode: "bearer", apiKey: "test-marker-tampered" };
    await assert.rejects(
        () => importAppConfig(new File([JSON.stringify(tampered)], "tampered.json", { type: "application/json" })),
        /配置文件格式不正确/,
    );
});

test("G1 完整闭环：authMode 仅保留 optional/managed，验证 managed 新建 -> 缺内存凭据阻断 -> 填入通过 -> 停用失效且令牌不入 providerConfig", async (t) => {
    const memoryTokens = new Map<string, string>();
    const plugin = registerMockProvider("managed-auth", "managed-auth:provider", {
        title: "内存鉴权引擎",
        authMode: "managed",
        listModels: () => [{ id: "m-secure", label: "安全生图", capability: "image", groupLabel: "文生图" }],
        validateModel: (channel) => {
            if (!channel.baseUrl) return "请先填写服务地址";
            if (channel.providerConfig?.authMode === "bearer" && !memoryTokens.get(channel.id)) {
                return "请先在当前会话中填写内存令牌";
            }
            return null;
        },
        Editor: () => null,
        generateImages: async () => [PNG_DATA_URL],
    });
    t.after(() => plugin.cleanup());
    await plugin.activate();

    const ch = createModelChannel({
        id: "ch-managed",
        name: "受控算力",
        baseUrl: "http://127.0.0.1:8188",
        providerId: "managed-auth:provider",
        providerConfig: { authMode: "bearer" },
        groups: [],
    });
    const cfg = makeConfig([ch]);
    const modelVal = encodeProviderModel(ch.id, "m-secure");

    // 缺内存令牌 -> 阻断并指向渠道
    const missingIssue = getModelConfigIssue(cfg, modelVal);
    assert.equal(missingIssue?.message, "请先在当前会话中填写内存令牌");
    assert.equal(missingIssue?.channelId, ch.id);

    // 仅在内存写入令牌（不进入 providerConfig） -> 校验通过
    memoryTokens.set(ch.id, "ephemeral-session-token");
    assert.equal(getModelConfigIssue(cfg, modelVal), null);
    assert.equal(JSON.stringify(ch.providerConfig).includes("ephemeral-session-token"), false);

    // 停用插件 -> 立即失效并给友好提示
    await plugin.cleanup();
    memoryTokens.clear();
    const disabledIssue = getModelConfigIssue(cfg, modelVal);
    assert.match(disabledIssue?.message ?? "", /所属插件未启用或已卸载/);
});

test("G6 真实客户端挂载：PluginChannelEditor 真实触发 useLayoutEffect、渲染 Editor、拦截敏感 onChange、捕获渲染异常并执行卸载清理", async (t) => {
    let capturedProps: Parameters<PluginChannelProvider["Editor"]>[0] | null = null;
    let disposedCount = 0;
    let shouldThrow = false;

    const RealEditor: PluginChannelProvider["Editor"] = (props) => {
        capturedProps = props;
        React.useEffect(() => {
            const release = props.ctx.onDispose(() => { disposedCount += 1; });
            return () => { void release(); };
        }, [props.ctx]);
        if (shouldThrow) throw new Error("editor-render-crash");
        return React.createElement("section", { "data-editor": "mounted" }, `Mounted:${props.channel.name}`);
    };

    const plugin = registerMockProvider("client-editor", "client-editor:provider", {
        title: "真实编辑器引擎",
        authMode: "optional",
        listModels: () => [],
        Editor: RealEditor,
    });
    t.after(() => plugin.cleanup());
    await plugin.activate();

    const ch = createModelChannel({
        id: "ch-client-ed",
        name: "客户端渠道",
        baseUrl: "http://127.0.0.1:8188",
        providerId: "client-editor:provider",
        providerConfig: { authMode: "none" },
        groups: [],
    });
    const receivedPatches: Array<Record<string, unknown>> = [];
    let closedCount = 0;
    const settingsAc = new AbortController();

    const mounted = await mountClient(React.createElement(PluginChannelEditor, {
        channel: ch,
        signal: settingsAc.signal,
        onChange: (patch) => receivedPatches.push(patch),
        onCloseSettings: () => { closedCount += 1; },
    }));

    // 1. 真正经过 useLayoutEffect 渲染出了 Editor 内容（若反转 `if (!scope)` 条件此处必败）
    assert.match(mounted.container.textContent, /Mounted:客户端渠道/);
    assert.ok(capturedProps);
    assert.equal(capturedProps.ctx.id, "client-editor");
    assert.equal(capturedProps.channel.name, "客户端渠道");

    // 2. 合法 onChange 补丁正常转发
    capturedProps.onChange({ name: "新名称", providerConfig: { authMode: "bearer", timeoutSec: 120 } });
    assert.equal(receivedPatches.length, 1);
    assert.deepEqual(receivedPatches[0], { name: "新名称", providerConfig: { authMode: "bearer", timeoutSec: 120 } });

    // 3. B1：含敏感键的 providerConfig 补丁在 PluginChannelEditor 边界被拦截，绝不转发
    const errSpy = t.mock.method(console, "error", () => {});
    capturedProps.onChange({ providerConfig: { authMode: "bearer", auth: { token: "test-marker-editor" } } });
    assert.equal(receivedPatches.length, 1);
    assert.ok(errSpy.mock.callCount() >= 1);

    // 4. onCloseSettings 正常触发
    capturedProps.onCloseSettings();
    assert.equal(closedCount, 1);

    // 5. 卸载后触发 ctx.signal.aborted 与 onDispose 清理，迟到 onChange / onCloseSettings 均被忽略
    const staleProps = capturedProps;
    await mounted.unmount();
    assert.equal(staleProps.ctx.signal.aborted, true);
    assert.ok(disposedCount >= 1);
    staleProps.onChange({ name: "迟到修改" });
    staleProps.onCloseSettings();
    assert.equal(receivedPatches.length, 1);
    assert.equal(closedCount, 1);

    // 6. 真实渲染抛错被 PluginBoundary componentDidCatch 捕获，展示安全兜底而非崩溃
    shouldThrow = true;
    const crashingMount = await mountClient(React.createElement(PluginChannelEditor, {
        channel: ch,
        signal: new AbortController().signal,
        onChange: () => {},
        onCloseSettings: () => {},
    }));
    assert.match(crashingMount.container.textContent, /插件暂时无法显示/);
    await crashingMount.unmount();
});

test("痛点 1/3/5 + S1：ConfigChannels 单点/下拉、停用隐藏/恢复、ModelPicker 单次索引避免 O(N²) 重复调用 listModels", async (t) => {
    let listCalls = 0;
    let models: ChannelProviderModel[] = Array.from({ length: 6 }, (_, i) => ({
        id: `wf-${i + 1}`,
        label: `工作流 ${i + 1}`,
        capability: "image" as const,
        groupLabel: i % 2 === 0 ? "文生图" : "图生图",
    }));
    const listeners = new Set<() => void>();

    const plugin = registerMockProvider("perf-provider", "perf-provider:provider", {
        title: "高速引擎",
        description: "批量模型索引测试",
        authMode: "managed",
        listModels: () => {
            listCalls += 1;
            return models;
        },
        subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
        Editor: () => null,
    });
    t.after(() => plugin.cleanup());

    const stdChannel = makeStandardChannels()[0];
    const providerChannel = createModelChannel({
        id: "ch-perf",
        name: "本机算力",
        baseUrl: "http://127.0.0.1:8188",
        providerId: "perf-provider:provider",
        providerConfig: { authMode: "none" },
        groups: [],
    });
    const initialSnap = useConfigStore.getInitialState();
    const savedInitial = { config: initialSnap.config, configSelection: initialSnap.configSelection };
    const syncSsrStore = (patch: { config?: AiConfig; configSelection?: typeof initialSnap.configSelection }) => {
        useConfigStore.setState(patch);
        Object.assign(initialSnap, patch);
    };
    t.after(() => {
        Object.assign(initialSnap, savedInitial);
        useConfigStore.setState(savedInitial);
    });

    syncSsrStore({ config: makeConfig([stdChannel, providerChannel]), configSelection: { tab: "builtin:channels", channelId: stdChannel.id } });
    assert.equal(listActiveChannelProviders().length, 0);
    assert.equal(isChannelVisible(providerChannel), false);
    const htmlNoProvider = renderToString(React.createElement(ConfigChannels, { signal: new AbortController().signal }));
    assert.doesNotMatch(htmlNoProvider, /aria-haspopup="menu"/);
    assert.doesNotMatch(htmlNoProvider, /本机算力/);

    const unsub = subscribeChannelProviders(() => {});
    t.after(unsub);
    await plugin.activate();
    assert.equal(isChannelVisible(providerChannel), true);
    const htmlWithProvider = renderToString(React.createElement(ConfigChannels, { signal: new AbortController().signal }));
    assert.match(htmlWithProvider, /aria-haspopup="menu"/);
    assert.match(htmlWithProvider, /本机算力/);

    // S1：ModelPicker 渲染含 6 个模型的插件渠道，listModels 仅被调用 1 次（非 O(N²)）
    const cfg = useConfigStore.getState().config;
    const selectedVal = encodeProviderModel(providerChannel.id, "wf-2");
    listCalls = 0;
    const mountedPicker = await mountClient(React.createElement(ModelPicker, {
        config: cfg,
        value: selectedVal,
        capability: "image",
        onChange: () => {},
    }));
    t.after(() => mountedPicker.unmount());
    assert.equal(listCalls, 1, `Expected listModels to be called once per render, got ${listCalls}`);
    assert.match(mountedPicker.container.textContent, /工作流 2/);

    // 触发 subscribe() 更新模型目录 -> revision 递增，仅再调用 1 次 listModels
    listCalls = 0;
    const revBefore = getChannelProviderRevision();
    models = [...models, { id: "wf-7", label: "工作流 7", capability: "image", groupLabel: "高清放大" }];
    await act(async () => { for (const fn of listeners) fn(); });
    assert.equal(getChannelProviderRevision(), revBefore + 1);
    assert.equal(listCalls, 1, `Expected listModels to be called once on subscribe refresh, got ${listCalls}`);
    assert.equal(providerModelSubtitle(cfg.channels, selectedVal), "本机算力 · 图生图");
    assert.equal(findProviderModel(cfg.channels, encodeProviderModel(providerChannel.id, "wf-7"))?.model?.label, "工作流 7");
    await mountedPicker.unmount();

    // 停用 -> 隐藏，重启用 -> 无损恢复
    await plugin.cleanup();
    assert.equal(isChannelVisible(providerChannel), false);
    assert.equal(selectableModelsByCapability(cfg, "image").includes(selectedVal), false);
});

test("痛点 4（执行层）+ G4 + G5：双适配器 storageKey 读取、HTTP/Browser 取消、多槽严格隔离、settled 闸门与 token 防误清", async (t) => {
    await memoryStorage.images.setItem("image:ref-stored", new Blob(["fake-png-bytes"], { type: "image/png" }));
    let capturedOnProgress: ((p: ChannelExecutionProgress) => void) | undefined;
    let lastImages: string[] = [];
    let hang = false;
    let httpAbortSeen = false;

    const plugin = registerMockProvider("exec-g45", "exec-g45:provider", {
        title: "双端执行引擎",
        authMode: "managed",
        listModels: () => [{ id: "m-img", label: "原生图生图", capability: "image", groupLabel: "图生图" }],
        Editor: () => null,
        generateImages: async (input) => {
            lastImages = input.images;
            capturedOnProgress = input.onProgress;
            input.onProgress?.({ phase: "running", label: "采样中", percent: 50 });
            if (hang) {
                await new Promise<void>((_, reject) => {
                    const abort = () => { httpAbortSeen = true; reject(new DOMException("Aborted", "AbortError")); };
                    if (input.signal?.aborted) abort();
                    else input.signal?.addEventListener("abort", abort, { once: true });
                });
            }
            return [PNG_DATA_URL];
        },
    });
    t.after(() => plugin.cleanup());
    await plugin.activate();

    const ch = createModelChannel({ id: "ch-g45", name: "算力机", baseUrl: "http://127.0.0.1:8188", providerId: "exec-g45:provider", groups: [] });
    const cfg = makeConfig([ch]);
    useConfigStore.setState({ config: cfg });
    const call = resolveModelRequestConfig(cfg, encodeProviderModel(ch.id, "m-img"));

    // 1. Browser 与 HTTP 适配器均能解析 storageKey 为 data:image/png;base64,...
    const browserAdapter = createBrowserModels();
    const receivedProgress: ChannelExecutionProgress[] = [];
    const res1 = await browserAdapter.generateImages({ call, prompt: "p", images: [{ storageKey: "image:ref-stored" }], options: { count: 1 } }, { onProgress: (p) => receivedProgress.push(p) });
    assert.deepEqual(res1, [PNG_DATA_URL]);
    assert.match(lastImages[0], /^data:image\/png;base64,/);
    assert.equal(receivedProgress.length, 1);

    // G5：正常完成后再次调用保存的 onProgress 迟到回调 -> settled 闸门拦截，不再写入
    capturedOnProgress?.({ phase: "running", label: "迟到回调", percent: 73 });
    assert.equal(receivedProgress.length, 1);

    // HTTP (CLI/Desktop) 适配器同样解析 storageKey 并支持 AbortSignal 取消
    const httpAdapter = createHttpModels();
    const res2 = await httpAdapter.generateImages({ call, prompt: "p2", images: [{ storageKey: "image:ref-stored" }], options: { count: 1 } });
    assert.deepEqual(res2, [PNG_DATA_URL]);
    assert.match(lastImages[0], /^data:image\/png;base64,/);

    hang = true;
    httpAbortSeen = false;
    const acHttp = new AbortController();
    const pendingHttp = httpAdapter.generateImages({ call, prompt: "hang", images: [], options: { count: 1 } }, { signal: acHttp.signal });
    setTimeout(() => acHttp.abort(new DOMException("task-stop", "AbortError")), 10);
    await assert.rejects(pendingHttp);
    assert.equal(httpAbortSeen, true);
    hang = false;

    // G4：批量多槽进度严格隔离（只给 A 写 73%，B 必须返回 undefined 并展示「生成中」，A 先完成不干扰 B）
    const batchNodeId = "node-batch-g4";
    setNodeGenerationProgress(batchNodeId, { phase: "running", label: "KSampler 15/20", percent: 73 }, "tok-a", "slot-a");
    assert.deepEqual(getNodeGenerationProgress(batchNodeId, "slot-a"), { phase: "running", label: "KSampler 15/20", percent: 73 });
    assert.equal(getNodeGenerationProgress(batchNodeId, "slot-b"), undefined);
    assert.equal(getNodeGenerationProgress(batchNodeId), undefined);

    const batchNode: CanvasNodeData = {
        id: batchNodeId,
        type: CanvasNodeType.Image,
        title: "批量节点",
        position: { x: 0, y: 0 },
        width: 320,
        height: 320,
        metadata: {
            status: "loading",
            primaryImageId: "slot-a",
            images: [
                { id: "slot-a", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" },
                { id: "slot-b", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" },
            ],
        },
    };
    const batchCtx = {
        node: batchNode,
        theme: canvasThemes.light,
        expanded: true,
        scope: { kind: "project", workspaceId: "workbench", projectId: "p-g4", signal: new AbortController().signal },
        getNode: () => batchNode,
        commands: { execute: async () => undefined, canExecute: () => false },
        setExpanded: () => {},
    } as unknown as CanvasNodeContext;
    const batchHtml = renderToString(React.createElement(ImageContent, { ctx: batchCtx }));
    assert.match(batchHtml, /KSampler 15\/20 · 73%/);
    assert.match(batchHtml, /生成中/);

    // B 报另一阶段进度，A 先清理互不干扰
    setNodeGenerationProgress(batchNodeId, { phase: "queued", label: "排队中" }, "tok-b", "slot-b");
    clearNodeGenerationProgress(batchNodeId, { slotId: "slot-a", token: "tok-a" });
    assert.equal(getNodeGenerationProgress(batchNodeId, "slot-a"), undefined);
    assert.deepEqual(getNodeGenerationProgress(batchNodeId, "slot-b"), { phase: "queued", label: "排队中" });
    clearNodeGenerationProgress(batchNodeId, { slotId: "slot-b", token: "tok-b" });

    // G5：跨请求 token 归属防护 — 新请求替换旧请求后，旧请求 cleanup 不得清掉新请求进度，旧回调不得覆盖新进度
    const req1 = createImageGenerationRequestOptions({
        nodeId: "node-g5-replace",
        sourceId: "node-g5-replace",
        ownerSignal: new AbortController().signal,
        slotId: "s1",
        isProviderModel: true,
        taskOptions: () => { throw new Error("should not call taskOptions for provider"); },
    });
    const req2 = createImageGenerationRequestOptions({
        nodeId: "node-g5-replace",
        sourceId: "node-g5-replace",
        ownerSignal: new AbortController().signal,
        slotId: "s1",
        isProviderModel: true,
        taskOptions: () => { throw new Error("should not call taskOptions for provider"); },
    });
    req1.options.onProgress?.({ phase: "queued", label: "旧请求" });
    req2.options.onProgress?.({ phase: "running", label: "新请求", percent: 40 });
    req1.cleanup(); // 旧请求结束清理，不能清掉 req2 的进度
    assert.deepEqual(getNodeGenerationProgress("node-g5-replace", "s1"), { phase: "running", label: "新请求", percent: 40 });
    req1.options.onProgress?.({ phase: "running", label: "旧迟到", percent: 99 }); // settled 闸门阻止
    assert.deepEqual(getNodeGenerationProgress("node-g5-replace", "s1"), { phase: "running", label: "新请求", percent: 40 });
    req2.cleanup();
    assert.equal(getNodeGenerationProgress("node-g5-replace", "s1"), undefined);
    assert.equal(formatGenerationProgress(undefined), "生成中");
    assert.equal(shouldCreateImageOutputNode({ id: "x", type: CanvasNodeType.Image, title: "", position: { x: 0, y: 0 }, width: 10, height: 10, metadata: {} }, "image", null), false);
    const subUnsub = subscribeNodeGenerationProgress(() => {});
    subUnsub();
});

test("B2 + B3 + G3 + G6 真实画布命令与事务测试（CLI/Desktop createHttpModels + useNodeGeneration Hook）", async (t) => {
    await memoryStorage.images.setItem("image:orig-canvas", new Blob(["orig-img"], { type: "image/png" }));

    let activeHandler: (input: Parameters<NonNullable<PluginChannelProvider["generateImages"]>>[0]) => Promise<string[]> = async () => [PNG_DATA_URL];
    let lastProviderSignal: AbortSignal | undefined;
    const makePlugin = () => registerMockProvider("canvas-flow", "canvas-flow:provider", {
        title: "画布引擎",
        authMode: "managed",
        listModels: () => [{ id: "wf-main", label: "画布主工作流", capability: "image", groupLabel: "图生图" }],
        Editor: () => null,
        generateImages: async (input) => {
            lastProviderSignal = input.signal;
            return activeHandler(input);
        },
    });
    let plugin = makePlugin();
    t.after(async () => { await plugin.cleanup(); setPluginCanvas(null); });
    await plugin.activate();

    const stdCh = makeStandardChannels()[0];
    const provCh = createModelChannel({ id: "ch-cf", name: "本地引擎", baseUrl: "http://127.0.0.1:8188", providerId: "canvas-flow:provider", groups: [] });
    const provModel = encodeProviderModel(provCh.id, "wf-main");
    const stdModel = encodeGroupModel("grp-openai", "gpt-image-1");
    useConfigStore.setState({
        config: { ...makeConfig([stdCh, provCh]), imageModel: provModel, model: provModel, canvasImageCount: "1", count: "1" },
    });

    const sourceImgNode: CanvasNodeData = {
        id: "src-img",
        type: CanvasNodeType.Image,
        title: "原图节点",
        position: { x: 100, y: 100 },
        width: 320,
        height: 320,
        metadata: { storageKey: "image:orig-canvas", status: "success", model: provModel },
    };
    const blankImgNode: CanvasNodeData = {
        id: "blank-img",
        type: CanvasNodeType.Image,
        title: "空图片节点",
        position: { x: 100, y: 600 },
        width: 320,
        height: 320,
        metadata: { model: provModel },
    };

    const { session } = createCanvasSessionFixture("proj-canvas-flow", [sourceImgNode, blankImgNode]);
    setPluginCanvas(session);

    let dialogNodeId: string | null = null;
    let hookApi!: ReturnType<typeof useNodeGeneration>;
    const setDialogTracked: React.Dispatch<React.SetStateAction<string | null>> = (value) => {
        dialogNodeId = typeof value === "function" ? value(dialogNodeId) : value;
    };
    const noopCapture = () => null;
    const noopSetter = () => {};
    function Harness() {
        hookApi = useNodeGeneration(session, {
            setDialogNodeId: setDialogTracked,
            capturePanel: noopCapture,
            setReferencePickerNodeId: noopSetter,
            setExpandedBatchNodeIds: noopSetter,
        });
        return null;
    }
    const mounted = await mountClient(React.createElement(Harness));
    t.after(() => mounted.unmount());

    const runScope = () => ({ kind: "project" as const, workspaceId: "workbench", projectId: session.projectId, signal: session.signal });

    // --- 场景 1（G3 + 图生图保原图）：对已有图片节点执行 nodeGenerate -> 右侧新建输出节点、建连线、保留原图、选中并聚焦输出节点 ---
    activeHandler = async (input) => {
        input.onProgress?.({ phase: "running", label: "KSampler 10/10", percent: 100 });
        return [PNG_DATA_URL];
    };
    await act(async () => {
        await executeCommand(points.nodeGenerate, { nodeId: "src-img", mode: "image", prompt: "变成水彩画" }, { scope: runScope(), session });
    });
    const snap1 = session.getSnapshot();
    const out1 = snap1.nodes.find((n) => n.id !== "src-img" && n.id !== "blank-img");
    assert.ok(out1, "expected new output image node");
    assert.equal(out1.type, CanvasNodeType.Image);
    assert.equal(out1.metadata?.status, "success");
    assert.ok(out1.metadata?.storageKey);
    assert.equal(out1.metadata?.tasks, undefined, "browser provider must not bind fake server tasks");
    // 原图 100% 保留
    const origAfter = snap1.nodes.find((n) => n.id === "src-img")!;
    assert.equal(origAfter.metadata?.storageKey, "image:orig-canvas");
    // 连线已建立
    assert.equal(snap1.connections.some((c) => c.fromNodeId === "src-img" && c.toNodeId === out1.id), true);
    // G3：选中并聚焦新输出节点
    assert.deepEqual(snap1.selection.nodeIds, [out1.id]);
    assert.equal(dialogNodeId, out1.id);
    // 瞬时进度已清理
    assert.equal(getNodeGenerationProgress(out1.id), undefined);

    // --- 场景 2：空白图片节点执行 nodeGenerate -> 原地填充并保持聚焦原节点 ---
    await act(async () => {
        await executeCommand(points.nodeGenerate, { nodeId: "blank-img", mode: "image", prompt: "蓝天白云" }, { scope: runScope(), session });
    });
    const blankAfter = session.getSnapshot().nodes.find((n) => n.id === "blank-img")!;
    assert.equal(blankAfter.metadata?.status, "success");
    assert.ok(blankAfter.metadata?.storageKey);
    assert.equal(dialogNodeId, "blank-img");

    // --- 场景 3（B2 反例）：CLI/Desktop 角度编辑走插件提供方 -> 成功写入图片、保留原图、无 MODEL_TASK_CONFLICT、无虚假 taskId ---
    await act(async () => {
        await hostActions.nodeGenerateImageAngle({
            nodeId: "src-img",
            params: { horizontalAngle: 30, pitchAngle: 0, cameraDistance: 1.0, wideAngle: false },
        }, session.signal);
    });
    const snapAngle = session.getSnapshot();
    const angleOut = snapAngle.nodes.find((n) => n.id !== "src-img" && n.id !== "blank-img" && n.id !== out1.id);
    assert.ok(angleOut, "angle edit must create output node");
    assert.equal(angleOut.metadata?.status, "success");
    assert.ok(angleOut.metadata?.storageKey);
    assert.equal(angleOut.metadata?.tasks, undefined);
    assert.equal(snapAngle.nodes.find((n) => n.id === "src-img")?.metadata?.storageKey, "image:orig-canvas");

    // B2 角度编辑取消有效：中止信号透传到插件并收口节点
    let angleAbortSeen = false;
    activeHandler = async (input) => new Promise<string[]>((_, reject) => {
        input.signal?.addEventListener("abort", () => { angleAbortSeen = true; reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
    const angleCancelAc = new AbortController();
    const angleCancelErr = hostActions.nodeGenerateImageAngle({
        nodeId: "src-img",
        params: { horizontalAngle: -45, pitchAngle: 10, cameraDistance: 1.0, wideAngle: false },
    }, angleCancelAc.signal).then(() => { throw new Error("expected cancel"); }, (e) => e);
    await new Promise((r) => setTimeout(r, 20));
    angleCancelAc.abort(new DOMException("task-stop", "AbortError"));
    assert.ok(await angleCancelErr);
    assert.equal(angleAbortSeen, true);

    // B2 对照：标准 OpenAI 模型走 createImageGenerationRequestOptions 仍调用 useCanvasTasks.options 生成服务端 taskId
    const stdReq = createImageGenerationRequestOptions({
        nodeId: "src-img",
        sourceId: "src-img",
        ownerSignal: new AbortController().signal,
        isProviderModel: false,
        taskOptions: hookApi.task.options,
    });
    assert.ok(stdReq.options.taskId, "standard model must retain server taskId");
    assert.equal(typeof stdReq.options.beforeSubmit, "function");
    stdReq.cleanup();

    // 确认标准模型未丢失配置就绪
    assert.equal(getModelConfigIssue(useConfigStore.getState().config, stdModel), null);

    const captureRejection = (promise: Promise<unknown>) => promise.then(
        () => { throw new Error("Expected promise to reject"); },
        (error) => error,
    );

    // --- 场景 4（G3 + B3 用户点击停止）：从新聚焦输出节点调用 nodeStop 取消远端任务并收口 ---
    const stopGate = deferred<string[]>();
    let stopAborted = false;
    activeHandler = async (input) => {
        input.onProgress?.({ phase: "queued", label: "排队中" });
        return new Promise<string[]>((resolve, reject) => {
            input.signal?.addEventListener("abort", () => { stopAborted = true; reject(new DOMException("Aborted", "AbortError")); }, { once: true });
            void stopGate.promise.then(resolve, reject);
        });
    };
    const genStopErr = captureRejection(executeCommand(points.nodeGenerate, { nodeId: "src-img", mode: "image", prompt: "可停止任务" }, { scope: runScope(), session }));
    await new Promise((r) => setTimeout(r, 20));
    const stopTargetId = dialogNodeId!;
    assert.notEqual(stopTargetId, "src-img");
    await act(async () => {
        await executeCommand(points.nodeStop, { nodeId: stopTargetId }, { scope: runScope(), session });
    });
    assert.ok(await genStopErr);
    assert.equal(stopAborted, true);
    const stoppedNode = session.getSnapshot().nodes.find((n) => n.id === stopTargetId)!;
    assert.notEqual(stoppedNode.metadata?.status, "loading");

    // --- 场景 5（B3 单图生成中停用插件）：输出节点退出 loading 收口为可重试错误态 ---
    activeHandler = async (input) => new Promise<string[]>((_, reject) => {
        input.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    const genDisableErr = captureRejection(executeCommand(points.nodeGenerate, { nodeId: "src-img", mode: "image", prompt: "停用测试" }, { scope: runScope(), session }));
    await new Promise((r) => setTimeout(r, 20));
    const disableTargetId = dialogNodeId!;
    await plugin.cleanup();
    assert.ok(await genDisableErr);
    const disabledOut = session.getSnapshot().nodes.find((n) => n.id === disableTargetId)!;
    assert.equal(disabledOut.metadata?.status, "error");
    assert.match(disabledOut.metadata?.errorDetails ?? "", /所属插件已停用/);
    assert.equal(disabledOut.metadata?.images?.[0]?.status, "error");

    // 重启用插件，继续测剩余 B3 场景
    plugin = makePlugin();
    await plugin.activate();

    // --- 场景 6（B3 重试中停用插件）：nodeRetry 中停用插件不卡 loading ---
    const retryErr = captureRejection(executeCommand(points.nodeRetry, { nodeId: disableTargetId }, { scope: runScope(), session }));
    await new Promise((r) => setTimeout(r, 20));
    await plugin.cleanup();
    assert.ok(await retryErr);
    const retriedOut = session.getSnapshot().nodes.find((n) => n.id === disableTargetId)!;
    assert.equal(retriedOut.metadata?.status, "error");
    assert.match(retriedOut.metadata?.errorDetails ?? "", /所属插件已停用/);

    plugin = makePlugin();
    await plugin.activate();

    // --- 场景 7（B3 批量 2 槽部分成功 + 停用插件）：保留槽 1 图片，槽 2 收口为可重试 error，节点为 success ---
    await act(async () => {
        useConfigStore.setState((state) => ({ config: { ...state.config, canvasImageCount: "2", count: "2" } }));
    });
    let slotCallIndex = 0;
    const secondSlotStarted = deferred<void>();
    activeHandler = async (input) => {
        const idx = ++slotCallIndex;
        if (idx === 1) return [PNG_DATA_URL];
        secondSlotStarted.resolve();
        return new Promise<string[]>((_, reject) => {
            input.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
    };
    const batchDisablePromise = executeCommand(points.nodeGenerate, { nodeId: "src-img", mode: "image", prompt: "批量停用" }, { scope: runScope(), session });
    await secondSlotStarted.promise;
    await new Promise((r) => setTimeout(r, 30));
    const batchTargetId = dialogNodeId!;
    await plugin.cleanup();
    await batchDisablePromise; // 槽 1 已成功，批量返回并收口槽 2
    const batchAfter = session.getSnapshot().nodes.find((n) => n.id === batchTargetId)!;
    assert.equal(batchAfter.metadata?.status, "success");
    assert.equal(batchAfter.metadata?.images?.filter((i) => i.status === "success").length, 1);
    assert.equal(batchAfter.metadata?.images?.filter((i) => i.status === "error").length, 1);
    assert.equal(batchAfter.metadata?.images?.some((i) => i.status === "loading"), false);

    await act(async () => {
        useConfigStore.setState((state) => ({ config: { ...state.config, canvasImageCount: "1", count: "1" } }));
    });
    plugin = makePlugin();
    await plugin.activate();

    // --- 场景 8（B3 删源图留输出）：输出节点收口为 error，绝不复活已删除源图 ---
    const tempSrc: CanvasNodeData = {
        id: "temp-src",
        type: CanvasNodeType.Image,
        title: "临时源图",
        position: { x: 0, y: 0 },
        width: 200,
        height: 200,
        metadata: { storageKey: "image:orig-canvas", status: "success", model: provModel },
    };
    session.transact([{ type: "add_node", node: tempSrc }], { source: { kind: "ui" } });
    activeHandler = async (input) => new Promise<string[]>((_, reject) => {
        input.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    const delSrcErr = captureRejection(executeCommand(points.nodeGenerate, { nodeId: "temp-src", mode: "image", prompt: "删源测试" }, { scope: runScope(), session }));
    await new Promise((r) => setTimeout(r, 20));
    const delSrcOutId = dialogNodeId!;
    session.transact([{ type: "delete_node", ids: ["temp-src"] }], { source: { kind: "ui" } });
    assert.ok(await delSrcErr);
    assert.equal(session.getSnapshot().nodes.some((n) => n.id === "temp-src"), false, "deleted source must not be resurrected");
    const delSrcOut = session.getSnapshot().nodes.find((n) => n.id === delSrcOutId)!;
    assert.equal(delSrcOut.metadata?.status, "error");
    assert.match(delSrcOut.metadata?.errorDetails ?? "", /源节点已删除/);

    // --- 场景 9（B3 删输出目标节点 + undo）：绝不复活已删除目标节点，undo 不回写已撤销文档 ---
    const delTargetErr = captureRejection(executeCommand(points.nodeGenerate, { nodeId: "src-img", mode: "image", prompt: "删目标测试" }, { scope: runScope(), session }));
    await new Promise((r) => setTimeout(r, 20));
    const delTargetId = dialogNodeId!;
    session.transact([{ type: "delete_node", ids: [delTargetId] }], { source: { kind: "ui" } });
    assert.ok(await delTargetErr);
    assert.equal(session.getSnapshot().nodes.some((n) => n.id === delTargetId), false, "deleted output target must not be resurrected");

    // 场景 10（B3 undo）：执行中 undo 绝不回写已撤销文档
    const undoErr = captureRejection(executeCommand(points.nodeGenerate, { nodeId: "src-img", mode: "image", prompt: "撤销测试" }, { scope: runScope(), session }));
    await new Promise((r) => setTimeout(r, 20));
    const undoTargetId = dialogNodeId!;
    session.undo({ kind: "ui" });
    assert.ok(await undoErr);
    assert.equal(session.getSnapshot().nodes.some((n) => n.id === undoTargetId), false, "undone node must not be rewritten");
    assert.ok(lastProviderSignal?.aborted);
});

test("G2：创作页浏览器插件不写虚假服务端 taskId，离页重开零虚假 wait/read 与零自动重发，标准渠道保留恢复", async (t) => {
    let waitCalls = 0;
    let readCalls = 0;
    let providerRunCount = 0;
    let providerAbortSeen = false;

    taskSpy.read = async () => { readCalls += 1; throw new ModelExecutionError("MODEL_TASK_MISSING"); };
    taskSpy.wait = async () => { waitCalls += 1; return { taskId: "std-slot", revision: "1", action: "image" as const, status: "completed" as const, updatedAt: Date.now(), result: [] }; };
    taskSpy.cancel = async () => undefined;
    t.after(() => { taskSpy.read = undefined; taskSpy.wait = undefined; taskSpy.cancel = undefined; });

    const plugin = registerMockProvider("create-g2", "create-g2:provider", {
        title: "创作页引擎",
        authMode: "managed",
        listModels: () => [{ id: "wf-create", label: "创作流", capability: "image" }],
        Editor: () => null,
        generateImages: async (input) => {
            providerRunCount += 1;
            return new Promise<string[]>((_, reject) => {
                input.signal?.addEventListener("abort", () => { providerAbortSeen = true; reject(new DOMException("Aborted", "AbortError")); }, { once: true });
            });
        },
    });
    t.after(() => plugin.cleanup());
    await plugin.activate();

    const stdCh = makeStandardChannels()[0];
    const provCh = createModelChannel({ id: "ch-create-g2", name: "创作算力", baseUrl: "http://127.0.0.1:8188", providerId: "create-g2:provider", groups: [] });
    const provModel = encodeProviderModel(provCh.id, "wf-create");
    const stdModel = encodeGroupModel("grp-openai", "gpt-image-1");
    const cfg = { ...makeConfig([stdCh, provCh]), imageModel: provModel, model: provModel, count: "1" };
    useConfigStore.setState({ config: cfg });

    const pageSignalRef = { current: new AbortController() };
    const logs = new Map<string, any>();
    let createApi!: ReturnType<typeof useCreateGeneration>;
    function CreateHarness({ activeConfig }: { activeConfig: AiConfig }) {
        createApi = useCreateGeneration(
            {
                upsert: (log) => { logs.set(log.id, log); },
                update: (id, fn) => { const cur = logs.get(id); if (cur) logs.set(id, fn(cur)); },
                remove: (ids) => { for (const id of ids) logs.delete(id); },
            },
            pageSignalRef,
            activeConfig,
        );
        return null;
    }

    const mounted = await mountClient(React.createElement(CreateHarness, { activeConfig: cfg }));
    t.after(() => mounted.unmount());

    // 1. 浏览器插件生图：不写 log.tasks，离页中止 pageSignal 真正取消插件请求
    let createdLog: any;
    const runPromise = createApi.generateImage({
        prompt: "测试创作页插件",
        sessionId: "sess-1",
        references: [],
        onLog: (log) => { createdLog = log; },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(createdLog);
    assert.equal(createdLog.tasks, undefined, "browser provider must NOT write fake log.tasks");
    pageSignalRef.current.abort();
    await runPromise;
    assert.equal(providerAbortSeen, true);

    // 2. 重开页面检查记录、工作台状态与 resume：零 wait/read 查询、零自动重发，状态为 interrupted
    pageSignalRef.current = new AbortController();
    const recordsAfter = await readGenerationRecords("image");
    const record = recordsAfter.find((r) => r.id === createdLog.id);
    assert.equal(record?.status, "interrupted");
    const statuses = await readWorkbenchStatus("image", createdLog.id);
    assert.equal(statuses[0]?.status, "interrupted");
    createApi.resume({ ...createdLog, status: "pending" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(readCalls, 0);
    assert.equal(waitCalls, 0);
    assert.equal(providerRunCount, 1, "must not auto-resubmit plugin job on reopen");

    // 3. 标准渠道对照：存在 log.tasks 时 resume 正常走 models.tasks.wait 恢复
    const stdPendingLog = {
        ...createdLog,
        id: "std-pending-log",
        generationId: "gen-std",
        model: stdModel,
        status: "pending" as const,
        slots: [{ id: "std-slot" }],
        tasks: [{ taskId: "std-slot" }],
    };
    await memoryStorage.imageRecords.setItem(stdPendingLog.id, stdPendingLog);
    createApi.resume(stdPendingLog);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(waitCalls, 1, "standard channel must retain server task resume");
    void useCanvasStore;
});
