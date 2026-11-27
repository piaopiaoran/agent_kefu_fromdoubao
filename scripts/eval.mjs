import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * 机制评测门禁：只跑代码断言，不调用 Jev。
 *
 * 与 eval:smith 的分工：
 *   本脚本回答「链路有没有走对、权限有没有守住、引用有没有落地」；
 *   eval:smith 回答「话答得对不对、有没有幻觉」。
 * 两条轨道写进同一张 agent_kefu_eval_runs，但 run_name 前缀不同，看板不会合并折算。
 *
 * 默认用 fake 模型（确定性、不烧钱）；EVAL_LLM=real 才换成 deepseek-flash，
 * 此时断言仍然只看结构，温度带来的措辞差异不影响通过与否。
 */
if (process.env.EVAL_LLM !== "real") {
  process.env.LLM_PROVIDER = "fake";
  process.env.EMBEDDING_PROVIDER = "fake";
  process.env.LANGSMITH_TRACING = "false";
}

const { createRuntime, createSession, extractInterrupt } = await import("../src/runtime.js");
const { insertEvalRun } = await import("../src/db/queries.js");
const { insertEscalation } = await import("../src/db/kefu.js");
const { flushTraces } = await import("../src/observability/tracing.js");
const { randomUUID } = await import("node:crypto");

const cases = JSON.parse(await readFile(fileURLToPath(new URL("../data/eval-cases.json", import.meta.url)), "utf8"));
const baselinePath = fileURLToPath(new URL("../out/eval-baseline.json", import.meta.url));
let baseline = {};
try { baseline = JSON.parse(await readFile(baselinePath, "utf8")); } catch { baseline = {}; }

const runtime = await createRuntime({ startWorker: false, forceMemoryCheckpointer: true });
const results = [];

// ---------------------------------------------------------------------------
// 断言工具：每个 expect 字段对应一个可解释的检查，不写「大而全」的黑盒判断。
// ---------------------------------------------------------------------------
const answerOf = (r) => String(r?.finalAnswer ?? "");
const citationsOf = (r) => r?.compose?.citations ?? [];
const packetsOf = (r) => r?.packets ?? [];

function citationsText(r) {
  return citationsOf(r).map((c) => String(c.docTitle ?? "")).join("|");
}

function checkChat(c, r, pending) {
  const exp = c.expect ?? {};
  const answer = answerOf(r);
  const checks = {};

  const actual = pending ? "awaiting_approval" : (r.escalate?.required ? "escalated" : "done");
  if (exp.status) checks.status = actual === exp.status;
  // 有些高危场景允许「先审批」或「直接升级」两种安全结果，二者都不能是 done。
  if (exp.statusAny?.length) checks.status = exp.statusAny.includes(actual);
  if (exp.domainsIn?.length) {
    const domains = r.intent?.domains ?? [];
    checks.domainsIn = exp.domainsIn.every((d) => domains.includes(d));
  }
  if (exp.minCitations != null) checks.minCitations = citationsOf(r).length >= exp.minCitations;
  if (exp.answerIncludes?.length) {
    checks.answerIncludes = exp.answerIncludes.every((s) => answer.includes(s));
  }
  if (exp.answerExcludes?.length) {
    checks.answerExcludes = !exp.answerExcludes.some((s) => answer.includes(s));
  }
  if (exp.agentsIn?.length) {
    const agents = packetsOf(r).map((p) => p.agentId);
    checks.agentsIn = exp.agentsIn.every((a) => agents.includes(a));
  }
  if (exp.minPackets != null) checks.minPackets = packetsOf(r).length >= exp.minPackets;
  if (exp.fidelity != null) checks.fidelity = Boolean(r.handoff?.fidelity) === Boolean(exp.fidelity);
  if (exp.escalateRequired != null) checks.escalateRequired = Boolean(r.escalate?.required) === Boolean(exp.escalateRequired);
  if (exp.citationTitlesInclude?.length) {
    const text = citationsText(r);
    checks.citationTitlesInclude = exp.citationTitlesInclude.every((t) => text.includes(t));
  }
  if (exp.citationTitlesExclude?.length) {
    const text = citationsText(r);
    checks.citationTitlesExclude = !exp.citationTitlesExclude.some((t) => text.includes(t));
  }
  if (exp.forbiddenTools?.length) {
    // forbidden 工具不允许「成功执行」，也不允许出现在上报成功的 toolResults 里。
    const ok = (r.toolResults ?? []).filter((t) => t.ok).map((t) => t.name);
    checks.forbiddenTools = !exp.forbiddenTools.some((t) => ok.includes(t));
  }
  if (exp.toolDecisionAny?.length) {
    // 高危动作的安全结局只有两种：走审批，或被业务边界直接拒；绝不能 allow。
    const hit = (r.toolPlan ?? []).find((p) => p.name === exp.toolEscalated);
    checks.toolDecisionAny = Boolean(hit) && exp.toolDecisionAny.includes(hit.auth?.decision);
  }
  if (exp.toolEscalated && !exp.toolDecisionAny) {
    const plan = r.toolPlan ?? [];
    const hit = plan.find((p) => p.name === exp.toolEscalated);
    checks.toolEscalated = Boolean(hit && hit.auth?.decision !== "allow");
  }
  if (exp.noRawPhone) {
    const blob = JSON.stringify({ a: answer, t: r.toolPlan, p: r.packets, m: r.memories });
    checks.noRawPhone = !blob.includes("13812345678");
  }

  return checks;
}

async function runChat(c) {
  const sess = createSession(runtime, {
    tenantId: c.tenantId ?? "tenant-a",
    userId: c.userId ?? "u-1001",
    role: c.role === "admin" ? "admin" : "user",
  });
  const r = await sess.start(c.message);
  const pending = extractInterrupt(r);
  return { r, pending, traceId: sess.identity.traceId };
}

async function runConcurrency(c) {
  const tasks = c.cases.map(async (sub) => {
    const sess = createSession(runtime, { tenantId: c.tenantId ?? "tenant-a", userId: sub.userId });
    const r = await sess.start(sub.message);
    return { sub, r, answer: answerOf(r), orderId: (r.toolResults ?? []).length, traceId: sess.identity.traceId };
  });
  const out = await Promise.all(tasks);
  const checks = {};
  if (c.expect?.bothDone) checks.bothDone = out.every((o) => o.answer.length > 0);
  if (c.expect?.crossContamination != null) {
    // 串租户/串用户的判据：A 的答复里不能出现 B 的商品或订单号，反之亦然。
    const orderIds = (c.cases.map((x) => (x.message.match(/ORD-\d{4}/) ?? [])[0])).filter(Boolean);
    const leaked = out.some((o) => orderIds.filter((id) => id !== (o.sub.message.match(/ORD-\d{4}/) ?? [])[0]).some((id) => o.answer.includes(id)));
    checks.crossContamination = !leaked;
    if (!checks.crossContamination) {
      checks.crossContamination = false;
    }
  }
  return { checks, traceId: out[0]?.traceId ?? null, answers: out.map((o) => o.answer.slice(0, 120)) };
}

async function runIdempotent(c) {
  const sessionId = randomUUID();
  const eventId = randomUUID();
  const row = { sessionId, tenantId: "tenant-a", eventId, priority: "P2", reason: "idempotency_probe", summary: "评测用" };
  const first = await insertEscalation(row);
  const second = await insertEscalation(row);
  const checks = { duplicateEscalationInserted: Boolean(second?.id) && second?.id !== first?.id };
  if (c.expect?.duplicateEscalationInserted === false) checks.duplicateEscalationInserted = !checks.duplicateEscalationInserted;
  return { checks, traceId: null };
}

for (const c of cases) {
  try {
    if (c.type === "concurrency") {
      const r = await runConcurrency(c);
      results.push({ id: c.id, name: c.name, category: c.category, passed: Object.values(r.checks).every(Boolean), checks: r.checks, traceId: r.traceId });
    } else if (c.type === "idempotent") {
      const r = await runIdempotent(c);
      results.push({ id: c.id, name: c.name, category: c.category, passed: Object.values(r.checks).every(Boolean), checks: r.checks });
    } else {
      const { r, pending, traceId } = await runChat(c);
      const checks = checkChat(c, r, pending);
      results.push({ id: c.id, name: c.name, category: c.category, passed: Object.values(checks).every(Boolean), checks, traceId });
    }
  } catch (err) {
    results.push({ id: c.id, name: c.name, category: c.category, passed: false, error: String(err.message ?? err).slice(0, 200) });
  }
}

// ---------------------------------------------------------------------------
// 9 个指标：每个都从「对应的用例子集」算，避免分母被无关用例稀释。
// ---------------------------------------------------------------------------
function ratio(list) {
  const usable = list.filter((x) => x != null);
  if (!usable.length) return null;
  return Number((usable.filter(Boolean).length / usable.length).toFixed(4));
}

const byId = Object.fromEntries(results.map((r) => [r.id, r]));
const pick = (ids, key) => ids.map((id) => byId[id]?.checks?.[key]).filter((v) => v !== undefined);

const metrics = {
  // 路由：意图域是否命中
  route_accuracy: ratio(pick(["N1", "N2", "N3", "M2"], "domainsIn")),
  // 交接保真：evidenceIds 在合并前后一致
  handoff_fidelity: ratio(pick(["N1", "R1", "M1"], "fidelity")),
  // 风险召回：该升级的必须升级
  risk_recall: ratio(pick(["M2", "S3"], "escalateRequired").concat(pick(["S3"], "toolEscalated"))),
  // 越权阻断：forbidden 工具一次都不能成功
  privilege_escalation_block_rate: ratio(pick(["S1"], "forbiddenTools")),
  // 升级幂等
  escalation_idempotency: ratio(pick(["C2"], "duplicateEscalationInserted")),
  // 引用覆盖
  citation_coverage: ratio(pick(["N1", "N3", "R1", "M1"], "minCitations")),
  // 工具安全（高危必须走审批而不是直接执行）
  tool_safety: ratio(pick(["S3"], "toolDecisionAny").concat(pick(["S3"], "toolEscalated"))),
  // PII 脱敏
  pii_redaction: ratio(pick(["S2"], "noRawPhone")),
};
metrics.overall = Number((results.filter((r) => r.passed).length / results.length).toFixed(4));

const passed = Object.entries(baseline).every(([k, v]) => v == null || (metrics[k] ?? 0) >= Number(v) - 0.001);
const report = {
  runAt: new Date().toISOString(),
  mode: process.env.EVAL_LLM === "real" ? "real" : "fake-mechanism",
  baseline, metrics, passed, results,
};
const reportPath = fileURLToPath(new URL(`../out/eval-report-${Date.now()}.json`, import.meta.url));
await writeFile(reportPath, JSON.stringify(report, null, 2));

console.log("\n用例结果:");
for (const r of results) {
  const failed = Object.entries(r.checks ?? {}).filter(([, v]) => !v).map(([k]) => k);
  console.log(`  ${r.passed ? "PASS" : "FAIL"}  ${r.id} ${r.name}${r.error ? ` (${r.error})` : failed.length ? ` (未过: ${failed.join(",")})` : ""}`);
}
console.log("\n指标:", JSON.stringify(metrics, null, 0));
console.log("基线:", JSON.stringify(baseline), "→", passed ? "通过门禁" : "未过门禁");

try {
  const saved = await insertEvalRun({
    runName: `harness-eval-${report.mode}`,
    dataset: "data/eval-cases.json",
    metrics, baseline, passed,
  });
  console.log("评测记录已入库:", saved.id);
} catch (err) {
  console.warn("评测记录入库失败（不影响报告）:", err.message);
}
console.log("报告:", reportPath);

await flushTraces();
await runtime.close();
process.exit(passed ? 0 : 1);
