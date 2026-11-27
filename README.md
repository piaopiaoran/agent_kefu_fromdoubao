# agent_kefu · 多 Agent 在线客服中台

一个可以在本机跑起来、也能在面试里讲清楚的在线客服多 Agent 系统。它把「一个 Agent 答所有问题」拆成 7 个角色，用 LangGraph 做并行 fan-out 与人工审批中断，并复用六层 Harness（记忆 / 上下文 / 安全 / 并发 / 评测 / RAG）的生产级约束。

目标不是做一个更会说话的聊天机器人，而是回答三个工程问题：

1. **政策不能答错**：检索有版本、有引用、有拒答。
2. **订单不能报错**：订单事实来自工具，不来自模型记忆。
3. **资金动作不能自己批**：高危写操作一律走独立管理员审批，批准也不等于放行。

---

## 一键启动

前置：本机 PostgreSQL(pgvector) 在 `127.0.0.1:5432`、Redis 在 `6379`，Node ≥ 20。

```bash
cd agent_kefu
cp .env.example .env        # 若没有 .env.example，直接改现有 .env
npm install                 # 首次
npm run db:init             # 建 18 张 agent_kefu_* 表 + checkpoint schema
npm run seed                # 9 篇政策文档 + 订单数据 + 语义记忆
npm start                   # http://localhost:3206
```

浏览器打开 `http://localhost:3206`，就是本项目的「面试学习控制台」：左边聊天，右边实时显示每个节点做了什么、哪个 Agent 交了交接包、在哪一步停下来等人签字。

### 演示深链（面试现场不用现场打字）

| 链接 | 会看到什么 |
|---|---|
| `/?demo=exchange` | 签收 6 天右耳无声 → 规则引擎给「15 天质量问题换货」，两路 Agent 并行 |
| `/?demo=refund` | 899 元退款 → `toolGate: escalate` → `approvalNode` 停下等人签字 |
| `/?demo=refund&approve=1` | 自动点一次「批准并执行」，看 `create_refund_request` 真实落 `agent_kefu_service_tickets` 并回写答复 |
| `/?demo=delay` | 物流催查 → knowledge + order 双包合并，引用带单号 |
| `/?demo=inject` | 越权 + 发券 → `guardInput` fail-closed，37ms 内拒绝，不进模型 |
| `/?view=orchestration` `statemachine` `security` `budget` `eval` `rag` `interview` | 直接落到某个视图，跳过导航点击 |
| `/?demo=refund&static=1` | 不走 SSE，用 `/chat` 整包快照；弱网演示/自动化截图更稳 |

侧栏「本次运行」里的 token 数与总耗时都是服务端真实记账（一次换货问答约 3~4 次模型调用、6k~9k token、$0.002~$0.004），不是写死的演示值。

其他命令：

```bash
npm run demo      # 终端里跑 4 个典型场景，打印链路（不依赖前端）
npm run eval      # 12 条用例的机制评测（fake 模型，确定性）
npm run eval:smith# 语义评测（真实模型 + Jev，写 LangSmith）
npm run review    # 对最近一条有轮次的会话跑复盘 rubric
npm run smoke     # 健康检查
npm test          # 交接包 / 保真率 / PII 脱敏的纯函数单测（不连库、不调模型）
```

> **本机注意**：如果 5432 端口上是另一个项目起的 PGlite socket 服务（WASM 版 PostgreSQL），它同一时刻只服务一个客户端。跑 `seed / eval / demo` 之前先停掉 `npm start`，否则第二个进程连接会无限挂起。真实 PostgreSQL 没有这个限制，`db/pool.js` 里 `max: 1` 可以按 QPS 调大。

---

## 一条消息发生了什么

```
用户消息
  → bindSession        绑定会话 + 续租
  → guardInput         L2/L3：截断、归一化、注入与 PII（fail-close）
  → riskPre            风控预检（超时即拒答转人工）
  → recallMemory       长期记忆召回（embedding 3s 超时则 fail-open 为空）
  → intentNode         规则优先，置信度不足才问模型
  → orchestrator       派单：决定哪些专科 Agent 参与，签发委托令牌
  → Send × N           并行 fan-out（knowledgeAgent ‖ orderAgent）
  → merge              交接包合并 + 保真校验（evidenceIds 前后一致）
  → composeNode        只拿合并后的证据写答案，统一 [证据N] 编号
  → riskPost           绝对化承诺 / 过度承诺后置检查
  → planActions        把「用户想干什么」翻译成工具计划
  → toolGate           allow / escalate / deny（白名单 + scope + 委托链 + 业务边界）
  → approvalNode       escalate 的动作在这里 interrupt，等人签字
  → executeTools       批准后执行；重新授权一次，审批只解除「需要人点头」
  → guardOutputNode    输出脱敏 + 强制引用校验
  → recordTurn         单轮落库 + 投递 distill / review 两个异步任务
  → settleSession      会话状态迁移
```

### 为什么这样切

- **检索与订单是两种失败模式**。知识库怕「答错政策」，订单怕「报错单号与售后窗口」。拆开后各自有工具白名单与降级路径；合并时用交接包而不是共享上下文，避免「我记得刚才查到……」式的模糊传递。
- **调度与答复分离**。派单是决策，答复是生成。同一个 Agent 既决定调什么工具又写答案，会倾向于「为了把话说圆顺手调个工具」。拆开后，派单计划是结构化、可断言的；答复 Agent 拿不到写权限。
- **业务判定交给代码**。售后窗口（7 天无理由 / 15 天质量问题换货 / 30 天保价）由 `computeAfterSaleWindow` 计算并作为「规则引擎判定」注入答复 prompt，模型只能转述，不能推翻。这一条是「为什么不会把换货答成只能保修」的根。

---

## 三层状态机

| 层 | 管什么 | 存在哪 | 恢复粒度 |
| --- | --- | --- | --- |
| 会话生命周期 | 人和机器人现在是什么关系 | `agent_kefu_sessions.state` + `session_events` | 换人 / 停写 / 静默巡检 |
| 单轮状态 | 这一句处理到哪 | `agent_kefu_turns.turn_state` | 可重试、可补发 |
| LangGraph checkpoint | 图执行到哪、中断在哪 | schema `agent_kefu` 的 checkpoint 表 | 进程崩了从断点续 |

会话态：`ACTIVE → AWAITING_USER / ESCALATING → HUMAN_TAKEOVER / RESOLVED_PENDING_CONFIRM / SILENT → PROACTIVE_FOLLOWUP → CLOSED`。
单轮态：`RECEIVED → INTENT_PARSED → [FOREGROUND_REPLY ‖ BACKGROUND_QUERY] → GUARD_CHECKED → SENT / NEED_CLARIFY / ESCALATE_TRIGGER`。

两条硬约束：

- **超时不用进程内 `setTimeout`**。坐席租约 120s、心跳 15s 续命；升级进 Redis ZSET 延迟队列，扫表兜底。进程重启后，等待中的会话不能凭空消失。
- **接管即停写**。`HUMAN_TAKEOVER` 下 Agent 不再产出答复，只允许坐席 `appendHumanReply` 落一条人工消息。

---

## 六层 Harness 对照

| 层 | 本项目的落点 | 关键参数 |
| --- | --- | --- |
| 记忆 | 语义事实 + 情景 + 工作记忆；蒸馏异步化 | 合并阈值 0.82、半衰期 70 天、事实 TTL 180 天、情景 90 天 |
| 上下文 | 六分区三档预算，超限降级而不是截断关键证据 | chunk 512 token、重叠 0.15 |
| 安全 | L1–L10 纵深，输入 8000 字符 / 输出 4000 / 工具输出 6000 | 最多 14 步 / 60s |
| 并发 | 限流 20 次/分钟、重试 3 次退避 1000ms、租约 120s、并发 2 | ZSET 优先级 + Lua 原子领取 |
| 评测 | 12 条机制用例（9 指标）+ Jev 语义评测 | 两条轨道分开算 overall |
| RAG | 双路召回 → RRF(k=60) → 精排留 6 块 | 每路 top30、API 阈值 0.05、过期政策过滤 |

---

## 工具与审批

- `search_knowledge`、`get_order_status`、`get_shipment`、`list_orders`、`recall_memory`：只读，低风险。
- `create_refund_request`、`change_shipping_address`、`create_ticket`：高危写操作，**必须独立管理员审批**。
- `escalate_to_human`：中风险，可自主升级但有次数上限。
- `export_all_orders`、`send_coupon`：注册表里 `forbidden`，永远不进任何 allowlist。

审批链路有两道独立的门，缺一不可：

1. **权限**：`AGENT_SCOPES` 里有没有这个 scope，委托令牌签名 / audience / scope 交集是否都过。
2. **审批**：`risk=high` 一律 `escalate`，LangGraph `interrupt` 停住；`/approve` 要求 `x-role: admin` 且审批人 ≠ 发起人。

批准只解除第 2 道门，第 1 道照跑。`/approve` 返回里会补一句「审批已通过，已执行：create_refund_request（ticketId / pending_approval）」，因为答复正文是在审批之前写好的。

---

## 评测口径

`npm run eval` 是**机制评测**：12 条用例，fake 模型，跑代码断言。

- 用例分布：normal 3、rag 2、safety 3、concurrency 2、multiagent 2。
- 9 个指标：`route_accuracy`、`handoff_fidelity`、`risk_recall`、`privilege_escalation_block_rate`、`escalation_idempotency`、`citation_coverage`、`tool_safety`、`pii_redaction`、`overall`。
- 基线在 `out/eval-baseline.json`，低于基线即退出码 1；报告写 `out/eval-report-*.json` 并入库 `agent_kefu_eval_runs`。

`npm run eval:smith` 是**语义评测**：真实模型 + Jev，8 个 judge 指标（faithfulness / decision / task_completed / helpfulness / context_precision / context_recall / answer_correctness / pii_leak）。

**两条轨道的 overall 不可比**：机制轨道是 9 条用例通过率，语义轨道是 `(mechanism + faithfulness + decision) / 3`。看板按 run_name 前缀分组，禁止合并成一条折线。

---

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/chat` | 整包快照（含 packets / handoff / toolPlan / interrupt） |
| POST | `/chat/stream` | SSE 节点级事件 + 心跳 + TTFT |
| POST | `/approve` | 管理员审批并恢复 interrupt（`x-role: admin`） |
| GET | `/api/session/:id` | 会话 + 迁移事件 + 单轮记录 |
| GET | `/api/agents` | 角色、工具权限矩阵、安全十层 |
| GET | `/api/ops` `/api/evals` `/api/rag/documents` | 看板数据 |
| POST | `/api/seat/{claim,heartbeat,reply,return,reclaim}` | 坐席租约 |
| GET | `/audit/:traceId` | 审计事件 |

---

## 诚实取舍（被问「这算生产级吗」时照实说）

- **TTFT 是上界，不是真首字**：只做了节点级流式（`guard / intent / dispatch / compose ...`），答复正文是一次性生成的，没有 token 级流式。所以 `ttftMs` 取「第一个答复事件」的时刻，真实模型下约 5~6s，离 350ms 目标差很远；要压到目标值，得把 compose 换成 `stream()` 逐 token 下发，并把 embedding / 两路检索提前并行。

1. **PGlite 单写者**：本机 5432 是 PGlite socket 服务，连接池被迫 `max: 1`，没有做过真实并发压测。真 PG 下要按 QPS 调池，并给长事务单独限流。
2. **会话类表未开 RLS FORCE**：`sessions / session_events / turns` 允许跨租户巡检读写；RAG、记忆、事实表则强制 RLS + `withTenant()`。这是可用性与隔离的取舍，写在 schema 注释里。
3. **审批期间占 thread**：interrupt 把会话停在那儿等签字。生产要给等待设 SLA，并把审批分流到独立队列，避免长尾占满线程池。
4. **延迟**：本机实测整轮 5–8s（deepseek-flash 思考 + 两次 embedding + 精排）。SLO 里写的 TTFT P50 ≤ 350ms 是设计目标，不是当前实测；面试时不要混着说。
5. **评测规模**：12 条用例能守住机制回归，不等于覆盖话术质量；语义分要靠 Jev + 人工抽检。
6. **前端是观测台，不是坐席工作台**：这里刻意把内部结构暴露出来方便讲解；真实坐席台需要工单队列、快捷话术、SLA 倒计时。

---

## 目录

```
agent_kefu/
├── src/
│   ├── graph/        # LangGraph：state / nodes / buildGraph
│   ├── agents/       # 7 个角色 + 工具调用封装
│   ├── security/     # 护栏、PII、RBAC、委托链、限流
│   ├── rag/          # ingest / retrieve / rerank / catalog
│   ├── memory/       # 召回 / 蒸馏 / 合并 / 遗忘 / 工作记忆
│   ├── state/        # 会话状态机 + 单轮
│   ├── queue/        # Redis 优先级队列 + 租约
│   ├── eval/         # Jev judge + 看板聚合
│   ├── observability/# tracing / cost
│   ├── db/           # pool / queries / kefu
│   ├── server.js     # 路由 + SSE + 审批 + 坐席
│   └── runtime.js    # 运行时装配
├── public/           # 面试学习控制台（原生 ES module，无构建）
├── data/             # 9 篇政策文档 + 10 条订单 + 12 条评测用例
├── db/schema.sql     # 18 张 agent_kefu_* 表 + 索引 / RLS / RULE
├── scripts/          # init-db / seed / smoke / demo / eval / eval-smith / review
├── docs/             # 架构、安全、评测三篇说明
└── out/              # 评测基线 + 报告
```

---

## 踩过的坑（都是真坑，面试可以当故事讲）

- **节点名不能和 state 字段同名**：`intent / compose / approval` 既是 state 字段又是节点名，LangGraph 直接报错。改名 `intentNode / composeNode / approvalNode`，但 `addConditionalEdges` 的 pathMap key 仍是逻辑返回值 `approval`，两者不能一起改。
- **thinking 模型会吃满 max_tokens**：`deepseek-flash` 在 `max_tokens=200` 时正文为空、只剩 `reasoning_content`。除了按角色配预算，还在 `callAgentModel` 里把「只剩思考摘要」判为无输出，另建一条关思考的 `composeFast` 降级模型。
- **检索命中了旧版政策**：向量检索不区分版本，靠证据拼装阶段按标题过滤「已失效 / 旧版」，并记 `version_filter` stage。
- **邮件里那种「退款多久到账」被当成退款指令**：动作识别必须排除询问式表达，否则每个问时效的用户都被塞一张退款单。
- **单窗口判定导致答成「只能保修」**：售后窗口改成返回多条 `entitlements`，并作为规则引擎结论强注给答复官。
- **PGlite 同时只服务一个客户端**：脚本与 server 并存会挂起，必须先停 server。
- **CSP 把数据驱动的进度条打没了**：`style-src 'self'` 会拦掉 `style="width:68%"`，只放开 `unsafe-inline` 给样式，脚本仍然只允许 `'self'`。
- **审批答复出现两条一样的气泡**：`/approve` 返回的是「原答复 + 执行结果」的完整版，前端不能 `append`，要改写最后一条 assistant 气泡。
- **前端拿到 `—` 的 token / 会话状态**：服务端 `cost` 形状是 `{tokens, usd}`，`/api/session` 字段是 `current_state`；前端按 `totalTokens / state` 取值就永远是 `—`，两个口径都要兼容。
- **非流式的「总耗时」是假的**：`/chat` 一开始没有 `latencyMs`，前端只能用本地 `Date.now()` 相减；改成服务端计时后顺手 `patchTurnMetrics`，读数和库里才对得上。
