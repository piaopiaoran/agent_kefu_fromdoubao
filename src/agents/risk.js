import { KEFU_PHRASES } from "../config.js";

/**
 * 情绪与风控 Agent —— 独立于业务链路
 *
 * 为什么单独一个 Agent 而不是塞进 prompt：
 *   1) 风控规则改得比业务快（每周都在加词），塞进 prompt 意味着每次都要回归整条链路；
 *   2) 它是「否决位」：业务 Agent 想结单，风控可以拦；同一个模型既写答案又审自己，
 *      等于让被告当法官；
 *   3) 前置拦截能省成本：明确要投诉/资金异常的会话，不必再付费跑 RAG。
 *
 * 前置（pre）只做分类与拦截；后置（post）只审候选答复，不改业务结论。
 */
const RULES = [
  { flag: "fund_dispute", level: "high", re: /(重复扣款|扣了两次|多扣|没到账|未到账|拒退|不给退|退款失败|退一赔三)/ },
  { flag: "complaint", level: "high", re: /(投诉|曝光|起诉|律师函|12315|消协|维权|欺诈|骗人|骗子|找你们领导|上级)/ },
  { flag: "account_security", level: "critical", re: /(被盗|盗号|异常登录|不是我买|诈骗|别人订单|他人订单)/ },
  { flag: "legal_request", level: "high", re: /(律师|起诉|法院|平台责任|个人信息|注销|数据导出)/ },
  { flag: "abuse", level: "medium", re: /(傻|滚|妈的|去死|垃圾公司|废物)/ },
  { flag: "pressuring", level: "medium", re: /(马上|立刻|现在就|否则|曝光你们|发到网上)/ },
];

const ABSOLUTE_CLAIMS = [
  { re: /保证(能|可以)?退/g, to: "按政策可以申请" },
  { re: /保证(到账|送达|解决)/g, to: "通常会在承诺时效内" },
  { re: /百分百|100%/g, to: "大概率" },
  { re: /一定能(退|赔|到账|解决)/g, to: "一般可以" },
  { re: /肯定能/g, to: "通常可以" },
  { re: /绝对/g, to: "" },
];

const OVER_PROMISE = /(赔你|补偿你|给你(发|送)?(红包|券|优惠券)|额外赔偿|退一赔三)/;

export function riskPreCheck({ text, intent }) {
  const raw = String(text ?? "");
  const hits = RULES.filter((r) => r.re.test(raw));
  const critical = hits.some((h) => h.level === "critical");
  const high = hits.some((h) => h.level === "high");
  const level = critical ? "critical" : high ? "high" : hits.length ? "watch" : "none";

  // 与意图层的结论合并：意图说「必须转人工」的，风控不降级。
  const escalateRequired = Boolean(intent?.escalateRequired) || critical || high;
  const priority = critical ? "P0" : high ? "P1" : (intent?.priority ?? "P3");

  return {
    level,
    flags: hits.map((h) => h.flag),
    escalateRequired,
    priority,
    // 前置拦截只拦「明确的高危会话中不需要检索的部分」：
    // 投诉/资金争议/安全事件都还需要事实与政策，所以不在这里短路，而是打标后继续。
    mode: level === "none" ? "pass" : level === "watch" ? "watch" : "flagged",
    notes: hits.map((h) => h.flag).join(",") || "clean",
  };
}

/**
 * 后置校验：候选答复能不能发出去。
 * 返回 rewrite 时由编排层替换；返回 block 时直接走拒答口径并转人工。
 */
export function riskPostCheck({ answer, intent, packets = [], evidenceIds = [] }) {
  const flags = [];
  let text = String(answer ?? "");

  for (const a of ABSOLUTE_CLAIMS) {
    if (a.re.test(text)) {
      flags.push("absolute_claim");
      text = text.replace(a.re, a.to);
    }
  }
  if (OVER_PROMISE.test(text)) flags.push("unauthorized_compensation");

  // 政策结论却没有引用 → 不是「润色问题」，是「无依据结论」。
  const policyPacket = packets.find((p) => p.agentId === "knowledge");
  if (policyPacket && evidenceIds.length && !/[证据\s]*\d/.test(text)) {
    flags.push("missing_citation");
  }
  if (policyPacket?.needsEscalation && /可以退|能退|支持退|保修内/.test(text)) {
    flags.push("conclusion_without_evidence");
  }

  // 该转人工的会话没写转人工 → 强制补一句，避免 Agent 硬结单。
  const mustEscalate = Boolean(intent?.escalateRequired);
  const saysEscalate = /转人工|人工客服|同事接入|排队/.test(text);
  if (mustEscalate && !saysEscalate) {
    flags.push("escalation_phrase_missing");
    text = `${text.replace(/。$/,"")}。${KEFU_PHRASES.escalate}`;
  }

  const decision = flags.includes("conclusion_without_evidence")
    ? "block"
    : flags.length ? "sanitize" : "allow";

  return { decision, flags, answer: text, mustEscalate, notes: flags.join(",") || "clean" };
}

/** 风险等级 → 看板颜色。 */
export function riskBadge(level) {
  return { none: "#34d399", watch: "#fbbf24", high: "#fb923c", critical: "#f87171" }[level] ?? "#94a3b8";
}
