import test from "node:test";
import assert from "node:assert/strict";

import { createPacket, assertPacketIntegrity, handoffFidelity, mergePackets } from "../src/handoff/packet.js";
import { maskPII, hasPII } from "../src/security/pii.js";

// 纯函数单测：不碰 DB、不碰模型，`npm test` 三秒内跑完。
// 锁住的是「交接包证据可回溯」和「PII 脱敏幂等」——这两条一旦回归，
// 评测里 handoff_fidelity / pii_redaction 会掉到 0，但根因很难定位。

test("引用不在 evidenceIds 里，完整性断言必须失败", () => {
  const bad = createPacket({
    agentId: "knowledge", role: "知识库问答 Agent",
    claim: "15 天内质量问题可换货", stage: "rag",
    evidenceIds: ["chunk-1"],
    citations: [{ chunkId: "chunk-9", docTitle: "退换货总则" }],
  });
  const r = assertPacketIntegrity(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.startsWith("citation_not_in_evidence_ids")));
});

test("证据与引用对齐的交接包通过断言", () => {
  const ok = createPacket({
    agentId: "knowledge", role: "知识库问答 Agent",
    claim: "质量问题 15 天内可换货", stage: "rag",
    evidenceIds: ["chunk-1"],
    citations: [{ chunkId: "chunk-1", docTitle: "退换货总则" }],
  });
  assert.deepEqual(assertPacketIntegrity(ok), { ok: true, errors: [] });
});

test("合并两个 Agent 的交接包后，证据按去重顺序保留", () => {
  const a = createPacket({
    agentId: "knowledge", role: "知识库问答 Agent", claim: "可换货", stage: "rag",
    evidenceIds: ["chunk-1", "chunk-2"], citations: [{ chunkId: "chunk-1", docTitle: "退换货总则" }],
  });
  const b = createPacket({
    agentId: "order", role: "订单业务 Agent", claim: "已签收 6 天", stage: "order",
    evidenceIds: ["ORD-1001", "chunk-2"], citations: [],
  });
  const merged = mergePackets([a, b]);
  assert.deepEqual(merged.evidenceIds, ["chunk-1", "chunk-2", "ORD-1001"]);
  assert.equal(merged.citations.length, 1);
});

test("交接前后证据集合不一致时，保真率为 false 并指出缺失项", () => {
  const r = handoffFidelity(["chunk-1", "chunk-2"], ["chunk-1"]);
  assert.equal(r.fidelity, false);
  assert.deepEqual(r.missing, ["chunk-2"]);
  assert.deepEqual(handoffFidelity(["chunk-1"], ["chunk-1"]).fidelity, true);
});

test("PII 脱敏幂等：脱一次后不再命中，且原文号码不可复原", () => {
  const raw = "我的手机号 13800138000，地址 北京市海淀区中关村大街 1 号";
  assert.equal(hasPII(raw), true);
  const once = maskPII(raw);
  assert.ok(once.hits.some((h) => h.type === "phone"));
  assert.equal(hasPII(once.masked), false);
  assert.equal(maskPII(once.masked).masked, once.masked);
  assert.ok(once.masked.includes("138****8000"), once.masked);
  assert.doesNotMatch(once.masked, /13800138000/);
});
