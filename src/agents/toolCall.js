import { authorizeTool } from "../security/rbac.js";
import { maskPII } from "../security/pii.js";

/**
 * 子 Agent 的工具调用入口：**先过网关，再执行**。
 *
 * 注意这里的顺序：不是「先调工具，出错再检查」，而是「授权判定失败就根本不执行」。
 * 模型（或编排层）发出的 tool_call 只是请求，网关才是执行权的持有者。
 */
export async function safeInvokeTool({
  registry, name, args = {}, agentId, role = "user", delegation = null, approval = null, emit = null, maxChars = 6000,
}) {
  const auth = authorizeTool({ name, args, role, agentId, delegation, approval });
  if (auth.decision !== "allow") {
    await emit?.("toolGate", "tool_authorization", auth.decision,
      auth.decision === "deny" ? ["unauthorized_tool"] : ["high_risk_requires_approval"],
      { tool: name, agent: agentId, reason: auth.reason, args: auth.safeArgs });
    return { ok: false, auth, text: `[网关拒绝] ${name}: ${auth.reason}` };
  }
  const t = registry.get(name);
  if (!t) return { ok: false, auth: { decision: "deny", reason: "tool_missing" }, text: `[工具不可用] ${name}` };

  const started = Date.now();
  try {
    const out = await t.invoke(args);
    const masked = maskPII(String(out)).masked.slice(0, maxChars);
    await emit?.("executeTools", "tool_executed", "allow", [], {
      tool: name, agent: agentId, latencyMs: Date.now() - started, outChars: masked.length,
    });
    return { ok: true, auth, text: masked, latencyMs: Date.now() - started };
  } catch (err) {
    await emit?.("executeTools", "tool_failed", "degrade", ["tool_error"],
      { tool: name, agent: agentId, reason: err.message });
    return { ok: false, auth, text: `[工具失败] ${name}: ${err.message}`, error: err.message };
  }
}
