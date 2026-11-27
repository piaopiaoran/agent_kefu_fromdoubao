# 架构：一条消息如何在 7 个角色之间流转

## 1. 为什么不是一个 Agent

单体 Agent 在客服场景有三种典型事故：

- **政策答错**：模型把 2025 旧版退换货规则和现行规则混在一起答，且没有引用可回溯。
- **订单报错**：模型凭记忆编一个订单状态或金额，用户拿着错误信息去投诉。
- **资金越权**：模型自己决定「给他退了吧」，而退款是需要人签字的动作。

这三种事故的防线完全不同：第一种靠检索质量与版本过滤，第二种靠工具事实，第三种靠确定性权限与审批。把三件事塞进一个 prompt，等于让一段自然语言同时承担检索、数据库和权限系统的职责，必然失守。

拆分的依据不是「角色扮演」，而是**失败模式与权限边界**：

| 角色 | 只做什么 | 绝不做什么 | 工具 |
| --- | --- | --- | --- |
| 意图识别 intent | 域分类、优先级、情绪 | 查政策 / 查订单 / 承诺 | 无 |
| 知识库 knowledge | 双路召回、精排、证据整理 | 查订单、下资金结论 | search_knowledge, recall_memory |
| 订单 order | 订单与物流事实、售后窗口计算 | 改地址、退款、跨租户 | get_order_status, get_shipment, list_orders |
| 风控 risk | 前置拦截、后置承诺检查 | 改业务结论 | 无 |
| 调度 orchestrator | 派单、合并、预算看护 | 写业务结论 | create_ticket, create_refund_request, change_shipping_address, escalate_to_human |
| 答复 compose | 把交接包合成人话、统一引用 | 编订单号 / 金额 / 条款 | search_knowledge |
| 复盘 review | 异步 rubric、写反馈 | 参与实时应答 | 无 |

## 2. 交接包：并行 Agent 之间的唯一合同

并行最怕的不是慢，而是「谁的结论算数说不清」。因此专科 Agent 之间不共享对话上下文，只交一份结构化交接包：

```js
{
  v, id, agentId, role, claim, detail,
  evidenceIds: [...],                  // 证据 chunk id
  citations: [{ chunkId, docTitle, snippet, score }],
  toolCalls: [...], confidence, costTokens, latencyMs,
  stage, needsEscalation, riskFlags, meta, at
}
```

合并时做**保真校验**：`evidenceIds` 在交接前后必须集合一致，缺失或凭空多出都算 fidelity=false，降置信度并打风险标记。这一步是「并行不产生幻觉串台」的机械保证，而不是靠再问一遍模型「你确定吗」。

## 3. 并行 fan-out 的实现

`orchestrator` 产出派单计划后，用 LangGraph 的 `Send` 并行分发，`merge` 作为 join 点。每个分支只写 reducer 字段（`packets` / `agentRuns`），不覆盖彼此。

```js
return plan.map((a) => new Send(a.id === "knowledge" ? "knowledgeAgent" : "orderAgent", {
  ...state, subtask: a.subtask,
}));
```

并行带来的两个约束：

- **预算**：每个 Agent 有独立 maxTokens 与步数；全局还有 `AGENT_GLOBAL_TOKEN_BUDGET`。超预算时 orchestrator 直接 `budget_stop`，不继续烧。
- **thinking 成本**：deepseek-flash 是思考模型，答复保留 thinking，其余角色关闭（`modelKwargs: { thinking: { type: "disabled" } }`），否则首字延迟会被思考拖死。

## 4. 三张状态表的分工

| 层 | 回答的问题 | 典型用途 |
| --- | --- | --- |
| 会话生命周期 | 这个人和机器人现在什么关系 | 人工接管停写、静默巡检、主动跟进 |
| 单轮状态 | 这一句处理到哪一步 | 失败重试、补发、统计卡点 |
| checkpoint | 图执行到哪个节点、中断在哪 | 进程崩溃恢复、审批恢复 |

三者不能互相替代：单轮状态无法表达「整条链停写」，checkpoint 无法表达「用户已静默 10 分钟该主动跟进」。

## 5. 事件溯源与幂等

- 所有会话状态迁移写 `agent_kefu_session_events`（from → to + 触发原因），append-only。
- 升级事件带 `event_id`，`agent_kefu_escalations` 上有 `UNIQUE (session_id, event_id)` + `ON CONFLICT DO NOTHING`：重复投递不会产生第二张升级单。
- 坐席领取用 `FOR UPDATE SKIP LOCKED` + 租约，多副本下也只有一个坐席能拿到同一单。

## 6. 降级矩阵

| 故障 | 动作 | 方向 |
| --- | --- | --- |
| 检索超时 / 无结果 | FAQ 直答 + 明示「仅供参考」 | fail-open |
| 答复模型超时 | 用已合并证据给摘要 + 引用 | fail-open |
| 订单 API 超时 | 不猜状态，转工单并给时限 | fail-close（不承诺） |
| 风控预检超时 | 拒答 + 转人工 | fail-close |
| embedding 超时（3s） | 退回关键词路召回，记 degradation | fail-open + 告警 |
| 人工长时间未接 | 按 SLA 再升级 + 告知等待时长 | 升级 |

原则：**任何一条路超时，都必须有明确的去处**，不允许出现「转圈然后什么都没有」。

## 控制台实拍

![退款审批：interrupt 停下、人工签字后真实执行 create_refund_request](screenshots/01-approval.png)

![编排与权限：一张图看 19 个节点 + 7 个角色的 scope](screenshots/02-orchestration.png)
