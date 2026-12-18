import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React from "react";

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
            return { format: "module", source: "export function saveAs() {} export default saveAs;", shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});
import { renderToString } from "react-dom/server";
import localforage from "localforage";
import * as points from "@infinite-canvas/plugin-sdk/builtin";
import type { CanvasNodeContext, ChannelExecutionProgress, ChannelProviderModel, PluginChannelProvider } from "@infinite-canvas/plugin-sdk";
import { channelsSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { PluginPackage } from "@infinite-canvas/shared/plugins";
import type { AiConfig } from "../src/stores/use-config-store";
import { createMemoryCollection, createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";

const memoryStorage = createMemoryStorage();
if (!("localStorage" in globalThis)) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
        value: {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => { store.set(k, String(v)); },
            removeItem: (k: string) => { store.delete(k); },
            clear: () => { store.clear(); },
            key: (i: number) => [...store.keys()][i] ?? null,
            get length() { return store.size; },
        },
        configurable: true,
    });
}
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

const { activatePlugin, deactivatePlugin } = await import("../src/lib/plugins/runtime");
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
const { ConfigChannels } = await import("../src/components/layout/config-channels");
const { ModelPicker } = await import("../src/components/model-picker");
const { PluginBoundary } = await import("../src/components/plugins/plugin-contributions");
const {
    clearNodeGenerationProgress,
    formatGenerationProgress,
    getNodeGenerationProgress,
    setNodeGenerationProgress,
    shouldCreateImageOutputNode,
    subscribeNodeGenerationProgress,
} = await import("../src/lib/canvas/node-generation-state");
const { ImageContent } = await import("../src/components/canvas/nodes/image");
const { canvasThemes } = await import("../src/lib/canvas-theme");

// Node 不加载 blob 模块，测试把同一份浏览器入口映射为 data 模块。
async function activateSource(pkg: PluginPackage, source: string) {
    const original = URL.createObjectURL;
    URL.createObjectURL = () => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${Math.random()}`;
    try { await activatePlugin(pkg, source); } finally { URL.createObjectURL = original; }
}

function registerMockProvider(id: string, providerId: string, provider: PluginChannelProvider) {
    const key = `__mockChannelProvider_${id.replace(/[^a-z0-9]/gi, "_")}`;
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

test("回归：既有 OpenAI 与 Gemini 标准渠道创建、校验、模型列表、配置导入导出与请求解析完全不受影响", async () => {
    const stdChannels = makeStandardChannels();
    const config = makeConfig(stdChannels);

    // 1. channelsSchema 校验标准渠道与插件渠道共存
    const parsed = channelsSchema.safeParse(stdChannels);
    assert.equal(parsed.success, true);

    // 2. 模型列表与查找
    const imageModels = selectableModelsByCapability(config, "image");
    assert.deepEqual(imageModels, [
        encodeGroupModel("grp-openai", "gpt-image-1"),
        encodeGroupModel("grp-gemini", "gemini-2.5-flash-image"),
    ]);
    const textModels = selectableModelsByCapability(config, "text");
    assert.deepEqual(textModels, [
        encodeGroupModel("grp-openai", "gpt-4.1"),
        encodeGroupModel("grp-gemini", "gemini-2.5-pro"),
    ]);

    const foundOpenAI = findGroupModel(config, encodeGroupModel("grp-openai", "gpt-image-1"));
    assert.equal(foundOpenAI?.channel.id, "ch-openai");
    assert.equal(foundOpenAI?.group.id, "grp-openai");
    assert.equal(foundOpenAI?.model?.name, "gpt-image-1");
    assert.equal(modelOptionLabel(config, encodeGroupModel("grp-openai", "gpt-image-1")), "gpt-image-1（OpenAI 官方 / 默认分组）");

    // 3. 标准渠道配置校验（缺 apiKey 必须拦截，完整配置通过）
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
    const keyIssue = getModelConfigIssue(noKeyConfig, encodeGroupModel("grp-no-key", "gpt-image-1"), scripts);
    assert.ok(keyIssue?.message.includes("未填写密钥"));

    // 4. 请求解析不包含 providerId / channelId
    const call = resolveModelRequestConfig(config, encodeGroupModel("grp-openai", "gpt-image-1"));
    assert.equal(call.groupId, "grp-openai");
    assert.equal(call.model, "gpt-image-1");
    assert.equal(call.baseUrl, "https://api.openai.com");
    assert.equal(call.apiKey, "sk-test-openai");
    assert.equal(call.scriptId, "openai-image");
    assert.equal(call.providerId, undefined);
    assert.equal(call.channelId, undefined);

    // 5. createModelChannel / updateChannels 往返保留标准与插件渠道字段
    const pluginChannel = createModelChannel({
        id: "ch-plugin-roundtrip",
        name: "自定义引擎",
        baseUrl: "http://127.0.0.1:9000",
        providerId: "mock-engine:provider",
        providerConfig: { authMode: "none", timeoutSec: 600, tags: ["local", "gpu"] },
        groups: [],
    });
    assert.equal(pluginChannel.providerId, "mock-engine:provider");
    assert.deepEqual(pluginChannel.providerConfig, { authMode: "none", timeoutSec: 600, tags: ["local", "gpu"] });
    await updateChannels([...stdChannels, pluginChannel]);
    const saved = useConfigStore.getState().config.channels;
    assert.equal(saved.length, 3);
    assert.equal(saved[0].providerId, undefined);
    assert.equal(saved[2].providerId, "mock-engine:provider");
    assert.deepEqual(saved[2].providerConfig, { authMode: "none", timeoutSec: 600, tags: ["local", "gpu"] });
});

test("channelsSchema 校验：放行合法 providerId/providerConfig，拒绝非法结构", () => {
    const valid = channelsSchema.safeParse([
        {
            id: "ch-1",
            name: "引擎 A",
            baseUrl: "http://127.0.0.1:8188",
            providerId: "demo:provider",
            providerConfig: { mode: "none", nested: { retries: 0, ok: true, empty: null }, list: ["a", 1] },
            groups: [],
        },
    ]);
    assert.equal(valid.success, true);

    const emptyProviderId = channelsSchema.safeParse([
        { id: "ch-2", name: "引擎 B", baseUrl: "", providerId: "", groups: [] },
    ]);
    assert.equal(emptyProviderId.success, false);

    const badConfigArray = channelsSchema.safeParse([
        { id: "ch-3", name: "引擎 C", baseUrl: "", providerId: "demo:provider", providerConfig: [1, 2, 3], groups: [] },
    ]);
    assert.equal(badConfigArray.success, false);

    const badConfigFn = channelsSchema.safeParse([
        { id: "ch-4", name: "引擎 D", baseUrl: "", providerId: "demo:provider", providerConfig: { fn: () => {} }, groups: [] },
    ]);
    assert.equal(badConfigFn.success, false);

    const badConfigNaN = channelsSchema.safeParse([
        { id: "ch-5", name: "引擎 E", baseUrl: "", providerId: "demo:provider", providerConfig: { n: Number.NaN }, groups: [] },
    ]);
    assert.equal(badConfigNaN.success, false);
});

test("痛点 1/2/3/5：Mock Provider 验证免密钥 managed 校验、subscribe 实时模型列表、渠道 UI 下拉/单点、停用隐藏与重启用无损恢复", async (t) => {
    let models: ChannelProviderModel[] = [
        { id: "wf-txt2img", label: "通用文生图", capability: "image", groupLabel: "文生图" },
    ];
    let validateResult: string | null = null;
    const listeners = new Set<() => void>();
    const notifyModelsChanged = () => { for (const fn of listeners) fn(); };

    const MockEditor: PluginChannelProvider["Editor"] = ({ channel }) =>
        React.createElement("div", { "data-testid": "mock-provider-editor" }, `MockEditor:${channel.name}`);

    const plugin = registerMockProvider("mock-gen", "mock-gen:provider", {
        title: "自定义生图引擎",
        description: "接入本地自定义工作流",
        authMode: "managed",
        createDefaultChannel: () => ({ name: "本机引擎", baseUrl: "http://127.0.0.1:9188", providerConfig: { authType: "none" } }),
        listModels: () => models,
        subscribe: (listener) => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        validateModel: (_channel, modelId) => validateResult ?? (modelId === "wf-unready" ? "请先完成槽位核对" : null),
        Editor: MockEditor,
        generateImages: async () => ["data:image/png;base64,AAAA"],
    });
    t.after(() => plugin.cleanup());

    const stdChannel = makeStandardChannels()[0];
    const providerChannel = createModelChannel({
        id: "ch-mock-1",
        name: "本机 4090",
        baseUrl: "http://127.0.0.1:9188",
        providerId: "mock-gen:provider",
        providerConfig: { authType: "none" },
        groups: [],
    });

    // 激活前：无活跃 provider -> ConfigChannels 保持原版单点「+」按钮（无 aria-haspopup="menu"），且插件渠道自动隐藏
    // 注：Zustand v5 在 renderToString 下读取 getInitialState()，测试中同步初始快照并在结束后恢复。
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

    syncSsrStore({
        config: makeConfig([stdChannel, providerChannel]),
        configSelection: { tab: "builtin:channels", channelId: stdChannel.id },
    });
    assert.equal(listActiveChannelProviders().length, 0);
    assert.equal(isChannelVisible(stdChannel), true);
    assert.equal(isChannelVisible(providerChannel), false);

    const acBefore = new AbortController();
    const htmlBefore = renderToString(React.createElement(ConfigChannels, { signal: acBefore.signal }));
    assert.match(htmlBefore, /OpenAI 官方/);
    assert.doesNotMatch(htmlBefore, /本机 4090/);
    assert.doesNotMatch(htmlBefore, /aria-haspopup="menu"/);

    // 历史节点引用未启用插件的模型：必须给出清晰中文提示
    const encodedWf = encodeProviderModel(providerChannel.id, "wf-txt2img");
    assert.deepEqual(decodeProviderModel(encodedWf), { channelId: providerChannel.id, modelId: "wf-txt2img" });
    const disabledIssue = getModelConfigIssue(useConfigStore.getState().config, encodedWf);
    assert.ok(disabledIssue);
    assert.match(disabledIssue.message, /所属插件未启用或已卸载/);
    assert.equal(disabledIssue.channelId, undefined);

    // 激活 Mock Provider
    let subCalls = 0;
    const unsub = subscribeChannelProviders(() => { subCalls += 1; });
    t.after(unsub);
    const revBefore = getChannelProviderRevision();
    await plugin.activate();
    assert.ok(getChannelProviderRevision() > revBefore);
    assert.ok(subCalls >= 1);
    assert.equal(getChannelProvider("mock-gen:provider")?.pluginId, "mock-gen");
    assert.equal(isChannelVisible(providerChannel), true);

    // 痛点 1：有活跃 provider 时，ConfigChannels 的「+」按钮升级为下拉触发器，且左侧展示插件渠道；选中插件渠道时不渲染标准 Key 分组表单
    const htmlActive = renderToString(React.createElement(ConfigChannels, { signal: acBefore.signal }));
    assert.match(htmlActive, /aria-haspopup="menu"/);
    assert.match(htmlActive, /本机 4090/);

    syncSsrStore({ configSelection: { tab: "builtin:channels", channelId: providerChannel.id } });
    const htmlSelectedProvider = renderToString(React.createElement(ConfigChannels, { signal: acBefore.signal }));
    assert.doesNotMatch(htmlSelectedProvider, /Key 分组/);

    // PluginBoundary 错误隔离验证：Editor 抛错时展示安全兜底而不崩溃宿主
    const ThrowingEditor = () => { throw new Error("boom"); };
    const boundary = new PluginBoundary({
        resetKey: "k1",
        pluginId: "mock-gen",
        contributionId: "builtin:channel-providers/mock-gen:provider",
        callbackName: "Editor",
        children: React.createElement(ThrowingEditor),
    });
    assert.deepEqual(PluginBoundary.getDerivedStateFromError(), { failed: true });
    boundary.state = { failed: true, resetKey: "k1", generation: 0 };
    assert.match(renderToString(boundary.render() as React.ReactElement), /插件暂时无法显示/);

    // 痛点 2：authMode: "managed" 无 apiKey 通过校验且无假密钥
    const cfg = useConfigStore.getState().config;
    assert.equal(providerChannel.groups.length, 0);
    assert.equal(getModelConfigIssue(cfg, encodedWf), null);

    // validateModel 返回提示时阻断并携带 channelId
    validateResult = "服务地址未填写，请先配置地址";
    const customIssue = getModelConfigIssue(cfg, encodedWf);
    assert.equal(customIssue?.message, "服务地址未填写，请先配置地址");
    assert.equal(customIssue?.channelId, providerChannel.id);
    validateResult = null;

    // resolveModelRequestConfig 填充 providerId / channelId，apiKey 为空（无假密钥）
    const resolvedCall = resolveModelRequestConfig(cfg, encodedWf);
    assert.equal(resolvedCall.providerId, "mock-gen:provider");
    assert.equal(resolvedCall.channelId, providerChannel.id);
    assert.equal(resolvedCall.groupId, encodeProviderGroupId(providerChannel.id));
    assert.equal(resolvedCall.model, "wf-txt2img");
    assert.equal(resolvedCall.apiKey, "");

    // 痛点 3：listModels + subscribe 实时刷新模型目录与 ModelPicker 副标题
    assert.equal(selectableModelsByCapability(cfg, "image").includes(encodedWf), true);
    assert.equal(providerModelSubtitle(cfg.channels, encodedWf), "本机 4090 · 文生图");
    assert.equal(modelOptionLabel(cfg, encodedWf), "通用文生图（本机 4090 · 文生图）");

    const revMid = getChannelProviderRevision();
    models = [
        ...models,
        { id: "wf-i2i-hq", label: "高精度图生图", capability: "image", groupLabel: "图生图" },
    ];
    notifyModelsChanged();
    assert.equal(getChannelProviderRevision(), revMid + 1);
    const encodedI2i = encodeProviderModel(providerChannel.id, "wf-i2i-hq");
    assert.equal(selectableModelsByCapability(cfg, "image").includes(encodedI2i), true);
    assert.equal(findProviderModel(cfg.channels, encodedI2i)?.model?.label, "高精度图生图");
    assert.equal(providerModelSubtitle(cfg.channels, encodedI2i), "本机 4090 · 图生图");

    const pickerHtml = renderToString(React.createElement(ModelPicker, {
        config: cfg,
        value: encodedI2i,
        capability: "image",
        onChange: () => {},
    }));
    assert.match(pickerHtml, /高精度图生图/);
    assert.match(pickerHtml, /本机 4090 · 图生图/);

    // 痛点 5：停用插件 -> 渠道与模型瞬间隐藏，历史数据不丢失；重启用 -> 无损恢复
    await plugin.cleanup();
    assert.equal(isChannelVisible(providerChannel), false);
    assert.equal(selectableModelsByCapability(cfg, "image").includes(encodedI2i), false);
    assert.equal(selectableModelsByCapability(cfg, "image").includes(encodeGroupModel("grp-openai", "gpt-image-1")), true);
    const afterDisableIssue = getModelConfigIssue(cfg, encodedI2i);
    assert.ok(afterDisableIssue);
    assert.match(afterDisableIssue.message, /所属插件未启用或已卸载/);

    // 重新启用（重新注册同一 providerId）-> 渠道与模型立即无损恢复
    const plugin2 = registerMockProvider("mock-gen", "mock-gen:provider", {
        title: "自定义生图引擎",
        authMode: "managed",
        listModels: () => models,
        Editor: MockEditor,
    });
    t.after(() => plugin2.cleanup());
    await plugin2.activate();
    assert.equal(isChannelVisible(providerChannel), true);
    assert.equal(selectableModelsByCapability(cfg, "image").includes(encodedI2i), true);
    assert.equal(getModelConfigIssue(cfg, encodedI2i), null);
});

test("authMode 鉴权分支：required 缺密钥阻断，optional 免密钥通过", async (t) => {
    const EmptyEditor: PluginChannelProvider["Editor"] = () => null;
    const reqPlugin = registerMockProvider("auth-req", "auth-req:provider", {
        title: "强制鉴权引擎",
        authMode: "required",
        listModels: () => [{ id: "m1", label: "模型 1", capability: "image" }],
        Editor: EmptyEditor,
    });
    const optPlugin = registerMockProvider("auth-opt", "auth-opt:provider", {
        title: "可选鉴权引擎",
        authMode: "optional",
        listModels: () => [{ id: "m2", label: "模型 2", capability: "image" }],
        Editor: EmptyEditor,
    });
    t.after(async () => { await reqPlugin.cleanup(); await optPlugin.cleanup(); });
    await reqPlugin.activate();
    await optPlugin.activate();

    const chReq = createModelChannel({ id: "ch-req", name: "强制鉴权渠道", baseUrl: "https://example.com", providerId: "auth-req:provider", groups: [] });
    const chOpt = createModelChannel({ id: "ch-opt", name: "可选鉴权渠道", baseUrl: "http://127.0.0.1:8080", providerId: "auth-opt:provider", groups: [] });
    const cfg = makeConfig([chReq, chOpt]);

    const reqIssue = getModelConfigIssue(cfg, encodeProviderModel("ch-req", "m1"));
    assert.ok(reqIssue?.message.includes("未填写密钥"));
    assert.equal(getModelConfigIssue(cfg, encodeProviderModel("ch-opt", "m2")), null);
});

test("痛点 4（执行层）：Web 与 CLI/Desktop 适配器统一委托浏览器端插件执行，完整透传参考图、onProgress 与 AbortSignal", async (t) => {
    let lastInput: Parameters<NonNullable<PluginChannelProvider["generateImages"]>>[0] | undefined;
    let shouldHang = false;
    let failMessage: string | null = null;
    let abortObserved = false;

    const plugin = registerMockProvider("exec-mock", "exec-mock:provider", {
        title: "执行引擎",
        authMode: "managed",
        listModels: () => [{ id: "img-v1", label: "生图 V1", capability: "image", groupLabel: "图生图" }],
        Editor: () => null,
        generateImages: async (input) => {
            lastInput = input;
            input.onProgress?.({ phase: "uploading", label: "上传参考图" });
            input.onProgress?.({ phase: "queued", label: "排队中（第 1 位）" });
            input.onProgress?.({ phase: "running", label: "KSampler 12/20", percent: 60 });
            if (failMessage) throw new Error(failMessage);
            if (shouldHang) {
                await new Promise<void>((_, reject) => {
                    const onAbort = () => {
                        abortObserved = true;
                        reject(new DOMException("Aborted", "AbortError"));
                    };
                    if (input.signal?.aborted) onAbort();
                    else input.signal?.addEventListener("abort", onAbort, { once: true });
                });
            }
            return ["data:image/png;base64,iVBORw0KGgo="];
        },
    });
    t.after(() => plugin.cleanup());
    await plugin.activate();

    const ch = createModelChannel({
        id: "ch-exec",
        name: "本地算力",
        baseUrl: "http://127.0.0.1:8188",
        providerId: "exec-mock:provider",
        providerConfig: { profile: "fast" },
        groups: [],
    });
    const cfg = makeConfig([ch]);
    useConfigStore.setState({ config: cfg });
    const call = resolveModelRequestConfig(cfg, encodeProviderModel("ch-exec", "img-v1"));

    // 1. Browser adapter 路径
    const browserProgress: ChannelExecutionProgress[] = [];
    const browserAdapter = createBrowserModels();
    const browserResult = await browserAdapter.generateImages({
        call,
        prompt: "改成水彩风格",
        images: [{ url: "data:image/png;base64,REF1" }],
        options: { size: "1024x1024", count: 1 },
    }, {
        onProgress: (p) => browserProgress.push(p),
    });
    assert.deepEqual(browserResult, ["data:image/png;base64,iVBORw0KGgo="]);
    assert.equal(lastInput?.modelId, "img-v1");
    assert.deepEqual(lastInput?.images, ["data:image/png;base64,REF1"]);
    assert.equal(browserProgress.length, 3);
    assert.deepEqual(browserProgress[2], { phase: "running", label: "KSampler 12/20", percent: 60 });

    // 2. HTTP (CLI/Desktop) adapter 路径：同样委托浏览器端插件执行，不走 /api/models/execute
    const httpProgress: ChannelExecutionProgress[] = [];
    const httpAdapter = createHttpModels();
    const httpResult = await httpAdapter.generateImages({
        call,
        prompt: "赛博朋克夜景",
        images: [{ url: "data:image/png;base64,REF2" }],
        options: { size: "1024x1024", count: 1 },
    }, {
        onProgress: (p) => httpProgress.push(p),
    });
    assert.deepEqual(httpResult, ["data:image/png;base64,iVBORw0KGgo="]);
    assert.deepEqual(lastInput?.images, ["data:image/png;base64,REF2"]);
    assert.equal(httpProgress.length, 3);

    // 3. AbortSignal 取消信号透传
    shouldHang = true;
    abortObserved = false;
    const ac = new AbortController();
    const pending = browserAdapter.generateImages({
        call,
        prompt: "长时间任务",
        images: [],
        options: { count: 1 },
    }, { signal: ac.signal });
    setTimeout(() => ac.abort(new DOMException("task-stop", "AbortError")), 10);
    await assert.rejects(pending);
    assert.equal(abortObserved, true);
    shouldHang = false;

    // 4. 插件报错文案精准透传为 ModelExecutionError
    failMessage = "缺少工作流依赖：模型 demo.safetensors";
    await assert.rejects(
        () => executeProviderImages(cfg.channels, { call, prompt: "test", images: [], options: { count: 1 } }),
        (error: unknown) => error instanceof ModelExecutionError && error.message === "缺少工作流依赖：模型 demo.safetensors",
    );
    failMessage = null;

    // 5. 插件停用后调用给出友好中文提示
    await plugin.cleanup();
    await assert.rejects(
        () => executeProviderImages(cfg.channels, { call, prompt: "test", images: [], options: { count: 1 } }),
        (error: unknown) => error instanceof ModelExecutionError && /所属插件未启用或已卸载/.test(error.message),
    );
});

test("痛点 4（画布层）：图生图已有图新建输出节点保原图 vs 空白图原地填充，以及瞬时进度文案与回退", () => {
    const emptyImageNode: CanvasNodeData = {
        id: "img-empty",
        type: CanvasNodeType.Image,
        title: "空图片",
        position: { x: 0, y: 0 },
        width: 320,
        height: 320,
        metadata: {},
    };
    const filledImageNode: CanvasNodeData = {
        id: "img-filled",
        type: CanvasNodeType.Image,
        title: "已有图片",
        position: { x: 0, y: 0 },
        width: 320,
        height: 320,
        metadata: { storageKey: "image:orig-1" },
    };
    const textNode: CanvasNodeData = {
        id: "txt-1",
        type: CanvasNodeType.Text,
        title: "文本",
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: { content: "一只猫" },
    };

    // 已有图片内容 -> 新建输出节点保留原图
    assert.equal(shouldCreateImageOutputNode(filledImageNode, "image", { kind: "image", storageKey: "image:orig-1" }), true);
    assert.equal(shouldCreateImageOutputNode(filledImageNode, "image", { kind: "image", url: "https://example.com/a.png" }), true);
    // 空白图片节点 -> 原地填充
    assert.equal(shouldCreateImageOutputNode(emptyImageNode, "image", null), false);
    assert.equal(shouldCreateImageOutputNode(emptyImageNode, "image", { kind: "image" }), false);
    // 非图片节点生图 -> 新建输出节点
    assert.equal(shouldCreateImageOutputNode(textNode, "image", { kind: "text" }), true);
    // 非 image 模式不走该分支
    assert.equal(shouldCreateImageOutputNode(filledImageNode, "video", { kind: "image", storageKey: "image:orig-1" }), false);

    // 内存态瞬时进度：格式化、订阅、清理、不写入画布节点
    assert.equal(formatGenerationProgress(undefined), "生成中");
    assert.equal(formatGenerationProgress({ phase: "uploading" }), "上传参考图");
    assert.equal(formatGenerationProgress({ phase: "queued" }), "排队中");
    assert.equal(formatGenerationProgress({ phase: "running", label: "KSampler 12/20", percent: 60 }), "KSampler 12/20 · 60%");

    let notifications = 0;
    const unsubProgress = subscribeNodeGenerationProgress(() => { notifications += 1; });

    const loadingNode: CanvasNodeData = {
        id: "node-progress-test",
        type: CanvasNodeType.Image,
        title: "输出节点",
        position: { x: 400, y: 0 },
        width: 320,
        height: 320,
        metadata: { status: "loading" },
    };
    const mockCtx = {
        node: loadingNode,
        theme: canvasThemes.light,
        expanded: false,
        scope: { kind: "project", workspaceId: "workbench", projectId: "p1", signal: new AbortController().signal },
        getNode: () => loadingNode,
        commands: { execute: async () => undefined, canExecute: () => false },
        setExpanded: () => {},
    } as unknown as CanvasNodeContext;

    // 无进度时回退原版「生成中」
    const defaultHtml = renderToString(React.createElement(ImageContent, { ctx: mockCtx }));
    assert.match(defaultHtml, /生成中/);

    // 设置瞬时进度后展示进度文案，且 node.metadata 未被污染
    setNodeGenerationProgress(loadingNode.id, { phase: "running", label: "KSampler 12/20", percent: 60 }, "slot-1");
    assert.equal(notifications, 1);
    assert.deepEqual(getNodeGenerationProgress(loadingNode.id, "slot-1"), { phase: "running", label: "KSampler 12/20", percent: 60 });
    const progressHtml = renderToString(React.createElement(ImageContent, { ctx: mockCtx }));
    assert.match(progressHtml, /KSampler 12\/20 · 60%/);
    assert.equal("progress" in (loadingNode.metadata ?? {}), false);

    // 完成后清理瞬时进度，重新回退原版文案
    clearNodeGenerationProgress(loadingNode.id, "slot-1");
    assert.equal(getNodeGenerationProgress(loadingNode.id), undefined);
    const clearedHtml = renderToString(React.createElement(ImageContent, { ctx: mockCtx }));
    assert.match(clearedHtml, /生成中/);
    unsubProgress();
});

test("配置导入导出兼容：importAppConfig 同时完整保留标准渠道与插件渠道的 providerId/providerConfig", async () => {
    const { importAppConfig } = await import("../src/services/config-file");
    const { defaultWorkspaceConfig } = await import("@infinite-canvas/shared/workspace-config");
    const std = makeStandardChannels();
    const pluginCh = createModelChannel({
        id: "ch-import-plugin",
        name: "导入的引擎渠道",
        baseUrl: "http://127.0.0.1:8188",
        providerId: "imported:provider",
        providerConfig: { mode: "none", profile: "balanced" },
        groups: [],
    });
    const backup = {
        app: "infinite-canvas",
        version: 7,
        exportedAt: "2026-12-18T00:00:00.000Z",
        config: makeConfig([...std, pluginCh]),
        callScripts: { scripts: [], removedBuiltinIds: [] },
        syncConnections: defaultWorkspaceConfig.syncConnections,
        objectStorage: defaultWorkspaceConfig.objectStorage,
        promptSources: { sources: [], schedule: { enabled: false, intervalHours: 24, lastRunAt: "" } },
    };
    const file = new File([JSON.stringify(backup)], "config.json", { type: "application/json" });
    await importAppConfig(file);
    const loaded = useConfigStore.getState().config.channels;
    assert.equal(loaded.length, 3);
    assert.equal(loaded[0].id, "ch-openai");
    assert.equal(loaded[0].groups[0].apiKey, "sk-test-openai");
    assert.equal(loaded[2].id, "ch-import-plugin");
    assert.equal(loaded[2].providerId, "imported:provider");
    assert.deepEqual(loaded[2].providerConfig, { mode: "none", profile: "balanced" });
});
