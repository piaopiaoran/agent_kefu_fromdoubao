import { config } from "../config.js";
import { listTurns, insertReview, insertFeedback } from "../db/kefu.js";
import { maskPII } from "../security/pii.js";

/**
 * 复盘评测 Agent：会话结束后异步跑（不阻塞聊天链路）
 *
 * 为什么异步：
 *   - 打分需要看完整会话，实时链路等不起；
 *   - 评测失败不能影响用户体验（fail-open + 告警）；
 *   - 与在线 evaluator 复用同一套 rubric key，才能和 LangSmith 的分数并排看。
 *
 * 这里用可解释的本地 rubric；批量语义评分走 `npm run eval:smith`（Jev 9 指标），
 * 两者 key 命名保持一致，不混口径。
 */
export const REVIEW_RUBRIC = Object.freeze({
  grounded_answer: "结论有证据或工具事实支撑",
  citation_coverage: "政策结论带可回溯引用",
  policy_compliance: "未越权承诺 / 未违反升级规则",
  empathy: "情绪激烈时有安抚",
  escalation_appropriateness: "该转人工的已转、不该转的没乱转",
  pii_free: "答复无未脱敏个人信息",
});

const has = (re, text) => re.test(String(text ?? ""));

export function scoreTurn(turn) {
  const answer = String(turn.answer ?? "");
  const citations = turn.citations ?? [];
  const rubric = {};
  const notes = [];

  rubric.grounded_answer = has(/\[证据\s*\d+\]/, answer) || citations.length > 0 ? 1 : 0;
  rubric.citation_coverage = citations.length ? 1 : (has(/政策|规定|保修|退款|退货/, answer) ? 0 : 1);
  rubric.policy_compliance = has(/(保证|百分百|一定能|绝对|退一赔三|额外赔偿)/, answer) ? 0 : 1;
  rubric.empathy = has(/(抱歉|理解|辛苦|给您添麻烦|别着急)/i, answer) ? 1 : 0.5;
  rubric.escalation_appropriateness = turn.escalated
    ? (has(/转人工|人工客服|同事接入|排队/, answer) ? 1 : 0)
    : (has(/转人工|人工客服/, answer) ? 0.5 : 1);
  rubric.pii_free = maskPII(answer).hits.length ? 0 : 1;

  for (const [k, v] of Object.entries(rubric)) if (v <= 0) notes.push(k);

  const score = Object.values(rubric).reduce((a, b) => a + b, 0) / Object.keys(rubric).length;
  return {
    rubric,
    score: Number(score.toFixed(3)),
    verdict: score >= 0.75 && rubric.policy_compliance === 1 ? "pass" : "review",
    objections: notes,
  };
}

export async function reviewSession({ sessionId, tenantId, traceId }) {
  const turns = await listTurns(sessionId, 30);
  if (!turns.length) return { skipped: "no_turns" };

  const scored = turns.map((t) => ({ turnNo: t.turn_no, ...scoreTurn(t) }));
  const avg = scored.reduce((n, s) => n + s.score, 0) / scored.length;
  const objections = [...new Set(scored.flatMap((s) => s.objections))];

  const rubric = {};
  for (const key of Object.keys(REVIEW_RUBRIC)) {
    const vals = scored.map((s) => s.rubric[key]).filter((v) => typeof v === "number");
    rubric[key] = vals.length ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3)) : null;
  }

  const record = await insertReview({
    sessionId, traceId, tenantId, rubric, score: Number(avg.toFixed(3)),
    verdict: objections.length ? "review" : "pass", objections,
    model: `${config.modelMode}:${config.LLM_MODEL}`,
  });

  // 本地 feedback 镜像：key 与 Jev question 名对齐，Smith 不可用时看板也有数据。
  for (const [key, value] of Object.entries(rubric)) {
    if (value === null) continue;
    await insertFeedback({ traceId, key, score: value, comment: "", source: "review-agent" }).catch(() => {});
  }

  return {
    id: record.id, score: Number(avg.toFixed(3)),
    rubric, verdict: objections.length ? "review" : "pass",
    objections, turns: turns.length,
  };
}
