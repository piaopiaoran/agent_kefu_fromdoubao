import { Annotation, MessagesAnnotation } from "@langchain/langgraph";

const last = (initial) =>
  Annotation({ reducer: (prev, next) => (next === undefined ? prev : next), default: () => initial });

/** 并行分支写同一个数组必须用 reducer，不能用「后写覆盖」——否则先返回的交接包会被丢掉。 */
const appendArray = (initial = []) =>
  Annotation({ reducer: (prev, next) => [...(prev ?? []), ...(next ?? [])], default: () => initial });

/**
 * State 全部可 JSON 序列化（要落 Postgres checkpoint）。
 * 身份来自可信会话，不来自模型输出；checkpoint 里不存凭据与未脱敏 PII。
 *
 * 三类状态刻意分开：
 *   - session  第一层（业务生命周期快照，只读副本）
 *   - intent/risk/compose  第二层（单轮执行态）
 *   - messages/checkpoint  第三层（图执行态，由 PostgresSaver 负责）
 */
export const KefuState = Annotation.Root({
  ...MessagesAnnotation.spec,

  identity: last({ traceId: "", sessionId: "", tenantId: "", userId: "", role: "user", channel: "web" }),
  input: last({ raw: "", text: "", decision: "allow", reason: "", flags: [], injection: [], piiHits: [], truncated: false }),
  session: last({ id: "", lifecycle: "ACTIVE", turnCount: 0, priority: "P3", history: [] }),
  memories: last({ episodes: [], facts: [], trace: [] }),

  intent: last(null),
  risk: last({ pre: null, post: null }),
  dispatch: last({ agents: [], mode: "parallel", sends: null }),
  packets: appendArray([]),
  agentRuns: appendArray([]),
  handoff: last({ evidenceIds: [], fidelity: true, merges: [], missing: [] }),
  compose: last(null),

  toolPlan: last([]),
  toolResults: appendArray([]),
  approval: last(null),
  escalate: last({ required: false, reason: "", escalationId: null }),

  cost: last({ tokens: 0, usd: 0, byAgent: {} }),
  timings: last({ startedAt: 0, guards: [] }),
  steps: last(0),
  verdict: last(""),
  refusalReason: last(""),
  finalAnswer: last(""),
  distillQueued: last(false),
});
