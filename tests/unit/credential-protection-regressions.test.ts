import assert from "node:assert/strict";
import { test } from "node:test";

import { protectCredentialContent } from "../../open-sse/utils/credentialStructuredScanner.ts";

const options = { signal: null, carrier: "text" } as const;
const marker = "[REDACTED:secret]";

for (const field of ["token", "authorization"] as const) {
  test(`a field named ${field} is redacted without a length floor or depth limit`, async () => {
    const source = {
      messages: [
        {
          role: "user",
          content: { nested: { [field]: "hunter2" } },
        },
      ],
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "hi", [field]: "hunter2" }],
        },
      ],
    };
    for (const carrier of ["request", "text"] as const) {
      const result = await protectCredentialContent(source, { ...options, carrier });
      const text = JSON.stringify(result.value);
      assert.equal(text.includes("hunter2"), false, `${carrier} leaked ${field}`);
      assert.equal(
        text.split(marker).length - 1,
        2,
        `${carrier} did not redact both ${field} fields`
      );
    }
  });
}

test("Responses reasoning summaries are scanned in the request carrier", async () => {
  const text = {
    input: [
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "password=hunter2" }],
      },
    ],
  };
  const explicit = {
    input: [
      {
        type: "reasoning",
        summary: [{ type: "summary_text", password: "hunter2" }],
      },
    ],
  };
  for (const carrier of ["request", "text"] as const) {
    const textResult = await protectCredentialContent(text, { ...options, carrier });
    assert.deepEqual(textResult.value, {
      input: [
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: `password=${marker}` }],
        },
      ],
    });
    const explicitResult = await protectCredentialContent(explicit, { ...options, carrier });
    assert.deepEqual(explicitResult.value, {
      input: [
        {
          type: "reasoning",
          summary: [{ type: "summary_text", password: marker }],
        },
      ],
    });
  }
});

test("many unterminated credential assignments stay linear and preserved", async () => {
  const input = ("password=$UNSET" + " ".repeat(20) + "\n").repeat(100_000);
  const started = performance.now();
  const result = await protectCredentialContent(input, options);
  const elapsed = performance.now() - started;
  assert.equal(result.value, input);
  assert.deepEqual(result.detections, []);
  assert.ok(elapsed < 5000, `quadratic assignment scan took ${elapsed} ms`);
});

test("a label followed by a large whitespace run does not stall the pump", async () => {
  const input = `password${" ".repeat(24 * 1024 * 1024)}`;
  let last = performance.now();
  const delays: number[] = [];
  const timer = setInterval(() => {
    const now = performance.now();
    delays.push(Math.max(0, now - last - 5));
    last = now;
  }, 5);
  try {
    const started = performance.now();
    const result = await protectCredentialContent(input, options);
    const elapsed = performance.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const timerMax = Math.max(...delays);
    assert.equal(result.value, input);
    assert.ok(timerMax <= 100, `timer gap ${timerMax} ms`);
    assert.ok(elapsed < 5000, `whitespace lookahead took ${elapsed} ms`);
  } finally {
    clearInterval(timer);
  }
});
