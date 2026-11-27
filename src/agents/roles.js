/**
 * 角色注册表：前端「协作流水线」直接读这份定义渲染，
 * 保证「文档里写的角色」和「跑起来的角色」是同一份数据，不会两张皮。
 */
export const AGENT_ROLES = Object.freeze({
  orchestrator: {
    id: "orchestrator", label: "工单与调度 Agent", short: "调度",
    duty: "维护会话状态、派单、并行 fan-out、仲裁冲突、看护 SLA 与全局预算",
    cannot: "不产出业务结论",
    tools: ["create_ticket", "create_refund_request", "change_shipping_address", "escalate_to_human"],
    input: "意图 + 风控前置结论",
    output: "派单计划 + 合并后的交接包",
    color: "#f59e0b",
  },
  intent: {
    id: "intent", label: "意图识别 Agent", short: "分诊",
    duty: "意图分类、优先级定级、情绪识别、路由分发",
    cannot: "不查政策、不查订单、不做承诺",
    tools: [],
    input: "用户原话 + 风控信号",
    output: "domain 列表 + priority + 置信度",
    color: "#38bdf8",
  },
  knowledge: {
    id: "knowledge", label: "知识库问答 Agent", short: "知识库",
    duty: "双路召回 + RRF + 精排，产出可回溯的证据块与证据编号",
    cannot: "不查订单、不下资金结论",
    tools: ["search_knowledge", "recall_memory"],
    input: "政策类子问题",
    output: "交接包：claim + evidenceIds + citations",
    color: "#34d399",
  },
  order: {
    id: "order", label: "订单业务 Agent", short: "订单",
    duty: "只读查询订单与物流，按签收时间计算售后窗口，产出结构化事实",
    cannot: "不能改地址、不能退款、不能碰别的租户的订单",
    tools: ["get_order_status", "get_shipment"],
    input: "订单号 / 物流诉求",
    output: "交接包：状态事实 + daysSinceSigned + 窗口判定",
    color: "#a78bfa",
  },
  risk: {
    id: "risk", label: "情绪与风控 Agent", short: "风控",
    duty: "独立链路：前置拦截投诉/资金争议/账号风险，后置校验绝对化承诺与违规表述",
    cannot: "不改业务结论，只拦截与升级",
    tools: [],
    input: "用户原话 / 候选答复",
    output: "风险等级 + 优先级 + 拦截或放行",
    color: "#f87171",
  },
  compose: {
    id: "compose", label: "答复官（编排层）", short: "答复",
    duty: "把多个交接包合成一段人话，强制引用证据，处理未知与转人工口径",
    cannot: "不能自行编造订单号/金额/政策条款",
    tools: ["search_knowledge"],
    input: "全部交接包",
    output: "最终答复 + 引用编号",
    color: "#e879f9",
  },
  review: {
    id: "review", label: "复盘评测 Agent", short: "复盘",
    duty: "会话结束后异步跑 rubric，回写分数、异议与 LangSmith feedback",
    cannot: "不参与实时应答，不阻塞用户",
    tools: [],
    input: "完整会话流水 + 交接包",
    output: "rubric 分数 + 异议清单",
    color: "#94a3b8",
  },
  human: {
    id: "human", label: "人工坐席", short: "坐席",
    duty: "接管会话、审批高危动作、决定结单或交还 Agent",
    cannot: "不能审批自己发起的动作",
    tools: [],
    input: "升级工单 + 会话摘要",
    output: "人工答复 / 审批结论",
    color: "#fbbf24",
  },
});

/** 前端「权限矩阵」tab 的数据源：谁能拿哪个工具、风险等级、需不需要审批。 */
export function permissionMatrix(TOOL_META) {
  return Object.entries(TOOL_META).map(([name, meta]) => ({
    name,
    risk: meta.risk,
    scope: meta.scope,
    agents: meta.agents ?? [],
    desc: meta.desc,
    approval: meta.risk === "high" ? "人工审批（发起人不能自批）" : meta.risk === "forbidden" ? "永久禁止" : "放行",
  }));
}
