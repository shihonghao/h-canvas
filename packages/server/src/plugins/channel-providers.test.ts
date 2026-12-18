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
});
