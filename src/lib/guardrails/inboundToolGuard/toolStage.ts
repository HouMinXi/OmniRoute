import type { GuardrailContext, GuardrailToolCall } from "@/lib/guardrails/base";
import { guardrailRegistry } from "@/lib/guardrails/registry";

function parseArguments(raw: unknown): { input: unknown; encoding: GuardrailToolCall["encoding"] } {
  if (typeof raw !== "string") {
    return { input: raw, encoding: raw === undefined ? "text" : "json" };
  }
  try {
    return { input: JSON.parse(raw), encoding: "json" };
  } catch {
    return { input: raw, encoding: "text" };
  }
}

/**
 * The tool calls a request carries, in every shape a client sends them: OpenAI `tool_calls`, Anthropic
 * `tool_use` content blocks, and the Responses `function_call` items. A client echoes its own turn
 * back, so judging these on the way in covers what a provider returned without parsing the stream.
 */
export function collectToolCalls(body: unknown): GuardrailToolCall[] {
  const calls: GuardrailToolCall[] = [];
  const protocol = detectProtocol(body);
  const messages = (body as { messages?: unknown })?.messages;
  // A call that already has its result has run. Judging it would refuse a turn over something that
  // happened before this request, and every later turn of the same session would be refused with it.
  const answered = answeredCallIds(messages);
  for (const message of Array.isArray(messages) ? messages : []) {
    collectMessageCalls(message, protocol, calls);
  }
  const answeredItems = answeredItemIds((body as { input?: unknown })?.input);
  collectItemCalls((body as { input?: unknown })?.input, protocol, calls);
  return calls.filter((call) => {
    const id = (call as { callId?: string }).callId;
    return id === undefined || (!answered.has(id) && !answeredItems.has(id));
  });
}

function answeredCallIds(messages: unknown): Set<string> {
  const ids = new Set<string>();
  for (const message of Array.isArray(messages) ? messages : []) {
    const record = message as { role?: unknown; tool_call_id?: unknown; content?: unknown };
    if (record?.tool_call_id !== undefined) ids.add(String(record.tool_call_id));
    if (!Array.isArray(record?.content)) continue;
    for (const block of record.content) {
      const item = block as { type?: unknown; tool_use_id?: unknown };
      if (item?.type === "tool_result" && item.tool_use_id !== undefined) {
        ids.add(String(item.tool_use_id));
      }
    }
  }
  return ids;
}

function answeredItemIds(items: unknown): Set<string> {
  const ids = new Set<string>();
  for (const item of Array.isArray(items) ? items : []) {
    const entry = item as { type?: unknown; call_id?: unknown };
    if (entry?.type === "function_call_output" && entry.call_id !== undefined) {
      ids.add(String(entry.call_id));
    }
  }
  return ids;
}

/** One message's calls: the OpenAI field, and the Anthropic content block that carries the same. */
function collectMessageCalls(
  message: unknown,
  protocol: GuardrailToolCall["protocol"],
  into: GuardrailToolCall[]
): void {
  if (!message || typeof message !== "object") return;
  const record = message as { tool_calls?: unknown; content?: unknown };
  for (const call of Array.isArray(record.tool_calls) ? record.tool_calls : []) {
    const fn = (call as { function?: { name?: unknown; arguments?: unknown } })?.function;
    if (typeof fn?.name !== "string" || fn.name.length === 0) continue;
    const { input, encoding } = parseArguments(fn.arguments);
    const callId = (call as { id?: unknown })?.id;
    into.push({
      protocol,
      name: fn.name,
      callId: callId === undefined ? undefined : String(callId),
      encoding,
      input,
    });
  }
  collectContentCalls(record.content, protocol, into);
}

/** Responses carries the call as a top-level item and replays it in `input`. */
function collectItemCalls(
  items: unknown,
  protocol: GuardrailToolCall["protocol"],
  into: GuardrailToolCall[]
): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const entry = item as { type?: unknown; name?: unknown; arguments?: unknown };
    if (entry?.type !== "function_call" || typeof entry.name !== "string") continue;
    const { input, encoding } = parseArguments(entry.arguments);
    const callId = (item as { call_id?: unknown })?.call_id;
    into.push({
      protocol,
      name: entry.name,
      callId: callId === undefined ? undefined : String(callId),
      encoding,
      input,
    });
  }
}

/** Anthropic puts the call in the content array of an assistant turn. */
function collectContentCalls(
  content: unknown,
  protocol: GuardrailToolCall["protocol"],
  into: GuardrailToolCall[]
): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    const item = block as { type?: unknown; name?: unknown; input?: unknown };
    if (item?.type !== "tool_use" || typeof item.name !== "string") continue;
    const callId = (block as { id?: unknown })?.id;
    into.push({
      protocol,
      name: item.name,
      callId: callId === undefined ? undefined : String(callId),
      encoding: "json",
      input: item.input,
    });
  }
}

/** Which protocol the body is written in, so a guard can judge a call the way that client sends it. */
export function detectProtocol(body: unknown): GuardrailToolCall["protocol"] {
  const record = body as { input?: unknown; system?: unknown; messages?: unknown };
  if (Array.isArray(record?.input)) return "responses";
  if (record?.system !== undefined) return "anthropic";
  return "chat";
}

export interface ToolStageOutcome {
  readonly blocked: boolean;
  readonly guardrail?: string;
  readonly message?: string;
  readonly payload: unknown;
}

/**
 * Judge the request's tool calls at the tool stage. The whole turn is refused when one is refused:
 * a call the guard refuses is not a call the provider may be asked to plan around.
 */
export async function judgeInboundToolCalls(
  body: unknown,
  context: GuardrailContext
): Promise<ToolStageOutcome> {
  const calls = collectToolCalls(body);
  if (calls.length === 0) return { blocked: false, payload: body };
  const outcome = await guardrailRegistry.runToolCallHooks(calls, context);
  if (!outcome.blocked) return { blocked: false, payload: body };
  return {
    blocked: true,
    guardrail: outcome.guardrail,
    message: outcome.message,
    payload: body,
  };
}
