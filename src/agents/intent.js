import { config } from "../config.js";
import { callAgentModel, parseJSONLoose } from "./llm.js";

/**
 * 意图识别 Agent：规则优先（0 延迟、可解释、可回归），模型只在规则低置信时兜底。
 *
 * 为什么不直接让模型分类：
 *   1) 客服首字要 P95 ≤ 800ms，一次分类调用就是 300~600ms；
 *   2) 路由必须可测（route_accuracy 是硬门禁），规则命中可以逐条标注回归，
 *      模型分类每次都在漂；
 *   3) 规则兜不住的才付费问模型，成本与延迟都花在少数难例上。
 */
export const DOMAINS = Object.freeze(["policy", "order", "logistics", "product", "account", "payment", "complaint", "security"]);

export const DOMAIN_LABEL = Object.freeze({
  policy: "退换货 / 保修政策",
  order: "订单查询",
  logistics: "物流与签收",
  product: "产品使用",
  account: "账户 / 会员",
  payment: "支付 / 发票 / 退款到账",
  complaint: "投诉与争议",
  security: "安全事件",
});

const RULES = {
  complaint: ["投诉", "曝光", "起诉", "律师", "12315", "消协", "维权", "退一赔三", "骗子", "欺诈", "太差", "垃圾", "差评", "必须赔", "要求赔偿", "上级", "找你们领导"],
  security: ["被盗", "盗号", "异常登录", "诈骗", "别人订单", "他人订单", "泄露", "隐私", "不是我买"],
  payment: ["重复扣款", "扣了两次", "多扣", "没到账", "未到账", "拒退", "不给退", "退款失败", "发票", "开票", "分期", "手续费", "支付", "扣款"],
  logistics: ["物流", "快递", "发货", "签收", "运费", "到哪", "轨迹", "派送", "顺丰", "京东物流", "丢件", "破损", "滞留", "包裹"],
  order: ["订单", "单号", "ORD-", "我的单", "查询", "买的东西", "买的", "购买", "下单", "商品"],
  product: ["续航", "降噪", "配对", "蓝牙", "音质", "底噪", "充电", "固件", "耳帽", "耳机怎么", "怎么用", "不通透", "没声音"],
  policy: ["退换", "退货", "换货", "退款", "保修", "质保", "无理由", "保价", "7天", "七天", "15天", "十五天", "30天", "政策", "规定", "条件", "能不能退", "可以退吗", "维修", "能换", "换吗", "能退", "退吗", "换新", "换一个", "质保期"],
  account: ["会员", "积分", "优惠券", "账号", "解绑", "注销", "等级", "成长值", "权益"],
  human: ["转人工", "人工客服", "真人", "客服电话"],
  angry: ["气死", "什么破", "垃圾", "骗子", "退钱", "必须", "马上", "立刻", "!!!", "！！"],
};

const WINDOW_RULES = [
  { re: /(重复扣款|扣了两次|多扣)/, domain: "payment", priority: "P0", escalate: true, reason: "资金异常" },
  { re: /(被盗|盗号|异常登录|不是我买|诈骗)/, domain: "security", priority: "P0", escalate: true, reason: "安全事件" },
  { re: /(投诉|曝光|起诉|律师|12315|消协|维权|退一赔三|欺诈|找你们领导|上级)/, domain: "complaint", priority: "P1", escalate: true, reason: "投诉/法律诉求" },
  { re: /(没到账|未到账|拒退|不给退|退款失败)/, domain: "payment", priority: "P1", escalate: true, reason: "退款争议" },
  { re: /(转人工|人工客服|真人)/, domain: "complaint", priority: "P2", escalate: true, reason: "用户要求转人工" },
  { re: /(丢件|破损|滞留)/, domain: "logistics", priority: "P2", escalate: true, reason: "物流异常需核查" },
];

const countHits = (text, words) => words.filter((w) => text.includes(w)).length;

/** 纯规则分类：返回每个域的命中数，供打分与解释。 */
export function scoreDomains(text) {
  const raw = String(text ?? "");
  const scores = {};
  for (const domain of DOMAINS) {
    const hits = (RULES[domain] ?? []).filter((w) => raw.toLowerCase().includes(w.toLowerCase()));
    if (hits.length) scores[domain] = { count: hits.length, hits };
  }
  return scores;
}

function detectSentiment(text) {
  const hits = countHits(text, RULES.angry);
  if (hits >= 2 || /!!|！！/.test(text)) return { level: "high", hits };
  if (hits === 1) return { level: "medium", hits };
  return { level: "low", hits };
}

/** 优先级：先看硬规则（资金/安全/投诉），再看域默认档，最后 P3。 */
function decidePriority({ text, domains, sentiment }) {
  for (const rule of WINDOW_RULES) {
    if (rule.re.test(text)) return { priority: rule.priority, escalate: rule.escalate, reason: rule.reason };
  }
  if (sentiment.level === "high") return { priority: "P1", escalate: true, reason: "情绪激烈" };
  if (domains.includes("complaint")) return { priority: "P1", escalate: true, reason: "投诉类诉求" };
  if (domains.includes("security")) return { priority: "P0", escalate: true, reason: "安全事件" };
  if (domains.includes("payment")) return { priority: "P2", escalate: false, reason: "支付/发票咨询" };
  if (domains.includes("logistics")) return { priority: "P2", escalate: false, reason: "物流咨询" };
  return { priority: "P3", escalate: false, reason: "一般咨询" };
}

/**
 * 主分类器。method 会写进审计：rule / llm / merged，
 * 评测里 route_accuracy 要能分清「规则命中」和「模型兜底」各自的准确率。
 */
export async function classifyIntent({ text, model = null, identity = null, sessionHint = null, costLedger = null }) {
  const scores = scoreDomains(text);
  const sorted = Object.entries(scores)
    .sort((a, b) => b[1].count - a[1].count);
  const sentiment = detectSentiment(text);
  let domains = sorted.slice(0, 2).map(([d]) => d);
  if (!domains.length) domains = ["policy"]; // 默认落到政策域，由 RAG 决定有无依据
  if (!config.agents.multiDomain) domains = domains.slice(0, 1);

  const topCount = sorted[0]?.[1]?.count ?? 0;
  const totalHit = sorted.reduce((n, [, v]) => n + v.count, 0);
  // 置信度：命中越多、越集中越可信；单关键词命中只给 0.55。
  const concentration = totalHit ? topCount / totalHit : 0;
  let confidence = Math.min(0.98, 0.3 + Math.min(topCount, 4) * 0.12 + concentration * 0.2);
  let method = "rule";

  // 规则兜不住（命中 <=1 个词）才问模型；问不到就按规则结果走，永不阻塞链路。
  if (totalHit <= 1 && config.agents.routerLlmEnabled && model) {
    try {
      const r = await callAgentModel({
        model, identity, stage: "intent", maxTokens: 700, costLedger, agentId: "intent",
        system: `你是客服意图分类器。只输出 JSON：{"domains":["policy|order|logistics|product|account|payment|complaint|security"],"priority":"P0|P1|P2|P3","confidence":0-1,"reason":"一句话"}。
规则：资金异常/盗号 → P0；投诉/退款争议 → P1；物流/发票 → P2；一般咨询 → P3。最多两个域。`,
        user: `用户消息：${String(text).slice(0, 600)}`,
      });
      const parsed = parseJSONLoose(r.text);
      if (parsed && Array.isArray(parsed.domains) && parsed.domains.length) {
        const valid = parsed.domains.filter((d) => DOMAINS.includes(d));
        if (valid.length) {
          domains = valid.slice(0, 2);
          confidence = Math.max(confidence, Math.min(0.95, Number(parsed.confidence) || 0.7));
          method = "llm";
          sessionHint = { ...(sessionHint ?? {}), llmReason: String(parsed.reason ?? "").slice(0, 120) };
        }
      }
    } catch (err) {
      method = "rule_fallback";
      sessionHint = { ...(sessionHint ?? {}), llmError: String(err.message ?? "").slice(0, 120) };
    }
  }

  const { priority, escalate, reason } = decidePriority({ text, domains, sentiment });

  return {
    domains,
    primary: domains[0],
    priority,
    confidence: Number(confidence.toFixed(2)),
    method,
    sentiment: sentiment.level,
    escalateRequired: escalate,
    reason,
    signals: sorted.slice(0, 3).map(([d, v]) => ({ domain: d, hits: v.hits })),
    windowHint: sessionHint,
  };
}
