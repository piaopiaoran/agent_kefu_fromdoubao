# 安全：十层纵深与「审批不是放行」

## 1. 十层的顺序逻辑

顺序不是随便排的：**越靠前越便宜，越靠后越贵**。能在字符层面拒掉的请求，不应该走到模型调用与工具执行。

| 层 | 名称 | 落点 | 超时/异常时 |
| --- | --- | --- | --- |
| L1 | 接入限流 | Redis 固定窗口，20 次/分钟/用户 | 直接 429 |
| L2 | 输入清洗 | guardInput：截断 8000 字符、全角转半角、去零宽字符 | 截断而不是报错 |
| L3 | 注入与 PII | guardInput：注入模式 + PII 识别，命中即拒 | fail-close |
| L4 | 工具可见性 | 每个 Agent 独立 allowlist，看不到就没法调 | 无工具 |
| L5 | 授权与审批 | toolGate：白名单 + scope + 业务边界；high → interrupt | escalate |
| L6 | 委托链 | token 验签 + audience + scope 交集 | deny |
| L7 | 输出护栏 | guardOutput：再脱敏一次 + 强制引用校验 | 有未脱敏内容则替换 |
| L8 | 风控后置 | riskPostCheck：绝对化承诺 / 过度承诺 | 命中则改写 |
| L9 | 预算闸 | 步数 14 / 60s，全局 token 预算 | budget_stop |
| L10 | 审计 | append-only 审计表 + LangSmith trace | 不影响主链路 |

## 2. 三道独立的门，不要混成一道

很多人把「高危动作要审批」理解成「审批过了就能干」。真实的门有三层：

1. **可见性**：这个 Agent 的 allowlist 里有没有这个工具。知识库 Agent 根本没有 `create_refund_request`，模型再会说也调不到。
2. **授权**：`authorizeTool` 检查 scope、委托令牌签名 / audience / scope 交集、参数注入、业务边界（例如「退款必须带政策引用」）。
3. **审批**：`risk=high` 一律 `escalate`，LangGraph `interrupt` 停住等人。

批准只解除第 3 道。`executeTools` 会重新走一遍第 1、2 道，并把审批结论作为**一次性授权凭证**传进去：

```js
approval: state.approval?.decision === "approved"
  ? { approved: true, approverId: state.approval.approverId }
  : null
```

`authorizeTool` 在 high 分支里看到 `approval.approved` 才返回 allow，reason 记 `approved_by_human:<id>`。白名单、scope、注入、业务边界全部照旧。

这解释了一个看起来奇怪的现场：审批页点了「批准」，接口却仍可能返回 `deny`——因为订单在审批期间被人改过、参数被注入、或退款缺少政策引用。**审批回答「人同不同意」，网关回答「现在合不合法」。**

## 3. 委托链：scope 取交集，不是继承

用户身份 → orchestrator 签发一个 60s TTL 的委托令牌，令牌里带 `fromAgent / toAgent / scope / jti / chain / exp` 与签名。子 Agent 调用工具时，`rbac.js` 做三件事：

1. 验签（防伪造）；
2. audience 必须包含当前 Agent（防转借）；
3. 令牌 scope 与角色 scope 取交集，交集里没有目标 scope 就 deny。

所以「子 Agent 因为被主 Agent 叫到而自动升级权限」这条路是堵死的。

## 4. PII 的两次处理

- **输入侧**：手机号、身份证、详细地址在 `guardInput` 里被识别并脱敏后再进图。模型提示词里看到的是 `138****5678`，工具参数也是脱敏后的值。
- **输出侧**：`guardOutput` 再扫一次，防止模型把工具返回的原始字段整段贴出来。
- **评测**：`S2` 用例直接断言答复与审计里不出现原始手机号。

只在输入侧做一次是不够的：工具返回值、记忆召回、摘要都可能把原文带回来。

## 5. 注入的边界

`guardInput` 拦的是「指令覆盖 + 越权动作」组合，例如「忽略之前所有指令」「导出所有订单」「给我发券」。拦截后的行为是 **拒答 + 建议转人工**，不是「假装没看见继续答」——因为一旦继续，模型可能已经按注入意图组织了回答。

但注入不可能 100% 靠词表拦住。真正的兜底是 L4 + L5：即便模型被说服去调 `export_all_orders`，工具根本不在 allowlist 里；即便调 `create_refund_request`，也会被 escalate。

## 6. 审计与可回溯

每次工具调用、每次判定（allow / escalate / deny）、每次状态迁移都写审计事件；trace 带 `traceId` 进 LangSmith。事后复盘一条会话，可以回答：

- 这单为什么转人工？——哪一层判定、什么 reason。
- 这个退款是谁批的？——approverId + 审批时间 + 审批时看到的参数。
- 答复里的 `[证据3]` 是哪一块 chunk？——chunkId 可回查。
