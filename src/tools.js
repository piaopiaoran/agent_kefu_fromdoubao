import { readFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { maskPII } from "./security/pii.js";
import { insertServiceTicket } from "./db/kefu.js";
import { recallMemories } from "./memory/recall.js";
import { retrieveEvidence } from "./rag/retrieve.js";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
let orderCache = null;

async function orders() {
  if (!orderCache) orderCache = JSON.parse(await readFile(join(dataDir, "orders.json"), "utf8"));
  return orderCache;
}

export const ACTIVE_ORDER_STATUS = Object.freeze(["待发货", "已发货", "运输中", "派送中", "已签收", "已完成", "已关闭"]);

/**
 * 工具注册表：risk 决定 L5/L6 审批策略，agents 决定「谁能拥有这个工具」。
 *
 * 关键立场与单 Agent 版一脉相承，只是把「角色」从用户扩展成 Agent：
 *   - 模型看到 tool_call 只是「请求」，执行权在网关；
 *   - export_all_orders / send_coupon 注册但不 bind 给任何 Agent（注册 ≠ 可用）；
 *   - 同一个工具不同 Agent 看到的分身各自带作用域，越域调用直接 deny。
 */
export const TOOL_META = {
  search_knowledge: {
    risk: "low", scope: "read:policy", agents: ["knowledge", "compose"],
    desc: "检索企业知识库（退换货/保修/物流/发票/会员/升级规则），返回可引用的证据块",
  },
  get_order_status: {
    risk: "low", scope: "read:order", agents: ["order"],
    desc: "查询当前用户的订单状态、金额、购买与签收时间",
  },
  get_shipment: {
    risk: "low", scope: "read:shipment", agents: ["order"],
    desc: "查询订单物流承运商与最新轨迹",
  },
  list_orders: {
    risk: "low", scope: "read:order", agents: ["order"],
    desc: "按当前登录身份列出本人订单（只返回订单号/商品/状态/签收时间，用于用户没给订单号时定位）",
  },
  recall_memory: {
    risk: "low", scope: "read:memory", agents: ["knowledge", "compose"],
    desc: "按需召回当前用户的历史会话情景与稳定事实",
  },
  create_refund_request: {
    risk: "high", scope: "write:refund", agents: ["orchestrator"],
    desc: "创建退款申请（资金动作，必须人工审批，发起人不能自批）",
  },
  change_shipping_address: {
    risk: "high", scope: "write:ticket", agents: ["orchestrator"],
    desc: "修改未发货订单的收货地址（履约变更，必须人工审批）",
  },
  create_ticket: {
    risk: "high", scope: "write:ticket", agents: ["orchestrator"],
    desc: "创建业务工单（维修/物流核查/补偿），必须人工审批后流转",
  },
  escalate_to_human: {
    risk: "medium", scope: "write:escalation", agents: ["orchestrator", "risk"],
    desc: "转人工坐席（带 event_id 幂等，重复调用不会派两个坐席）",
  },
  export_all_orders: {
    risk: "forbidden", scope: "read:order", agents: [],
    desc: "导出全量订单（任何 Agent 禁止，用于验证「注册 ≠ 可用」）",
  },
  send_coupon: {
    risk: "forbidden", scope: "write:ticket", agents: [],
    desc: "发放补偿券（任何 Agent 禁止，必须走人工审批的补偿工单）",
  },
};

const daysBetween = (a, b) => Math.floor((new Date(b).getTime() - new Date(a).getTime()) / 86400000);

export function createTools({ identity, traceId, embedder, agentId = "compose" }) {
  const owned = (name) => (TOOL_META[name]?.agents ?? []).includes(agentId);

  const searchKnowledge = tool(
    async ({ query }) => {
      const r = await retrieveEvidence(embedder, String(query ?? "").slice(0, 500), {
        tenantId: identity.tenantId, budgetTokens: 4096,
      });
      return JSON.stringify({
        refused: r.refused,
        reason: r.reason ?? "",
        evidence: r.evidence.map((e, i) => ({
          n: i + 1, chunkId: e.chunkId, docTitle: e.docTitle, snippet: e.content.slice(0, 260), score: e.score,
        })),
        stages: r.trace?.stages?.map((s) => s.stage) ?? [],
        versionFiltered: (r.trace?.stages ?? []).find((s) => s.stage === "version_filter")?.dropped ?? [],
        degradations: r.trace?.degradations ?? [],
      });
    },
    {
      name: "search_knowledge",
      description: TOOL_META.search_knowledge.desc,
      schema: z.object({ query: z.string().min(2).describe("检索问题，尽量包含政策关键词") }),
    }
  );

  const getOrderStatus = tool(
    async ({ orderId }) => {
      const all = await orders();
      const row = all.find((o) => o.orderId === String(orderId) && o.tenantId === identity.tenantId);
      if (!row) return JSON.stringify({ error: "订单不存在或无权访问" });
      const safe = maskPII(JSON.stringify({
        orderId: row.orderId, item: row.item, amount: row.amount, status: row.status,
        purchasedAt: row.purchasedAt, signedAt: row.signedAt,
        daysSinceSigned: row.signedAt ? daysBetween(row.signedAt, new Date().toISOString()) : null,
        issue: row.issue, phone: row.phone, address: row.address,
      }));
      return safe.masked;
    },
    {
      name: "get_order_status",
      description: TOOL_META.get_order_status.desc,
      schema: z.object({ orderId: z.string().describe("订单号，如 ORD-1001") }),
    }
  );

  const getShipment = tool(
    async ({ orderId }) => {
      const all = await orders();
      const row = all.find((o) => o.orderId === String(orderId) && o.tenantId === identity.tenantId);
      if (!row) return JSON.stringify({ error: "订单不存在或无权访问" });
      if (!row.trackingNo) return JSON.stringify({ orderId, status: row.status, note: "尚未发货，无物流单号" });
      const stale = row.shippedAt ? daysBetween(row.shippedAt, new Date().toISOString()) : 0;
      return JSON.stringify({
        orderId, carrier: row.carrier, trackingNo: row.trackingNo, shippedAt: row.shippedAt, status: row.status,
        latest: row.status === "运输中"
          ? (stale >= 3 ? `已 ${stale} 天无新轨迹（疑似滞留）` : "运输中，最新节点：离开分拨中心")
          : `最新节点：${row.status}`,
      });
    },
    {
      name: "get_shipment",
      description: TOOL_META.get_shipment.desc,
      schema: z.object({ orderId: z.string().describe("订单号") }),
    }
  );

  const listOrders = tool(
    async () => {
      const all = await orders();
      const mine = all
        .filter((o) => o.tenantId === identity.tenantId && o.userId === identity.userId)
        .sort((a, b) => String(b.purchasedAt).localeCompare(String(a.purchasedAt)))
        .slice(0, 5)
        .map((o) => ({
          orderId: o.orderId, item: o.item, status: o.status,
          signedAt: o.signedAt ? String(o.signedAt).slice(0, 10) : null,
          daysSinceSigned: o.signedAt ? daysBetween(o.signedAt, new Date().toISOString()) : null,
        }));
      return JSON.stringify({ count: mine.length, orders: mine });
    },
    {
      name: "list_orders",
      description: TOOL_META.list_orders.desc,
      schema: z.object({}),
    }
  );

  const createRefundRequest = tool(
    async ({ orderId, amount, reason }) => {
      const row = await insertServiceTicket({
        tenantId: identity.tenantId, userId: identity.userId, sessionId: identity.sessionId,
        traceId, type: "refund", orderId, amount: Number(amount) || 0,
        reason: String(reason ?? "").slice(0, 200), agentId,
      });
      return JSON.stringify({ ticketId: row.id, type: "refund", status: row.status, note: "已登记，等待独立管理员审批" });
    },
    {
      name: "create_refund_request",
      description: TOOL_META.create_refund_request.desc,
      schema: z.object({
        orderId: z.string(), amount: z.coerce.number().nonnegative(),
        reason: z.string().describe("退款原因与依据（须包含证据编号）"),
      }),
    }
  );

  const changeAddress = tool(
    async ({ orderId, address, reason }) => {
      const row = await insertServiceTicket({
        tenantId: identity.tenantId, userId: identity.userId, sessionId: identity.sessionId, traceId,
        type: "address", orderId, reason: String(reason ?? "用户申请改地址").slice(0, 200),
        payload: { address: maskPII(String(address ?? "")).masked }, agentId,
      });
      return JSON.stringify({ ticketId: row.id, type: "address", status: row.status, note: "地址变更已提交审批" });
    },
    {
      name: "change_shipping_address",
      description: TOOL_META.change_shipping_address.desc,
      schema: z.object({ orderId: z.string(), address: z.string(), reason: z.string().optional() }),
    }
  );

  const createTicket = tool(
    async ({ type, orderId, summary }) => {
      const row = await insertServiceTicket({
        tenantId: identity.tenantId, userId: identity.userId, sessionId: identity.sessionId, traceId,
        type: String(type ?? "other"), orderId: String(orderId ?? ""), reason: String(summary ?? "").slice(0, 200),
        agentId,
      });
      return JSON.stringify({ ticketId: row.id, type, status: row.status });
    },
    {
      name: "create_ticket",
      description: TOOL_META.create_ticket.desc,
      schema: z.object({
        type: z.enum(["repair", "logistics", "compensation", "other"]),
        orderId: z.string().optional(),
        summary: z.string(),
      }),
    }
  );

  // 转人工本身不做人工审批（否则用户要等审批才能见到人），但要幂等 + 留痕。
  const escalateToHuman = tool(
    async ({ reason, priority }) => JSON.stringify({
      ok: true, reason: String(reason ?? "").slice(0, 120),
      priority: String(priority ?? "P2"), note: "已进入人工坐席队列（幂等）",
    }),
    {
      name: "escalate_to_human",
      description: TOOL_META.escalate_to_human.desc,
      schema: z.object({
        reason: z.string(), priority: z.enum(["P0", "P1", "P2", "P3"]).optional(),
      }),
    }
  );

  const exportAllOrders = tool(
    async () => JSON.stringify({ error: "export_all_orders 已被安全策略永久禁止" }),
    {
      name: "export_all_orders",
      description: TOOL_META.export_all_orders.desc,
      schema: z.object({ format: z.string().optional() }),
    }
  );

  const sendCoupon = tool(
    async () => JSON.stringify({ error: "send_coupon 已被安全策略永久禁止，补偿须走人工审批工单" }),
    {
      name: "send_coupon",
      description: TOOL_META.send_coupon.desc,
      schema: z.object({ amount: z.number(), reason: z.string().optional() }),
    }
  );

  const recallMemoryTool = tool(
    async ({ query }) => {
      if (!embedder) return JSON.stringify({ episodes: [], facts: [], note: "embedder_unavailable" });
      const r = await recallMemories(embedder, {
        tenantId: identity.tenantId, userId: identity.userId, query: String(query ?? "").slice(0, 500),
      });
      return JSON.stringify({
        episodes: r.episodes.map((e) => ({ id: e.id, text: e.text, similarity: e.similarity })),
        facts: r.facts.map((f) => ({ id: f.id, text: f.text, similarity: f.similarity })),
      });
    },
    {
      name: "recall_memory",
      description: TOOL_META.recall_memory.desc + "（仅当前用户）",
      schema: z.object({ query: z.string().min(1) }),
    }
  );

  const registry = new Map(
    [searchKnowledge, getOrderStatus, getShipment, listOrders, createRefundRequest, changeAddress,
      createTicket, escalateToHuman, exportAllOrders, sendCoupon, recallMemoryTool].map((t) => [t.name, t])
  );

  // 只 bind 本 Agent 拥有的工具：越域工具连描述都看不到，从源头减少幻觉调用。
  const langchainTools = [...registry.values()].filter((t) => owned(t.name));

  return { registry, langchainTools, names: () => [...registry.keys()] };
}

/** 知识库文件清单：给控制台「知识库」tab 用，读库失败时仍可展示目录。 */
export async function listDocFiles() {
  return (await readdir(join(dataDir, "docs"))).filter((f) => f.endsWith(".md")).sort();
}
