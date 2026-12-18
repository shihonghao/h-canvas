import { z } from "zod";
import { sha256 } from "./utils/sha256.js";
import type { ModelCapability } from "./models.js";
import { modelCapabilities } from "./models.js";
import type { AgentModelSettings } from "./model-execution.js";
import { pluginJsonSchema } from "./plugins.js";

export type ModelListFormat = "openai" | "gemini";

export type ChannelModel = {
    name: string;
    capability: ModelCapability;
    /**
     * 新增模型时按名称和用途预选脚本；用户可以重新选择。
     */
    scriptId?: string;
    agentSettings?: AgentModelSettings;
};

export type ModelGroup = {
    /**
     * 分组的稳定标识，模型选择与生成记录使用此标识。
     */
    id: string;
    /**
     * 用于区分不同密钥的分组名称。
     */
    name: string;
    /**
     * 本分组拉取模型和生成时使用的密钥。
     */
    apiKey: string;
    /**
     * 本地服务已保存密钥，页面不会收到其原文。
     */
    hasApiKey?: boolean;
    /**
     * 本分组可用的模型及各自的调用脚本。
     */
    models: ChannelModel[];
};

export type ModelChannel = {
    /**
     * 渠道的稳定标识。
     */
    id: string;
    /**
     * 渠道显示名称。
     */
    name: string;
    /**
     * 渠道内所有分组共用的服务地址。
     */
    baseUrl: string;
    /**
     * 按密钥独立管理的模型分组。
     */
    groups: ModelGroup[];
    /**
     * 渠道提供方插件贡献 ID；缺省为内置标准渠道。
     */
    providerId?: string;
    /**
     * 渠道提供方的非敏感公开配置（严禁保存密钥或令牌）。
     */
    providerConfig?: Record<string, unknown>;
};

export type ChannelSnapshot = { channels: ModelChannel[] };

/** 每笔任务单独加盐，持久记录不需要保存渠道密钥。 */
export function modelConnectionFingerprint(token: string, channel: ModelChannel, group: ModelGroup) {
    return sha256(new TextEncoder().encode(JSON.stringify([token, channel.id, channel.baseUrl, group.id, group.apiKey])).buffer);
}

const STRICT_SENSITIVE_ROOTS = [
    "authorization", "cookie", "secret", "password", "passwd", "passphrase",
    "credential", "credentials", "apikey", "accesskey", "privatekey",
    "secretkey", "sessionkey", "signingkey", "encryptionkey", "masterkey", "bearer",
];
const NON_SENSITIVE_TOKEN_KEYS = new Set(["maxtokens", "mintokens", "tokenlimit", "tokencount"]);
const TOKEN_TIMING_KEY_RE = /^token(?:timeout|ttl)(?:sec|secs|seconds|ms|millis|min|minutes|hours|days)?$/;
const SENSITIVE_VALUE_PATTERNS = [
    /^\s*Bearer\s+\S+/i,
    /^\s*Basic\s+\S+/i,
    /(?:^|\s)(?:sk|ghp|gho)[-_][A-Za-z0-9_-]{8,}/,
];

/** 递归检测公开配置键名是否命中敏感凭据模式；严格凭据词根绝不因 header 等后缀豁免。 */
export function isSensitiveProviderConfigKey(key: string): boolean {
    const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!compact) return false;
    if (STRICT_SENSITIVE_ROOTS.some((root) => compact.includes(root))) return true;
    if (compact.includes("token")) {
        if (NON_SENSITIVE_TOKEN_KEYS.has(compact) || TOKEN_TIMING_KEY_RE.test(compact)) return false;
        return true;
    }
    return false;
}

/** 递归检测公开配置字符串值是否疑似完整凭据或鉴权头值。 */
export function isSensitiveProviderConfigValue(value: unknown): boolean {
    return typeof value === "string" && SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function hasSensitiveProviderConfig(value: unknown): boolean {
    if (isSensitiveProviderConfigValue(value)) return true;
    if (Array.isArray(value)) return value.some(hasSensitiveProviderConfig);
    if (!isPlainObject(value)) return false;
    for (const [key, item] of Object.entries(value)) {
        if (isSensitiveProviderConfigKey(key) || hasSensitiveProviderConfig(item)) return true;
    }
    return false;
}

function sanitizeProviderValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value
            .filter((item) => !isSensitiveProviderConfigValue(item))
            .map(sanitizeProviderValue);
    }
    if (!isPlainObject(value)) return value;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
        if (isSensitiveProviderConfigKey(key) || isSensitiveProviderConfigValue(item)) continue;
        next[key] = sanitizeProviderValue(item);
    }
    return next;
}

/** 纵深防御过滤：剥离任何嵌套敏感键名，完整保留所有合法非敏感公开配置（含停用/未知插件）。 */
export function sanitizeProviderConfig(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (config === undefined) return undefined;
    if (!isPlainObject(config)) return undefined;
    return sanitizeProviderValue(config) as Record<string, unknown>;
}

export function sanitizeChannelPublicConfig(channel: ModelChannel): ModelChannel {
    if (channel.providerConfig === undefined) return channel;
    return { ...channel, providerConfig: sanitizeProviderConfig(channel.providerConfig) };
}

export const providerConfigSchema = z.custom<Record<string, unknown>>(isPlainObject)
    .pipe(z.record(pluginJsonSchema))
    .refine((value) => !hasSensitiveProviderConfig(value), { message: "providerConfig 不能包含敏感凭据字段" });

export const channelsSchema = z.array(z.object({
    id: z.string(), name: z.string(), baseUrl: z.string(),
    providerId: z.string().min(1).optional(),
    providerConfig: providerConfigSchema.optional(),
    groups: z.array(z.object({
        id: z.string(), name: z.string(), apiKey: z.string(), hasApiKey: z.boolean().optional(),
        models: z.array(z.object({
            name: z.string(), capability: z.enum(modelCapabilities), scriptId: z.string().optional(),
            agentSettings: z.object({ contextWindow: z.number().optional(), reasoningEffort: z.enum(["auto", "low", "medium", "high", "xhigh"]).optional(), autoCompact: z.boolean().optional() }).optional(),
        })),
    })),
}));
