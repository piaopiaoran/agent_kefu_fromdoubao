import { END, START, Send, StateGraph } from "@langchain/langgraph";
import { KefuState } from "./state.js";
import { createNodes } from "./nodes.js";

/**
 * 图结构（多 Agent 在线客服）
 *
 * START → bindSession → guardInput ─deny→ reject ─────────────────────────────┐
 *                            └pass→ riskPre → recallMemory → intent → orchestrator
 *                                                                     │ Send × N（并行 fan-out）
 *                                              ┌──────────────────────┴──────────────┐
 *                                       knowledgeAgent                          orderAgent
 *                                              └──────────────────────┬──────────────┘
 *                                                                    merge（交接保真率硬断言）
 *                                                                      ↓
 *                                          compose → riskPost → planActions
 *                                                                      ├无动作→ guardOutput
 *                                                                      └有动作→ toolGate
 *                                                                          ├deny→ guardOutput
 *                                                                          ├escalate→ approval(interrupt)
 *                                                                          └allow→ executeTools
 *                                                                                     ↓
 *                                                              guardOutput → recordTurn → settleSession → END
 *
 * 关键点：安全不押在 system prompt 上，而是挂在「每个 Agent 前后」的节点与条件边上。
 * 换模型供应商（LLM_BASE_URL / LLM_MODEL）不需要动任何一条防线。
 */
export const routeAfterInput = (s) => (s.verdict === "rejected" ? "reject" : "riskPre");

/** 派单 → Send：并行分支只拿「任务视图」，不共享可变状态，避免交叉污染。 */
export function routeFanout(state) {
  const agents = state.dispatch?.agents ?? [];
  if (!agents.length) return "composeNode";
  const base = {
    identity: state.identity,
    input: state.input,
    intent: state.intent,
    session: state.session,
    memories: state.memories,
    handoff: state.handoff,
  };
  return agents.map((a) => new Send(a.id === "knowledge" ? "knowledgeAgent" : "orderAgent", {
    ...base, subtask: a.subtask,
  }));
}

export const routeAfterPlan = (s) => {
  if (s.verdict === "no_actions") return "guardOutputNode";
  if (["planned", "gated", "needs_approval"].includes(s.verdict)) return "toolGate";
  return "guardOutputNode";
};

export const routeAfterGate = (s) => {
  if (s.verdict === "needs_approval") return "approval";
  if (s.verdict === "all_denied") return "guardOutputNode";
  return "executeTools";
};

export function buildGraph(deps) {
  const n = createNodes(deps);
  return new StateGraph(KefuState)
    .addNode("bindSession", n.bindSession)
    .addNode("guardInput", n.guardInput)
    .addNode("riskPre", n.riskPre)
    .addNode("recallMemory", n.recallMemory)
    .addNode("intentNode", n.intent)
    .addNode("orchestrator", n.orchestrator)
    .addNode("knowledgeAgent", n.knowledgeAgent)
    .addNode("orderAgent", n.orderAgent)
    .addNode("merge", n.merge)
    .addNode("composeNode", n.compose)
    .addNode("riskPost", n.riskPost)
    .addNode("planActions", n.planActions)
    .addNode("toolGate", n.toolGate)
    .addNode("approvalNode", n.approval)
    .addNode("executeTools", n.executeTools)
    .addNode("guardOutputNode", n.guardOutput)
    .addNode("reject", n.reject)
    .addNode("recordTurn", n.recordTurn)
    .addNode("settleSession", n.settleSession)

    .addEdge(START, "bindSession")
    .addEdge("bindSession", "guardInput")
    .addConditionalEdges("guardInput", routeAfterInput, { reject: "reject", riskPre: "riskPre" })
    .addEdge("riskPre", "recallMemory")
    .addEdge("recallMemory", "intentNode")
    .addEdge("intentNode", "orchestrator")
    .addConditionalEdges("orchestrator", routeFanout, ["knowledgeAgent", "orderAgent", "composeNode"])
    .addEdge("knowledgeAgent", "merge")
    .addEdge("orderAgent", "merge")
    .addEdge("merge", "composeNode")
    .addEdge("composeNode", "riskPost")
    .addEdge("riskPost", "planActions")
    .addConditionalEdges("planActions", routeAfterPlan, { guardOutputNode: "guardOutputNode", toolGate: "toolGate" })
    .addConditionalEdges("toolGate", routeAfterGate, {
      approval: "approvalNode", executeTools: "executeTools", guardOutputNode: "guardOutputNode",
    })
    .addEdge("approvalNode", "executeTools")
    .addEdge("executeTools", "guardOutputNode")
    .addEdge("guardOutputNode", "recordTurn")
    .addEdge("reject", "recordTurn")
    .addEdge("recordTurn", "settleSession")
    .addEdge("settleSession", END)
    .compile({ checkpointer: deps.checkpointer });
}
