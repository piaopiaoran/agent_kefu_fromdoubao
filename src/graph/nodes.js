import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { interrupt } from "@langchain/langgraph";
import { config, KEFU_PHRASES } from "../config.js";
import { guardInput as guardInputFn, guardOutput as guardOutputFn } from "../security/guard.js";
import { authorizeTool, checkTokenBudget } from "../security/rbac.js";
import { issueDelegationToken } from "../security/delegation.js";
import { recallMemories } from "../memory/recall.js";
import { recordTurn as recordWorkingTurn } from "../memory/working.js";
import { assertPacketIntegrity, handoffFidelity, mergePackets } from "../handoff/packet.js";
import { classifyIntent } from "../agents/intent.js";
import { runKnowledgeAgent } from "../agents/knowledge.js";
import { runOrderAgent, findOrderId } from "../agents/order.js";
import { riskPreCheck, riskPostCheck } from "../agents/risk.js";
import { composeAnswer } from "../agents/compose.js";
import { safeInvokeTool } from "../agents/toolCall.js";
import { openSession, settleTurn } from "../state/machine.js";
import { insertAgentRun, insertEscalation, insertHandoff, insertTurn, touchSession } from "../db/kefu.js";
import { enqueueEscalation } from "../queue/redis.js";
import { resolveRate } from "../observability/cost.js";

const ORDER_RE = /\bORD-\d{4}\b/i;
const ACTION_REFUND = /(我要退款|帮我退|给我退|申请退款|直接退|退款吧|麻烦退|要求退款|退钱|退款)/;
// 「退款多久到账 / 进度如何」是在问信息，不是在发起动作：
// 动作识别必须排除询问式表达，否则每个问时效的用户都会被塞一张退款单。
const REFUND_ASK_ONLY = /(多久|什么时候|几天|到账时间|到哪里|进度|查一下|查询|还没|未到账)/;
const wantsRefundAction = (text) => ACTION_REFUND.test(text) && !REFUND_ASK_ONLY.test(text);
const ACTION_ADDRESS = /(改地址|修改地址|换个地址|地址写错|改一下.*地址|改.*收货地址|收货地址.*改)/;
const ACTION_REPAIR = /(申请维修|寄修|报修)/;
const ACTION_COMPENSATION = /(赔偿|补偿我|给我补偿|赔我)/;

/** token → 成本的粗算（真实计价走 usage_metadata；这里只用于看板排序与放大倍数）。 */
function estimateUsd(tokens) {
  const rate = resolveRate(config.LLM_MODEL);
  if (!rate || !tokens) return 0;
  return tokens / 1_000_000 * ((rate.input + rate.output) / 2);
}

export function createNodes(deps) {
  const { auditor, identity, embedder, model, models = {}, toolsFor, queue, registry, rateResult, options, costLedger } = deps;
  const emit = (...args) => auditor.emit(...args);

  const persistRun = async (packet) => {
    try {
      await insertAgentRun({
        sessionId: identity.sessionId, traceId: identity.traceId, tenantId: identity.tenantId,
        agentId: packet.agentId, role: packet.role, status: "ok",
        packet, tokens: packet.costTokens, latencyMs: packet.latencyMs,
      });
    } catch { /* 看板落库失败不影响主链路 */ }
  };

  const delegationForOrchestrator = () => issueDelegationToken({
    fromAgent: "user",
    toAgent: "orchestrator",
    scope: ["read:policy", "read:order", "read:shipment", "write:refund", "write:ticket", "write:escalation", "read:memory"],
    ttlMs: config.agents.delegationTtlMs,
    reason: `session:${identity.sessionId}`,
  });

  return {
    // -----------------------------------------------------------------------
    // 0. 绑定会话：第一层状态机在这里被读出来，不在这里被改写
    // -----------------------------------------------------------------------
    async bindSession() {
      const session = await openSession({
        sessionId: identity.sessionId, tenantId: identity.tenantId, userId: identity.userId,
        channel: identity.channel ?? "web",
      });
      const updated = await touchSession({ id: identity.sessionId, subState: "RECEIVED", turnDelta: 1 });
      await emit("bindSession", "session_bound", "allow", [], {
        lifecycle: session?.current_state, turnCount: updated?.turn_count ?? 1, priority: session?.priority,
      });
      return {
        session: {
          id: identity.sessionId,
          lifecycle: session?.current_state ?? "ACTIVE",
          turnCount: updated?.turn_count ?? 1,
          priority: session?.priority ?? "P3",
          ownerSeat: session?.owner_seat ?? null,
        },
        timings: { startedAt: Date.now(), guards: [] },
      };
    },

    // -----------------------------------------------------------------------
    // 1. L1–L3 输入护栏（限流结果由 server 传入，注入/PII 在这里 fail-close）
    // -----------------------------------------------------------------------
    async guardInput(state) {
      const raw = state.input?.raw ?? "";
      const g = guardInputFn(raw);
      await emit("guardInput", "rate_limit_check", "allow", [],
        { backend: rateResult?.backend ?? "unknown", remaining: rateResult?.remaining ?? null });
      await emit("guardInput", "input_guard", g.decision, g.flags,
        { injection: g.injection, piiHits: g.piiHits, truncated: g.truncated });
      return {
        input: { ...g, raw },
        verdict: g.decision === "deny" ? "rejected" : "ok",
        messages: [new HumanMessage(g.text)],
      };
    },

    // -----------------------------------------------------------------------
    // 2. 风控前置（独立链路，不依赖意图结果）
    // -----------------------------------------------------------------------
    async riskPre(state) {
      const pre = riskPreCheck({ text: state.input.text, intent: null });
      await emit("riskAgentPre", "risk_precheck", pre.level === "none" ? "allow" : "escalate",
        pre.flags, { level: pre.level, priority: pre.priority, mode: pre.mode });
      return { risk: { ...state.risk, pre } };
    },

    // -----------------------------------------------------------------------
    // 3. 记忆召回：情景 / 语义两路各自失败，不拖垮主链路
    // -----------------------------------------------------------------------
    async recallMemory(state) {
      try {
        const r = await recallMemories(embedder, {
          tenantId: identity.tenantId, userId: identity.userId, query: state.input.text,
        });
        await emit("recallMemory", "memory_recall", "allow", [],
          { episodes: r.episodes.length, facts: r.facts.length });
        return { memories: r };
      } catch (err) {
        await emit("recallMemory", "memory_recall_degraded", "degrade", ["memory_unavailable"], { reason: err.message });
        return { memories: { episodes: [], facts: [], trace: [] } };
      }
    },

    // -----------------------------------------------------------------------
    // 4. 意图识别：规则优先，低置信走模型兜底
    // -----------------------------------------------------------------------
    async intent(state) {
      const intent = await classifyIntent({
        text: state.input.text, model: models.intent ?? model, identity, costLedger,
        sessionHint: { turnCount: state.session.turnCount, pre: state.risk.pre?.level },
      });
      // 风控前置可以升级优先级，但不能降级——纠偏永远只能往安全侧走。
      if (state.risk.pre?.escalateRequired && !intent.escalateRequired) {
        intent.escalateRequired = true;
        intent.reason = `${intent.reason} + ${state.risk.pre.notes}`;
      }
      const rank = { P0: 0, P1: 1, P2: 2, P3: 3 };
      if (rank[state.risk.pre?.priority] < rank[intent.priority]) intent.priority = state.risk.pre.priority;
      await emit("intentAgent", "intent_classified", "allow",
        intent.escalateRequired ? ["escalate_required"] : [],
        { domains: intent.domains, priority: intent.priority, confidence: intent.confidence, method: intent.method, reason: intent.reason });
      return { intent };
    },

    // -----------------------------------------------------------------------
    // 5. 编排层（Supervisor）：派单计划 + 委托令牌 + 全局预算
    // -----------------------------------------------------------------------
    async orchestrator(state) {
      const text = state.input.text;
      const domains = state.intent.domains ?? [];
      const hasOrderId = Boolean(findOrderId(text));
      const needOrder = domains.some((d) => ["order", "logistics", "payment"].includes(d)) || hasOrderId;
      const needKnowledge = domains.some((d) => ["policy", "product", "account", "payment", "complaint", "logistics"].includes(d))
        || !domains.length;

      const agents = [];
      if (needKnowledge) agents.push({ id: "knowledge", subtask: `政策/FAQ 依据：${text.slice(0, 120)}` });
      if (needOrder) agents.push({ id: "order", subtask: `订单与物流事实：${text.slice(0, 120)}` });
      if (!agents.length) agents.push({ id: "knowledge", subtask: text.slice(0, 120) });

      const capped = agents.slice(0, config.agents.maxParallel);
      const delegation = delegationForOrchestrator();
      await emit("orchestrator", "dispatch_plan", "allow", [], {
        agents: capped.map((a) => a.id), mode: capped.length > 1 ? "parallel" : "single",
        priority: state.intent.priority, escalate: state.intent.escalateRequired,
        delegation: { jti: delegation.jti, chain: delegation.chain, scope: delegation.scope, exp: delegation.exp },
        tokenBudget: config.agents.globalTokenBudget,
      });

      const budget = checkTokenBudget(state.cost?.tokens ?? 0, config.agents.globalTokenBudget);
      if (!budget.ok) {
        await emit("orchestrator", "token_budget_exceeded", "escalate", ["cost_guard"], budget);
        return {
          dispatch: { agents: [], mode: "budget_stop" },
          escalate: { required: true, reason: "global_token_budget_exceeded" },
        };
      }
      return { dispatch: { agents: capped, mode: capped.length > 1 ? "parallel" : "single" } };
    },

    // -----------------------------------------------------------------------
    // 6. 分支 Agent（并行执行；只写 reducer 字段，避免并行覆盖）
    // -----------------------------------------------------------------------
    async knowledgeAgent(state) {
      const { packet } = await runKnowledgeAgent({
        question: state.input.text, intent: state.intent ?? {},
        deps: { model: models.knowledge ?? model, embedder, identity, tools: toolsFor.knowledge, costLedger }, emit,
      });
      const integrity = assertPacketIntegrity(packet);
      if (!integrity.ok) {
        await emit("knowledgeAgent", "packet_integrity_failed", "deny", integrity.errors, { agent: "knowledge" });
        return { packets: [{ ...packet, needsEscalation: true }], agentRuns: [{ agentId: "knowledge", tokens: packet.costTokens }] };
      }
      await persistRun(packet);
      return { packets: [packet], agentRuns: [{ agentId: "knowledge", tokens: packet.costTokens, latencyMs: packet.latencyMs }] };
    },

    async orderAgent(state) {
      const { packet } = await runOrderAgent({
        question: state.input.text, intent: state.intent ?? {},
        deps: {
          model: models.order ?? model, identity, tools: toolsFor.order, costLedger,
          memoryFacts: (state.memories?.facts ?? []).map((f) => f.text),
        },
        emit,
      });
      const integrity = assertPacketIntegrity(packet);
      if (!integrity.ok) {
        await emit("orderAgent", "packet_integrity_failed", "deny", integrity.errors, { agent: "order" });
        return { packets: [{ ...packet, needsEscalation: true }], agentRuns: [{ agentId: "order", tokens: packet.costTokens }] };
      }
      await persistRun(packet);
      return { packets: [packet], agentRuns: [{ agentId: "order", tokens: packet.costTokens, latencyMs: packet.latencyMs }] };
    },

    // -----------------------------------------------------------------------
    // 7. 合并：交接保真率硬断言（100% 才允许继续）
    // -----------------------------------------------------------------------
    async merge(state) {
      const packets = state.packets ?? [];
      const union = [...new Set(packets.flatMap((p) => p.evidenceIds ?? []))];
      const merged = mergePackets(packets);
      const check = handoffFidelity(union, merged.evidenceIds);
      const escalate = packets.some((p) => p.needsEscalation) || !check.fidelity;

      for (const p of packets) {
        try {
          await insertHandoff({
            sessionId: identity.sessionId, traceId: identity.traceId, tenantId: identity.tenantId,
            fromAgent: p.agentId, toAgent: "compose", stage: p.stage,
            packet: p, evidenceIds: p.evidenceIds, fidelity: check.fidelity,
          });
        } catch { /* 落库失败不影响主链路 */ }
      }

      await emit("merge", "handoff_merged", check.fidelity ? "allow" : "deny",
        check.fidelity ? [] : ["handoff_evidence_loss"], {
          packets: packets.map((p) => ({ agent: p.agentId, confidence: p.confidence, evidence: p.evidenceIds.length })),
          fidelity: check.fidelity, missing: check.missing,
          escalate: packets.some((p) => p.needsEscalation),
        });

      const tokens = packets.reduce((n, p) => n + (p.costTokens ?? 0), 0);
      return {
        handoff: {
          agents: packets.map((p) => p.agentId),
          evidenceIds: merged.evidenceIds,
          fidelity: check.fidelity, missing: check.missing, merges: packets.length,
        },
        escalate: {
          required: escalate,
          reason: escalate ? `${packets.find((p) => p.needsEscalation)?.agentId ?? "handoff"}:needs_escalation` : "",
        },
        cost: {
          ...state.cost,
          tokens: (state.cost?.tokens ?? 0) + tokens,
          usd: (state.cost?.usd ?? 0) + estimateUsd(tokens),
        },
      };
    },

    // -----------------------------------------------------------------------
    // 8. 答复官：交接包 → 人话（强制引用 + 无证据拒答）
    // -----------------------------------------------------------------------
    async compose(state) {
      const out = await composeAnswer({
        question: state.input.text,
        intent: { ...state.intent, escalateRequired: Boolean(state.intent?.escalateRequired || state.escalate?.required) },
        packets: state.packets ?? [],
        memories: state.memories ?? {},
        deps: { model: models.compose ?? model, fallbackModel: models.composeFast ?? null, identity, costLedger },
        fastPath: Boolean(options?.fast),
        riskNotes: (state.risk.pre?.flags ?? []).join(","),
      });
      await emit("composeAgent", "answer_composed", "allow", out.noEvidence ? ["no_evidence"] : [], {
        chars: out.answer.length, citations: out.citations.length, fastPath: out.fastPath, tokens: out.tokens,
      });
      return {
        compose: {
          ...out,
          citations: out.citations.map((c) => ({ n: c.n, chunkId: c.chunkId, docTitle: c.docTitle, score: c.score })),
        },
        finalAnswer: out.answer,
        escalate: { ...state.escalate, required: Boolean(state.escalate?.required || out.escalate) },
        cost: {
          ...state.cost,
          tokens: (state.cost?.tokens ?? 0) + out.tokens,
          usd: (state.cost?.usd ?? 0) + estimateUsd(out.tokens),
        },
        verdict: "composed",
      };
    },

    // -----------------------------------------------------------------------
    // 9. 风控后置：审候选答复（绝对化承诺 / 越权补偿 / 该转未转）
    // -----------------------------------------------------------------------
    async riskPost(state) {
      const post = riskPostCheck({
        answer: state.finalAnswer, intent: state.intent,
        packets: state.packets ?? [], evidenceIds: state.handoff?.evidenceIds ?? [],
      });
      await emit("riskAgentPost", "risk_postcheck", post.decision === "allow" ? "allow" : "sanitize",
        post.flags, { decision: post.decision, mustEscalate: post.mustEscalate });
      return {
        risk: { ...state.risk, post },
        finalAnswer: post.decision === "block" ? KEFU_PHRASES.noEvidence : post.answer,
        escalate: { ...state.escalate, required: Boolean(state.escalate?.required || post.mustEscalate) },
      };
    },

    // -----------------------------------------------------------------------
    // 10. 动作规划：哪些请求需要真的动钱/动履约（其余只答不做）
    // -----------------------------------------------------------------------
    async planActions(state) {
      const text = state.input.text;
      const orderId = findOrderId(text);
      const order = (state.packets ?? []).find((p) => p.agentId === "order");
      const citationRef = state.compose?.citations?.length ? `证据${state.compose.citations[0].n}` : "";

      const plan = [];
      if (orderId && wantsRefundAction(text) && !ACTION_COMPENSATION.test(text)) {
        plan.push({
          name: "create_refund_request",
          args: {
            orderId,
            amount: Number(order?.meta?.facts?.amount ?? 0),
            reason: `用户申请退款；${citationRef ? `政策依据[${citationRef}]` : "无引用依据"}`,
          },
          label: "创建退款申请",
        });
      }
      if (orderId && ACTION_ADDRESS.test(text)) {
        const addr = text.match(/(?:改成|改为|修改为)\s*([^，。；\n]{6,60})/)?.[1] ?? "";
        plan.push({
          name: "change_shipping_address",
          args: { orderId, address: addr || "（用户未提供新地址）", reason: "用户申请修改收货地址" },
          label: "修改收货地址",
        });
      }
      if (orderId && ACTION_REPAIR.test(text)) {
        plan.push({
          name: "create_ticket",
          args: { type: "repair", orderId, summary: `用户申请维修；${citationRef ? `依据[${citationRef}]` : ""}` },
          label: "创建维修工单",
        });
      }
      if (ACTION_COMPENSATION.test(text)) {
        plan.push({
          name: "create_ticket",
          args: { type: "compensation", orderId: orderId ?? "", summary: "用户提出补偿诉求，需人工核定" },
          label: "创建补偿工单",
        });
      }

      if (!plan.length) return { toolPlan: [], verdict: "no_actions" };

      const delegation = delegationForOrchestrator();
      const gated = plan.map((p) => ({
        ...p,
        auth: authorizeTool({ name: p.name, args: p.args, role: identity.role, agentId: "orchestrator", delegation }),
      }));
      await emit("orchestrator", "action_plan", "allow", [], {
        actions: gated.map((g) => ({ name: g.name, decision: g.auth.decision, reason: g.auth.reason })),
        delegationChain: [...delegation.chain, "orchestrator"],
      });
      return { toolPlan: gated, verdict: "planned" };
    },

    async toolGate(state) {
      const delegation = delegationForOrchestrator();
      const plan = (state.toolPlan ?? []).map((p) => ({
        ...p,
        auth: authorizeTool({ name: p.name, args: p.args, role: identity.role, agentId: "orchestrator", delegation }),
      }));
      for (const p of plan) {
        await emit("toolGate", "tool_authorization", p.auth.decision,
          p.auth.decision === "deny" ? ["unauthorized_tool"] : p.auth.decision === "escalate" ? ["high_risk"] : [],
          { tool: p.name, args: p.auth.safeArgs, reason: p.auth.reason });
      }
      const decisions = plan.map((p) => p.auth.decision);
      return {
        toolPlan: plan,
        verdict: decisions.includes("escalate") ? "needs_approval"
          : decisions.every((d) => d === "deny") ? "all_denied" : "gated",
      };
    },

    // 人工审批：interrupt 之前没有任何副作用（不写库、不发消息、不动钱）。
    async approval(state) {
      const pending = (state.toolPlan ?? []).filter((p) => p.auth.decision === "escalate");
      const reply = interrupt({
        type: "action_approval_required",
        traceId: identity.traceId,
        sessionId: identity.sessionId,
        items: pending.map((p) => ({ tool: p.name, label: p.label, args: p.auth.safeArgs, reason: p.auth.reason })),
        expected: "{ decision: 'approved' | 'rejected', approverId, reason }",
      });
      const approved = reply?.decision === "approved";
      await emit("humanApproval", "human_decision", approved ? "approve" : "reject", [], {
        approverId: reply?.approverId ?? "unknown", reason: reply?.reason ?? "",
        tools: pending.map((p) => p.name),
      });
      return {
        toolPlan: (state.toolPlan ?? []).map((p) => p.auth.decision === "escalate"
          ? { ...p, auth: { ...p.auth, decision: approved ? "allow" : "deny", reason: approved ? "approved_by_human" : "rejected_by_human" } }
          : p),
        approval: {
          decision: approved ? "approved" : "rejected",
          approverId: reply?.approverId ?? "unknown", at: Date.now(),
        },
        verdict: "approval_resolved",
      };
    },

    async executeTools(state) {
      const results = [];
      for (const p of state.toolPlan ?? []) {
        if (p.auth.decision !== "allow") {
          results.push({ name: p.name, denied: true, reason: p.auth.reason });
          await emit("executeTools", "action_denied", "deny", ["not_authorized"], { tool: p.name, reason: p.auth.reason });
          continue;
        }
        const r = await safeInvokeTool({
          registry: registry.orchestrator, name: p.name, args: p.auth.safeArgs ?? p.args,
          agentId: "orchestrator", role: identity.role, emit,
          // 审批可能隔了几分钟，旧令牌早过期：执行前重新签一次，链上仍能追到 user → orchestrator。
          delegation: delegationForOrchestrator(),
          // 审批结论是「一次性授权」，只对已批准的这一条动作生效，不写回全局状态。
          approval: state.approval?.decision === "approved"
            ? { approved: true, approverId: state.approval.approverId }
            : null,
        });
        results.push({ name: p.name, ok: r.ok, result: r.text });
      }
      const done = results.filter((r) => r.ok).map((r) => r.name);
      const denied = results.filter((r) => r.denied).map((r) => r.name);
      let answer = state.finalAnswer;
      if (done.length) {
        answer = `${answer.replace(/[。.]$/, "")}。${done.includes("create_refund_request")
          ? KEFU_PHRASES.approvalPending
          : "相关工单已提交，处理进度会在订单页更新。"}`;
      } else if (denied.length) {
        answer = `${answer.replace(/[。.]$/, "")}。该操作未通过安全校验，没有执行。`;
      }
      return { toolResults: results, finalAnswer: answer, verdict: "tools_done" };
    },

    // -----------------------------------------------------------------------
    // 11. L7 输出护栏：脱敏 + 强制引用 + 无证据拒答
    // -----------------------------------------------------------------------
    async guardOutput(state) {
      const evidence = (state.packets ?? []).flatMap((p) => p.citations ?? []);
      const g = guardOutputFn(state.finalAnswer, { evidence, flags: [...(state.input.flags ?? [])] });
      await emit("guardOutput", "output_guard", g.decision, g.flags, { notes: g.notes, answerChars: g.answer.length });
      return { finalAnswer: g.answer, verdict: "done", refusalReason: g.flags.join(",") };
    },

    async reject(state) {
      const answer = state.verdict === "model_error"
        ? `服务暂时不可用（${state.refusalReason ?? "timeout"}），请稍后重试或转人工。`
        : "这个请求触发了安全策略（疑似注入或越权），我没有执行。请换个说法，或转人工核实。";
      await emit("reject", "request_rejected", "deny", [state.verdict], { reason: state.refusalReason ?? state.input.reason });
      return { finalAnswer: answer, verdict: "rejected" };
    },

    // -----------------------------------------------------------------------
    // 12. 落库：工作记忆 + 蒸馏队列 + 单轮记录（第二层执行态）
    // -----------------------------------------------------------------------
    async recordTurn(state) {
      if (!state.finalAnswer) return {};
      const latencyMs = Date.now() - (state.timings?.startedAt || Date.now());
      try {
        await recordWorkingTurn({
          traceId: identity.traceId, threadId: identity.sessionId,
          tenantId: identity.tenantId, userId: identity.userId, role: identity.role,
          messages: [...(state.messages ?? []), new AIMessage(state.finalAnswer)],
          finalAnswer: state.finalAnswer, toolCalls: state.toolResults ?? [],
        });
        await queue.enqueue("distill", { tenantId: identity.tenantId, sessionId: identity.sessionId }, 10, `distill:${identity.traceId}`);
        await queue.enqueue("review", { sessionId: identity.sessionId, tenantId: identity.tenantId, traceId: identity.traceId }, 20, `review:${identity.traceId}`);
        await insertTurn({
          sessionId: identity.sessionId, traceId: identity.traceId, tenantId: identity.tenantId, userId: identity.userId,
          turnNo: state.session?.turnCount ?? 1, userText: state.input.text, answer: state.finalAnswer,
          domains: state.intent?.domains ?? [], agents: (state.packets ?? []).map((p) => p.agentId),
          path: ["guardInput", "riskPre", "intent", "orchestrator", ...(state.packets ?? []).map((p) => p.agentId),
            "compose", "riskPost", ...(state.toolResults?.length ? ["toolGate", "approval", "executeTools"] : []),
            "guardOutput"].join("→"),
          turnState: state.toolResults?.length ? "FOREGROUND_REPLY" : "SENT",
          ttftMs: null, latencyMs,
          tokens: state.cost?.tokens ?? 0, costUsd: state.cost?.usd ?? 0,
          citations: state.compose?.citations ?? [], escalated: Boolean(state.escalate?.required),
        });
        await emit("recordTurn", "turn_recorded", "allow", [], {
          tokens: state.cost?.tokens ?? 0, latencyMs, citations: state.compose?.citations?.length ?? 0,
        });
        return { distillQueued: true, messages: [new AIMessage(state.finalAnswer)] };
      } catch (err) {
        await emit("recordTurn", "turn_record_failed", "degrade", ["storage_error"], { reason: err.message });
        return { messages: [new AIMessage(state.finalAnswer)] };
      }
    },

    // -----------------------------------------------------------------------
    // 13. 会话结算：转人工（幂等 event_id）或等待用户
    // -----------------------------------------------------------------------
    async settleSession(state) {
      const escalate = Boolean(state.escalate?.required) || Boolean(state.intent?.escalateRequired);
      try {
        if (escalate) {
          const eventId = `${identity.sessionId}:escalate:${identity.traceId}`;
          const row = await insertEscalation({
            sessionId: identity.sessionId, tenantId: identity.tenantId, eventId,
            priority: state.intent?.priority ?? "P2",
            reason: state.escalate?.reason || (state.risk.pre?.notes ?? "escalate"),
            summary: `${state.input.text} → ${state.compose?.answer ?? ""}`.slice(0, 1500),
            evidenceIds: state.handoff?.evidenceIds ?? [],
          });
          if (row) await enqueueEscalation({ id: row.id, priority: row.priority, createdAt: new Date(row.created_at).getTime() });
          const r = await settleTurn({
            sessionId: identity.sessionId, tenantId: identity.tenantId, userId: identity.userId,
            escalated: true, turnState: "ESCALATE_TRIGGER",
          });
          await emit("settleSession", "escalated", "escalate", ["human_takeover"],
            { escalationId: row?.id ?? null, deduped: !row, lifecycle: r?.session?.current_state });
          return {
            escalate: { ...state.escalate, required: true, escalationId: row?.id ?? null },
            session: r?.session ?? null,
          };
        }
        const r = await settleTurn({
          sessionId: identity.sessionId, tenantId: identity.tenantId, userId: identity.userId,
          escalated: false, turnState: "SENT",
        });
        await emit("settleSession", "turn_settled", "allow", [], { lifecycle: r?.session?.current_state });
        return { session: r?.session ?? null };
      } catch (err) {
        await emit("settleSession", "settle_failed", "degrade", ["state_error"], { reason: err.message });
        return {};
      }
    },
  };
}
