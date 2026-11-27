import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import {
  ensureSession, getSession, setSessionState, appendSessionEvent, listSessionEvents,
} from "../db/kefu.js";
import { getRedis } from "../queue/redis.js";

/**
 * 三层状态机 —— 第一层：会话生命周期（业务可见）
 *
 * 为什么必须和另外两层分开：
 *   - 只存会话态 → 重启后不知道「这一轮走到哪了」，恢复 = 重放整轮对话；
 *   - 只存图态   → 坐席后台、报表、SLA 都读不懂；
 *   - 混成一个对象 → 出现「业务已转人工、图还在跑」的双写不一致。
 *
 * 第二层单轮执行态（TURN_STATES）只活一轮，返回给前端渲染；
 * 第三层是 LangGraph checkpoint（thread_id = sessionId），与业务态互不覆盖。
 */
export const SESSION_STATES = Object.freeze({
  ACTIVE: "ACTIVE",
  AWAITING_USER: "AWAITING_USER",
  ESCALATING: "ESCALATING",
  HUMAN_TAKEOVER: "HUMAN_TAKEOVER",
  RESOLVED_PENDING_CONFIRM: "RESOLVED_PENDING_CONFIRM",
  SILENT: "SILENT",
  PROACTIVE_FOLLOWUP: "PROACTIVE_FOLLOWUP",
  CLOSED: "CLOSED",
});

export const TURN_STATES = Object.freeze({
  RECEIVED: "RECEIVED",
  INTENT_PARSED: "INTENT_PARSED",
  FOREGROUND_REPLY: "FOREGROUND_REPLY",
  BACKGROUND_QUERY: "BACKGROUND_QUERY",
  GUARD_CHECKED: "GUARD_CHECKED",
  SENT: "SENT",
  NEED_CLARIFY: "NEED_CLARIFY",
  ESCALATE_TRIGGER: "ESCALATE_TRIGGER",
});

/** 显式白名单：任何不在表里的迁移都直接拒绝（状态机不能靠 if 散落各处）。 */
const ALLOWED = Object.freeze({
  ACTIVE: ["AWAITING_USER", "ESCALATING", "SILENT", "RESOLVED_PENDING_CONFIRM", "CLOSED", "ACTIVE"],
  AWAITING_USER: ["ACTIVE", "ESCALATING", "SILENT", "CLOSED", "RESOLVED_PENDING_CONFIRM"],
  ESCALATING: ["HUMAN_TAKEOVER", "CLOSED", "ESCALATING"],
  HUMAN_TAKEOVER: ["CLOSED", "ACTIVE", "RESOLVED_PENDING_CONFIRM"],
  RESOLVED_PENDING_CONFIRM: ["CLOSED", "ACTIVE"],
  SILENT: ["PROACTIVE_FOLLOWUP", "ACTIVE", "CLOSED"],
  PROACTIVE_FOLLOWUP: ["AWAITING_USER", "CLOSED", "ACTIVE"],
  CLOSED: ["ACTIVE"],
});

export function canTransition(from, to) {
  return (ALLOWED[from] ?? []).includes(to);
}

/** 事件 ID 缺省按「会话 + 迁移 + 秒级桶」生成：重试同一秒内幂等，跨秒是两次真实事件。 */
function defaultEventId(sessionId, to, trigger) {
  const bucket = Math.floor(Date.now() / 1000);
  return `${sessionId}:${to}:${trigger}:${bucket}`;
}

/**
 * 唯一的状态迁移入口。
 * 返回 {ok, session, event, reason}：失败不抛（聊天链路不该因为状态机卡死），但要留痕。
 */
export async function transition({
  sessionId, tenantId, userId, to, trigger, actor = "agent", eventId, detail = {}, subState = "",
  priority = null, ownerSeat = null, leaseUntil = null,
}) {
  const session = await getSession(sessionId);
  if (!session) return { ok: false, reason: "session_not_found", session: null };

  const from = session.current_state;
  if (from === to) {
    // 同态重入：仍记录事件（幂等键会挡住重复），保证「每次触发都有痕迹」。
    const ev = await appendSessionEvent({
      sessionId, tenantId, userId, eventId: eventId ?? defaultEventId(sessionId, to, trigger),
      from, to, trigger, actor, detail,
    });
    return { ok: true, session, event: ev, noop: true };
  }
  if (!canTransition(from, to)) {
    return { ok: false, reason: `illegal_transition:${from}->${to}`, session };
  }

  const lastEvent = await listSessionEvents(sessionId, 200);
  const last = lastEvent[lastEvent.length - 1];
  const dwellMs = last ? Date.now() - new Date(last.created_at).getTime() : null;

  const updated = await setSessionState({
    id: sessionId,
    from,
    to,
    subState,
    priority,
    ownerSeat,
    leaseUntil,
    closed: to === "CLOSED",
  });
  const event = await appendSessionEvent({
    sessionId, tenantId, userId, eventId: eventId ?? defaultEventId(sessionId, to, trigger),
    from, to, trigger, actor, detail, dwellMs,
  });
  return { ok: true, session: updated, event, from, to, dwellMs };
}

/** 会话入口：不存在则建（幂等），并保证处于可服务状态。 */
export async function openSession({ sessionId, tenantId, userId, channel = "web" }) {
  const existing = await getSession(sessionId);
  if (existing) {
    if (existing.current_state === "CLOSED") {
      await transition({
        sessionId, tenantId, userId, to: "ACTIVE", trigger: "reopen_by_user", actor: "user",
        eventId: `${sessionId}:reopen:${Date.now()}`,
      });
      return getSession(sessionId);
    }
    if (existing.current_state === "SILENT" || existing.current_state === "PROACTIVE_FOLLOWUP") {
      await transition({
        sessionId, tenantId, userId, to: "ACTIVE", trigger: "user_returned", actor: "user",
        eventId: `${sessionId}:return:${Date.now()}`,
      });
      return getSession(sessionId);
    }
    return existing;
  }
  const created = await ensureSession({ id: sessionId, tenantId, userId, channel });
  await appendSessionEvent({
    sessionId, tenantId, userId, eventId: `${sessionId}:created`, from: "NEW", to: "ACTIVE",
    trigger: "session_open", actor: "user", detail: { channel },
  });
  return created;
}

/** 一轮结束：Agent 答完等用户，或已转人工。 */
export async function settleTurn({ sessionId, tenantId, userId, escalated, turnState = "SENT", dangerFlag = false }) {
  if (escalated) {
    return transition({
      sessionId, tenantId, userId, to: "ESCALATING", trigger: "agent_escalate", actor: "agent",
      subState: "ESCALATE_TRIGGER", detail: { turnState }, eventId: `${sessionId}:escalate:${Date.now()}`,
    });
  }
  return transition({
    sessionId, tenantId, userId, to: "AWAITING_USER", trigger: "reply_sent", actor: "agent",
    subState: turnState, detail: { turnState, dangerFlag },
  });
}

export async function takeoverBySeat({ sessionId, tenantId, userId, seatId }) {
  return transition({
    sessionId, tenantId, userId, to: "HUMAN_TAKEOVER", trigger: "seat_takeover", actor: "seat",
    ownerSeat: seatId, leaseUntil: new Date(Date.now() + config.session.leaseMs), subState: "HUMAN_HANDLING",
    detail: { seatId },
    eventId: `${sessionId}:takeover:${seatId}`,
  });
}

export async function seatHeartbeat({ sessionId, seatId }) {
  const session = await getSession(sessionId);
  if (!session || session.current_state !== "HUMAN_TAKEOVER") return { ok: false, reason: "not_in_takeover" };
  await setSessionState({
    id: sessionId, from: session.current_state, to: "HUMAN_TAKEOVER", subState: session.sub_state,
    ownerSeat: seatId, leaseUntil: new Date(Date.now() + config.session.leaseMs),
  });
  return { ok: true, leaseUntil: new Date(Date.now() + config.session.leaseMs).toISOString() };
}

/** 坐席把会话交还 Agent：状态回 ACTIVE，图从 checkpoint 继续。 */
export async function returnToAgent({ sessionId, tenantId, userId, seatId }) {
  return transition({
    sessionId, tenantId, userId, to: "ACTIVE", trigger: "seat_return_to_agent", actor: "seat",
    ownerSeat: null, subState: "", detail: { seatId },
    eventId: `${sessionId}:return-agent:${Date.now()}`,
  });
}

export async function closeSession({ sessionId, tenantId, userId, trigger = "user_close", actor = "user" }) {
  return transition({
    sessionId, tenantId, userId, to: "CLOSED", trigger, actor,
    eventId: `${sessionId}:close:${Date.now()}`, subState: "",
  });
}

/** 会话热缓存：Redis 只做读加速，权威仍是 PG；TTL 到了自然回源。 */
export async function cacheSession(session) {
  const redis = getRedis();
  if (!redis || !session) return;
  try {
    await redis.setex(`kefu:session:${session.id}`, Math.round(config.session.cacheTtlMs / 1000), JSON.stringify(session));
  } catch { /* 缓存失败不影响业务 */ }
}

/**
 * 巡检：静默召回 + 租约回收。
 * 多副本下必须由「幂等事件 + 数据库条件更新」保证只触发一次，
 * 绝不能用进程内 setTimeout（副本重启就漏，扩容就重复）。
 */
export function createSessionJanitor({ intervalMs = 15000, onSilent = null, onReclaim = null } = {}) {
  let timer = null;
  let running = false;

  async function sweepOnce() {
    if (running) return { skipped: true };
    running = true;
    try {
      const pool = (await import("../db/pool.js")).getPool();
      const silentRows = await pool.query(
        `SELECT id, tenant_id, user_id FROM ${config.tables.sessions}
          WHERE current_state IN ('ACTIVE','AWAITING_USER','SILENT')
            AND last_active_at < now() - ($1::int * interval '1 millisecond')
          ORDER BY last_active_at ASC LIMIT 20`,
        [config.session.silentMs]
      );
      let silent = 0;
      for (const row of silentRows.rows) {
        const r = await transition({
          sessionId: row.id, tenantId: row.tenant_id, userId: row.user_id,
          to: "SILENT", trigger: "silent_timeout", actor: "janitor",
          // 按 10 分钟桶做幂等：同一段静默期不会反复写
          eventId: `${row.id}:silent:${Math.floor(Date.now() / 600000)}`,
        });
        if (r.ok) { silent += 1; onSilent?.(row, r); }
      }
      const { reclaimExpiredEscalations } = await import("../db/kefu.js");
      const reclaimed = await reclaimExpiredEscalations(20);
      if (reclaimed.length) onReclaim?.(reclaimed);
      return { silent, reclaimed: reclaimed.length };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { sweepOnce().catch((e) => console.warn("[janitor]", e.message)); }, intervalMs);
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { sweepOnce, start, stop };
}

export function newEventId(prefix = "evt") {
  return `${prefix}:${randomUUID()}`;
}
