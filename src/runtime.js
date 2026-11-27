import { randomUUID } from "node:crypto";
import { Command, MemorySaver } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { config, CHECKPOINT_SCHEMA } from "./config.js";
import { getPool, closePool } from "./db/pool.js";
import { createEmbedder } from "./llm/embedding.js";
import { createModel } from "./llm/model.js";
import { createTools } from "./tools.js";
import { createRateLimiter } from "./security/rateLimit.js";
import { createPriorityQueue } from "./queue/priority.js";
import { closeRedis } from "./queue/redis.js";
import { createAuditor } from "./security/guard.js";
import { buildGraph } from "./graph/buildGraph.js";
import { distillOnce } from "./memory/distiller.js";
import { reviewSession } from "./agents/review.js";
import { traceConfig } from "./observability/tracing.js";
import { createCostLedger, createTokenBudget } from "./observability/cost.js";
import { createForgetScheduler } from "./memory/forget.js";
import { createSessionJanitor } from "./state/machine.js";

/** 全局共享资源：连接池、模型、checkpointer、限流器、优先级队列、巡检与 worker。 */
export async function createRuntime({ startWorker = true, forceMemoryCheckpointer = false } = {}) {
  const embedder = createEmbedder();
  let checkpointer;
  if (forceMemoryCheckpointer) {
    checkpointer = new MemorySaver();
  } else {
    checkpointer = new PostgresSaver(getPool(), undefined, { schema: CHECKPOINT_SCHEMA });
    await checkpointer.setup();
  }
  const rateLimiter = createRateLimiter();
  const queue = createPriorityQueue({ startWorker: false });

  // 蒸馏与复盘都走异步队列：聊天链路不为「记忆整理」「打分」付延迟。
  const distillLedger = createCostLedger(config.distill.model);
  const distillBudget = createTokenBudget({ dailyLimit: config.distill.dailyTokenBudget });
  queue.register("distill", (payload) => distillOnce(embedder, {
    ...payload, costLedger: distillLedger, budget: distillBudget,
  }));
  queue.register("review", (payload) => reviewSession(payload));
  if (startWorker) queue.start();

  // 静默召回 / 租约回收：用「定时扫库 + 幂等事件」，不用进程内 setTimeout（多副本会漏/重复）。
  const janitor = createSessionJanitor({
    intervalMs: Math.max(config.session.heartbeatMs, 15000),
  });
  if (startWorker) janitor.start();

  // TTL 归档：6h 一轮，只做软归档与审计。
  const forget = createForgetScheduler({ autoStart: startWorker });

  return {
    embedder, checkpointer, rateLimiter, queue, janitor, forget,
    distill: { ledger: distillLedger, budget: distillBudget },
    modelMode: config.modelMode,
    embeddingMode: config.embeddingMode,
    async close() {
      janitor.stop();
      forget.stop();
      await queue.stop();
      await rateLimiter.close();
      await closeRedis();
      await closePool();
    },
  };
}

/**
 * 每次请求创建独立会话：身份、审计、工具注册表、模型绑定都不跨请求复用。
 * 多 Agent 的「每个 Agent 一套工具」就在这里落地——不是一个大 registry 给所有角色。
 */
export function createSession(runtime, {
  tenantId = "tenant-a", userId = "u-1", role = "user", feature = "kefu",
  sessionId = randomUUID(), channel = "web", rateResult = null, options = {},
} = {}) {
  const identity = { traceId: randomUUID(), sessionId, tenantId, userId, role, feature, channel };
  const auditor = createAuditor(identity);

  const toolsFor = {
    knowledge: createTools({ identity, traceId: identity.traceId, embedder: runtime.embedder, agentId: "knowledge" }),
    order: createTools({ identity, traceId: identity.traceId, embedder: runtime.embedder, agentId: "order" }),
    orchestrator: createTools({ identity, traceId: identity.traceId, embedder: runtime.embedder, agentId: "orchestrator" }),
    compose: createTools({ identity, traceId: identity.traceId, embedder: runtime.embedder, agentId: "compose" }),
  };
  const registry = {
    knowledge: toolsFor.knowledge.registry,
    order: toolsFor.order.registry,
    orchestrator: toolsFor.orchestrator.registry,
    compose: toolsFor.compose.registry,
  };
  // 按角色建模型：答复官保留 thinking，其余子 Agent 关 thinking 换首字延迟。
  const models = {
    compose: createModel({ tools: toolsFor.compose.langchainTools, maxTokens: config.LLM_MAX_TOKENS, thinking: true }),
    // 主答复官保留 thinking；但 thinking 偶发吃满预算导致正文为空，必须有一条「关思考」的降级模型。
    composeFast: createModel({ maxTokens: 700, thinking: false }),
    knowledge: createModel({ maxTokens: 600, thinking: false }),
    order: createModel({ maxTokens: 600, thinking: false }),
    intent: createModel({ maxTokens: 400, thinking: false }),
  };
  const model = models.compose;
  const costLedger = createCostLedger();

  const graph = buildGraph({
    ...runtime, auditor, identity, model, models, toolsFor, registry, costLedger, options,
    rateResult: rateResult ?? { backend: runtime.rateLimiter.backend(), remaining: null },
  });
  const runConfig = {
    configurable: { thread_id: sessionId },
    recursionLimit: config.MAX_STEPS * 4,
    ...traceConfig(identity),
  };

  return {
    identity, auditor, graph, runConfig, sessionId, costLedger, toolsFor, options,
    start(raw) {
      return graph.invoke({ input: { raw: String(raw ?? "") }, identity }, runConfig);
    },
    resume(reply) {
      return graph.invoke(new Command({ resume: reply }), runConfig);
    },
    /** 节点级流式：SSE 用它把「谁在干活」实时推给前端，而不是等全部跑完。
     *  LangGraph 的 stream 在不同版本里可能返回可迭代对象也可能返回 Promise，
     *  这里统一包成 async generator，server 侧只认 for await。 */
    async *stream(raw) {
      const it = await graph.stream({ input: { raw: String(raw ?? "") }, identity }, { ...runConfig, streamMode: "updates" });
      yield* it;
    },
    getState() {
      return graph.getState(runConfig);
    },
    /** 不跑图，只补给一条 AI 消息（人工坐席接管时用）。 */
    async appendHumanReply(text) {
      const { humanTurn } = await import("./state/turns.js");
      return humanTurn({ identity, text });
    },
  };
}

export function extractInterrupt(result) {
  const list = result?.__interrupt__;
  return Array.isArray(list) && list.length ? list : null;
}
