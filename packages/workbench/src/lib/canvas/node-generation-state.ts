import { nanoid } from "nanoid";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import type { CanvasSnapshot, ChannelExecutionProgress, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType, isCanvasTaskBinding, isWebVideoTaskOwner, type CanvasNodeData, type CanvasWebVideoTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ModelRequestOptions } from "@workbench/services/api/models/types";

export type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
    mediaTarget?: { revision: number; type: string; originType?: string; slotId?: string };
    webVideoSubmissionId?: string;
    webVideoTask?: CanvasWebVideoTask;
    historyReverted?: boolean;
    interruptedReason?: string;
    release: () => void;
};

/** 有原任务时只能恢复；缺少恢复上下文不能改投一次新生成。 */
export function resolveNodeRetryTarget(projectId: string, node: ReadonlyCanvasNode, slotId: string | undefined, canRestoreTasks: boolean) {
    const webTask = node.metadata?.webVideoTask;
    if (webTask) {
        if (!isWebVideoTaskOwner(projectId, node, webTask)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        if (canRestoreTasks) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
        return { kind: "video" as const };
    }
    const bindings = node.metadata?.tasks?.filter((binding) => slotId === undefined || binding.slotId === slotId);
    if (bindings?.length) {
        if (bindings.some((binding) => !isCanvasTaskBinding(projectId, node, binding))) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        if (!canRestoreTasks) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
        return { kind: "tasks" as const, bindings };
    }
    return { kind: "generate" as const };
}

/** 同批次目标共用控制器；更换目标请求只撤销对应的上一代。 */
export function startNodeGenerationRequest(requests: Map<string, CanvasGenerationRequest>, sessionSignal: AbortSignal, targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController(), parentSignal?: AbortSignal) {
    sessionSignal.throwIfAborted();
    parentSignal?.throwIfAborted();
    controller.signal.throwIfAborted();
    const previous = requests.get(targetNodeId);
    if (previous?.controller === controller) return controller;
    const signal = parentSignal ? AbortSignal.any([sessionSignal, parentSignal]) : sessionSignal;
    const cancel = () => controller.abort(signal.reason);
    signal.addEventListener("abort", cancel, { once: true, signal: controller.signal });
    previous?.release();
    previous?.controller.abort();
    requests.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller, release: () => signal.removeEventListener("abort", cancel) });
    return controller;
}

/** 先捕获同一控制器上的全部任务，收到停止回执后只更新仍属于本次操作的节点。 */
export async function stopNodeGenerationRequests(runningId: string, requests: Map<string, CanvasGenerationRequest>, stop: (nodeId: string, signal: AbortSignal) => Promise<boolean>, update: (confirmed: Set<string>, finished: Set<string>) => void, original?: ReadonlySet<AbortController>) {
    const active = [...requests.values()];
    const controllers = original ?? new Set(active.filter((item) => [item.runningNodeId, item.targetNodeId, item.originNodeId].includes(runningId)).map((item) => item.controller));
    const targets = active.filter((item) => controllers.has(item.controller));
    const receipts = targets.map((item) => stop(item.targetNodeId, item.controller.signal));
    for (const controller of controllers) controller.abort(new DOMException("task-stop", "AbortError"));
    const results = await Promise.allSettled(receipts);
    const confirmed = new Set<string>();
    const finished = new Set<string>();
    const retained = new Set<string>();
    for (const [index, item] of targets.entries()) {
        const result = results[index];
        const current = requests.get(item.targetNodeId) === item;
        const ids = current && result.status === "fulfilled" && result.value ? confirmed : retained;
        ids.add(item.targetNodeId);
        ids.add(item.originNodeId);
        if (current) {
            finished.add(item.runningNodeId);
            item.release();
            requests.delete(item.targetNodeId);
        }
    }
    for (const item of requests.values()) {
        finished.delete(item.runningNodeId);
        retained.add(item.targetNodeId);
        retained.add(item.originNodeId);
    }
    for (const id of retained) confirmed.delete(id);
    if (confirmed.size || finished.size) update(confirmed, finished);
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
}

/** 已有图片内容的节点再次生图时在右侧新建输出节点保留原图；空白图片节点仍原地填充。 */
export function shouldCreateImageOutputNode(
    sourceNode: ReadonlyCanvasNode,
    mode: string,
    sourceResource: { kind: string; storageKey?: string; url?: string } | null | undefined,
) {
    if (mode !== "image") return false;
    if (sourceNode.type !== CanvasNodeType.Image) return true;
    return sourceResource?.kind === "image" && Boolean(sourceResource.storageKey || sourceResource.url);
}

type NodeProgressEntry = {
    token: string;
    progress: ChannelExecutionProgress;
};

const nodeProgressMap = new Map<string, NodeProgressEntry>();
const nodeProgressListeners = new Set<() => void>();

function progressKey(nodeId: string, slotId?: string) {
    return slotId ? `${nodeId}:${slotId}` : nodeId;
}

function notifyNodeProgress() {
    for (const listener of [...nodeProgressListeners]) listener();
}

/** 仅驻留内存的节点瞬时生成进度，不写入画布文档持久化数据；按槽严格隔离并绑定请求 token。 */
export function setNodeGenerationProgress(nodeId: string, progress: ChannelExecutionProgress, token: string, slotId?: string) {
    nodeProgressMap.set(progressKey(nodeId, slotId), { token, progress });
    notifyNodeProgress();
}

export function clearNodeGenerationProgress(nodeId: string, options?: { slotId?: string; token?: string }) {
    let changed = false;
    const { slotId, token } = options ?? {};
    if (slotId) {
        const key = progressKey(nodeId, slotId);
        const existing = nodeProgressMap.get(key);
        if (existing && (!token || existing.token === token)) {
            nodeProgressMap.delete(key);
            changed = true;
        }
    } else {
        const prefix = `${nodeId}:`;
        for (const [key, entry] of [...nodeProgressMap.entries()]) {
            if ((key === nodeId || key.startsWith(prefix)) && (!token || entry.token === token)) {
                nodeProgressMap.delete(key);
                changed = true;
            }
        }
    }
    if (changed) notifyNodeProgress();
}

/** 指定 slotId 时仅查该槽进度，不回退到节点级或其他槽；未指定 slotId 时仅查节点级进度。 */
export function getNodeGenerationProgress(nodeId: string, slotId?: string): ChannelExecutionProgress | undefined {
    return nodeProgressMap.get(progressKey(nodeId, slotId))?.progress;
}

export function subscribeNodeGenerationProgress(listener: () => void) {
    nodeProgressListeners.add(listener);
    return () => { nodeProgressListeners.delete(listener); };
}

export function formatGenerationProgress(progress?: ChannelExecutionProgress): string {
    if (!progress) return "生成中";
    const fallback = progress.phase === "uploading" ? "上传参考图" : progress.phase === "queued" ? "排队中" : "执行中";
    const text = progress.label?.trim() || fallback;
    if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
        const clamped = Math.max(0, Math.min(100, Math.round(progress.percent)));
        return `${text} · ${clamped}%`;
    }
    return text;
}

/** 统一构造图片生成/编辑请求选项：浏览器插件模型不绑定服务端任务，仅透传取消信号与带闸门的瞬时进度。 */
export function createImageGenerationRequestOptions(params: {
    nodeId: string;
    sourceId: string;
    ownerSignal: AbortSignal;
    slotId?: string;
    slot?: AbortController;
    isProviderModel: boolean;
    taskOptions: (nodeId: string, sourceId: string, owner: AbortSignal, slotId?: string, slot?: AbortController) => ModelRequestOptions;
}) {
    const { nodeId, sourceId, ownerSignal, slotId, slot, isProviderModel, taskOptions } = params;
    const progressToken = nanoid();
    let settled = false;
    const options: ModelRequestOptions = isProviderModel
        ? { signal: slot ? AbortSignal.any([ownerSignal, slot.signal]) : ownerSignal }
        : taskOptions(nodeId, sourceId, ownerSignal, slotId, slot);
    const signal = options.signal!;
    options.onProgress = (progress) => {
        if (settled || signal.aborted) return;
        setNodeGenerationProgress(nodeId, progress, progressToken, slotId);
    };
    const cleanup = () => {
        settled = true;
        clearNodeGenerationProgress(nodeId, { slotId, token: progressToken });
    };
    return { options, signal, progressToken, cleanup };
}

/** 将异常中断后仍处于 loading 的节点或槽位收口为可重试终态，同时保留已完成槽位图片。 */
export function settleInterruptedNode(node: CanvasNodeData, options: { reason: string; slotId?: string }): CanvasNodeData | null {
    const meta = node.metadata;
    if (!meta || meta.tasks?.length) return null;
    const { reason, slotId } = options;
    let changed = false;
    const images = meta.images?.map((image) => {
        if (image.status === "loading" && (slotId === undefined || image.id === slotId)) {
            changed = true;
            return { ...image, status: "error" as const, errorDetails: reason };
        }
        return image;
    });
    const texts = meta.texts?.map((text) => {
        if (text.status === "loading" && (slotId === undefined || text.id === slotId)) {
            changed = true;
            return { ...text, status: "error" as const, errorDetails: reason };
        }
        return text;
    });
    const stillLoading = Boolean(images?.some((image) => image.status === "loading") || texts?.some((text) => text.status === "loading"));
    const hasCompleted = Boolean(
        images?.some((image) => image.status === "success")
        || texts?.some((text) => text.status === "success")
        || meta.storageKey
        || meta.content,
    );
    let nextStatus = meta.status;
    let nextErrorDetails = meta.errorDetails;
    if (meta.status === "loading" && !stillLoading) {
        nextStatus = hasCompleted ? "success" : "error";
        nextErrorDetails = hasCompleted ? undefined : reason;
        changed = true;
    }
    if (!changed) return null;
    return {
        ...node,
        metadata: {
            ...meta,
            status: nextStatus,
            errorDetails: nextErrorDetails,
            ...(images ? { images } : {}),
            ...(texts ? { texts } : {}),
        },
    };
}

/** 手工改稿只结束本地观察；保留其他批次任务，不发出远端停止意图。 */
export function setTextNodeContent(node: ReadonlyCanvasNode, content: string, transact: (ops: CanvasDocumentOp[]) => CanvasSnapshot, requests: Map<string, CanvasGenerationRequest>) {
    requests.get(node.id)?.controller.abort();
    return transact([{ type: "update_node", id: node.id, metadata: {
        content,
        tasks: node.metadata?.tasks?.filter((binding) => binding.slotId && binding.slotId !== node.metadata?.primaryTextId),
        texts: node.metadata?.texts?.map((text) => text.id === node.metadata?.primaryTextId ? { ...text, content } : { ...text }),
    } }]);
}
