import Redis from "ioredis";
import { config } from "../config.js";

/**
 * 共享 Redis 连接（会话缓存 / 升级队列索引 / 坐席租约心跳）。
 * 只做「加速与调度」，权威数据仍在 Postgres：
 *   - Redis 挂了 → 队列退化为 PG 直查（claimEscalation 用 FOR UPDATE SKIP LOCKED），
 *   - 两者不一致 → 以 PG 对账，Redis 里的条目会在巡检时被清掉。
 * 这是多 Agent 里最容易被吹过头的部分：队列不能只有 Redis，否则重启丢消息；
 * 也不能只有 PG，否则高频轮询把库打爆。
 */
let client = null;
let down = false;

export function getRedis() {
  if (down) return null;
  if (client) return client;
  try {
    client = new Redis(config.REDIS_URL, {
      maxRetriesPerRequest: 1,
      retryStrategy: (n) => Math.min(n * 200, 2000),
      lazyConnect: false,
    });
    client.on("error", () => {
      if (!down) {
        down = true;
        console.warn("[redis] 不可用，队列退化为 Postgres 直查");
      }
    });
    client.on("ready", () => { down = false; });
    return client;
  } catch (err) {
    down = true;
    console.warn("[redis] 初始化失败:", err.message);
    return null;
  }
}

export async function closeRedis() {
  if (client) {
    await client.quit().catch(() => {});
    client = null;
  }
}

/** 升级队列：ZSET score = 优先级权重 + 等待时间，越小越先被领。 */
const PRIORITY_RANK = { P0: 0, P1: 1000, P2: 2000, P3: 3000 };

export async function enqueueEscalation({ id, priority = "P2", createdAt = Date.now() }) {
  const redis = getRedis();
  if (!redis) return { ok: false, backend: "pg" };
  try {
    const score = (PRIORITY_RANK[priority] ?? 3000) * 1e9 + createdAt;
    await redis.zadd(config.session.escalationQueueKey, score, String(id));
    return { ok: true, backend: "redis", score };
  } catch {
    return { ok: false, backend: "pg" };
  }
}

export async function removeEscalation(id) {
  const redis = getRedis();
  if (!redis) return;
  try { await redis.zrem(config.session.escalationQueueKey, String(id)); } catch { /* noop */ }
}

export async function escalationQueueDepth() {
  const redis = getRedis();
  if (!redis) return null;
  try { return await redis.zcard(config.session.escalationQueueKey); } catch { return null; }
}

/** 坐席心跳：SETEX 续约，PG 里的 lease_until 才是硬约束。 */
export async function seatLeaseBeat({ seatId, sessionId, ttlMs = config.session.leaseMs }) {
  const redis = getRedis();
  if (!redis) return { ok: false, backend: "pg" };
  try {
    await redis.setex(`kefu:seat:${seatId}`, Math.round(ttlMs / 1000), JSON.stringify({ sessionId, at: Date.now() }));
    return { ok: true, backend: "redis" };
  } catch { return { ok: false, backend: "pg" }; }
}

export async function seatLeaseAlive(seatId) {
  const redis = getRedis();
  if (!redis) return null;
  try { return Boolean(await redis.exists(`kefu:seat:${seatId}`)); } catch { return null; }
}
