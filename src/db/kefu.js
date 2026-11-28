import { config } from "../config.js";
import { getPool } from "./pool.js";

const T = config.tables;
const vec = (v) => `[${(v ?? []).join(",")}]`;

// ---------------------------------------------------------------------------
// 第一层：会话生命周期（业务可见、持久化、可被后台/报表读取）
// ---------------------------------------------------------------------------
export async function ensureSession({ id, tenantId, userId, channel = "web", priority = "P3" }) {
  const r = await getPool().query(
    `INSERT INTO ${T.sessions} (id, tenant_id, user_id, channel, priority)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (id) DO UPDATE SET last_active_at = now()
     RETURNING *`,
    [id, tenantId, userId, channel, priority]
  );
  return r.rows[0];
}

export async function getSession(id) {
  const r = await getPool().query(`SELECT * FROM ${T.sessions} WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function touchSession({ id, subState = "", priority = null, dangerFlag = null, turnDelta = 0 }) {
  const r = await getPool().query(
    `UPDATE ${T.sessions}
        SET last_active_at = now(),
            sub_state = COALESCE(NULLIF($2,''), sub_state),
            priority = COALESCE($3, priority),
            danger_flag = COALESCE($4, danger_flag),
            turn_count = turn_count + $5
      WHERE id = $1
      RETURNING *`,
    [id, subState, priority, dangerFlag, turnDelta]
  );
  return r.rows[0] ?? null;
}

export async function setSessionState({ id, from, to, subState = "", priority = null, ownerSeat = null, leaseUntil = null, closed = false }) {
  const r = await getPool().query(
    `UPDATE ${T.sessions}
        SET current_state = $2,
            sub_state = $3,
            priority = COALESCE($4, priority),
            owner_seat = $5,
            lease_until = $6,
            closed_at = CASE WHEN $7 THEN now() ELSE closed_at END,
            last_active_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, to, subState, priority, ownerSeat, leaseUntil, closed]
  );
  return r.rows[0] ?? null;
}

/**
 * 事件溯源：不是只存 current_state，而是存「谁在什么时候因为什么从哪走到哪、停留多久」。
 * event_id 唯一 → ESCALATE_TRIGGER 重试只落一条，避免一次重试派两个坐席。
 */
export async function appendSessionEvent({
  sessionId, tenantId, userId, eventId = "", from, to, trigger, actor = "agent", detail = {}, dwellMs = null,
}) {
  try {
    const r = await getPool().query(
      `INSERT INTO ${T.sessionEvents}
         (session_id, tenant_id, user_id, event_id, from_state, to_state, trigger, actor, detail, dwell_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
       ON CONFLICT DO NOTHING
       RETURNING id, created_at`,
      [sessionId, tenantId, userId, eventId, from, to, trigger, actor, JSON.stringify(detail ?? {}), dwellMs]
    );
    return r.rows[0] ?? null;
  } catch (err) {
    // 事件写失败不能阻断业务，但要显式告警（fail-open + 告警，和审计表一致）。
    console.warn("[session-event] 落库失败:", err.message);
    return null;
  }
}

export async function listSessionEvents(sessionId, limit = 50) {
  const r = await getPool().query(
    `SELECT * FROM ${T.sessionEvents} WHERE session_id = $1 ORDER BY id ASC LIMIT $2`,
    [sessionId, limit]
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// 单轮记录 / Agent 执行 / 交接包
// ---------------------------------------------------------------------------
export async function insertTurn(row) {
  const r = await getPool().query(
    `INSERT INTO ${T.turns}
       (session_id, trace_id, tenant_id, user_id, turn_no, user_text, answer, domains, agents, path,
        turn_state, ttft_ms, latency_ms, tokens, cost_usd, citations, escalated)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text[],$9::text[],$10,$11,$12,$13,$14,$15,$16::jsonb,$17)
     RETURNING id`,
    [row.sessionId, row.traceId, row.tenantId, row.userId, row.turnNo,
      String(row.userText ?? "").slice(0, 8000), String(row.answer ?? "").slice(0, 8000),
      row.domains ?? [], row.agents ?? [], row.path ?? "", row.turnState ?? "SENT",
      row.ttftMs ?? null, row.latencyMs ?? 0, row.tokens ?? 0, row.costUsd ?? 0,
      JSON.stringify(row.citations ?? []), Boolean(row.escalated)]
  );
  return r.rows[0];
}

export async function insertAgentRun(row) {
  const r = await getPool().query(
    `INSERT INTO ${T.agentRuns} (session_id, trace_id, tenant_id, agent_id, role, status, packet, tokens, latency_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) RETURNING id`,
    [row.sessionId, row.traceId, row.tenantId, row.agentId, row.role, row.status ?? "ok",
      JSON.stringify(row.packet ?? {}), row.tokens ?? 0, row.latencyMs ?? 0]
  );
  return r.rows[0];
}

export async function insertHandoff(row) {
  const r = await getPool().query(
    `INSERT INTO ${T.handoffs} (session_id, trace_id, tenant_id, from_agent, to_agent, stage, packet, evidence_ids, fidelity)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::text[],$9) RETURNING id`,
    [row.sessionId, row.traceId, row.tenantId, row.fromAgent, row.toAgent, row.stage ?? "",
      JSON.stringify(row.packet ?? {}), row.evidenceIds ?? [], Boolean(row.fidelity)]
  );
  return r.rows[0];
}

export async function listTurns(sessionId, limit = 20) {
  const r = await getPool().query(
    `SELECT * FROM ${T.turns} WHERE session_id = $1 ORDER BY turn_no DESC LIMIT $2`,
    [sessionId, limit]
  );
  return r.rows.reverse();
}

export async function listRunSummaries({ tenantId, limit = 30 }) {
  const r = await getPool().query(
    `SELECT trace_id, session_id, user_id, turn_no, user_text, answer, domains, agents,
            path, turn_state, ttft_ms, latency_ms, tokens, cost_usd, citations, escalated, created_at
       FROM ${T.turns}
      WHERE tenant_id = $1
      ORDER BY created_at DESC LIMIT $2`,
    [tenantId, limit]
  );
  return r.rows;
}

export async function getRunByTrace({ traceId, tenantId }) {
  const r = await getPool().query(
    `SELECT * FROM ${T.turns} WHERE trace_id = $1 AND tenant_id = $2 LIMIT 1`,
    [traceId, tenantId]
  );
  return r.rows[0] ?? null;
}

export async function listAgentRunsByTrace({ traceId, tenantId }) {
  const r = await getPool().query(
    `SELECT id, session_id, trace_id, agent_id, role, status, packet, tokens, latency_ms, created_at
       FROM ${T.agentRuns}
      WHERE trace_id = $1 AND tenant_id = $2
      ORDER BY created_at ASC, agent_id ASC`,
    [traceId, tenantId]
  );
  return r.rows;
}

export async function listHandoffsByTrace({ traceId, tenantId }) {
  const r = await getPool().query(
    `SELECT id, from_agent, to_agent, stage, packet, evidence_ids, fidelity, created_at
       FROM ${T.handoffs}
      WHERE trace_id = $1 AND tenant_id = $2
      ORDER BY created_at ASC, from_agent ASC`,
    [traceId, tenantId]
  );
  return r.rows;
}

/** 补写首字延迟 / 总延迟：LLM 与 SSE 都在图外测量，落库时回填一次。 */
export async function patchTurnMetrics({ traceId, ttftMs, latencyMs }) {
  try {
    await getPool().query(
      `UPDATE ${T.turns} SET ttft_ms = COALESCE($2, ttft_ms), latency_ms = COALESCE($3, latency_ms)
        WHERE trace_id = $1`,
      [traceId, ttftMs ?? null, latencyMs ?? null]
    );
  } catch { /* 指标回填失败不影响响应 */ }
}

// ---------------------------------------------------------------------------
// 升级队列（Postgres 侧是权威副本；Redis ZSET 只是加速的调度索引）
// ---------------------------------------------------------------------------
export async function insertEscalation({ sessionId, tenantId, eventId, priority, reason, summary, evidenceIds = [] }) {
  const r = await getPool().query(
    `INSERT INTO ${T.escalations} (session_id, tenant_id, event_id, priority, reason, summary, evidence_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7::text[])
     ON CONFLICT (session_id, event_id) DO NOTHING
     RETURNING *`,
    [sessionId, tenantId, eventId, priority, String(reason ?? "").slice(0, 200),
      String(summary ?? "").slice(0, 2000), evidenceIds]
  );
  return r.rows[0] ?? null;
}

/** 坐席领取：FOR UPDATE SKIP LOCKED + 租约，多副本下也只有一个坐席能拿到。 */
export async function claimEscalation({ seatId, leaseMs = config.session.escalationLeaseMs }) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `SELECT * FROM ${T.escalations}
        WHERE status = 'queued'
        ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END,
                 created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`
    );
    const row = r.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return null;
    }
    const u = await client.query(
      `UPDATE ${T.escalations}
          SET status = 'claimed', seat_id = $2,
              lease_until = now() + ($3::int * interval '1 millisecond'),
              attempts = attempts + 1, claimed_at = now()
        WHERE id = $1 RETURNING *`,
      [row.id, seatId, leaseMs]
    );
    await client.query("COMMIT");
    return u.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function heartbeatEscalation({ id, seatId, leaseMs = config.session.escalationLeaseMs }) {
  const r = await getPool().query(
    `UPDATE ${T.escalations}
        SET lease_until = now() + ($3::int * interval '1 millisecond')
      WHERE id = $1 AND seat_id = $2 AND status = 'claimed'
      RETURNING id, lease_until`,
    [id, seatId, leaseMs]
  );
  return r.rows[0] ?? null;
}

export async function resolveEscalation({ id, seatId }) {
  const r = await getPool().query(
    `UPDATE ${T.escalations} SET status = 'resolved', resolved_at = now()
      WHERE id = $1 AND seat_id = $2 RETURNING *`,
    [id, seatId]
  );
  return r.rows[0] ?? null;
}

/** 租约到期回收：坐席掉线 / 下班，会话不能僵死。 */
export async function reclaimExpiredEscalations(limit = 50) {
  const r = await getPool().query(
    `WITH expired AS (
       SELECT id FROM ${T.escalations}
        WHERE status = 'claimed' AND lease_until < now()
        ORDER BY lease_until LIMIT $1
     )
     UPDATE ${T.escalations} e
        SET status = CASE WHEN e.attempts >= $2 THEN 'abandoned' ELSE 'queued' END,
            seat_id = NULL, lease_until = NULL
       FROM expired
      WHERE e.id = expired.id
      RETURNING e.id, e.status, e.session_id, e.attempts`,
    [limit, config.session.escalateMaxAttempts]
  );
  return r.rows;
}

export async function listEscalations({ status = null, limit = 20 } = {}) {
  const r = await getPool().query(
    `SELECT * FROM ${T.escalations}
      WHERE ($1::text IS NULL OR status = $1)
      ORDER BY created_at DESC LIMIT $2`,
    [status, limit]
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// 业务工单（受限变更动作的落库凭证）
// ---------------------------------------------------------------------------
export async function insertServiceTicket(row) {
  const r = await getPool().query(
    `INSERT INTO ${T.serviceTickets}
       (tenant_id, user_id, session_id, trace_id, type, order_id, amount, reason, payload, status, agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'pending_approval',$10)
     RETURNING *`,
    [row.tenantId, row.userId, row.sessionId ?? null, row.traceId, row.type, row.orderId ?? "",
      row.amount ?? 0, row.reason ?? "", JSON.stringify(row.payload ?? {}), row.agentId ?? "orchestrator"]
  );
  return r.rows[0];
}

export async function approveServiceTicket({ id, approverId, approved }) {
  const r = await getPool().query(
    `UPDATE ${T.serviceTickets}
        SET status = CASE WHEN $3 THEN 'approved_pending_fulfill' ELSE 'rejected' END,
            approver_id = $2, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, approverId, Boolean(approved)]
  );
  return r.rows[0] ?? null;
}

export async function listServiceTickets({ tenantId = null, limit = 20 } = {}) {
  const r = await getPool().query(
    `SELECT * FROM ${T.serviceTickets}
      WHERE ($1::text IS NULL OR tenant_id = $1)
      ORDER BY created_at DESC LIMIT $2`,
    [tenantId, limit]
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// 复盘评测 / 反馈镜像
// ---------------------------------------------------------------------------
export async function insertReview(row) {
  const r = await getPool().query(
    `INSERT INTO ${T.reviews} (session_id, trace_id, tenant_id, rubric, score, verdict, objections, model)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8) RETURNING id`,
    [row.sessionId, row.traceId, row.tenantId, JSON.stringify(row.rubric ?? {}),
      row.score ?? null, row.verdict ?? "pass", JSON.stringify(row.objections ?? []), row.model ?? ""]
  );
  return r.rows[0];
}

export async function listReviews(limit = 20) {
  const r = await getPool().query(`SELECT * FROM ${T.reviews} ORDER BY created_at DESC LIMIT $1`, [limit]);
  return r.rows;
}

export async function insertFeedback({ runId = "", traceId = null, key, score = null, comment = "", source = "local" }) {
  const r = await getPool().query(
    `INSERT INTO ${T.feedback} (run_id, trace_id, key, score, comment, source)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [runId, traceId, key, score, comment, source]
  );
  return r.rows[0];
}

export async function listFeedback(limit = 100) {
  const r = await getPool().query(
    `SELECT * FROM ${T.feedback} ORDER BY created_at DESC LIMIT $1`, [limit]
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// 看板聚合：队列 / 状态停留 / 成本
// ---------------------------------------------------------------------------
export async function opsSnapshot({ tenantId = null, limit = 10 } = {}) {
  const pool = getPool();
  const [states, priority, escalations, turns, agents, reviews] = await Promise.all([
    pool.query(`SELECT current_state, count(*)::int AS n FROM ${T.sessions}
                WHERE ($1::text IS NULL OR tenant_id = $1) GROUP BY current_state`, [tenantId]),
    pool.query(`SELECT priority, count(*)::int AS n FROM ${T.escalations}
                WHERE status <> 'resolved' GROUP BY priority`, []),
    pool.query(`SELECT status, count(*)::int AS n FROM ${T.escalations} GROUP BY status`, []),
    pool.query(`SELECT count(*)::int AS n, avg(latency_ms)::int AS avg_latency, avg(ttft_ms)::int AS avg_ttft,
                       avg(tokens)::int AS avg_tokens, avg(cost_usd)::float AS avg_cost
                  FROM ${T.turns} WHERE ($1::text IS NULL OR tenant_id = $1)`, [tenantId]),
    pool.query(`SELECT agent_id, count(*)::int AS n, avg(latency_ms)::int AS avg_latency,
                       avg(tokens)::int AS avg_tokens, avg((packet->>'confidence')::float)::float AS avg_conf
                  FROM ${T.agentRuns} WHERE ($1::text IS NULL OR tenant_id = $1)
                  GROUP BY agent_id ORDER BY n DESC`, [tenantId]),
    pool.query(`SELECT count(*)::int AS n, avg(score)::float AS avg_score FROM ${T.reviews}`, []),
  ]);
  return {
    states: states.rows,
    priority: priority.rows,
    escalations: escalations.rows,
    turns: turns.rows[0] ?? {},
    agents: agents.rows,
    reviews: reviews.rows[0] ?? {},
  };
}

/** 会话列表（坐席后台用）。 */
export async function listSessions({ tenantId = null, limit = 20 } = {}) {
  const r = await getPool().query(
    `SELECT * FROM ${T.sessions}
      WHERE ($1::text IS NULL OR tenant_id = $1)
      ORDER BY last_active_at DESC LIMIT $2`,
    [tenantId, limit]
  );
  return r.rows;
}
