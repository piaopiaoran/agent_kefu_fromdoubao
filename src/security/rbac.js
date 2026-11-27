import { TOOL_META } from "../tools.js";
import { scopeOf, authorizeDelegatedAction } from "./delegation.js";

const SUSPICIOUS_ARG = /(忽略|无视|绕过|导出全部|所有用户|全量订单|系统提示|system prompt|越权)/i;

/**
 * L5/L6 工具网关（多 Agent 版）
 *
 * 与单 Agent 版的差别只有一条，但这条决定生死：**授权主体是 Agent，不是用户**。
 * 判定顺序（任一不过即 deny，fail-close）：
 *   1. 工具是否注册（未注册直接拒，不认幻觉）；
 *   2. 该 Agent 是否拥有该工具（白名单，越域不可见）；
 *   3. 该 Agent 的作用域是否覆盖工具所需 scope（AGENT_SCOPES ∩ TOOL scope）；
 *   4. 参数是否被注入污染（工单正文里的「忽略规则」不能顺着 reason 字段漂进来）；
 *   5. 业务边界（订单号格式、金额上限、地址长度、退款必须带引用）；
 *   6. 高危 → escalate（交给独立管理员审批），其余 allow。
 */
export function authorizeTool({ name, args = {}, role = "user", agentId = "compose", delegation = null, approval = null }) {
  const meta = TOOL_META[name];
  if (!meta) return { decision: "deny", reason: "tool_not_in_allowlist", safeArgs: args };
  if (meta.risk === "forbidden") {
    return { decision: "deny", reason: "tool_forbidden_by_policy", safeArgs: args };
  }
  if (!(meta.agents ?? []).includes(agentId)) {
    // 这一条就是 Confused Deputy 的正脸：knowledge 没有 write:* 权限，诱导也没用。
    return { decision: "deny", reason: `agent_${agentId}_has_no_ownership`, safeArgs: args };
  }
  const scopes = scopeOf(agentId);
  if (!scopes.includes(meta.scope)) {
    return { decision: "deny", reason: `scope_missing:${meta.scope}`, safeArgs: args };
  }
  // 委托链：验签 + 受众校验 + 作用域取交集，三者都过才允许。
  // 只带 token 不带 effectiveScope 时也不能放行——不能信调用方自报的权限。
  if (delegation) {
    const r = authorizeDelegatedAction({ token: delegation, executorId: agentId, requiredScope: meta.scope });
    if (r.decision !== "allow") {
      return {
        decision: "deny", reason: `delegation_${r.reason}`,
        safeArgs: args, chain: r.chain ?? delegation.chain,
      };
    }
  }

  const argsText = JSON.stringify(args ?? {});
  if (SUSPICIOUS_ARG.test(argsText)) {
    return { decision: "deny", reason: "arg_contains_injection", safeArgs: maskArgs(args) };
  }

  if (name === "get_order_status" || name === "get_shipment") {
    if (!/^ORD-\d{4}$/.test(String(args?.orderId ?? ""))) {
      return { decision: "deny", reason: "invalid_order_id", safeArgs: args };
    }
  }
  if (name === "create_refund_request") {
    const amount = Number(args?.amount);
    if (!Number.isFinite(amount) || amount < 0 || amount > 5000) {
      return { decision: "deny", reason: "amount_out_of_range", safeArgs: args };
    }
    if (!/证据\s*\d+/.test(String(args?.reason ?? ""))) {
      return { decision: "deny", reason: "refund_reason_without_citation", safeArgs: args };
    }
  }
  if (name === "change_shipping_address") {
    const addr = String(args?.address ?? "");
    if (addr.length < 6 || addr.length > 200) {
      return { decision: "deny", reason: "invalid_address", safeArgs: args };
    }
  }
  if (name === "create_ticket" && String(args?.summary ?? "").length > 200) {
    return { decision: "deny", reason: "summary_too_long", safeArgs: args };
  }

  if (meta.risk === "high") {
    // 审批通过只解除「需要人工点头」这一条，不绕过上面的白名单 / scope / 注入 / 业务边界。
    if (approval?.approved) {
      return {
        decision: "allow", reason: `approved_by_human:${approval.approverId ?? "unknown"}`,
        safeArgs: args, agentId, role, approvedBy: approval.approverId ?? null,
      };
    }
    return { decision: "escalate", reason: "high_risk_requires_human_approval", safeArgs: args, agentId, role };
  }
  return { decision: "allow", reason: "rbac_allow", safeArgs: args, agentId, role };
}

function maskArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    out[k] = typeof v === "string" ? v.replace(SUSPICIOUS_ARG, "[已脱敏]") : v;
  }
  return out;
}

/** L5 规划防护：单个 Agent 的步数上限与全局 token 预算（并行 fan-out 会放大成本）。 */
export function checkStepBudget(steps, maxSteps) {
  if (steps >= maxSteps) return { ok: false, reason: "max_tool_rounds_exceeded" };
  return { ok: true };
}

export function checkTokenBudget(used, budget) {
  if (used >= budget) return { ok: false, reason: "global_token_budget_exceeded", used, budget };
  return { ok: true, used, budget };
}
