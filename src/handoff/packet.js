/**
 * 结构化交接包（Handoff Packet）
 *
 * 多 Agent 里最容易出的事故不是「答错」，而是「证据在交接路上被摘要吃掉」：
 * 上游 Agent 写了 8 条材料，编排层一句「已检索到相关政策」转发给下游，
 * 下游再引用时 citation 已经无法回溯到 chunk —— L7 强制引用直接断链。
 *
 * 所以交接包把 evidenceIds 定义为**不可折叠字段**：
 *   - 任何摘要 / 压缩路径都不得丢掉它；
 *   - 每次交接做一次完整性硬断言（assertPacketIntegrity），失败即 fail-close。
 */
export const PACKET_VERSION = 1;

/** 不可折叠字段白名单：写进这里的东西禁止被 summary 逻辑覆盖。 */
export const NON_COLLAPSIBLE_FIELDS = Object.freeze(["evidenceIds", "citations", "agentId", "stage"]);

export function createPacket({
  agentId,
  role,
  claim = "",
  detail = "",
  evidenceIds = [],
  citations = [],
  toolCalls = [],
  confidence = 0.5,
  costTokens = 0,
  latencyMs = 0,
  stage = "",
  needsEscalation = false,
  riskFlags = [],
  meta = {},
}) {
  const ids = [...new Set((evidenceIds ?? []).map(String).filter(Boolean))];
  return {
    v: PACKET_VERSION,
    id: `${agentId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
    agentId,
    role,
    claim: String(claim ?? "").slice(0, 2000),
    detail: String(detail ?? "").slice(0, 2000),
    evidenceIds: ids,
    citations: (citations ?? []).map((c) => ({
      chunkId: String(c.chunkId ?? c.id ?? ""),
      docTitle: String(c.docTitle ?? c.title ?? ""),
      snippet: String(c.snippet ?? c.content ?? "").slice(0, 300),
      score: Number(c.score ?? 0),
    })),
    toolCalls: toolCalls ?? [],
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0)),
    costTokens: Math.max(0, Number(costTokens) || 0),
    latencyMs: Math.max(0, Number(latencyMs) || 0),
    stage,
    needsEscalation: Boolean(needsEscalation),
    riskFlags: [...(riskFlags ?? [])],
    meta,
    at: new Date().toISOString(),
  };
}

/**
 * 完整性断言：在「分支 Agent → 交接」与「交接 → 答复官」两处都要跑。
 * 返回 {ok, errors}；调用方决定是降级（补 ID）还是 fail-close（拒绝出结论）。
 */
export function assertPacketIntegrity(packet) {
  const errors = [];
  if (!packet || typeof packet !== "object") return { ok: false, errors: ["packet_not_object"] };
  if (packet.v !== PACKET_VERSION) errors.push("version_mismatch");
  if (!packet.agentId) errors.push("agent_id_missing");
  if (!Array.isArray(packet.evidenceIds)) errors.push("evidence_ids_not_array");
  if (!Array.isArray(packet.citations)) errors.push("citations_not_array");

  // citation 必须能回溯到 evidenceIds：断了就不是「引用」，只是「提到了」。
  for (const c of packet.citations ?? []) {
    if (c.chunkId && !packet.evidenceIds.includes(c.chunkId)) {
      errors.push(`citation_not_in_evidence_ids:${c.chunkId}`);
    }
  }
  if (packet.claim.length > 2000) errors.push("claim_too_long");
  return { ok: errors.length === 0, errors };
}

/**
 * 交接保真率（handoff_fidelity）：交接前后 evidenceIds 集合一致。
 * 评测里这条是 100% 硬门槛，不允许「大致相同」。
 */
export function handoffFidelity(before = [], after = []) {
  const a = new Set(before);
  const b = new Set(after);
  const missing = [...a].filter((id) => !b.has(id));
  const extra = [...b].filter((id) => !a.has(id));
  return { fidelity: missing.length === 0 && extra.length === 0, missing, extra };
}

/** 给模型看的交接包摘要：保留 ID，不折叠证据。 */
export function formatPacketForPrompt(packet, index = 0) {
  const lines = [
    `[交接包 ${index + 1}] 来自 ${packet.agentId}（${packet.role}），置信度 ${(packet.confidence * 100).toFixed(0)}%`,
    `结论：${packet.claim || "（无）"}`,
  ];
  if (packet.detail) lines.push(`细节：${packet.detail}`);
  if (packet.evidenceIds.length) lines.push(`证据编号：${packet.evidenceIds.join(", ")}`);
  if (packet.citations.length) {
    for (const c of packet.citations) {
      lines.push(`  - [证据?] ${c.docTitle}：${c.snippet.replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  if (packet.toolCalls.length) lines.push(`工具：${packet.toolCalls.map((t) => t.name).join(", ")}`);
  if (packet.needsEscalation) lines.push("标记：需要人工接管");
  return lines.join("\n");
}

/** 汇总多个交接包：只做「去重 + 排序」，绝不改写 claim 与 evidenceIds。 */
export function mergePackets(packets = []) {
  const seen = new Set();
  const citations = [];
  const evidenceIds = [];
  for (const p of packets) {
    for (const id of p.evidenceIds ?? []) {
      if (!seen.has(id)) {
        seen.add(id);
        evidenceIds.push(id);
      }
    }
    citations.push(...(p.citations ?? []));
  }
  return {
    evidenceIds,
    citations: citations.filter((c) => !c.chunkId || seen.has(c.chunkId)),
    needsEscalation: packets.some((p) => p.needsEscalation),
    riskFlags: [...new Set(packets.flatMap((p) => p.riskFlags ?? []))],
    costTokens: packets.reduce((n, p) => n + (p.costTokens ?? 0), 0),
  };
}
