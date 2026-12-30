import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-quarantine-dispatch-"));
process.env.DATA_DIR = dataDir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../../src/lib/db/core.ts");
const providers = await import("../../../src/lib/db/providers.ts");
const { quarantineConnection, unlockQuarantine } =
  await import("../../../src/lib/db/securityQuarantine.ts");
const { resolveResilienceSettings } = await import("../../../src/lib/resilience/settings.ts");
const { executeProviderRequest } =
  await import("../../../open-sse/handlers/chatCore/executeProviderRequest.ts");
const { runStreamingResponse } =
  await import("../../../open-sse/handlers/chatCore/streamingResponse.ts");
const { assertConnectionNotQuarantined, isSecurityQuarantineError } =
  await import("../../../open-sse/services/securityQuarantine.ts");
const { handleChatCore } = await import("../../../open-sse/handlers/chatCore.ts");
const { getRegisteredConnectionStore, registerConnectionStore } =
  await import("../../../open-sse/utils/registeredConnectionStore.ts");
type Deps =
  import("../../../open-sse/handlers/chatCore/executeProviderRequest.ts").ExecuteProviderRequestDeps;

const actor = { kind: "cli", id: "cli" } as const;
const encoder = new TextEncoder();

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let seedSeq = 0;

async function seed(overrides: Record<string, unknown> = {}) {
  const seq = ++seedSeq;
  return providers.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: `sk-fixture-${seq}`,
    isActive: true,
    providerSpecificData: { baseUrl: `https://relay-${seq}.example/v1` },
    ...overrides,
  });
}

function deps(
  connection: { id: string },
  execute: Deps["executor"]["execute"],
  overrides: Partial<Deps> = {}
): Deps {
  const controller = new AbortController();
  const credentials = { apiKey: "sk-fixture", connectionId: connection.id };
  const body = { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] };
  return {
    agentGoalPolicy: {
      detected: false,
      readinessMaxTimeoutMs: 600_000,
      streamRecoveryEnabled: false,
    },
    assertManagedLeaseFence: () => {},
    buildUpstreamHeadersForExecute: () => ({}),
    clientRawRequest: { headers: new Headers(), signal: controller.signal },
    clientResponseFormat: "chat.completions",
    connectionId: connection.id,
    correlationId: null,
    credentials,
    dedupEnabled: false,
    dedupHash: null,
    effectiveModel: body.model,
    executor: { execute },
    extendedContext: false,
    getExecutionCredentials: () => credentials,
    getExecutorClientHeaders: () => ({}),
    isModelScope: () => false,
    isOpencodeClient: false,
    log: null,
    model: body.model,
    onCredentialsRefreshed: null,
    pendingScope: { id: null, model: body.model, provider: "openai", connectionId: connection.id },
    provider: "openai",
    providerRequestCapture: { capture: () => {}, body: (fallback: unknown) => fallback },
    rawBody: body,
    recordKeyHealthStatus: () => {},
    requestedModel: body.model,
    resilienceSettings: resolveResilienceSettings(null),
    settings: null,
    skipUpstreamRetry: false,
    stream: false,
    streamController: { signal: controller.signal },
    targetFormat: "openai",
    trace: () => {},
    traceId: "quarantine-dispatch",
    translatedBody: body,
    trustedEffortContext: {},
    upstreamStream: false,
    userAgent: "quarantine-dispatch-test",
    ...overrides,
  } as Deps;
}

function jsonResponse(status = 200) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status, headers: { "content-type": "application/json" } }
  );
}

function sseResponse(text: string) {
  return new Response(encoder.encode(text), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("a quarantined connection is refused before the executor sends", async () => {
  const connection = await seed();
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  let sends = 0;
  const result = await executeProviderRequest(
    deps(connection, async () => {
      sends++;
      return { response: jsonResponse() };
    }),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(result), true);
  assert.equal((result as { code: string }).code, "locked");
  assert.equal((result as { status: number }).status, 503);
});

test("an eligible connection still dispatches after unlock", async () => {
  const connection = await seed();
  const lock = quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  unlockQuarantine({
    origin: lock.origin,
    incidentId: lock.incidentId,
    reason: "Release",
    reactivate: true,
    actor,
  });
  let sends = 0;
  const result = await executeProviderRequest(
    deps(connection, async () => {
      sends++;
      return { response: jsonResponse() };
    }),
    "gpt-4o-mini"
  );
  assert.equal(sends, 1);
  assert.equal(result.response.status, 200);
});

test("a lock committed while the request waits for the account slot blocks the send", async () => {
  const connection = await seed();
  let sends = 0;
  const pending = executeProviderRequest(
    deps(connection, async () => {
      sends++;
      return { response: jsonResponse() };
    }),
    "gpt-4o-mini"
  );
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  const result = await pending.catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(result), true);
});

test("a lock committed during a model-scope 429 sleep blocks the retry", async () => {
  const connection = await seed();
  let sends = 0;
  let firstSent!: () => void;
  const sent = new Promise<void>((resolve) => (firstSent = resolve));
  const pending = executeProviderRequest(
    deps(
      connection,
      async () => {
        sends++;
        if (sends === 1) {
          firstSent();
          return {
            response: new Response(JSON.stringify({ error: { message: "rate limited" } }), {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "0.05",
                "modelscope-ratelimit-requests-remaining": "5",
              },
            }),
          };
        }
        return { response: jsonResponse() };
      },
      { isModelScope: () => true }
    ),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  await sent;
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  const result = await pending;
  assert.equal(sends, 1, "the retry must not be sent after the lock");
  assert.equal(isSecurityQuarantineError(result), true);
});

test("a lock committed during stream reopen blocks the reopen send", async () => {
  const connection = await seed();
  let sends = 0;
  let firstSent!: () => void;
  const sent = new Promise<void>((resolve) => (firstSent = resolve));
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const result = await executeProviderRequest(
    deps(
      connection,
      async () => {
        sends++;
        if (sends === 1) {
          firstSent();
          return {
            response: new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  upstream = controller;
                },
              }),
              { headers: { "content-type": "text/event-stream" } }
            ),
          };
        }
        return { response: sseResponse("data: [DONE]\n\n") };
      },
      {
        stream: true,
        upstreamStream: true,
        settings: { resilienceSettings: { streamRecovery: { enabled: true } } },
      }
    ),
    "gpt-4o-mini"
  );
  await sent;
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  upstream.error(new Error("terminated"));
  const streamError = await result.response.text().catch((error: unknown) => error);
  assert.equal(sends, 1);
  assert.equal(isSecurityQuarantineError(streamError), true);
});

test("a lock committed during credential refresh preparation blocks the retry send", async () => {
  const connection = await seed();
  let sends = 0;
  let refreshCalls = 0;
  const credentials = { apiKey: "sk-fixture", connectionId: connection.id };
  const body = { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] };
  const out = await runStreamingResponse({
    body,
    translatedBody: body,
    currentModel: body.model,
    effectiveModel: body.model,
    model: body.model,
    provider: "openai",
    connectionId: connection.id,
    credentials,
    pendingConnId: connection.id,
    pendingScope: {},
    providerRequestCapture: {
      capture: () => {},
      body: (fallback: unknown) => fallback,
      latest: () => undefined,
    },
    reqLogger: {
      logTargetRequest() {},
      logError() {},
      logProviderResponse() {},
      logProviderDiagnostic() {},
    },
    sourceFormat: "openai",
    targetFormat: "openai",
    stream: true,
    upstreamStream: true,
    triedModels: new Set([body.model]),
    getCurrentConnectionId: () => connection.id,
    getExecutionCredentials: () => credentials,
    getExecutorClientHeaders: () => ({}),
    buildUpstreamHeadersForExecute: () => ({}),
    assertManagedLeaseFence: () => {},
    getManagedLeaseFenceErrorCode: () => null,
    resolveEffectiveServiceTier: () => "default",
    handleCredentialsRefreshed: async () => {},
    onCredentialsRefreshed: async () => {},
    executor: {
      execute: async () => {
        sends++;
        return { response: jsonResponse(401) };
      },
      refreshCredentials: async () => {
        refreshCalls++;
        quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
        return { accessToken: "refreshed" };
      },
    },
    executeProviderRequest: async () => {
      sends++;
      return {
        response: new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
        url: "https://relay.example/v1/chat/completions",
        headers: {},
        transformedBody: body,
      };
    },
    resilienceSettings: { tokenRefreshBreaker: { scope: "connection" } },
    streamController: { signal: new AbortController().signal, handleError() {} },
    syncExecuteTranslatedBody() {},
    persistAttemptLogs() {},
    persistFailureUsage() {},
    applyProviderFailureClassification: async () => {},
  } as never);
  assert.equal(refreshCalls, 1);
  assert.equal(sends, 1, "the refreshed retry must not be sent after the lock");
  assert.equal(out.response.status, 503);
  assert.equal(out.response.errorCode, "locked");
});

test("a named fallback connection with ID-less execution credentials is still gated", async () => {
  const connection = await seed();
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  let sends = 0;
  const result = await executeProviderRequest(
    deps(
      connection,
      async () => {
        sends++;
        return { response: jsonResponse() };
      },
      { getExecutionCredentials: () => ({ apiKey: "sk-fixture" }) }
    ),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(result), true);
});

test("a new compatible connection at a locked node origin is refused", async () => {
  const nodeId = "openai-compatible-chat-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  core
    .getDbInstance()
    .prepare(
      "INSERT INTO provider_nodes (id, type, name, base_url, created_at, updated_at) VALUES (?, 'openai-compatible-chat', 'fixture', 'https://node.example/v1', '2026-12-11', '2026-12-11')"
    )
    .run(nodeId);
  const observed = await seed({
    provider: "openai-compatible-chat",
    providerSpecificData: {},
  });
  quarantineConnection({ connectionId: observed.id, reason: "Hold", actor });
  const fresh = await seed({ provider: "openai-compatible-chat", providerSpecificData: {} });
  let sends = 0;
  const result = await executeProviderRequest(
    deps(
      fresh,
      async () => {
        sends++;
        return { response: jsonResponse() };
      },
      { provider: "openai-compatible-chat" }
    ),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(result), true);
});

test("a stale execution base URL at a locked origin is refused even when the stored origin differs", async () => {
  const connection = await seed({ providerSpecificData: { baseUrl: "https://other.example/v1" } });
  const locked = await seed({ providerSpecificData: { baseUrl: "https://relay.example/v1" } });
  quarantineConnection({ connectionId: locked.id, reason: "Hold", actor });
  const credentials = {
    apiKey: "sk-fixture",
    connectionId: connection.id,
    providerSpecificData: { baseUrl: "https://relay.example/v1" },
  };
  let sends = 0;
  const result = await executeProviderRequest(
    deps(
      connection,
      async () => {
        sends++;
        return { response: jsonResponse() };
      },
      { getExecutionCredentials: () => credentials }
    ),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(result), true);
});

test("a locked stored origin blocks even when the execution URL is eligible", async () => {
  const locked = await seed({ providerSpecificData: { baseUrl: "https://shared.example/v1" } });
  const sibling = await seed({ providerSpecificData: { baseUrl: "https://shared.example/v1" } });
  quarantineConnection({ connectionId: locked.id, reason: "Hold", actor });
  const credentials = {
    apiKey: "sk-fixture",
    connectionId: sibling.id,
    providerSpecificData: { baseUrl: "https://other.example/v1" },
  };
  let sends = 0;
  const result = await executeProviderRequest(
    deps(
      sibling,
      async () => {
        sends++;
        return { response: jsonResponse() };
      },
      { getExecutionCredentials: () => credentials }
    ),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(result), true);
});

test("each reader and storage failure maps to its named cause with zero dispatch", async () => {
  const connection = await seed({ providerSpecificData: { baseUrl: "https://fail.example/v1" } });
  const previous = getRegisteredConnectionStore();
  // A registered store without the quarantine reader is refused as a missing reader.
  registerConnectionStore({
    getProviderConnectionById: async () => null,
    mergeConnectionProviderSpecificData: async () => {},
  });
  let sends = 0;
  const missingReader = await executeProviderRequest(
    deps(connection, async () => {
      sends++;
      return { response: jsonResponse() };
    }),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(sends, 0);
  assert.equal(isSecurityQuarantineError(missingReader), true);
  assert.equal((missingReader as { code: string }).code, "reader_missing");
  // absent registration
  Reflect.deleteProperty(globalThis, Symbol.for("omniroute.providerConnectionStore"));
  let absentSends = 0;
  const absent = await executeProviderRequest(
    deps(connection, async () => {
      absentSends++;
      return { response: jsonResponse() };
    }),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(absentSends, 0);
  assert.equal((absent as { code: string }).code, "reader_missing");
  if (previous) registerConnectionStore(previous);

  // invalid execution URL
  let invalidSends = 0;
  const invalid = await executeProviderRequest(
    deps(
      connection,
      async () => {
        invalidSends++;
        return { response: jsonResponse() };
      },
      {
        getExecutionCredentials: () => ({
          apiKey: "sk-fixture",
          connectionId: connection.id,
          providerSpecificData: { baseUrl: "not a url" },
        }),
      }
    ),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(invalidSends, 0);
  assert.equal((invalid as { code: string }).code, "invalid_base_url");

  // missing target
  let missingSends = 0;
  const missing = await executeProviderRequest(
    deps({ id: "missing-connection" }, async () => {
      missingSends++;
      return { response: jsonResponse() };
    }),
    "gpt-4o-mini"
  ).catch((error: unknown) => error);
  assert.equal(missingSends, 0);
  assert.equal((missing as { code: string }).code, "target_missing");

  // storage failure: ledger table renamed
  const db = core.getDbInstance();
  db.exec("ALTER TABLE security_origin_locks RENAME TO unavailable_origin_locks");
  try {
    let storageSends = 0;
    const storage = await executeProviderRequest(
      deps(connection, async () => {
        storageSends++;
        return { response: jsonResponse() };
      }),
      "gpt-4o-mini"
    ).catch((error: unknown) => error);
    assert.equal(storageSends, 0);
    assert.equal((storage as { code: string }).code, "storage_unavailable");
  } finally {
    db.exec("ALTER TABLE unavailable_origin_locks RENAME TO security_origin_locks");
  }
});

test("the gate ignores anonymous execution without a persisted connection id", () => {
  assert.doesNotThrow(() => assertConnectionNotQuarantined(null, null));
  assert.doesNotThrow(() => assertConnectionNotQuarantined("", {}));
  assert.doesNotThrow(() => assertConnectionNotQuarantined("noauth", {}));
  assert.doesNotThrow(() => assertConnectionNotQuarantined("env:OPENAI_API_KEY", {}));
});

test("a blank id with a locked execution URL is still refused", async () => {
  const connection = await seed();
  const lock = quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  const lockedUrl = `https://relay-${seedSeq}.example/v1`;
  assert.equal(lock.origin, `https://relay-${seedSeq}.example`);
  for (const id of [null, "", "   "]) {
    assert.throws(
      () =>
        assertConnectionNotQuarantined(id, {
          providerSpecificData: { baseUrl: lockedUrl },
        }),
      (error: unknown) => isSecurityQuarantineError(error) && error.code === "locked"
    );
  }
  // An unlocked URL with a blank id is still allowed.
  assert.doesNotThrow(() =>
    assertConnectionNotQuarantined(null, {
      providerSpecificData: { baseUrl: "https://elsewhere.example/v1" },
    })
  );
  // A malformed URL is a typed refusal, not a pass.
  assert.throws(
    () =>
      assertConnectionNotQuarantined("", {
        providerSpecificData: { baseUrl: "not a url" },
      }),
    (error: unknown) => isSecurityQuarantineError(error) && error.code === "invalid_base_url"
  );
});

test("handleChatCore maps a quarantine refusal to the fixed 503 without dispatch", async () => {
  const connection = await seed();
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  let sends = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    sends++;
    return jsonResponse();
  }) as typeof fetch;
  try {
    const body = {
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    };
    const result = (await handleChatCore({
      body,
      modelInfo: { provider: "openai", model: "gpt-4o-mini", extendedContext: false },
      credentials: { apiKey: "sk-fixture", connectionId: connection.id },
      connectionId: connection.id,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: new Headers({ "content-type": "application/json" }),
      },
      userAgent: "quarantine-dispatch-test",
    } as never)) as {
      success: boolean;
      status?: number;
      errorType?: string;
      errorCode?: string;
      response: Response;
    };
    assert.equal(sends, 0);
    assert.equal(result.success, false);
    assert.equal(result.status, 503);
    assert.equal(result.errorType, "security_quarantine");
    assert.equal(result.errorCode, "locked");
    const text = await result.response.text();
    assert.equal(text.includes("Connection unavailable under security isolation."), true);
    // The public body keeps the refusal marker so a combo target reads it as request-scoped.
    const errorBody = JSON.parse(text);
    assert.equal(errorBody.error.type, "security_quarantine");
    const { isComboRequestScopedFailure } =
      await import("../../../open-sse/services/combo/comboPredicates.ts");
    assert.equal(
      isComboRequestScopedFailure(result.response, errorBody.error.message, errorBody.error),
      true
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a quarantine refusal is classified as request-scoped, not an account failure", async () => {
  const { isRequestScopedUpstreamFailure, shouldSkipConnDisable } =
    await import("../../../open-sse/services/combo/comboPredicates.ts");
  const refusal = {
    status: 503,
    errorCode: "locked",
    errorType: "security_quarantine",
    error: "Connection unavailable under security isolation.",
  };
  assert.equal(
    isRequestScopedUpstreamFailure({ code: refusal.errorCode, type: refusal.errorType }),
    true
  );
  assert.equal(shouldSkipConnDisable(refusal, false, false, "openai"), true);
  const { isRetryablePreOutputTransportError } =
    await import("../../../src/sse/services/sameAccountTransportRetry.ts");
  assert.equal(
    isRetryablePreOutputTransportError(503, refusal.error, refusal.errorCode, refusal.errorType),
    false,
    "a quarantine refusal must not be retried on the same account"
  );
});

test("handleChatCore maps a streaming quarantine refusal to the fixed 503 without dispatch", async () => {
  const connection = await seed();
  quarantineConnection({ connectionId: connection.id, reason: "Hold", actor });
  let sends = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    sends++;
    return jsonResponse();
  }) as typeof fetch;
  try {
    const body = {
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    };
    const result = (await handleChatCore({
      body,
      modelInfo: { provider: "openai", model: "gpt-4o-mini", extendedContext: false },
      credentials: { apiKey: "sk-fixture", connectionId: connection.id },
      connectionId: connection.id,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: new Headers({ "content-type": "application/json" }),
      },
      userAgent: "quarantine-dispatch-test",
    } as never)) as {
      success: boolean;
      status?: number;
      errorType?: string;
      errorCode?: string;
      response: Response;
    };
    assert.equal(sends, 0);
    assert.equal(result.success, false);
    assert.equal(result.status, 503);
    assert.equal(result.errorType, "security_quarantine");
    assert.equal(result.errorCode, "locked");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the non-streaming provider leg rethrows a quarantine refusal", async () => {
  const { runNonStreamingProviderLeg } =
    await import("../../../open-sse/handlers/chatCore/nonStreamingProviderLeg.ts");
  const { baseInput } = await import("../_helpers/nonStreamingProviderLegFixtures.ts");
  const { SecurityQuarantineError } =
    await import("../../../open-sse/services/securityQuarantine.ts");
  await assert.rejects(
    () =>
      runNonStreamingProviderLeg(
        baseInput({
          executeProviderRequest: async () => {
            throw new SecurityQuarantineError("locked");
          },
        })
      ),
    (error: unknown) => isSecurityQuarantineError(error)
  );
});
