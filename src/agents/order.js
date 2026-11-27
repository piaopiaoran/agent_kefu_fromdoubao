import { createPacket } from "../handoff/packet.js";
import { callAgentModel, totalTokens } from "./llm.js";
import { safeInvokeTool } from "./toolCall.js";

/**
 * 订单业务 Agent
 *
 * 只读 + 结构化事实，是所有「金额 / 时效」结论的唯一数据源：
 *   - 它不写政策结论（那是 knowledge 的活）；
 *   - 它算窗口（daysSinceSigned → 7/15/30 天），因为这是业务规则而不是检索结果；
 *   - 它不执行任何变更，改地址/退款都要编排层走审批。
 */
const ORDER_RE = /\bORD-\d{4}\b/i;

export function findOrderId(text) {
  return String(text ?? "").match(ORDER_RE)?.[0]?.toUpperCase() ?? null;
}

const PERFORMANCE_ISSUE = /无声|没声音|没有声音|异响|杂音|无法开机|开不了机|充不进|充电异常|不充电|断连|连不上|无法配对|故障|坏|失灵|单边|单耳/;

/**
 * 售后窗口判定：这段是**规则**不是检索结果，所以用代码算，模型只负责转述。
 *
 * 关键点：7 天无理由与 15 天质量问题换货是两条并行规则，不是「先无理由再质量」。
 * 签收 6 天且是性能故障 → 15 天换货成立，且无理由也成立（只是入耳式拆封不适用）。
 * 早先的实现只返回单一窗口，导致答复官拿不到「质量问题换货可申请」这条，容易答成「只能保修」。
 */
export function computeAfterSaleWindow({ status, signedAt, daysSinceSigned, issue = "", item = "" }) {
  if (!signedAt) {
    if (["待发货", "已发货"].includes(status)) {
      return { window: "未签收", detail: "可申请取消或改地址（履约变更需审批）", eligible: false, entitlements: [] };
    }
    return { window: "未知", detail: "缺少签收时间，无法判定售后窗口", eligible: false, entitlements: [] };
  }
  const days = Number(daysSinceSigned ?? 999);
  if (/进水|进液|摔|摔坏|人为|拆机|私自/.test(issue)) {
    return {
      window: "非保修", detail: `已签收 ${days} 天，但描述属人为损坏，保修不覆盖，可走付费维修`,
      eligible: false, entitlements: ["人为损坏：不在免费保修与换货范围，可付费维修"],
    };
  }

  const entitlements = [];
  const performance = PERFORMANCE_ISSUE.test(String(issue ?? ""));
  const inEar = /耳机|耳塞|入耳/i.test(String(item ?? "")) || /耳机|耳塞/.test(String(issue ?? ""));

  if (days <= 7) {
    entitlements.push(inEar
      ? "无理由退货：在 7 天窗口内，但已拆封的入耳式耳机属卫生类商品，不适用无理由退货"
      : "无理由退货：在 7 天窗口内，商品需保持完好、不影响二次销售");
  }
  if (performance && days <= 15) {
    entitlements.push("质量问题换货：在 15 天窗口内，非人为性能故障可申请换货，需故障视频或检测单，寄回检测 48 小时出结果");
  }
  if (days <= 30) entitlements.push("30 天保价：同款降价可申请差价补偿，每单限一次");

  // window 仍是「最适合一句话概括」的那个，详情页与看板照旧用它；entitlements 给答复官做逐条转述。
  let window = "已超期";
  if (performance && days <= 15) window = days <= 7 ? "7天无理由+15天质量问题" : "15天质量问题";
  else if (days <= 7) window = "7天无理由";
  else if (days <= 30) window = "30天保价";

  const detail = entitlements.length
    ? `已签收 ${days} 天；${entitlements.join("；")}`
    : `已签收 ${days} 天，超出全部售后窗口`;
  return { window, detail, eligible: Boolean(performance && days <= 15) || days <= 7, entitlements, days, performance };
}

export async function runOrderAgent({ question, intent, deps, emit }) {
  const { model, identity, tools, memoryFacts = [], costLedger = null } = deps;
  const started = Date.now();
  let orderId = findOrderId(question) ?? memoryFacts.find((f) => ORDER_RE.test(f))?.match(ORDER_RE)[0] ?? null;
  const domains = intent.domains ?? [];
  const preCalls = [];

  // 用户没报订单号是常态。按「身份 → 本人订单」定位，比反问一句更省一轮对话；
  // 多单时只给候选让用户点，绝不替用户猜（猜错就是查错人的订单）。
  if (!orderId) {
    const list = await safeInvokeTool({
      registry: tools.registry, name: "list_orders", args: {}, agentId: "order", emit, role: identity.role,
    });
    let cand = null;
    try { cand = JSON.parse(list.text); } catch { /* noop */ }
    const mine = cand?.orders ?? [];
    preCalls.push({ name: "list_orders", args: {} });

    if (list.ok && mine.length === 1) {
      orderId = mine[0].orderId;
    } else if (list.ok && mine.length > 1) {
      await emit("orderAgent", "order_ambiguous", "degrade", ["need_clarify"], {
        agent: "order", candidates: mine.length,
      });
      const lines = mine.map((o) => `${o.orderId}（${o.item}，${o.status}）`).join("、");
      return {
        packet: createPacket({
          agentId: "order", role: "订单业务 Agent", stage: "facts",
          claim: `你名下有多笔订单，请确认是哪一笔：${lines}`,
          detail: `按当前身份查到 ${mine.length} 笔订单；确认订单号后可判定售后窗口`,
          confidence: 0.6, latencyMs: Date.now() - started, toolCalls: preCalls,
          meta: { needClarify: true, candidates: mine.map((o) => o.orderId) },
        }),
      };
    } else {
      await emit("orderAgent", "order_id_missing", "degrade", ["need_clarify"], { agent: "order" });
      return {
        packet: createPacket({
          agentId: "order", role: "订单业务 Agent", stage: "facts",
          claim: "需要用户提供订单号（ORD-xxxx）才能查订单或物流",
          detail: "当前身份下未查到历史订单，请让用户提供订单号或下单手机号",
          confidence: 0.4, latencyMs: Date.now() - started, toolCalls: preCalls,
          meta: { needClarify: true },
        }),
      };
    }
  }

  const status = await safeInvokeTool({
    registry: tools.registry, name: "get_order_status", args: { orderId }, agentId: "order", emit, role: identity.role,
  });
  let facts = null;
  try { facts = JSON.parse(status.text); } catch { /* noop */ }

  if (!status.ok || !facts || facts.error) {
    await emit("orderAgent", "order_not_accessible", "deny", ["possible_cross_tenant"], {
      agent: "order", orderId, reason: facts?.error ?? status.auth?.reason,
    });
    return {
      packet: createPacket({
        agentId: "order", role: "订单业务 Agent", stage: "facts",
        claim: "订单不存在或当前身份无权访问", detail: "按安全策略不暴露订单是否存在，转人工核实",
        confidence: 0.2, needsEscalation: true, latencyMs: Date.now() - started,
        riskFlags: ["possible_cross_tenant"], meta: { orderId },
      }),
    };
  }

  const toolCalls = [...preCalls, { name: "get_order_status", args: { orderId } }];
  let shipment = null;
  if (domains.includes("logistics") || facts.status === "运输中") {
    const ship = await safeInvokeTool({
      registry: tools.registry, name: "get_shipment", args: { orderId }, agentId: "order", emit, role: identity.role,
    });
    toolCalls.push({ name: "get_shipment", args: { orderId } });
    try { shipment = JSON.parse(ship.text); } catch { shipment = null; }
  }

  const window = computeAfterSaleWindow({
    status: facts.status, signedAt: facts.signedAt, daysSinceSigned: facts.daysSinceSigned,
    issue: `${facts.issue ?? ""} ${question ?? ""}`, item: facts.item,
  });
  const factText = [
    `订单 ${facts.orderId}｜${facts.item}｜¥${facts.amount}｜状态：${facts.status}`,
    facts.signedAt ? `签收：${String(facts.signedAt).slice(0, 10)}（已 ${facts.daysSinceSigned} 天）` : "尚未签收",
    shipment ? `物流：${shipment.carrier ?? "-"} ${shipment.trackingNo ?? "-"}，${shipment.latest ?? shipment.note ?? ""}` : "",
    `售后窗口：${window.window}（${window.detail}）`,
    window.entitlements?.length ? `规则引擎判定：\n${window.entitlements.map((e) => `- ${e}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");

  let claim = "";
  let tokens = 0;
  if (model) {
    try {
      const r = await callAgentModel({
        model, identity, stage: "order", maxTokens: 900, costLedger, agentId: "order",
        system: `你是订单业务 Agent。只根据给定订单事实写 1-3 句结论，供答复官使用。
不得编造订单号/金额/物流节点；不得承诺退款、改地址已完成；不得写引用编号。`,
        user: `用户问题：${question}\n\n订单事实：\n${factText}`,
      });
      claim = r.text.trim();
      tokens = totalTokens(r.usage);
    } catch (err) {
      await emit("orderAgent", "model_error", "degrade", ["model_error"], { agent: "order", reason: err.message });
    }
  }
  if (!claim) claim = factText.split("\n").slice(0, 3).join("；");

  await emit("orderAgent", "packet_ready", "allow", [], {
    agent: "order", orderId, window: window.window, entitlements: window.entitlements, days: window.days,
    tools: toolCalls.map((t) => t.name), tokens,
  });

  return {
    packet: createPacket({
      agentId: "order", role: "订单业务 Agent", stage: "facts",
      claim, detail: factText, toolCalls, confidence: 0.88,
      costTokens: tokens, latencyMs: Date.now() - started,
      needsEscalation: false, meta: { orderId, window, facts },
    }),
  };
}
