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
            providerConfig: { authMode: "bearer", timeoutSec: 600, tokenTimeoutSec: 90, auth: { header: "X-Auth" }, features: { ws: true } },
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
    // 插件渠道字段完整透传并持久化（含 authMode/timeoutSec/tokenTimeoutSec/auth.header 等非敏感配置）
    const expectedSafeConfig = { authMode: "bearer", timeoutSec: 600, tokenTimeoutSec: 90, auth: { header: "X-Auth" }, features: { ws: true } };
    assert.equal(saved.channels[1].providerId, "demo-engine:provider");
    assert.deepEqual(saved.channels[1].providerConfig, expectedSafeConfig);

    const reloaded = await storage.read<ModelChannel[]>("privateChannels", "channels");
    assert.ok(reloaded?.value);
    assert.equal(reloaded.value[0].groups[0].apiKey, "sk-secret-key");
    assert.equal(reloaded.value[1].providerId, "demo-engine:provider");
    assert.deepEqual(reloaded.value[1].providerConfig, expectedSafeConfig);

    const exposed = publicChannels(reloaded.value);
    assert.equal(exposed[1].providerId, "demo-engine:provider");
    assert.deepEqual(exposed[1].providerConfig, expectedSafeConfig);

    // B1 完整矩阵反例：敏感键名（含 authorizationHeader）与敏感字符串值必须被 channelsSchema 与 saveChannels 拒绝，不得写入 FsStorage 私有记录
    const sensitiveConfigs: Array<[string, Record<string, unknown>]> = [
        ["auth.token", { authMode: "bearer", auth: { token: "test-marker-auth-token" } }],
        ["apiKey", { apiKey: "test-marker-apikey" }],
        ["x_api_key", { x_api_key: "test-marker-x-api-key" }],
        ["password", { password: "test-marker-password" }],
        ["nested[0].clientSecret", { nested: [{ clientSecret: "test-marker-client-secret" }] }],
        ["access_token", { access_token: "test-marker-access-token-snake" }],
        ["ACCESS_TOKEN", { ACCESS_TOKEN: "test-marker-access-token-upper" }],
        ["accessToken", { accessToken: "test-marker-access-token-camel" }],
        ["headers[X-APIKey]", { headers: { "X-APIKey": "test-marker-x-apikey-header" } }],
        ["accesstoken", { accesstoken: "test-marker-accesstoken-flat" }],
        ["authorizationHeader", { authMode: "bearer", authorizationHeader: "Bearer dummy-review-marker" }],
        ["authorizationHeader-plain", { authMode: "bearer", authorizationHeader: "X-Custom-Header" }],
        ["bearer-value-in-safe-key", { auth: { header: "Bearer dummy-review-marker" } }],
        ["basic-value-in-safe-key", { headers: { "X-Custom": "Basic ZHVtbXk6cmV2aWV3" } }],
        ["sk-value-in-array", { tags: ["local", "sk-dummyreview1234"] }],
    ];
    for (const [label, providerConfig] of sensitiveConfigs) {
        const leakyChannels: ModelChannel[] = [
            {
                id: `ch-leak-${label}`,
                name: "误传凭据引擎",
                baseUrl: "http://127.0.0.1:8188",
                providerId: "demo-engine:provider",
                providerConfig,
                groups: [],
            },
        ];
        assert.equal(channelsSchema.safeParse(leakyChannels).success, false, `channelsSchema must reject ${label}`);
        await assert.rejects(() => saveChannels(storage, leakyChannels, `client-${label}`), { code: "STORAGE_INVALID" }, `saveChannels must reject ${label}`);
    }

    // 确认私有磁盘仍只保留上次合法记录，未写入任何 test-marker 或 dummy-review-marker
    const afterReject = await storage.read<ModelChannel[]>("privateChannels", "channels");
    const afterRejectJson = JSON.stringify(afterReject?.value ?? []);
    assert.equal(afterRejectJson.includes("test-marker"), false);
    assert.equal(afterRejectJson.includes("dummy-review-marker"), false);

    // 纵深防御：直接传入含敏感键名与敏感值的渠道时，publicChannels 必须全部剥离，同时完整保留合法公开配置（含未知/停用插件）
    const sanitized = publicChannels([
        {
            id: "ch-dirty",
            name: "停用或未知插件渠道",
            baseUrl: "http://127.0.0.1:8188",
            providerId: "unknown-plugin:provider",
            providerConfig: {
                authMode: "bearer",
                timeoutSec: 300,
                tokenTimeoutSec: 90,
                authorizationHeader: "Bearer dummy-review-marker",
                auth: { header: "X-Auth", token: "test-marker-auth-token" },
                apiKey: "test-marker-apikey",
                x_api_key: "test-marker-x-api-key",
                password: "test-marker-password",
                nested: [{ clientSecret: "test-marker-client-secret", label: "ok" }],
                access_token: "test-marker-access-token-snake",
                ACCESS_TOKEN: "test-marker-access-token-upper",
                accessToken: "test-marker-access-token-camel",
                headers: { "X-APIKey": "test-marker-x-apikey-header", "X-Client": "canvas", "X-Leak": "Bearer dummy-review-marker" },
                accesstoken: "test-marker-accesstoken-flat",
                tags: ["ok", "Bearer dummy-review-marker"],
            },
            groups: [],
        },
    ]);
    const sanitizedJson = JSON.stringify(sanitized);
    assert.equal(sanitizedJson.includes("test-marker"), false);
    assert.equal(sanitizedJson.includes("dummy-review-marker"), false);
    assert.deepEqual(sanitized[0].providerConfig, {
        authMode: "bearer",
        timeoutSec: 300,
        tokenTimeoutSec: 90,
        auth: { header: "X-Auth" },
        nested: [{ label: "ok" }],
        headers: { "X-Client": "canvas" },
        tags: ["ok"],
    });
});
