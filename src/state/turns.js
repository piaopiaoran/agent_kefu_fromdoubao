import { HumanMessage } from "@langchain/core/messages";
import { recordTurn as recordWorkingTurn } from "../memory/working.js";
import { insertTurn, listTurns } from "../db/kefu.js";

/**
 * 人工坐席发言：不走意图/风控链路（人已经做过判断），但要进工作记忆与单轮记录，
 * 否则复盘 Agent 看到的是半截会话，FCR 也算不准。
 */
export async function humanTurn({ identity, text }) {
  const turns = await listTurns(identity.sessionId, 50);
  const turnNo = (turns[turns.length - 1]?.turn_no ?? 0) + 1;
  await recordWorkingTurn({
    traceId: identity.traceId, threadId: identity.sessionId,
    tenantId: identity.tenantId, userId: identity.userId, role: "seat",
    messages: [new HumanMessage(String(text ?? ""))],
    finalAnswer: String(text ?? ""), toolCalls: [],
  });
  await insertTurn({
    sessionId: identity.sessionId, traceId: identity.traceId, tenantId: identity.tenantId, userId: identity.userId,
    turnNo, userText: "（坐席发言）", answer: String(text ?? ""), domains: [], agents: ["human"],
    path: "human_takeover", turnState: "SENT", ttftMs: 0, latencyMs: 0, tokens: 0, costUsd: 0,
    citations: [], escalated: false,
  });
  return { ok: true, turnNo };
}
