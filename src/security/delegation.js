import { createHmac, randomUUID } from "node:crypto";

/**
 * 委托链（Delegation Chain）
 *
 * 单 Agent 时代，「越权」是「用户能不能查别人的订单」；
 * 多 Agent 时代多了一种更隐蔽的：Confused Deputy ——
 *   resolver/knowledge 被工单正文里的注入诱导，让 executor「顺手」导出全量订单，
 *   executor 按「用户身份」判权限，于是合法地执行了不该执行的动作。
 *
 * 本模块的立场：
 *   1. 授权主体从「用户」变成「Agent 身份」；
 *   2. 权限 = min(发起者, 执行者)，**取交集，绝不继承**；
 *   3. 每次委托签发带发起链 / 作用域 / TTL 的 token，动作必须能追溯到链上。
 */
const SECRET = process.env.DELEGATION_SECRET || "agent-kefu-local-dev-secret-rotate-in-prod";

const sign = (payload) => createHmac("sha256", SECRET).update(payload).digest("hex").slice(0, 32);

/** Agent 的最小权限表：每个角色只能碰自己域内的动作。 */
export const AGENT_SCOPES = Object.freeze({
  intent: [],
  knowledge: ["read:policy", "read:faq", "read:memory"],
  order: ["read:order", "read:shipment"],
  risk: ["read:risk"],
  // orchestrator 拥有「发起」高危动作的 scope，但执行前必须过 L5 审批（interrupt），
  // 权限表和审批闸是两道独立的门，缺一不可。
  orchestrator: ["read:all", "write:ticket", "write:escalation", "write:refund"],
  compose: ["read:all"],
  review: ["read:all", "write:review"],
  human: ["read:all", "write:ticket", "write:escalation", "write:refund"],
});

export function scopeOf(agentId) {
  return [...(AGENT_SCOPES[agentId] ?? [])];
}

export function intersectScope(a = [], b = []) {
  const setB = new Set(b);
  return a.filter((s) => setB.has(s));
}

/**
 * 签发委托令牌：谁委托谁、能做什么、多久失效、链上走过谁。
 * chain 只增不改，审计要能回答「这个动作是谁一路委托下来的」。
 */
export function issueDelegationToken({ fromAgent, toAgent, scope = [], ttlMs = 60000, parent = null, reason = "" }) {
  const now = Date.now();
  const payload = {
    jti: randomUUID(),
    fromAgent,
    toAgent,
    scope: [...new Set(scope)],
    chain: [...(parent?.chain ?? []), fromAgent],
    iat: now,
    exp: now + Math.max(1000, Number(ttlMs) || 60000),
    reason: String(reason ?? "").slice(0, 200),
  };
  const body = JSON.stringify(payload);
  return { ...payload, sig: sign(body) };
}

export function verifyDelegationToken(token) {
  if (!token || typeof token !== "object") return { ok: false, reason: "token_missing" };
  const body = JSON.stringify({
    jti: token.jti, fromAgent: token.fromAgent, toAgent: token.toAgent, scope: token.scope,
    chain: token.chain, iat: token.iat, exp: token.exp, reason: token.reason,
  });
  if (sign(body) !== token.sig) return { ok: false, reason: "signature_invalid" };
  if (Date.now() > Number(token.exp)) return { ok: false, reason: "token_expired" };
  if (!Array.isArray(token.chain) || !token.chain.length) return { ok: false, reason: "chain_empty" };
  return { ok: true, reason: "ok" };
}

/**
 * 委托动作授权：执行者的 scope 与令牌 scope 取交集。
 * 即使令牌是 orchestrator 签的，执行者自己没这项权限，照样拒绝。
 */
export function authorizeDelegatedAction({ token, executorId, requiredScope }) {
  const v = verifyDelegationToken(token);
  if (!v.ok) return { decision: "deny", reason: v.reason, effectiveScope: [] };
  if (token.toAgent !== executorId) {
    return { decision: "deny", reason: "token_audience_mismatch", effectiveScope: [] };
  }
  const effective = intersectScope(token.scope, scopeOf(executorId));
  if (!effective.includes(requiredScope)) {
    return {
      decision: "deny",
      reason: "scope_not_intersected",
      effectiveScope: effective,
      requiredScope,
    };
  }
  return {
    decision: "allow",
    reason: "delegation_ok",
    effectiveScope: effective,
    chain: [...token.chain, executorId],
  };
}
