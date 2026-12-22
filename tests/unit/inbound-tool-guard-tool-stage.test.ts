import assert from "node:assert/strict";
import test from "node:test";
import { judgeInboundToolCalls } from "../../src/lib/guardrails/inboundToolGuard/toolStage.ts";
import {
  registerDefaultGuardrails,
  resetGuardrailsForTests,
} from "../../src/lib/guardrails/registry.ts";

registerDefaultGuardrails();

function bodyWithToolCall(command: string) {
  return {
    model: "test-model",
    messages: [
      { role: "user", content: "run it" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command }) },
          },
        ],
      },
    ],
  };
}

test("the tool stage judges a tool call the client echoes back", async () => {
  // The mode comes from settings, so the two limits this test can hold are the shape of the verdict:
  // a sensitive command is refused under `block`, and a plain one is not refused by a policy rule.
  const previous = process.env.INBOUND_TOOL_GUARD_MODE;
  try {
    process.env.INBOUND_TOOL_GUARD_MODE = "block";
    resetGuardrailsForTests();
    registerDefaultGuardrails();
    const refused = await judgeInboundToolCalls(bodyWithToolCall("cat /etc/shadow"), {
      disabledGuardrails: [],
    });
    assert.equal(refused.blocked, true, "a sensitive command was not refused at the tool stage");
    assert.equal(refused.guardrail, "inbound-tool-guard");

    const allowed = await judgeInboundToolCalls(bodyWithToolCall("git status"), {
      disabledGuardrails: [],
    });
    assert.equal(allowed.blocked, false, "an ordinary command was refused");

    process.env.INBOUND_TOOL_GUARD_MODE = "off";
    resetGuardrailsForTests();
    registerDefaultGuardrails();
    const off = await judgeInboundToolCalls(bodyWithToolCall("cat /etc/shadow"), {
      disabledGuardrails: [],
    });
    assert.equal(off.blocked, false, "off must not refuse: this is what mode means");
  } finally {
    if (previous === undefined) delete process.env.INBOUND_TOOL_GUARD_MODE;
    else process.env.INBOUND_TOOL_GUARD_MODE = previous;
    resetGuardrailsForTests();
    registerDefaultGuardrails();
  }
});

test("a request without tool calls never reaches the stage", async () => {
  const outcome = await judgeInboundToolCalls(
    { model: "m", messages: [] },
    {
      disabledGuardrails: [],
    }
  );
  assert.equal(outcome.blocked, false);
});
