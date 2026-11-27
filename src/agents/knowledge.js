import { createPacket } from "../handoff/packet.js";
import { callAgentModel, totalTokens } from "./llm.js";
import { safeInvokeTool } from "./toolCall.js";

/**
 * 知识库问答 Agent
 *
 * 职责边界（写进 prompt 也写进代码）：
 *   - 只做「政策/FAQ 检索 + 证据整理」，不查订单、不做资金结论；
 *   - 检索不到就明确「无依据」，把决定权交给编排层（转人工 / 追问），
 *     绝不自己编一条政策来把话说圆。
 */
const DOMAIN_HINTS = Object.freeze({
  policy: "退换货 保修 政策", product: "产品 故障 售后", order: "售后 政策",
  logistics: "物流 签收 丢件", payment: "退款 到账 发票", account: "会员 优惠券", complaint: "投诉 升级",
});

export async function runKnowledgeAgent({ question, intent, deps, emit }) {
  const { model, embedder, identity, tools, costLedger = null } = deps;
  const started = Date.now();
  // 查询扩展：用户口语（「右耳没声音」）与政策文书写法（「性能故障」）差得远，
  // 只靠原始问句召回会命中产品 FAQ，漏掉退换货条款。领域提示词是召回侧的确定性增强。
  // 售后类问题统一补「退换货/保修/售后/政策」这一组书面语；
  // 纯产品使用问题（配对/续航）才补产品词，避免把政策条款的排名挤下去。
  const domains = intent.domains ?? [];
  const afterSale = domains.some((d) => ["policy", "order", "logistics", "payment", "complaint"].includes(d));
  const hints = afterSale
    ? "退换货 保修 售后 政策"
    : [...new Set(domains.map((d) => DOMAIN_HINTS[d]).filter(Boolean))].join(" ");
  const query = hints ? `${question} ${hints}` : question;

  const res = await safeInvokeTool({
    registry: tools.registry, name: "search_knowledge", args: { query }, agentId: "knowledge", emit,
    role: identity.role,
  });

  let parsed = null;
  try { parsed = JSON.parse(res.text); } catch { /* 工具输出不是 JSON 时按失败处理 */ }

  const evidence = (parsed?.evidence ?? []).filter((e) => e.chunkId);
  if (!res.ok || !evidence.length) {
    await emit("knowledgeAgent", "rag_no_evidence", "deny", ["no_evidence"], {
      agent: "knowledge", refused: parsed?.refused ?? false,
    });
    return {
      packet: createPacket({
        agentId: "knowledge", role: "知识库问答 Agent", stage: "recall",
        claim: "未检索到可引用的政策依据", detail: "知识库无命中或低于阈值，不建议给出政策结论",
        confidence: 0.15, needsEscalation: true, latencyMs: Date.now() - started,
        evidenceIds: [], citations: [], riskFlags: ["no_evidence"],
      }),
      trace: parsed?.stages ?? [],
    };
  }

  const citations = evidence.map((e) => ({
    chunkId: e.chunkId, docTitle: e.docTitle, snippet: e.snippet, score: e.score,
  }));
  const evidenceIds = citations.map((c) => c.chunkId).filter(Boolean);

  const evidenceBlock = evidence
    .map((e, i) => `[材料${i + 1}]《${e.docTitle}》\n${e.snippet}`)
    .join("\n\n");
  const system = `你是企业客服知识库 Agent。只依据给定材料写 2-4 句结论，供上游答复官使用。
规则：
1) 直接给结论，不写思考过程、不写引用编号（上游统一编号）、不编造材料里没有的时效/金额。
2) 先判断「15 天质量问题换货」：签收 15 日内出现非人为性能故障（单边无声、无法开机、充电异常、蓝牙无法配对）即可申请换货，需故障视频或检测单。符合就把「可以申请换货」写在第一句，再说无理由退货的限制。
3) 「7 天无理由退货」和「15 天质量问题换货」是两条独立规则，不能用前者的条件（商品完好）去否定后者的适用。
4) 材料覆盖到的就直接下结论；只有材料确实没写到的细节才说「材料未明确」，不要把已有条款说成「依据不足」。
5) 出现「已失效/旧版」材料时不得引用。`;
  const user = `用户问题：${question}\n\n可用材料：\n${evidenceBlock}`;

  let claim = "";
  let tokens = 0;
  if (model) {
    try {
      const r = await callAgentModel({ model, system, user, identity, stage: "knowledge", maxTokens: 900, costLedger, agentId: "knowledge" });
      claim = r.text.trim();
      tokens = totalTokens(r.usage);
    } catch (err) {
      await emit("knowledgeAgent", "model_error", "degrade", ["model_error"], { agent: "knowledge", reason: err.message });
    }
  }
  // 模型失败/离线：抽取式兜底，保证链路永远能给出「有依据的一句话」。
  if (!claim) {
    // 抽取式兜底：去掉 Markdown 记号，只留一句可读条款，避免把标题层级原样丢给用户。
    const clean = evidence[0].snippet.replace(/[#*>`]/g, "").replace(/\s+/g, " ").trim().slice(0, 140);
    claim = `《${evidence[0].docTitle}》：${clean}`;
  }

  const flags = [];
  if (parsed?.versionFiltered?.length) flags.push("expired_policy_filtered");

  await emit("knowledgeAgent", "packet_ready", "allow", flags, {
    agent: "knowledge", evidence: evidence.length, tokens, citations: citations.map((c) => c.chunkId),
  });

  return {
    packet: createPacket({
      agentId: "knowledge", role: "知识库问答 Agent", stage: "recall",
      claim, detail: `命中 ${evidence.length} 条证据，最高分 ${Number(evidence[0].score ?? 0).toFixed(3)}`,
      evidenceIds, citations, confidence: Math.min(0.95, 0.45 + evidence.length * 0.1),
      costTokens: tokens, latencyMs: Date.now() - started, riskFlags: flags,
      meta: { stages: parsed?.stages ?? [], degradations: parsed?.degradations ?? [] },
    }),
    trace: parsed?.stages ?? [],
  };
}
