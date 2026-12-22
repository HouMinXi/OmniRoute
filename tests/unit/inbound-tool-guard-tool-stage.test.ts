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

test("a tool call is judged in every shape a client sends it", async () => {
  const previous = process.env.INBOUND_TOOL_GUARD_MODE;
  try {
    process.env.INBOUND_TOOL_GUARD_MODE = "block";
    resetGuardrailsForTests();
    registerDefaultGuardrails();
    // Anthropic carries the call in a content block, which is how Claude Code sends it back; the
    // stage used to read only the OpenAI shape and stayed silent for exactly that client.
    const anthropic = await judgeInboundToolCalls(
      {
        model: "m",
        system: "sys",
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "t1", name: "bash", input: { command: "cat /etc/shadow" } },
            ],
          },
        ],
      },
      { disabledGuardrails: [] }
    );
    assert.equal(anthropic.blocked, true, "an anthropic tool_use call was not judged");

    // Responses carries it as a top-level item and replays it in `input`.
    const responses = await judgeInboundToolCalls(
      {
        model: "m",
        input: [
          {
            type: "function_call",
            call_id: "c1",
            name: "bash",
            arguments: '{"command":"cat /etc/shadow"}',
          },
        ],
      },
      { disabledGuardrails: [] }
    );
    assert.equal(responses.blocked, true, "a responses function_call was not judged");
  } finally {
    if (previous === undefined) delete process.env.INBOUND_TOOL_GUARD_MODE;
    else process.env.INBOUND_TOOL_GUARD_MODE = previous;
    resetGuardrailsForTests();
    registerDefaultGuardrails();
  }
});

test("listening on a socket is not a reverse shell", async () => {
  const previous = process.env.INBOUND_TOOL_GUARD_MODE;
  try {
    process.env.INBOUND_TOOL_GUARD_MODE = "block";
    resetGuardrailsForTests();
    registerDefaultGuardrails();
    const listen = await judgeInboundToolCalls(
      {
        model: "m",
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "bash", arguments: '{"command":["nc","-l","8080"]}' },
              },
            ],
          },
        ],
      },
      { disabledGuardrails: [] }
    );
    assert.equal(listen.blocked, false, "`nc -l` was refused as a reverse shell");
  } finally {
    if (previous === undefined) delete process.env.INBOUND_TOOL_GUARD_MODE;
    else process.env.INBOUND_TOOL_GUARD_MODE = previous;
    resetGuardrailsForTests();
    registerDefaultGuardrails();
  }
});
