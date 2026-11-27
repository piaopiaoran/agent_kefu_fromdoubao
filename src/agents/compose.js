import { config, SYSTEM_PROMPT, KEFU_PHRASES } from "../config.js";
import { formatPacketForPrompt, mergePackets } from "../handoff/packet.js";
import { callAgentModel, totalTokens } from "./llm.js";

/**
 * 答复官（编排层）
 *
 * 只做三件事：
 *   1) 把各 Agent 的交接包按编号摊开给模型（证据 ID 不折叠）；
 *   2) 统一编号 [证据n]，并保证答复里至少有一个可回溯的引用；
 *   3) 没有证据就不给结论 —— 用固定话术转人工，而不是让模型自由发挥。
 */
export function numberCitations(citations = []) {
  const seen = new Set();
  const out = [];
  for (const c of citations) {
    const key = c.chunkId || `${c.docTitle}:${c.snippet.slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...c, n: out.length + 1 });
  }
  return out;
}

export function citationFooter(citations) {
  if (!citations.length) return "";
  const names = citations.map((c) => `[证据${c.n}]《${c.docTitle}》`).join(" ");
  return `\n\n依据：${names}`;
}

/**

 * @param {object} p
 * @param {string} p.question      用户原话
 * @param {object} p.intent        意图结果
 * @param {Array}  p.packets       各 Agent 的交接包
 * @param {object} p.memories      召回的记忆（facts / episodes）
 * @param {object} p.deps          { model, identity }
 * @param {boolean} p.fastPath     是否走「知识库直出」快路径
 */
export async function composeAnswer({ question, intent, packets, memories = {}, deps, fastPath = false, riskNotes = "" }) {
  const { model, fallbackModel = null, identity, costLedger = null } = deps;
  const started = Date.now();
  const merged = mergePackets(packets);
  const citations = numberCitations(merged.citations);
  const knowledge = packets.find((p) => p.agentId === "knowledge");
  const order = packets.find((p) => p.agentId === "order");
  const noEvidence = Boolean(knowledge?.needsEscalation);

  // 快路径：单一政策问题 + 最高分证据够硬 → 知识库直出，不过模型（TTFT 目标 ≤ 2s 的底气）。
  if (fastPath && knowledge && !order && citations.length && Number(citations[0].score ?? 0) >= 0.8) {
    const body = `根据《${citations[0].docTitle}》：${citations[0].snippet.replace(/\s+/g, " ").slice(0, 220)}[证据1]`;
    return {
      answer: `${body}${citationFooter(citations)}`,
      citations, tokens: 0, fastPath: true, noEvidence: false,
      escalate: Boolean(intent?.escalateRequired), latencyMs: Date.now() - started,
    };
  }

  if (noEvidence && !order) {
    return {
      answer: KEFU_PHRASES.noEvidence,
      citations: [], tokens: 0, fastPath: false, noEvidence: true,
      escalate: true, latencyMs: Date.now() - started,
    };
  }

  const packetBlock = packets.map((p, i) => formatPacketForPrompt(p, i)).join("\n\n");
  const factBlock = (memories.facts ?? []).slice(0, 4)
    .map((f) => `- ${f.text}${f.confidence ? `（置信度 ${Number(f.confidence).toFixed(2)}）` : ""}`).join("\n");
  // 规则引擎结论（售后窗口/资格）由代码算，答复官只能转述，不能推翻：
  // 这是「政策检索交给 RAG、业务判定交给代码」的分界线，也是避免答成「只能保修」的关键。
  const entitlements = (packets ?? []).flatMap((p) => (p.meta?.entitlements ?? []).map((e) => `- ${e}`));
  const ruleBlock = entitlements.length ? `规则引擎判定（必须原样采纳，不得用另一条规则否定）：\n${entitlements.join("\n")}` : "";

  const citeBlock = citations.length
    ? citations.map((c) => `[证据${c.n}]《${c.docTitle}》：${c.snippet.slice(0, 200)}`).join("\n")
    : "（无可用证据）";

  const system = `${SYSTEM_PROMPT}

你拿到的是多个 Agent 的交接包。写作要求：
- 3-5 句中文口语，先给结论再给依据；不用 Markdown、不用列表符号。
- 每条政策结论后紧跟引用编号，例如「7 天内可无理由退货[证据1]」；只能引用下面列出的编号。
- 订单状态只引用订单 Agent 的事实，不得自行加减金额或承诺时效。
- 交接包标记「需要人工接管」时，必须明确说明已转人工，不得假装已办完；没有这个标记时不准自行承诺或声称「已转人工/需人工审核」。
- 引用编号必须与「可引用证据」里真正支持该结论的那一条对应：结论出自哪份材料就引哪条，不要统一引最后一条。
- 「规则引擎判定」是代码算出的业务结论（窗口与资格），与交接包描述冲突时以它为准；只转述与用户当前诉求相关的条目（问换货就讲质量换货/无理由/保修；问降价才提保价），无关的不要凑字数。`;

  const user = [
    `用户问题：${question}`,
    `意图：${(intent?.domains ?? []).join("/")}，优先级 ${intent?.priority}，情绪 ${intent?.sentiment}`,
    factBlock ? `用户历史记忆：\n${factBlock}` : "",
    `交接包：\n${packetBlock}`,
    ruleBlock ? `${ruleBlock}` : "",
    `可引用证据：\n${citeBlock}`,
    riskNotes ? `风控提示：${riskNotes}` : "",
  ].filter(Boolean).join("\n\n");

  let body = "";
  let tokens = 0;
  if (model) {
    try {
      const r = await callAgentModel({
        model, identity, stage: "compose", costLedger, agentId: "compose", system, user,
        maxTokens: Math.min(config.LLM_MAX_TOKENS, 1600),
      });
      body = r.text.trim();
      tokens = totalTokens(r.usage);
    } catch (err) {
      body = "";
    }
    // 降级：thinking 吃满预算 → 关思考再写一次，仍失败才用模板兜底。
    if (!body && fallbackModel) {
      try {
        const r2 = await callAgentModel({
          model: fallbackModel, identity, stage: "compose_fallback", costLedger, agentId: "compose", system, user, maxTokens: 700,
        });
        body = r2.text.trim();
        tokens += totalTokens(r2.usage);
      } catch { /* 保持空，走模板 */ }
    }
  }
  // 模型不可用：模板兜底（把交接包结论拼起来），保证离线档也能讲清链路。
  if (!body) {
    const claims = packets.map((p) => p.claim).filter(Boolean);
    body = claims.slice(0, 3).join("；") || "已收到你的问题，正在核实。";
  }

  // 引用兜底：模型漏写编号时统一在文末补，保证「强制引用」不靠模型自觉。
  if (citations.length && !/\[证据\s*\d+\]/.test(body)) {
    const first = citations[0];
    body = `${body.replace(/[。.]$/, "")}[证据${first.n}]。`;
  }
  const escalate = Boolean(intent?.escalateRequired) || noEvidence;
  if (escalate && !/转人工|人工客服|同事接入|排队/.test(body)) {
    body = `${body.replace(/[。.]$/, "")}。${KEFU_PHRASES.escalate}`;
  }

  return {
    answer: `${body}${citationFooter(citations)}`,
    citations, tokens, fastPath: false, noEvidence, escalate, latencyMs: Date.now() - started,
  };
}
