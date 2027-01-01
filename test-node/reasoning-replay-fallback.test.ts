import { assert } from "chai";
import { HttpResponseError } from "../src/modules/providers/HttpResponseError";
import {
  applyReasoningReplayFallback,
  applyResponsesReasoningReplayFallback,
  applyToolsReasoningEffortNoneFallback,
  isReasoningReplayRequiredError,
  isToolsWithReasoningEffortUnsupportedError,
} from "../src/modules/providers/reasoning-request";
import { OpenAICompatibleProvider } from "../src/modules/providers/OpenAICompatibleProvider";

/**
 * The exact body DeepSeek answered for channels 93/94/76 on 2026-10-16, taken
 * from the NewAPI error log.
 */
const DEEPSEEK_400 = JSON.stringify({
  error: {
    message:
      "The `reasoning_content` in the thinking mode must be passed back to the API.",
    type: "invalid_request_error",
    code: "invalid_request_error",
  },
});

const OPENAI_TOOLS_REASONING_400 = JSON.stringify({
  error: {
    message:
      "Function tools with reasoning_effort are not supported for gpt-5.6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
    type: "invalid_request_error",
    code: null,
  },
});

const originalFetch = globalThis.fetch;
const originalZtoolkit = (globalThis as { ztoolkit?: unknown }).ztoolkit;

function httpError(status: number, body: string): HttpResponseError {
  return new HttpResponseError({ status, statusText: "", responseBody: body });
}

describe("reasoning replay fallback", function () {
  it("recognises the upstream's replay requirement", function () {
    assert.isTrue(isReasoningReplayRequiredError(httpError(400, DEEPSEEK_400)));
    assert.isTrue(
      isReasoningReplayRequiredError(
        httpError(
          400,
          "The `reasoning_text` in the thinking mode must be passed back to the API.",
        ),
      ),
    );
    // Anthropic-style wording names the thinking block instead.
    assert.isTrue(
      isReasoningReplayRequiredError(
        httpError(
          400,
          "thinking blocks in the last assistant message must be provided",
        ),
      ),
    );
  });

  it("leaves unrelated failures alone", function () {
    assert.isFalse(
      isReasoningReplayRequiredError(
        httpError(400, "invalid parameter: max_tokens"),
      ),
    );
    assert.isFalse(
      isReasoningReplayRequiredError(httpError(400, "model not found")),
    );
    // Status alone must never be enough, and neither must a statusless error.
    assert.isFalse(
      isReasoningReplayRequiredError(httpError(500, DEEPSEEK_400)),
    );
    assert.isFalse(isReasoningReplayRequiredError(new Error(DEEPSEEK_400)));
  });

  it("retries without thinking or its effort hint", function () {
    const body: Record<string, unknown> = {
      model: "gpt-5.6-terra",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function" }],
      thinking: { type: "enabled" },
      reasoning_effort: "high",
      temperature: 0.7,
    };

    applyReasoningReplayFallback(body);

    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal("reasoning_effort" in body, false);
    // Everything else about the request stays exactly as it was.
    assert.equal(body.model, "gpt-5.6-terra");
    assert.equal(body.temperature, 0.7);
    assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
  });

  it("disables thinking and drops foreign reasoning items for Responses", function () {
    const body: Record<string, unknown> = {
      model: "gpt-6-astra",
      reasoning: { summary: "detailed" },
      input: [
        { role: "user", content: "hi" },
        { type: "reasoning", id: "rs_1", encrypted_content: "openai-only" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    };

    applyResponsesReasoningReplayFallback(body);

    assert.deepEqual(body.reasoning, {
      summary: "detailed",
      effort: "none",
    });
    assert.deepEqual(body.input, [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ]);
  });

  describe("function tools with reasoning_effort fallback", function () {
    beforeEach(function () {
      (globalThis as { ztoolkit?: unknown }).ztoolkit = {
        log: () => undefined,
      };
    });

    afterEach(function () {
      globalThis.fetch = originalFetch;
      (globalThis as { ztoolkit?: unknown }).ztoolkit = originalZtoolkit;
    });

    it("recognises OpenAI /chat/completions function-tools + reasoning_effort rejections", function () {
      assert.isTrue(
        isToolsWithReasoningEffortUnsupportedError(
          httpError(400, OPENAI_TOOLS_REASONING_400),
        ),
      );
      assert.isFalse(
        isToolsWithReasoningEffortUnsupportedError(
          httpError(400, "invalid parameter: max_tokens"),
        ),
      );
      assert.isFalse(
        isToolsWithReasoningEffortUnsupportedError(
          httpError(500, OPENAI_TOOLS_REASONING_400),
        ),
      );
    });

    it("sets reasoning_effort to 'none' without adding DeepSeek thinking fields", function () {
      const body: Record<string, unknown> = {
        model: "gpt-5.6-luna",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function" }],
        reasoning_effort: "high",
      };

      applyToolsReasoningEffortNoneFallback(body);

      assert.equal(body.reasoning_effort, "none");
      assert.equal("thinking" in body, false);
      assert.equal(body.model, "gpt-5.6-luna");
    });

    it("retries /chat/completions with reasoning_effort='none' when upstream rejects function tools with reasoning_effort", async function () {
      const sentBodies: Record<string, unknown>[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        sentBodies.push(JSON.parse(String(init?.body || "{}")));
        if (sentBodies.length === 1) {
          return new Response(OPENAI_TOOLS_REASONING_400, {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }) as typeof fetch;

      const provider = new OpenAICompatibleProvider({
        id: "openai",
        name: "OpenAI",
        type: "openai-compatible",
        enabled: true,
        isBuiltin: true,
        order: 0,
        apiKey: "test-key",
        baseUrl: "https://api.openai.com/v1",
        defaultModel: "gpt-5.6-luna",
        availableModels: ["gpt-5.6-luna"],
        reasoningEffort: "high",
        reasoningCapability: {
          protocol: "openai",
          efforts: ["none", "low", "medium", "high"],
          default: "medium",
        },
      });

      const result = await provider.chatCompletionWithTools(
        [{ id: "u1", role: "user", content: "search papers", timestamp: 1 }],
        [
          {
            type: "function",
            function: {
              name: "search_papers",
              description: "Search papers",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      );

      assert.equal(result.content, "ok");
      assert.equal(sentBodies.length, 2);
      assert.equal(sentBodies[0].reasoning_effort, "high");
      assert.equal(sentBodies[1].reasoning_effort, "none");
    });
  });
});
