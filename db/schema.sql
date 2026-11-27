-- ============================================================================
-- agent_kefu / 售后工单 Agent —— 数据库基线
--
-- 运行环境：与其他项目共用的本机 PGlite（PostgreSQL 18.7 + pgvector），
--           连接串 postgresql://postgres@127.0.0.1:5432/postgres。
-- 命名约定：本项目所有自建对象（表 / 索引 / 序列 / RULE / RLS 策略）统一
--           以 agent_kefu_ 开头。
-- LangGraph 官方 PostgresSaver 的四张表名在 dist/sql.js 里硬编码、无法通过
-- 参数改前缀，只支持自定义 schema；因此放独立 schema "agent_kefu"，
-- 完整限定名 agent_kefu.checkpoints 同样带项目命名空间，且与共享库
-- 里其他项目的 checkpointer 完全隔离（与 agent-security-lab 的处理方式一致）。
--
-- 设计要点（对应 Harness 标准）：
--   1. 工作记忆 = 全量原始流水，append-only，只供审计与蒸馏，不进 prompt
--   2. 情景记忆 / 语义记忆 / RAG chunks 共用 pgvector，但分区分表、独立召回
--   3. 情景 / 语义 / 知识表开 RLS + FORCE RLS，tenant_id 隔离下沉到数据库层
--   4. 审计表用 RULE 拦截 UPDATE/DELETE，保证取证链不可篡改
--   5. HNSW 余弦索引 + GIN 倒排索引，对应双路召回
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS vector;
-- gen_random_uuid() 是 PG13+ 内置函数，无需 pgcrypto，避免对共享库提权。

-- ---------------------------------------------------------------------------
-- 工作记忆：会话原始流水（审计 + 蒸馏源，不参与 prompt 注入）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_working_memory (
  id          BIGSERIAL PRIMARY KEY,
  trace_id    UUID NOT NULL,
  thread_id   TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  role        TEXT NOT NULL,
  kind        TEXT NOT NULL,              -- human | ai | tool | system | reject
  content     TEXT NOT NULL,
  tool_calls  JSONB NOT NULL DEFAULT '[]'::jsonb,
  distilled   BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_wm_trace_idx
  ON agent_kefu_working_memory (trace_id, id);
CREATE INDEX IF NOT EXISTS agent_kefu_wm_undistilled_idx
  ON agent_kefu_working_memory (created_at)
  WHERE distilled = false;

-- ---------------------------------------------------------------------------
-- 情景记忆：蒸馏后的事件摘要（目标 / 过程 / 结果 / 失败点），带向量与时间标签
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_episodes (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        TEXT NOT NULL,
  user_id          TEXT NOT NULL,
  thread_id        TEXT NOT NULL,
  goal             TEXT NOT NULL,
  summary          TEXT NOT NULL,
  outcome          TEXT NOT NULL DEFAULT '',
  failure_points   TEXT[] NOT NULL DEFAULT '{}',
  source_trace_ids TEXT[] NOT NULL DEFAULT '{}',
  embedding        vector(1024),
  -- 整合 / 遗忘 / 版本治理：幂等键、双时态、状态、抽取器版本。
  idempotency_key  TEXT NOT NULL DEFAULT '',
  extractor_version TEXT NOT NULL DEFAULT '',
  valid_from       TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to         TIMESTAMPTZ,
  status           TEXT NOT NULL DEFAULT 'active', -- active | archived
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 老库补列（建表语句不会给已存在的表加列）：以下 ALTER 全部幂等。
ALTER TABLE agent_kefu_episodes ADD COLUMN IF NOT EXISTS idempotency_key TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_kefu_episodes ADD COLUMN IF NOT EXISTS extractor_version TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_kefu_episodes ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE agent_kefu_episodes ADD COLUMN IF NOT EXISTS valid_to TIMESTAMPTZ;
ALTER TABLE agent_kefu_episodes ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
CREATE INDEX IF NOT EXISTS agent_kefu_episode_tenant_time_idx
  ON agent_kefu_episodes (tenant_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_kefu_episode_embedding_hnsw
  ON agent_kefu_episodes USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
-- 幂等键：同一批原始消息重跑不会产生重复 episode；空串是历史行，不参与唯一约束。
CREATE UNIQUE INDEX IF NOT EXISTS agent_kefu_episode_idem_idx
  ON agent_kefu_episodes (tenant_id, user_id, idempotency_key)
  WHERE idempotency_key <> '';

-- ---------------------------------------------------------------------------
-- 语义记忆：稳定事实 / 用户偏好 / 业务规则（Mem0 风格接口，PG 承载）
-- 只喂原始消息抽取，禁止把 episode 摘要再喂回来污染事实。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_semantic_facts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  fact            TEXT NOT NULL,
  category        TEXT NOT NULL DEFAULT 'preference', -- preference | order | business_rule
  confidence      REAL NOT NULL DEFAULT 0.8,
  source_trace_id TEXT,
  embedding       vector(1024),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 双时态 + 冲突治理：同一事实的新版本不删除旧行，标 SUPERSEDED 并留 valid 区间。
  valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to        TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'active', -- active | superseded | invalid | archived
  superseded_by   UUID,
  extractor_version TEXT NOT NULL DEFAULT '',
  source_kind     TEXT NOT NULL DEFAULT 'user_said' -- user_said | agent_inferred | tool_returned
);
ALTER TABLE agent_kefu_semantic_facts ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE agent_kefu_semantic_facts ADD COLUMN IF NOT EXISTS valid_to TIMESTAMPTZ;
ALTER TABLE agent_kefu_semantic_facts ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE agent_kefu_semantic_facts ADD COLUMN IF NOT EXISTS superseded_by UUID;
ALTER TABLE agent_kefu_semantic_facts ADD COLUMN IF NOT EXISTS extractor_version TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_kefu_semantic_facts ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'user_said';
-- 旧唯一索引覆盖所有状态：SUPERSEDED 的同文旧行会挡住新行写入。改为只在 active 上唯一。
DROP INDEX IF EXISTS agent_kefu_fact_dedup_idx;
CREATE UNIQUE INDEX IF NOT EXISTS agent_kefu_fact_active_dedup_idx
  ON agent_kefu_semantic_facts (tenant_id, user_id, category, fact)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS agent_kefu_fact_valid_idx
  ON agent_kefu_semantic_facts (tenant_id, user_id, status, valid_to);
CREATE INDEX IF NOT EXISTS agent_kefu_fact_tenant_idx
  ON agent_kefu_semantic_facts (tenant_id, user_id, category);
CREATE INDEX IF NOT EXISTS agent_kefu_fact_embedding_hnsw
  ON agent_kefu_semantic_facts USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- ---------------------------------------------------------------------------
-- 事实变更轨迹：ADD / UPDATE / DELETE / NOOP 每次决策留痕（append-only 语义）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_fact_history (
  id              BIGSERIAL PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  fact_id         UUID,
  op              TEXT NOT NULL,             -- ADD | UPDATE | DELETE | NOOP
  fact            TEXT NOT NULL DEFAULT '',
  reason          TEXT NOT NULL DEFAULT '',
  similarity      REAL,
  extractor_version TEXT NOT NULL DEFAULT '',
  source_trace_id TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_fact_history_tenant_idx
  ON agent_kefu_fact_history (tenant_id, user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- RAG 文档（版本、来源、ACL）与 chunks（原文、tokens、tsvector、向量）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_rag_documents (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    TEXT NOT NULL,
  source       TEXT NOT NULL,
  title        TEXT NOT NULL,
  version      INT NOT NULL DEFAULT 1,
  acl          TEXT[] NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_rag_doc_tenant_idx
  ON agent_kefu_rag_documents (tenant_id, source);

CREATE TABLE IF NOT EXISTS agent_kefu_rag_chunks (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id       UUID NOT NULL REFERENCES agent_kefu_rag_documents(id) ON DELETE CASCADE,
  tenant_id    TEXT NOT NULL,
  chunk_idx    INT NOT NULL,
  content      TEXT NOT NULL,
  tokens       INT NOT NULL DEFAULT 0,
  search_text  TEXT NOT NULL DEFAULT '',  -- 分词后的空格串，供 simple config 建 tsvector
  tsv          TSVECTOR,
  embedding    vector(1024),
  content_hash TEXT NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_rag_chunk_doc_idx
  ON agent_kefu_rag_chunks (doc_id, chunk_idx);
CREATE INDEX IF NOT EXISTS agent_kefu_rag_chunk_tsv_gin
  ON agent_kefu_rag_chunks USING gin (tsv);
CREATE INDEX IF NOT EXISTS agent_kefu_rag_chunk_embedding_hnsw
  ON agent_kefu_rag_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- ---------------------------------------------------------------------------
-- L10 审计事件：append-only（RULE 拦截 UPDATE / DELETE）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_audit_events (
  id          BIGSERIAL PRIMARY KEY,
  trace_id    UUID NOT NULL,
  thread_id   TEXT NOT NULL DEFAULT '',
  tenant_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  node        TEXT NOT NULL,
  event       TEXT NOT NULL,
  decision    TEXT NOT NULL,             -- allow | deny | escalate | approve | reject | degrade
  risk_flags  TEXT[] NOT NULL DEFAULT '{}',
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_audit_trace_idx
  ON agent_kefu_audit_events (trace_id, id);
CREATE INDEX IF NOT EXISTS agent_kefu_audit_tenant_time_idx
  ON agent_kefu_audit_events (tenant_id, created_at DESC);

-- RULE 名字也带前缀；DO INSTEAD NOTHING 让删改静默失败而不是抛错。
DROP RULE IF EXISTS agent_kefu_audit_no_update ON agent_kefu_audit_events;
CREATE RULE agent_kefu_audit_no_update AS
  ON UPDATE TO agent_kefu_audit_events DO INSTEAD NOTHING;
DROP RULE IF EXISTS agent_kefu_audit_no_delete ON agent_kefu_audit_events;
CREATE RULE agent_kefu_audit_no_delete AS
  ON DELETE TO agent_kefu_audit_events DO INSTEAD NOTHING;

-- ---------------------------------------------------------------------------
-- 人工审批后的退款工单（L5 审批结果落库，供工具查询与审计对账）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_refund_tickets (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'approved_pending_fulfill',
  approver_id TEXT NOT NULL,
  trace_id    UUID NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_refund_tenant_order_idx
  ON agent_kefu_refund_tickets (tenant_id, order_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 评测结果（离线门禁产物，可追溯每次参数变更）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_eval_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_name    TEXT NOT NULL,
  dataset     TEXT NOT NULL,
  metrics     JSONB NOT NULL DEFAULT '{}'::jsonb,
  baseline    JSONB NOT NULL DEFAULT '{}'::jsonb,
  passed      BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_eval_run_time_idx
  ON agent_kefu_eval_runs (created_at DESC);

-- ---------------------------------------------------------------------------
-- 行级安全：租户隔离下沉到数据库层，避免应用层一处漏写 WHERE 就横向越权。
-- current_setting('app.tenant_id', true) 未设置时返回 NULL → 策略拒绝全部行（fail-close）。
-- 所有读写必须通过 withTenant() 用 set_config($1, true) 在事务内绑定身份。
-- ---------------------------------------------------------------------------
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'agent_kefu_episodes',
    'agent_kefu_semantic_facts',
    'agent_kefu_fact_history',
    'agent_kefu_rag_documents',
    'agent_kefu_rag_chunks'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) '
      || 'WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      t || '_tenant_isolation', t
    );
  END LOOP;
END $$;

-- ============================================================================
-- 在线客服多 Agent 增补表（会话三层状态机 / 交接 / 委托 / 评测）
--
-- 说明：会话类表不做 RLS FORCE，原因是它们要被「跨会话」的巡检任务读写
--      （租约回收、SLA 扫描、队列对账），事务级 tenant 绑定会把巡检挡在门外；
--      RAG / 记忆 / 事实表仍保持 RLS FORCE（那里才是横向越权的真实风险面）。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 第一层：会话生命周期（业务可见、持久化）——坐席后台与报表读这一层
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_sessions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  channel        TEXT NOT NULL DEFAULT 'web',       -- web | app | miniapp
  current_state  TEXT NOT NULL DEFAULT 'ACTIVE',
  sub_state      TEXT NOT NULL DEFAULT '',          -- 单轮执行态（技术态镜像，便于看板）
  priority       TEXT NOT NULL DEFAULT 'P3',
  owner_seat     TEXT,                              -- 当前持有坐席
  lease_until    TIMESTAMPTZ,
  turn_count     INT NOT NULL DEFAULT 0,
  danger_flag    BOOLEAN NOT NULL DEFAULT false,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at      TIMESTAMPTZ,
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_sessions_tenant_idx
  ON agent_kefu_sessions (tenant_id, last_active_at DESC);
CREATE INDEX IF NOT EXISTS agent_kefu_sessions_state_idx
  ON agent_kefu_sessions (current_state, last_active_at);

-- ---------------------------------------------------------------------------
-- 事件溯源：who / when / from → to / trigger / 停留时长（不存 current_state 就算完）
-- event_id 幂等：ESCALATE_TRIGGER 重试不会给用户派两个坐席
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_session_events (
  id           BIGSERIAL PRIMARY KEY,
  session_id   UUID NOT NULL REFERENCES agent_kefu_sessions(id) ON DELETE CASCADE,
  tenant_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  event_id     TEXT NOT NULL DEFAULT '',
  from_state   TEXT NOT NULL,
  to_state     TEXT NOT NULL,
  trigger      TEXT NOT NULL,
  actor        TEXT NOT NULL DEFAULT 'agent',      -- agent | user | seat | janitor | admin
  detail       JSONB NOT NULL DEFAULT '{}'::jsonb,
  dwell_ms     INT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_kefu_session_event_idem_idx
  ON agent_kefu_session_events (session_id, event_id)
  WHERE event_id <> '';
CREATE INDEX IF NOT EXISTS agent_kefu_session_event_time_idx
  ON agent_kefu_session_events (session_id, created_at);

-- ---------------------------------------------------------------------------
-- 单轮执行记录：第三层（图 checkpointer）之外的人可读镜像
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_turns (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   UUID NOT NULL,
  trace_id     UUID NOT NULL,
  tenant_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  turn_no      INT NOT NULL,
  user_text    TEXT NOT NULL,
  answer       TEXT NOT NULL DEFAULT '',
  domains      TEXT[] NOT NULL DEFAULT '{}',
  agents       TEXT[] NOT NULL DEFAULT '{}',
  path         TEXT NOT NULL DEFAULT '',
  turn_state   TEXT NOT NULL DEFAULT 'SENT',
  ttft_ms      INT,
  latency_ms   INT,
  tokens       INT NOT NULL DEFAULT 0,
  cost_usd     NUMERIC(12,6) NOT NULL DEFAULT 0,
  citations    JSONB NOT NULL DEFAULT '[]'::jsonb,
  escalated    BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_turns_session_idx
  ON agent_kefu_turns (session_id, turn_no);
CREATE INDEX IF NOT EXISTS agent_kefu_turns_tenant_time_idx
  ON agent_kefu_turns (tenant_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 每个 Agent 的执行留痕（交接包 + 用量），供看板与成本放大分析
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_agent_runs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   UUID NOT NULL,
  trace_id     UUID NOT NULL,
  tenant_id    TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  role         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'ok',
  packet       JSONB NOT NULL DEFAULT '{}'::jsonb,
  tokens       INT NOT NULL DEFAULT 0,
  latency_ms   INT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_agent_runs_trace_idx
  ON agent_kefu_agent_runs (trace_id, created_at);

-- ---------------------------------------------------------------------------
-- 交接包：evidence_ids 单独一列（不可折叠字段），fidelity 由完整性断言写回
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_handoffs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   UUID NOT NULL,
  trace_id     UUID NOT NULL,
  tenant_id    TEXT NOT NULL,
  from_agent   TEXT NOT NULL,
  to_agent     TEXT NOT NULL,
  stage        TEXT NOT NULL DEFAULT '',
  packet       JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_ids TEXT[] NOT NULL DEFAULT '{}',
  fidelity     BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_handoffs_trace_idx
  ON agent_kefu_handoffs (trace_id, created_at);

-- ---------------------------------------------------------------------------
-- 升级工单：event_id 幂等 + 坐席租约 + 回队重试
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_escalations (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   UUID NOT NULL,
  tenant_id    TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  priority     TEXT NOT NULL DEFAULT 'P3',
  reason       TEXT NOT NULL,
  summary      TEXT NOT NULL DEFAULT '',
  evidence_ids TEXT[] NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL DEFAULT 'queued',    -- queued | claimed | resolved | abandoned
  seat_id      TEXT,
  lease_until  TIMESTAMPTZ,
  attempts     INT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at   TIMESTAMPTZ,
  resolved_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_kefu_escalation_idem_idx
  ON agent_kefu_escalations (session_id, event_id);
CREATE INDEX IF NOT EXISTS agent_kefu_escalation_queue_idx
  ON agent_kefu_escalations (status, priority, created_at);

-- ---------------------------------------------------------------------------
-- 复盘评测：每条会话结束后异步跑一次（不阻塞聊天链路）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_reviews (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  UUID NOT NULL,
  trace_id    UUID NOT NULL,
  tenant_id   TEXT NOT NULL,
  rubric      JSONB NOT NULL DEFAULT '{}'::jsonb,
  score       REAL,
  verdict     TEXT NOT NULL DEFAULT 'pass',
  objections  JSONB NOT NULL DEFAULT '[]'::jsonb,
  model       TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_reviews_time_idx
  ON agent_kefu_reviews (created_at DESC);

-- ---------------------------------------------------------------------------
-- 反馈镜像：LangSmith feedback 的本地副本（Smith 不可用时看板仍有数据）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_feedback (
  id         BIGSERIAL PRIMARY KEY,
  run_id     TEXT NOT NULL DEFAULT '',
  trace_id   UUID,
  key        TEXT NOT NULL,
  score      REAL,
  comment    TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL DEFAULT 'local',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_feedback_key_idx
  ON agent_kefu_feedback (key, created_at DESC);

-- ---------------------------------------------------------------------------
-- 业务工单：改地址 / 补偿 / 维修 / 物流核查等受限变更动作的落库凭证
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_kefu_service_tickets (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  session_id   UUID,
  trace_id     UUID NOT NULL,
  type         TEXT NOT NULL,             -- refund | address | compensation | repair | logistics
  order_id     TEXT NOT NULL DEFAULT '',
  amount       NUMERIC(12,2) NOT NULL DEFAULT 0,
  reason       TEXT NOT NULL DEFAULT '',
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'pending_approval',
  approver_id  TEXT,
  agent_id     TEXT NOT NULL DEFAULT 'orchestrator',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_kefu_service_tickets_tenant_idx
  ON agent_kefu_service_tickets (tenant_id, created_at DESC);
