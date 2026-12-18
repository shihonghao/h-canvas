import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { channelsSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { FsStorage } from "../storage/fs-storage.js";
import { publicChannels, saveChannels } from "../models/channels.js";

test("服务端通道持久化：channelsSchema 与 saveChannels/publicChannels 完整透传 providerId 与 providerConfig", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-server-channels-"));
    const storage = await FsStorage.open(dir);
    t.after(async () => {
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    });

    const payload: ModelChannel[] = [
        {
            id: "ch-std",
            name: "OpenAI",
            baseUrl: "https://api.openai.com",
            groups: [
                {
                    id: "g-1",
                    name: "默认分组",
                    apiKey: "sk-secret-key",
                    models: [{ name: "gpt-image-1", capability: "image", scriptId: "openai-image" }],
                },
            ],
        },
        {
            id: "ch-plugin",
            name: "本地引擎",
            baseUrl: "http://127.0.0.1:8188",
            providerId: "demo-engine:provider",
            providerConfig: { authMode: "none", timeoutSec: 600, features: { ws: true } },
            groups: [],
        },
    ];

    const parsed = channelsSchema.safeParse(payload);
    assert.equal(parsed.success, true);

    const saved = await saveChannels(storage, parsed.data, "client-1");
    assert.equal(saved.channels.length, 2);
    // 标准渠道密钥照常脱敏
    assert.equal(saved.channels[0].groups[0].apiKey, "");
    assert.equal(saved.channels[0].groups[0].hasApiKey, true);
    assert.equal(saved.channels[0].providerId, undefined);
    // 插件渠道字段完整透传并持久化
    assert.equal(saved.channels[1].providerId, "demo-engine:provider");
    assert.deepEqual(saved.channels[1].providerConfig, { authMode: "none", timeoutSec: 600, features: { ws: true } });

    const reloaded = await storage.read<ModelChannel[]>("privateChannels", "channels");
    assert.ok(reloaded?.value);
    assert.equal(reloaded.value[0].groups[0].apiKey, "sk-secret-key");
    assert.equal(reloaded.value[1].providerId, "demo-engine:provider");
    assert.deepEqual(reloaded.value[1].providerConfig, { authMode: "none", timeoutSec: 600, features: { ws: true } });

    const exposed = publicChannels(reloaded.value);
    assert.equal(exposed[1].providerId, "demo-engine:provider");
    assert.deepEqual(exposed[1].providerConfig, { authMode: "none", timeoutSec: 600, features: { ws: true } });

    // B1 反例：嵌套敏感字段（auth.token / apiKey）必须被 channelsSchema 与 saveChannels 拒绝，不得写入私有记录
    const leakyChannels: ModelChannel[] = [
        {
            id: "ch-leak",
            name: "误传凭据引擎",
            baseUrl: "http://127.0.0.1:8188",
            providerId: "demo-engine:provider",
            providerConfig: { authMode: "bearer", auth: { token: "test-marker-token" } },
            groups: [],
        },
    ];
    assert.equal(channelsSchema.safeParse(leakyChannels).success, false);
    await assert.rejects(() => saveChannels(storage, leakyChannels, "client-2"), { code: "STORAGE_INVALID" });

    const leakyApiKey: ModelChannel[] = [
        {
            id: "ch-leak-2",
            name: "误传 apiKey 引擎",
            baseUrl: "http://127.0.0.1:8188",
            providerId: "demo-engine:provider",
            providerConfig: { apiKey: "test-marker-apikey" },
            groups: [],
        },
    ];
    assert.equal(channelsSchema.safeParse(leakyApiKey).success, false);
    await assert.rejects(() => saveChannels(storage, leakyApiKey, "client-3"), { code: "STORAGE_INVALID" });

    // 确认私有磁盘仍只保留上次合法记录，未写入任何 test-marker
    const afterReject = await storage.read<ModelChannel[]>("privateChannels", "channels");
    assert.equal(JSON.stringify(afterReject?.value ?? []).includes("test-marker"), false);

    // 纵深防御：即便存在历史脏数据，publicChannels 也必须剥离嵌套敏感键，同时保留合法 authMode 等公开配置
    const sanitized = publicChannels([
        {
            id: "ch-dirty",
            name: "停用或未知插件渠道",
            baseUrl: "http://127.0.0.1:8188",
            providerId: "unknown-plugin:provider",
            providerConfig: { authMode: "bearer", timeoutSec: 300, auth: { token: "test-marker-dirty", type: "header" }, items: [{ secret: "test-marker-item", label: "ok" }] },
            groups: [],
        },
    ]);
    assert.equal(JSON.stringify(sanitized).includes("test-marker"), false);
    assert.deepEqual(sanitized[0].providerConfig, {
        authMode: "bearer",
        timeoutSec: 300,
        auth: { type: "header" },
        items: [{ label: "ok" }],
    });
});
