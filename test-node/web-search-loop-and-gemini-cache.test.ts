import { assert } from "chai";
import type { ChatMessage, ChatSession } from "../src/types/chat";
import type { ToolCall, ToolDefinition } from "../src/types/tool";
import { AgentRuntime } from "../src/modules/chat/agent-runtime/AgentRuntime.ts";
import { OpenAICompatibleProvider } from "../src/modules/providers/OpenAICompatibleProvider.ts";

function createToolDef(name: string): ToolDefinition {
  return {
    type: "function",
    function: {
      name,
      description: `${name} tool`,
      parameters: { type: "object", properties: {} },
    },
  };
}

function createSession(): ChatSession {
  const now = Date.now();
  return {
    id: "session-fyf1-repro",
    title: "spin-ARPES repro",
    createdAt: now,
    updatedAt: now,
    messages: [],
    lastActiveItemKey: null,
  };
}

describe("web_search/web_fetch loop circuit breaker & Gemini cache stability", function () {
  let originalZtoolkit: unknown;
  let originalZotero: unknown;

  beforeEach(function () {
    originalZtoolkit = (globalThis as { ztoolkit?: unknown }).ztoolkit;
    originalZotero = (globalThis as { Zotero?: unknown }).Zotero;
    (globalThis as { ztoolkit?: unknown }).ztoolkit = {
      log: () => undefined,
    };
    (globalThis as { Zotero?: unknown }).Zotero = {
      Prefs: {
        get: () => undefined,
      },
    };
  });

  afterEach(function () {
    (globalThis as { ztoolkit?: unknown }).ztoolkit = originalZtoolkit;
    (globalThis as { Zotero?: unknown }).Zotero = originalZotero;
  });

  it("stops stubborn web_search/web_fetch retry loops after 2 consecutive blocked rounds and forces final synthesis", async function () {
    const tools: ToolDefinition[] = [
      createToolDef("web_search"),
      createToolDef("web_fetch"),
      createToolDef("search_items"),
    ];

    const seenToolChoices: Array<"auto" | "none" | undefined> = [];
    const seenToolMessagesByRound: ChatMessage[][] = [];
    let modelRound = 0;

    const provider = {
      config: {
        id: "paperchat",
        type: "paperchat",
        defaultModel: "gemini-4-neon",
        resolvedModelOverride: "gemini-4-neon",
      },
      supportsToolCalling: () => true,
      supportsHostedWebSearch: () => false,
      chatCompletionWithTools: async (
        messages: ChatMessage[],
        _tools: ToolDefinition[],
        _signal?: AbortSignal,
        options?: { toolChoice?: "auto" | "none" },
      ) => {
        modelRound += 1;
        seenToolChoices.push(options?.toolChoice);
        seenToolMessagesByRound.push(messages.map((m) => ({ ...m })));

        // If forced into final synthesis, produce grounded answer
        if (options?.toolChoice === "none") {
          return {
            content:
              "Final grounded synthesis from existing search and fetch evidence.",
            toolCalls: [],
            stopReason: "end_turn" as const,
          };
        }

        // Round 1: exhaust all 8 web_search calls
        if (modelRound === 1) {
          const calls: ToolCall[] = Array.from({ length: 8 }, (_, idx) => ({
            id: `ws-${idx + 1}`,
            type: "function",
            function: {
              name: "web_search",
              arguments: JSON.stringify({
                query: `spin-ARPES topic variation ${idx + 1} crystal ${idx * 17}`,
              }),
            },
          }));
          return {
            content: "",
            toolCalls: calls,
            stopReason: "tool_use" as const,
          };
        }

        // Round 2: use 7 of 8 web_fetch calls (leaving 1 remaining -> soft reminder)
        if (modelRound === 2) {
          const calls: ToolCall[] = Array.from({ length: 7 }, (_, idx) => ({
            id: `wf-${idx + 1}`,
            type: "function",
            function: {
              name: "web_fetch",
              arguments: JSON.stringify({
                url: `https://example.org/paper-${idx + 1}`,
              }),
            },
          }));
          return {
            content: "",
            toolCalls: calls,
            stopReason: "tool_use" as const,
          };
        }

        // Round 3: use the 8th (final) web_fetch call
        if (modelRound === 3) {
          return {
            content: "",
            toolCalls: [
              {
                id: "wf-8",
                type: "function",
                function: {
                  name: "web_fetch",
                  arguments: JSON.stringify({
                    url: "https://example.org/paper-8",
                  }),
                },
              },
            ],
            stopReason: "tool_use" as const,
          };
        }

        // Rounds 3+: stubbornly keep requesting web_search and web_fetch (reproducing Fyf1's loop!)
        return {
          content: "",
          toolCalls: [
            {
              id: `ws-extra-${modelRound}`,
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({
                  query: `extra search ${modelRound}`,
                }),
              },
            },
            {
              id: `wf-extra-${modelRound}`,
              type: "function",
              function: {
                name: "web_fetch",
                arguments: JSON.stringify({
                  url: `https://example.org/extra-${modelRound}`,
                }),
              },
            },
          ],
          stopReason: "tool_use" as const,
        };
      },
    };

    const runtime = new AgentRuntime(
      {
        updateSessionMeta: async () => undefined,
        updateMessageContent: async () => undefined,
        addMessage: async () => undefined,
        replaceMessagesForSession: async () => undefined,
        saveSession: async () => undefined,
      } as any,
      {
        isSessionActive: () => false,
        isSessionTracked: () => true,
        formatToolCallCard: () => "",
        generateId: (() => {
          let seq = 0;
          return () => `msg-${++seq}`;
        })(),
      } as any,
      {
        createExecutionBatches: (requests: any[]) => [requests],
        executeBatch: async (requests: any[]) =>
          requests.map((request) => ({
            toolCall: request.toolCall,
            args: JSON.parse(request.toolCall.function.arguments || "{}"),
            status: "completed" as const,
            content:
              request.toolCall.function.name === "web_fetch"
                ? `Fetched article body ${"x".repeat(11000)}`
                : `Search result for ${request.toolCall.id}`,
          })),
      },
    );

    const session = createSession();
    const assistantMessage: ChatMessage = {
      id: "assistant-1",
      role: "assistant",
      content: "",
      timestamp: Date.now(),
    };
    session.messages.push(assistantMessage);

    const currentMessages: ChatMessage[] = [
      {
        id: "paper-context",
        role: "system",
        content: "Stable paper system prompt",
        timestamp: 1,
      },
      {
        id: "user-1",
        role: "user",
        content: "那目前的相关研究中有没有spin arpes充分的",
        timestamp: 2,
      },
    ];

    await runtime.executeNonStreamingToolLoop({
      sendingSession: session,
      sessionRunId: "run-1",
      abortSignal: new AbortController().signal,
      currentMessages,
      assistantMessage,
      provider: provider as any,
      tools,
      requestTools: tools,
      logPrefix: "TestLoop",
    });

    // Must terminate in 6 rounds (3 productive + 2 blocked + 1 forced final synthesis), NOT 30!
    assert.equal(modelRound, 6);
    assert.deepEqual(seenToolChoices, [
      "auto",
      "auto",
      "auto",
      "auto",
      "auto",
      "none",
    ]);
    assert.include(
      assistantMessage.content,
      "Final grounded synthesis from existing search and fetch evidence.",
    );

    // After 7 web_fetch calls, the 7th result includes the 1-remaining soft budget reminder.
    const wf7Round3 = seenToolMessagesByRound[2].find(
      (m) => m.role === "tool" && m.tool_call_id === "wf-7",
    );
    assert.include(
      wf7Round3?.content || "",
      "[Budget note: 1 web_fetch call remaining in this turn.",
    );
    // And after the 8th web_fetch call, the 8th result warns that 0 calls remain.
    const wf8Round4 = seenToolMessagesByRound[3].find(
      (m) => m.role === "tool" && m.tool_call_id === "wf-8",
    );
    assert.include(
      wf8Round4?.content || "",
      "[Budget note: web_fetch budget for this turn is now exhausted (0 remaining).",
    );

    // Round 4's blocked web_search must report budget_exhausted & Retryable: no (not "not authorized" / Retryable: yes)
    const round5ToolMessages = seenToolMessagesByRound[4].filter(
      (m) => m.role === "tool" && m.tool_call_id === "ws-extra-4",
    );
    assert.equal(round5ToolMessages.length, 1);
    assert.include(
      round5ToolMessages[0].content,
      "Tool budget exhausted for web_search.",
    );
    assert.include(round5ToolMessages[0].content, "Retryable: no");
    assert.notInclude(round5ToolMessages[0].content, "not authorized");

    // Gemini append-only tool compaction: Round 2's >10k web_fetch result is compacted once at creation
    // and stays byte-identical on Round 3 through Round 6 (never mutated retroactively!).
    const wf1Round3 = seenToolMessagesByRound[2].find(
      (m) => m.role === "tool" && m.tool_call_id === "wf-1",
    );
    const wf1Round5 = seenToolMessagesByRound[5].find(
      (m) => m.role === "tool" && m.tool_call_id === "wf-1",
    );
    assert.isDefined(wf1Round3);
    assert.isDefined(wf1Round5);
    assert.equal(wf1Round3!.content, wf1Round5!.content);
  });

  it("demotes mid-conversation system notices to user role on Gemini to preserve systemInstruction cache", function () {
    const geminiProvider = new OpenAICompatibleProvider({
      id: "paperchat",
      name: "PaperChat",
      type: "openai-compatible",
      enabled: true,
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      defaultModel: "gemini-4-neon",
    }) as unknown as {
      formatOpenAIMessages: (messages: ChatMessage[]) => Array<{
        role: string;
        content: unknown;
      }>;
    };

    const gptProvider = new OpenAICompatibleProvider({
      id: "paperchat",
      name: "PaperChat",
      type: "openai-compatible",
      enabled: true,
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      defaultModel: "gpt-6.2-sol",
    }) as unknown as {
      formatOpenAIMessages: (messages: ChatMessage[]) => Array<{
        role: string;
        content: unknown;
      }>;
    };

    const messages: ChatMessage[] = [
      {
        id: "sys-0",
        role: "system",
        content: "Stable system prompt",
        timestamp: 1,
      },
      { id: "u-1", role: "user", content: "Question", timestamp: 2 },
      {
        id: "a-1",
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "tc-1",
            type: "function",
            function: { name: "web_fetch", arguments: "{}" },
          },
        ],
        timestamp: 3,
      },
      {
        id: "t-1",
        role: "tool",
        tool_call_id: "tc-1",
        content: "Error: Tool budget exhausted for web_fetch.",
        timestamp: 4,
      },
      {
        id: "sys-rec",
        role: "system",
        content: "Tool recovery notice:\nDo not repeat blocked calls.",
        timestamp: 5,
      },
    ];

    const geminiFormatted = geminiProvider.formatOpenAIMessages(messages);
    assert.equal(geminiFormatted[0].role, "system");
    assert.equal(geminiFormatted[0].content, "Stable system prompt");
    // Only the leading system prompt has role:"system"; recovery notice stays at the tail as role:"user"
    assert.equal(geminiFormatted.filter((m) => m.role === "system").length, 1);
    assert.equal(geminiFormatted[4].role, "user");
    assert.include(String(geminiFormatted[4].content), "[System Notice]");
    assert.include(String(geminiFormatted[4].content), "Tool recovery notice:");

    // Non-Gemini OpenAI-compatible models keep system role intact
    const gptFormatted = gptProvider.formatOpenAIMessages(messages);
    assert.equal(gptFormatted[4].role, "system");
  });
});
