import type { GuardrailContext, GuardrailToolCall } from "@/lib/guardrails/base";
import { guardrailRegistry } from "@/lib/guardrails/registry";

/**
 * The tool calls a request carries, as the guard wants them: a name and the input it will run with.
 * A client echoes its own assistant turn back in `messages`, so the calls a provider returned are
 * judged here on the way in rather than after they have already run on the client's machine.
 */
export function collectToolCalls(body: unknown): GuardrailToolCall[] {
  const calls: GuardrailToolCall[] = [];
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return calls;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const list = (message as { tool_calls?: unknown }).tool_calls;
    if (!Array.isArray(list)) continue;
    for (const call of list) {
      if (!call || typeof call !== "object") continue;
      const name = (call as { function?: { name?: unknown } }).function?.name;
      const raw = (call as { function?: { arguments?: unknown } }).function?.arguments;
      if (typeof name !== "string" || name.length === 0) continue;
      let input: unknown = raw;
      let encoding: GuardrailToolCall["encoding"] = "text";
      if (typeof raw === "string") {
        try {
          input = JSON.parse(raw);
          encoding = "json";
        } catch {
          input = raw;
        }
      } else if (raw !== undefined) {
        encoding = "json";
      }
      calls.push({ protocol: "chat", name, encoding, input });
    }
  }
  return calls;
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
