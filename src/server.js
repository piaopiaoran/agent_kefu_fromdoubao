import { randomUUID } from "node:crypto";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { config, PREFIX, KEFU_PHRASES } from "./config.js";
import { createRuntime, createSession, extractInterrupt } from "./runtime.js";
import { listAudit, listEvalRuns, listFacts, listRagDocuments } from "./db/queries.js";
import {
  claimEscalation, getRunByTrace, getSession, heartbeatEscalation, insertTurn,
  listAgentRunsByTrace, listEscalations, listFeedback, listHandoffsByTrace,
  listReviews, listRunSummaries, listServiceTickets, listSessionEvents, listSessions, listTurns,
  opsSnapshot, patchTurnMetrics, reclaimExpiredEscalations, resolveEscalation,
} from "./db/kefu.js";
import {
  cacheSession, closeSession, returnToAgent, seatHeartbeat, takeoverBySeat,
} from "./state/machine.js";
import { seatLeaseBeat, escalationQueueDepth, removeEscalation } from "./queue/redis.js";
import { humanTurn } from "./state/turns.js";
import { reviewSession } from "./agents/review.js";
import { buildEvalDashboard } from "./eval/dashboard.js";
import { buildDocumentCatalog } from "./rag/catalog.js";
import { getPool } from "./db/pool.js";
import { createEmbedder } from "./llm/embedding.js";
import { flushTraces, logTracingStatus, tracingStatus } from "./observability/tracing.js";
import { PRICING_NOTE } from "./observability/cost.js";
import { TOOL_META } from "./tools.js";
import { AGENT_ROLES, permissionMatrix } from "./agents/roles.js";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const MAX_SESSIONS = 300;

export function resolveSessionId(input) {
  const value = String(input ?? "").trim();
  return value && value.length <= 128 ? value : randomUUID();
}

export function resolveFeature(input) {
  const value = String(input ?? "").trim();
  return /^[a-zA-Z0-9_-]{1,32}$/.test(value) ? value : "kefu";
}

/** 从审计事件里抽精排用量：独立段展示，不并入主模型账本。 */
export function extractRerankUsage(auditEvents = []) {
  const stages = [];
  const degradations = [];
  for (const event of auditEvents ?? []) {
    for (const stage of event?.detail?.stages ?? []) if (stage?.stage === "rerank") stages.push(stage);
    for (const d of event?.detail?.degradations ?? []) degradations.push(d);
  }
  if (!stages.length) {
    return {
      calls: 0, provider: config.RERANK_PROVIDER, model: config.RERANK_MODEL, mode: config.rerankMode,
      inputTokens: 0, outputTokens: 0, latencyMs: 0, kept: 0, threshold: null,
      degraded: degradations.length > 0, priced: false,
      note: config.RERANK_PROVIDER === "siliconflow" ? "本次未触发外部精排" : "本地启发式精排，0 次外部调用",
    };
  }
  const last = stages[stages.length - 1];
  return {
    calls: stages.length, provider: last.provider ?? config.RERANK_PROVIDER,
    model: config.RERANK_MODEL, mode: last.mode ?? null,
    inputTokens: stages.reduce((n, s) => n + Number(s.usage?.input_tokens ?? 0), 0),
    outputTokens: stages.reduce((n, s) => n + Number(s.usage?.output_tokens ?? 0), 0),
    latencyMs: stages.reduce((n, s) => n + Number(s.latencyMs ?? 0), 0),
    kept: Number(last.kept ?? 0), threshold: last.threshold ?? null,
    degraded: degradations.some((d) => d?.stage === "rerank"), priced: false,
    note: "精排为独立外部服务，token 不计入主模型账本",
  };
}

const trim = (v) => String(v ?? "").slice(0, 2000);


// 审批是「离开图」的异步一环：compose 在上一步就写好了正文，所以执行结果要单独补一句，
// 否则用户看到的是「审批通过后会自动处理」，却永远看不到到底有没有处理。
function approvalFollowUp(result) {
  const decision = result.approval?.decision;
  if (!decision) return "";
  const results = result.toolResults ?? [];
  if (decision === "rejected") {
    const names = results.map((r) => r.name).join("、") || "相关动作";
    return `审批未通过（审批人 ${result.approval.approverId}），${names} 未执行，订单与资金状态保持原样。`;
  }
  if (!results.length) return "";
  const ok = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);
  const parts = [];
  if (ok.length) {
    const detail = ok.map((r) => {
      let info = null;
      try { info = JSON.parse(r.result); } catch { info = null; }
      const id = info?.ticketId ?? info?.requestId ?? info?.id ?? "";
      const st = info?.status ?? "";
      return `${r.name}${id ? `（${id}${st ? ` / ${st}` : ""}）` : ""}`;
    }).join("、");
    parts.push(`审批已通过（审批人 ${result.approval.approverId}），已执行：${detail}。`);
  }
  if (bad.length) parts.push(`执行被拦下：${bad.map((r) => `${r.name} — ${String(r.result).slice(0, 80)}`).join("；")}。`);
  return parts.join(" ");
}

export function snapshotOf(sess, result) {
  const followUp = approvalFollowUp(result);
  return {
    traceId: sess.identity.traceId,
    sessionId: sess.sessionId,
    answer: trim([trim(result.finalAnswer), followUp].filter(Boolean).join("\n\n")),
    verdict: result.verdict ?? "",
    intent: result.intent ?? null,
    risk: result.risk ?? null,
    packets: (result.packets ?? []).map((p) => ({
      agentId: p.agentId, role: p.role, claim: p.claim, detail: p.detail,
      confidence: p.confidence, evidenceIds: p.evidenceIds, citations: p.citations,
      toolCalls: p.toolCalls, costTokens: p.costTokens, latencyMs: p.latencyMs,
      needsEscalation: p.needsEscalation, riskFlags: p.riskFlags,
    })),
    handoff: result.handoff ?? null,
    compose: result.compose ?? null,
    toolPlan: (result.toolPlan ?? []).map((p) => ({
      name: p.name, label: p.label, args: p.auth?.safeArgs ?? p.args,
      decision: p.auth?.decision, reason: p.auth?.reason,
    })),
    toolResults: result.toolResults ?? [],
    approval: result.approval ?? null,
    escalate: result.escalate ?? null,
    session: result.session ?? null,
    // 图里没有独立的 cost 通道时，用会话账本兜底，前端「token」列才不会永远显示「—」。
    cost: result.cost ?? {
      calls: sess.costLedger.summary().calls,
      totalTokens: sess.costLedger.summary().tokens.totalTokens,
      costUsd: sess.costLedger.summary().costUsd,
    },
    timings: result.timings ?? null,
    input: result.input ?? null,
    memories: result.memories ?? null,
    audit: sess.auditor.events,
    usage: { ...sess.costLedger.summary(), rerank: extractRerankUsage(sess.auditor.events) },
  };
}

/** 只读回放投影：不带 messages / 模型上下文，避免把隐式模型内容或原始记忆塞进控制台。 */
export function presentReplaySnapshot(snapshot) {
  const v = snapshot?.values ?? {};
  return {
    checkpointId: snapshot?.config?.configurable?.checkpoint_id ?? "",
    step: snapshot?.metadata?.step ?? null,
    source: snapshot?.metadata?.source ?? "",
    next: snapshot?.next ?? [],
    createdAt: snapshot?.createdAt ?? null,
    values: {
      identity: { traceId: v.identity?.traceId ?? "", sessionId: v.identity?.sessionId ?? "" },
      input: v.input ? { text: trim(v.input.text), decision: v.input.decision, flags: v.input.flags ?? [] } : null,
      session: v.session ? {
        lifecycle: v.session.lifecycle, turnCount: v.session.turnCount,
        priority: v.session.priority, ownerSeat: v.session.ownerSeat ?? null,
      } : null,
      intent: v.intent ? {
        domains: v.intent.domains ?? [], priority: v.intent.priority, confidence: v.intent.confidence,
        method: v.intent.method, sentiment: v.intent.sentiment, escalateRequired: v.intent.escalateRequired,
      } : null,
      risk: v.risk ?? null,
      dispatch: v.dispatch ? {
        agents: (v.dispatch.agents ?? []).map((a) => typeof a === "string" ? a : a.id), mode: v.dispatch.mode,
      } : null,
      memories: v.memories ? {
        episodes: v.memories.episodes?.length ?? 0, facts: v.memories.facts?.length ?? 0,
      } : null,
      packets: (v.packets ?? []).map((p) => ({
        id: p.id, agentId: p.agentId, role: p.role, claim: trim(p.claim), detail: trim(p.detail),
        confidence: p.confidence, evidenceIds: p.evidenceIds ?? [], citations: p.citations ?? [],
        costTokens: p.costTokens, latencyMs: p.latencyMs, needsEscalation: p.needsEscalation,
        riskFlags: p.riskFlags ?? [], meta: p.meta ?? null,
      })),
      handoff: v.handoff ?? null,
      compose: v.compose ? {
        citations: v.compose.citations ?? [], tokens: v.compose.tokens, fastPath: v.compose.fastPath,
        noEvidence: v.compose.noEvidence, escalate: v.compose.escalate, latencyMs: v.compose.latencyMs,
      } : null,
      toolPlan: (v.toolPlan ?? []).map((p) => ({
        name: p.name, label: p.label, args: p.auth?.safeArgs ?? p.args,
        decision: p.auth?.decision, reason: p.auth?.reason,
      })),
      toolResults: (v.toolResults ?? []).map((r) => ({
        name: r.name, ok: r.ok, denied: r.denied, reason: r.reason, result: trim(r.result),
      })),
      approval: v.approval ?? null,
      escalate: v.escalate ?? null,
      cost: v.cost ?? null,
      verdict: v.verdict ?? "",
      refusalReason: v.refusalReason ?? "",
      finalAnswer: trim(v.finalAnswer),
      distillQueued: Boolean(v.distillQueued),
    },
  };
}

export function buildApp(runtime) {
  const app = express();
  const sessions = new Map();

  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy",
      // style-src 允许 inline：控制台里大量进度条/风险色是数据驱动的 style 属性，
      // 样式注入的风险面远小于 script；script 仍是 'self'，不允许内联脚本。
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; " +
      "img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.use(express.json({ limit: "64kb" }));
  // 控制台是观测工具，前端改动必须立刻可见：静态资源一律不缓存，避免新旧 app.js 与 HTML 混搭。
  app.use(express.static(publicDir, {
    index: "index.html",
    etag: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-store"),
  }));

  // -------------------------------------------------------------------------
  // 健康检查：一次看清模型 / 向量 / 追踪 / 预算 / 队列 / 工具 / 角色
  // -------------------------------------------------------------------------
  app.get("/health", async (_req, res) => {
    res.json({
      ok: true,
      project: PREFIX,
      model: config.modelLabel,
      modelMode: config.modelMode,
      embeddingMode: config.embeddingMode,
      tracing: tracingStatus(),
      agents: Object.values(AGENT_ROLES).map((a) => ({ id: a.id, label: a.label, tools: a.tools })),
      budgets: config.budget,
      context: {
        window: config.context.window,
        defaultProfile: config.context.defaultProfile,
        profiles: Object.fromEntries(Object.entries(config.context.profiles).map(([name, b]) => [name, {
          assemblyCap: b.assemblyCap, headroom: b.headroom, system: b.system, state: b.state,
          memory: b.memory, rag: b.rag, recent: b.recent, remote: b.remote,
        }])),
      },
      slo: config.slo,
      rag: {
        recallTopK: config.RAG_RECALL_TOPK, rrfK: config.RAG_RRF_K,
        rerankTopN: config.RAG_RERANK_TOPN, threshold: config.RAG_RERANK_THRESHOLD,
        evidenceMax: config.RAG_EVIDENCE_MAX,
      },
      queue: {
        backend: runtime.queue.backend(), ...runtime.queue.stats(),
        escalationDepth: await escalationQueueDepth().catch(() => null),
      },
      memory: {
        recallMode: config.memory.recallMode, factMergeThreshold: config.memory.factMergeThreshold,
        halfLifeDays: config.memory.halfLifeDays,
        ttlDays: { episode: config.memory.episodeTtlDays, fact: config.memory.factTtlDays },
        forget: runtime.forget?.status() ?? null,
      },
      distill: { model: config.distill.label, extractorVersion: config.distill.extractorVersion },
      rateLimit: { backend: runtime.rateLimiter.backend(), perMin: config.RATE_LIMIT_PER_MIN },
      tools: permissionMatrix(TOOL_META),
      pricing: { currency: config.pricing.currency, note: PRICING_NOTE },
    });
  });

  app.get("/api/agents", (_req, res) => {
    res.json({
      roles: Object.values(AGENT_ROLES),
      tools: permissionMatrix(TOOL_META),
      layers: [
        { id: "L1", name: "接入限流", where: "server + Redis 固定窗口" },
        { id: "L2", name: "输入清洗", where: "guardInput（截断 / 归一化）" },
        { id: "L3", name: "注入与 PII", where: "guardInput（fail-close）" },
        { id: "L4", name: "工具可见性", where: "每个 Agent 独立 allowlist" },
        { id: "L5", name: "授权与审批", where: "toolGate + interrupt" },
        { id: "L6", name: "委托链", where: "delegation token（权限取交集）" },
        { id: "L7", name: "输出护栏", where: "guardOutput（脱敏 / 强制引用）" },
        { id: "L8", name: "风控后置", where: "riskAgentPost（绝对化承诺）" },
        { id: "L9", name: "预算闸", where: "全局 token 预算 + 步数上限" },
        { id: "L10", name: "审计", where: "append-only 审计表 + trace" },
      ],
    });
  });

  // -------------------------------------------------------------------------
  // 请求准备：身份、限流、会话
  // -------------------------------------------------------------------------
  const prepare = async (req) => {
    const tenantId = String(req.get("x-tenant-id") ?? "tenant-a");
    const userId = String(req.get("x-user-id") ?? "u-1001");
    const role = req.get("x-role") === "admin" ? "admin" : "user";
    const channel = /^(web|app|miniapp)$/.test(String(req.get("x-channel") ?? "web")) ? String(req.get("x-channel")) : "web";
    const feature = resolveFeature(req.get("x-feature"));
    const sessionId = resolveSessionId(req.body?.sessionId);
    const rl = await runtime.rateLimiter.check(`${tenantId}:${userId}`);
    const sess = createSession(runtime, {
      tenantId, userId, role, feature, sessionId, channel, rateResult: rl,
      options: { fast: Boolean(req.body?.fast) },
    });
    sessions.set(sess.sessionId, sess);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    return { sess, rl };
  };

  /** 人工接管中：Agent 不抢话，只把用户消息落库，等坐席回复。 */
  const takeoverGuard = async (sessionId) => {
    const s = await getSession(sessionId);
    return s && s.current_state === "HUMAN_TAKEOVER" ? s : null;
  };

  // -------------------------------------------------------------------------
  // 聊天：非流式（一次性返回全链路快照）
  // -------------------------------------------------------------------------
  app.post("/chat", async (req, res) => {
    const { sess, rl } = await prepare(req);
    if (!rl.ok) return res.status(429).json({ error: "rate_limited", retryAfterMs: rl.retryAfterMs });

    const held = await takeoverGuard(sess.sessionId);
    if (held) {
      await insertTurn({
        sessionId: sess.sessionId, traceId: sess.identity.traceId, tenantId: held.tenant_id, userId: held.user_id,
        turnNo: held.turn_count + 1, userText: String(req.body?.message ?? ""), answer: "", domains: [], agents: [],
        path: "human_takeover", turnState: "HUMAN_HANDLING", citations: [], escalated: false,
      }).catch(() => {});
      return res.json({
        sessionId: sess.sessionId, status: "human_takeover", answer: "",
        ownerSeat: held.owner_seat, note: "会话已由人工坐席接管，Agent 暂停自动回复",
      });
    }

    const startedAt = Date.now();
    try {
      const result = await sess.start(String(req.body?.message ?? ""));
      const pending = extractInterrupt(result);
      // 非流式没有 TTFT 可言，但总耗时要真实落库，前端「总耗时」才不会显示 0。
      await patchTurnMetrics({ traceId: sess.identity.traceId, ttftMs: null, latencyMs: Date.now() - startedAt }).catch(() => {});
      await cacheSession(await getSession(sess.sessionId));
      res.json({
        ...snapshotOf(sess, result),
        status: pending?.length ? "awaiting_approval"
          : (result.escalate?.required || result.intent?.escalateRequired ? "escalated" : "done"),
        interrupt: pending?.[0] ?? null,
        role: sess.identity.role,
        latencyMs: Date.now() - startedAt,
        cost: snapshotOf(sess, result).cost,
        distillQueued: Boolean(result.distillQueued),
      });
    } catch (err) {
      console.error("[chat] failed:", String(err.message ?? "").slice(0, 300));
      res.status(500).json({
        error: "internal_error", traceId: sess.identity.traceId,
        message: String(err.message ?? "").slice(0, 200),
      });
    }
  });

  // -------------------------------------------------------------------------
  // 聊天：SSE 流式（节点级事件 + 心跳续命 + 首字延迟埋点）
  // -------------------------------------------------------------------------
  app.post("/chat/stream", async (req, res) => {
    const { sess, rl } = await prepare(req);
    if (!rl.ok) return res.status(429).json({ error: "rate_limited", retryAfterMs: rl.retryAfterMs });

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const startedAt = Date.now();
    let ttft = null;
    const send = (type, payload) => {
      // 本项目是「节点级流式」而非 token 级流式，第一个答复事件（compose/reject）才代表用户看到正文，
      // 所以 TTFT 取这个时刻，是个上界；open/heartbeat 不能算首字。
      if (ttft === null && (type === "compose" || type === "rejected")) ttft = Date.now() - startedAt;
      res.write(`event: ${type}\ndata: ${JSON.stringify(payload ?? {})}\n\n`);
    };
    send("open", { sessionId: sess.sessionId, traceId: sess.identity.traceId, slo: config.slo });

    const held = await takeoverGuard(sess.sessionId);
    if (held) {
      send("human_takeover", { ownerSeat: held.owner_seat, note: "人工坐席接管中" });
      send("done", { status: "human_takeover" });
      return res.end();
    }

    let lastBeat = Date.now();
    const beat = setInterval(() => {
      if (Date.now() - lastBeat >= config.slo.heartbeatMs) {
        lastBeat = Date.now();
        send("heartbeat", { text: KEFU_PHRASES.heartbeat, elapsedMs: Date.now() - startedAt });
      }
    }, config.slo.heartbeatMs);

    try {
      for await (const chunk of sess.stream(String(req.body?.message ?? ""))) {
        lastBeat = Date.now();
        const node = Object.keys(chunk ?? {})[0];
        if (!node) continue;
        const update = chunk[node];
        if (node === "guardInput") send("guard", { decision: update?.input?.decision, flags: update?.input?.flags ?? [] });
        else if (node === "riskPre") send("risk", { stage: "pre", ...(update?.risk?.pre ?? {}) });
        else if (node === "intentNode") send("intent", update?.intent ?? {});
        else if (node === "orchestrator") send("dispatch", { ...(update?.dispatch ?? {}), planned: true });
        else if (node === "knowledgeAgent" || node === "orderAgent") {
          for (const p of update?.packets ?? []) send("packet", p);
        } else if (node === "merge") send("handoff", update?.handoff ?? {});
        else if (node === "composeNode") send("compose", { ...(update?.compose ?? {}), answer: update?.finalAnswer ?? "" });
        else if (node === "riskPost") send("risk_post", update?.risk?.post ?? {});
        else if (node === "planActions") send("plan_actions", { plan: update?.toolPlan ?? [], verdict: update?.verdict });
        else if (node === "toolGate") send("tool_gate", {
          plan: (update?.toolPlan ?? []).map((p) => ({ name: p.name, decision: p.auth?.decision, reason: p.auth?.reason })),
          verdict: update?.verdict,
        });
        else if (node === "approvalNode") send("approval", update?.approval ?? {});
        else if (node === "executeTools") send("tool_result", { results: update?.toolResults ?? [] });
        else if (node === "guardOutputNode") send("guard_output", { answer: update?.finalAnswer, verdict: update?.verdict });
        else if (node === "reject") send("rejected", { answer: update?.finalAnswer });
        else if (node === "settleSession") send("settled", update?.escalate ?? {});
        else if (node === "__interrupt__") {
          const v = update?.[0]?.value ?? update;
          send("interrupt", { items: v?.items ?? [], traceId: sess.identity.traceId });
        }
      }
      const state = await sess.getState();
      const pending = (state?.tasks ?? []).flatMap((t) => t.interrupts ?? []);
      const values = state?.values ?? {};
      await patchTurnMetrics({ traceId: sess.identity.traceId, ttftMs: ttft, latencyMs: Date.now() - startedAt });
      await cacheSession(await getSession(sess.sessionId));
      send("done", {
        status: pending.length ? "awaiting_approval" : (values.escalate?.required ? "escalated" : "done"),
        answer: values.finalAnswer ?? "",
        ttftMs: ttft, latencyMs: Date.now() - startedAt,
        cost: values.cost ?? null,
        citations: values.compose?.citations ?? [],
        escalate: values.escalate ?? null,
        interrupt: pending[0]?.value ?? null,
        usage: sess.costLedger.summary(),
      });
    } catch (err) {
      console.error("[chat/stream] failed:", String(err.message ?? "").slice(0, 300));
      send("error", { message: String(err.message ?? "").slice(0, 200), traceId: sess.identity.traceId });
    } finally {
      clearInterval(beat);
      res.end();
    }
  });

  // -------------------------------------------------------------------------
  // 审批：必须是独立管理员，发起人不能自批
  // -------------------------------------------------------------------------
  app.post("/approve", async (req, res) => {
    const sess = sessions.get(String(req.body?.sessionId ?? ""));
    if (!sess) return res.status(404).json({ error: "session_not_found" });
    const approverId = String(req.get("x-approver-id") ?? "ops-admin");
    if (req.get("x-role") !== "admin" || approverId === sess.identity.userId) {
      return res.status(403).json({ error: "approval_requires_independent_admin" });
    }
    try {
      const result = await sess.resume({
        decision: req.body?.decision === "approved" ? "approved" : "rejected",
        approverId, reason: String(req.body?.reason ?? ""),
      });
      const pending = extractInterrupt(result);
      res.json({
        ...snapshotOf(sess, result),
        status: pending?.length ? "awaiting_approval" : "done",
        interrupt: pending?.[0] ?? null,
      });
    } catch (err) {
      res.status(500).json({ error: "internal_error", message: String(err.message ?? "").slice(0, 200) });
    }
  });

  // -------------------------------------------------------------------------
  // 会话 / 状态机 / 审计
  // -------------------------------------------------------------------------
  app.get("/api/sessions", async (req, res) => {
    try {
      res.json({ sessions: await listSessions({ tenantId: req.query.tenantId ? String(req.query.tenantId) : null, limit: Number(req.query.limit ?? 20) }) });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.get("/api/session/:id", async (req, res) => {
    try {
      const session = await getSession(req.params.id);
      if (!session) return res.status(404).json({ error: "not_found" });
      const [events, turns] = await Promise.all([
        listSessionEvents(req.params.id, 100),
        listTurns(req.params.id, 20),
      ]);
      res.json({ session, events, turns });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  // -------------------------------------------------------------------------
  // 多 Agent 运行观测：按 trace 聚合持久化事实，不在请求时重放任何节点。
  // -------------------------------------------------------------------------
  app.get("/api/runs", async (req, res) => {
    const tenantId = String(req.get("x-tenant-id") ?? "tenant-a");
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    try {
      res.json({ runs: await listRunSummaries({ tenantId, limit }) });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.get("/api/runs/:traceId", async (req, res) => {
    const tenantId = String(req.get("x-tenant-id") ?? "tenant-a");
    const traceId = String(req.params.traceId);
    try {
      const run = await getRunByTrace({ traceId, tenantId });
      if (!run) return res.status(404).json({ error: "run_not_found" });
      const [agentRuns, handoffs, audit] = await Promise.all([
        listAgentRunsByTrace({ traceId, tenantId }),
        listHandoffsByTrace({ traceId, tenantId }),
        listAudit(traceId, 500, tenantId),
      ]);
      res.json({
        run, agentRuns, handoffs, audit,
        budgets: { globalTokenBudget: config.agents.globalTokenBudget, maxParallel: config.agents.maxParallel },
      });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  // 只读 checkpoint 时间旅行：只 getStateHistory，不 invoke / resume，绝无工具副作用。
  app.get("/api/runs/:traceId/replay", async (req, res) => {
    const tenantId = String(req.get("x-tenant-id") ?? "tenant-a");
    const traceId = String(req.params.traceId);
    try {
      const run = await getRunByTrace({ traceId, tenantId });
      if (!run) return res.status(404).json({ error: "run_not_found" });
      const sess = createSession(runtime, {
        tenantId, userId: run.user_id, sessionId: run.session_id, channel: "web",
      });
      const snapshots = [];
      let found = false;
      let scanned = 0;
      let truncated = false;
      for await (const snapshot of sess.graph.getStateHistory(sess.runConfig)) {
        scanned += 1;
        if (snapshot.values?.identity?.traceId === traceId) {
          found = true;
          snapshots.push(presentReplaySnapshot(snapshot));
        } else if (found) {
          break;
        }
        if (scanned >= 2000) { truncated = true; break; }
      }
      snapshots.reverse();
      res.json({ traceId, sessionId: run.session_id, snapshots, scanned, truncated, readOnly: true });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.get("/audit/:traceId", async (req, res) => {
    try { res.json({ events: await listAudit(req.params.traceId) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  // -------------------------------------------------------------------------
  // 人工坐席：队列 / 领取 / 心跳 / 回复 / 交还
  // -------------------------------------------------------------------------
  app.get("/api/seat/queue", async (req, res) => {
    try {
      const rows = await listEscalations({ status: req.query.status ? String(req.query.status) : null, limit: Number(req.query.limit ?? 20) });
      res.json({ queue: rows, backendDepth: await escalationQueueDepth().catch(() => null) });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.post("/api/seat/claim", async (req, res) => {
    const seatId = String(req.body?.seatId ?? req.get("x-seat-id") ?? "seat-1");
    try {
      const row = await claimEscalation({ seatId });
      if (!row) return res.json({ ok: false, reason: "queue_empty" });
      await removeEscalation(row.id);
      const taken = await takeoverBySeat({
        sessionId: row.session_id, tenantId: row.tenant_id, userId: String(req.body?.userId ?? "u-1"), seatId,
      });
      await seatLeaseBeat({ seatId, sessionId: row.session_id });
      res.json({ ok: true, escalation: row, session: taken.session ?? null });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/seat/heartbeat", async (req, res) => {
    const seatId = String(req.body?.seatId ?? "seat-1");
    const sessionId = String(req.body?.sessionId ?? "");
    try {
      const escId = req.body?.escalationId ? String(req.body.escalationId) : null;
      const lease = escId ? await heartbeatEscalation({ id: escId, seatId }) : null;
      const sess = sessionId ? await seatHeartbeat({ sessionId, seatId }) : null;
      await seatLeaseBeat({ seatId, sessionId });
      res.json({ ok: Boolean(lease || sess), leaseUntil: lease?.lease_until ?? sess?.leaseUntil ?? null });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/seat/reply", async (req, res) => {
    const seatId = String(req.body?.seatId ?? "seat-1");
    const sessionId = String(req.body?.sessionId ?? "");
    if (!sessionId) return res.status(400).json({ error: "session_id_required" });
    try {
      const session = await getSession(sessionId);
      if (!session) return res.status(404).json({ error: "session_not_found" });
      if (session.owner_seat && session.owner_seat !== seatId) {
        return res.status(403).json({ error: "seat_does_not_own_session" });
      }
      await humanTurn({
        identity: { sessionId, traceId: randomUUID(), tenantId: session.tenant_id, userId: session.user_id, role: "seat" },
        text: String(req.body?.text ?? ""),
      });
      await seatHeartbeat({ sessionId, seatId });
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/seat/return", async (req, res) => {
    const seatId = String(req.body?.seatId ?? "seat-1");
    const sessionId = String(req.body?.sessionId ?? "");
    try {
      const session = await getSession(sessionId);
      if (!session) return res.status(404).json({ error: "session_not_found" });
      if (req.body?.escalationId) await resolveEscalation({ id: String(req.body.escalationId), seatId });
      const r = await returnToAgent({ sessionId, tenantId: session.tenant_id, userId: session.user_id, seatId });
      res.json({ ok: r.ok, session: r.session ?? null, reason: r.reason ?? null });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/seat/reclaim", async (_req, res) => {
    try { res.json({ reclaimed: await reclaimExpiredEscalations(50) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  // -------------------------------------------------------------------------
  // 看板：运营快照 / 评测 / 复盘 / 业务工单 / 知识库
  // -------------------------------------------------------------------------
  app.get("/api/ops", async (req, res) => {
    try {
      const tenantId = req.query.tenantId ? String(req.query.tenantId) : null;
      res.json({ ...(await opsSnapshot({ tenantId })), generatedAt: new Date().toISOString() });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.get("/api/reviews", async (req, res) => {
    try { res.json({ reviews: await listReviews(Number(req.query.limit ?? 20)) }); }
    catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.post("/api/review/:sessionId", async (req, res) => {
    try {
      const session = await getSession(req.params.sessionId);
      if (!session) return res.status(404).json({ error: "session_not_found" });
      const r = await reviewSession({ sessionId: session.id, tenantId: session.tenant_id, traceId: randomUUID() });
      res.json({ ok: true, ...r });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get("/api/tickets", async (req, res) => {
    try {
      res.json({
        tickets: await listServiceTickets({
          tenantId: req.query.tenantId ? String(req.query.tenantId) : null,
          limit: Number(req.query.limit ?? 20),
        }),
      });
    } catch (err) { res.status(503).json({ error: err.message }); }
  });

  app.get("/api/evals", async (req, res) => {
    try {
      const rows = await listEvalRuns(req.query.limit);
      res.json({ ...buildEvalDashboard(rows), feedback: await listFeedback(50), generatedAt: new Date().toISOString() });
    } catch (err) {
      res.status(503).json({ error: "eval_store_unavailable", message: String(err.message ?? "").slice(0, 200) });
    }
  });

  app.get("/api/rag/documents", async (req, res) => {
    const tenantId = String(req.get("x-tenant-id") ?? "tenant-a");
    try {
      const { documents, chunks } = await listRagDocuments({ tenantId });
      res.json({ ...buildDocumentCatalog(documents, chunks), tenantId, generatedAt: new Date().toISOString() });
    } catch (err) {
      res.status(503).json({ error: "rag_store_unavailable", message: String(err.message ?? "").slice(0, 200) });
    }
  });

  app.get("/inspect", async (req, res) => {
    const tenantId = String(req.get("x-tenant-id") ?? "tenant-a");
    const userId = String(req.get("x-user-id") ?? "u-1001");
    try {
      const [facts, episodes] = await Promise.all([
        listFacts({ tenantId, userId, limit: 20 }),
        (async () => {
          const { searchEpisodes } = await import("./db/queries.js");
          return searchEpisodes({ tenantId, userId, embedding: await createEmbedder().embedQuery("客服 退款 政策"), limit: 10 });
        })(),
      ]);
      const tables = await getPool().query(
        `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE $1 ORDER BY 1`,
        [`${PREFIX}_%`]
      );
      res.json({
        facts: facts.rows ?? facts,
        episodes: episodes.rows ?? episodes,
        tables: tables.rows.map((r) => r.tablename),
        queueSize: await runtime.queue.size(),
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  /** 关闭 / 重开会话（坐席或用户主动结单）。 */
  app.post("/api/session/:id/close", async (req, res) => {
    try {
      const session = await getSession(req.params.id);
      if (!session) return res.status(404).json({ error: "session_not_found" });
      const r = await closeSession({
        sessionId: session.id, tenantId: session.tenant_id, userId: session.user_id,
        trigger: String(req.body?.trigger ?? "user_close"),
        actor: String(req.body?.actor ?? "user"),
      });
      res.json({ ok: r.ok, session: r.session ?? null, reason: r.reason ?? null });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  return app;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const runtime = await createRuntime();
  const app = buildApp(runtime);
  const server = app.listen(config.PORT, () => {
    console.log(`[server] http://localhost:${config.PORT}  model=${runtime.modelMode}  embedding=${runtime.embeddingMode}`);
    console.log(`[web] 客服多 Agent 控制台: http://localhost:${config.PORT}/`);
    logTracingStatus();
  });

  async function shutdown() {
    await flushTraces();
    await runtime.close();
    server.close(() => process.exit(0));
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
