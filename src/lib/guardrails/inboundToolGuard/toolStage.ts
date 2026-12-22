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
  for (const message of Array.isArray(messages) ? messages : []) {
    collectMessageCalls(message, protocol, calls);
  }
  collectItemCalls((body as { input?: unknown })?.input, protocol, calls);
  return calls;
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
    into.push({ protocol, name: fn.name, encoding, input });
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
    into.push({ protocol, name: entry.name, encoding, input });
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
    into.push({ protocol, name: item.name, encoding: "json", input: item.input });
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
