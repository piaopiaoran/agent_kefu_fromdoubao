/**
 * review.mjs —— 会话复盘（异步 agent 的离线入口）。
 *
 * 线上是 recordTurn 把任务丢进优先队列，这里给一个手动入口：
 * 不传参数就跑最近一条会话，传 sessionId 就跑指定会话。
 * 只写 agent_kefu_reviews / agent_kefu_feedback，不改会话本身。
 */
import { createRuntime } from "../src/runtime.js";
import { listSessions } from "../src/db/kefu.js";
import { reviewSession } from "../src/agents/review.js";
import { randomUUID } from "node:crypto";

const arg = process.argv[2];
const runtime = await createRuntime({ startWorker: false });

let sessionId = arg;
let tenantId = "tenant-a";
let r = null;

// 没指定会话时，从最近的会话里挑第一条「有单轮记录」的：
// 纯拦截会话（reject 路径）会在 recordTurn 之前结束，没有可复盘的轮次。
if (!sessionId) {
  const recent = await listSessions({ limit: 5 });
  if (!recent.length) {
    console.log("没有可复盘的会话。先跑 npm run demo 或在前端聊一句。");
    await runtime.close();
    process.exit(0);
  }
  for (const s of recent) {
    const attempt = await reviewSession({ sessionId: s.id, tenantId: s.tenant_id, traceId: randomUUID() });
    if (!attempt.skipped) { sessionId = s.id; tenantId = s.tenant_id; r = attempt; break; }
  }
  if (!r) {
    console.log("最近 5 条会话都没有单轮记录（可能都是被安全拦下的请求）。");
    await runtime.close();
    process.exit(0);
  }
} else {
  r = await reviewSession({ sessionId, tenantId, traceId: randomUUID() });
}

if (r.skipped) {
  console.log(`跳过：${r.skipped}（会话还没有单轮记录）`);
} else {
  console.log(`会话 ${sessionId}`);
  console.log(`总分 ${r.score}  判定 ${r.verdict}`);
  console.log("rubric:");
  for (const [k, v] of Object.entries(r.rubric ?? {})) console.log(`  ${k.padEnd(28)} ${v ?? "n/a"}`);
  console.log(`异议：${(r.objections ?? []).join(" / ") || "无"}`);
}

await runtime.close();
