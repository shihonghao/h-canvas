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

const SENSITIVE_EXACT_BLOCK = new Set(["authorization", "cookie", "secret"]);
const NON_SENSITIVE_CONFIG_KEYS = new Set(["maxtokens", "mintokens"]);
const NON_SENSITIVE_METADATA_SUFFIXES = new Set([
    "mode", "type", "header", "headername", "timeout", "timeoutsec", "timeoutms",
    "ttl", "ttlsec", "ttlms", "expiry", "expiresin", "limit", "count", "enabled", "label", "hint",
]);
const SENSITIVE_COMPACT_ROOTS = [
    "apikey", "apitoken", "accesstoken", "refreshtoken", "idtoken", "authtoken",
    "bearertoken", "sessiontoken", "clientsecret", "privatekey", "accesskey",
    "secretkey", "sessionkey", "signingkey", "encryptionkey", "masterkey",
    "passphrase", "passwd", "password", "authorization", "credential", "cookie",
];
const SENSITIVE_WORDS = new Set([
    ...SENSITIVE_COMPACT_ROOTS,
    "credentials", "token", "secret", "bearer",
]);

function configKeyWords(key: string) {
    return key
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

/** 递归检测公开配置键名是否命中敏感凭据模式；放行 authMode/tokenTimeoutSec/auth.header 等公开元数据键。 */
export function isSensitiveProviderConfigKey(key: string): boolean {
    const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!compact) return false;
    if (NON_SENSITIVE_CONFIG_KEYS.has(compact)) return false;
    const words = configKeyWords(key);
    if (!SENSITIVE_EXACT_BLOCK.has(compact) && words.length >= 2) {
        const last1 = words[words.length - 1];
        const last2 = words[words.length - 2] + last1;
        if (NON_SENSITIVE_METADATA_SUFFIXES.has(last1) || NON_SENSITIVE_METADATA_SUFFIXES.has(last2)) {
            return false;
        }
    }
    if (SENSITIVE_WORDS.has(compact)) return true;
    if (SENSITIVE_COMPACT_ROOTS.some((root) => compact.includes(root))) return true;
    if (words.some((word) => SENSITIVE_WORDS.has(word))) return true;
    for (let i = 0; i < words.length - 1; i++) {
        if (SENSITIVE_WORDS.has(words[i] + words[i + 1])) return true;
    }
    return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function hasSensitiveProviderConfig(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasSensitiveProviderConfig);
    if (!isPlainObject(value)) return false;
    for (const [key, item] of Object.entries(value)) {
        if (isSensitiveProviderConfigKey(key) || hasSensitiveProviderConfig(item)) return true;
    }
    return false;
}

function sanitizeProviderValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sanitizeProviderValue);
    if (!isPlainObject(value)) return value;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
        if (isSensitiveProviderConfigKey(key)) continue;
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
