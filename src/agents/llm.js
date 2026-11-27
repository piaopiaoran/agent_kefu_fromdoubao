import { SystemMessage, HumanMessage } from "@langchain/core/messages";
import { invokeModel, extractText } from "../llm/model.js";
import { llmCallConfig } from "../observability/tracing.js";

/**
 * 子 Agent 的统一模型调用封装：
 *   - 每次调用打独立 stage 标签（intent / knowledge / order / compose / review），
 *     LangSmith 里能按 Agent 拆成本，而不是一坨总账；
 *   - 超时 / 重试 / 熔断沿用 llm/model.js 的最后一环；
 *   - 返回 { text, usage, latencyMs }，由调用方写进交接包，成本放大从这里可测。
 */
export async function callAgentModel({ model, system, user, identity, stage, maxTokens = null, costLedger = null, agentId = null }) {
  if (!model) return { text: "", usage: null, latencyMs: 0, skipped: "no_model" };
  const started = Date.now();
  const messages = [new SystemMessage(system), new HumanMessage(user)];
  const extra = llmCallConfig(identity, { stage });
  if (maxTokens) extra.maxTokens = maxTokens;
  const reply = await invokeModel(model, messages, extra);
  // 计价必须在「拿到 usage 的那一刻」做：usage 只在 response 上，事后无法反推。
  // costLedger 为空（测试 / fake 模式）就跳过，绝不猜价。
  costLedger?.add(reply?.usage_metadata, { stage, agent: agentId ?? stage });
  const text = extractText(reply);
  const reasoningOnly = /^\[思考摘要\]/.test(text);
  return {
    // 只吐 thinking、没给正文 = 没有可用输出。绝不能把思考摘要当答复发给用户。
    text: reasoningOnly ? "" : text,
    reasoning: reasoningOnly ? text : (reply?.additional_kwargs?.reasoning_content ?? ""),
    usage: reply?.usage_metadata ?? null,
    latencyMs: Date.now() - started,
  };
}

/** 宽松 JSON 解析：兼容 ```json 包裹、前后解释文字、中文标点。 */
export function parseJSONLoose(text, fallback = null) {
  if (!text) return fallback;
  const cleaned = String(text)
    .replace(/^\uFEFF/, "")
    .replace(/```json/gi, "```")
    .trim();
  const block = cleaned.match(/```([\s\S]*?)```/);
  const body = block ? block[1] : cleaned;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return fallback;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return fallback;
  }
}

export function totalTokens(usage) {
  if (!usage) return 0;
  return Number(usage.total_tokens ?? (Number(usage.input_tokens ?? 0) + Number(usage.output_tokens ?? 0))) || 0;
}
