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

  it("preserves permission_denied for scope-prohibited web_search even after scholarly search exhausts budget", async function () {
    // Only search_scholarly_sources is in tools (scholarly_only scope); web_search was never authorized.
    const tools: ToolDefinition[] = [createToolDef("search_scholarly_sources")];

    let round = 0;
    const seenToolMessages: ChatMessage[][] = [];

    const provider = {
      config: {
        id: "paperchat",
        type: "paperchat",
        defaultModel: "__auto__",
      },
      getResolvedModel: () => "gemini-4-neon",
      supportsToolCalling: () => true,
      supportsHostedWebSearch: () => false,
      chatCompletionWithTools: async (
        messages: ChatMessage[],
        _tools: ToolDefinition[],
        _signal?: AbortSignal,
        options?: { toolChoice?: "auto" | "none" },
      ) => {
        round += 1;
        seenToolMessages.push(messages.map((m) => ({ ...m })));
        if (options?.toolChoice === "none" || round >= 3) {
          return {
            content: "Done.",
            toolCalls: [],
            stopReason: "end_turn" as const,
          };
        }
        if (round === 1) {
          return {
            content: "",
            toolCalls: Array.from({ length: 8 }, (_, idx) => ({
              id: `ss-${idx + 1}`,
              type: "function" as const,
              function: {
                name: "search_scholarly_sources",
                arguments: JSON.stringify({ query: `topic ${idx * 31}` }),
              },
            })),
            stopReason: "tool_use" as const,
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "ss-over",
              type: "function" as const,
              function: {
                name: "search_scholarly_sources",
                arguments: JSON.stringify({ query: "extra scholarly" }),
              },
            },
            {
              id: "ws-forbidden",
              type: "function" as const,
              function: {
                name: "web_search",
                arguments: JSON.stringify({ query: "forbidden general web" }),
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
          return () => `m-${++seq}`;
        })(),
      } as any,
      {
        createExecutionBatches: (requests: any[]) => [requests],
        executeBatch: async (requests: any[]) =>
          requests.map((req) => ({
            toolCall: req.toolCall,
            args: JSON.parse(req.toolCall.function.arguments || "{}"),
            status: "completed" as const,
            content: "Scholarly hit",
          })),
      },
    );

    const session = createSession();
    const assistantMessage: ChatMessage = {
      id: "assistant-scope",
      role: "assistant",
      content: "",
      timestamp: Date.now(),
    };
    session.messages.push(assistantMessage);

    await runtime.executeNonStreamingToolLoop({
      sendingSession: session,
      sessionRunId: "run-scope",
      abortSignal: new AbortController().signal,
      currentMessages: [
        { id: "u-1", role: "user", content: "Query", timestamp: 1 },
      ],
      assistantMessage,
      provider: provider as any,
      tools,
      requestTools: [
        createToolDef("search_scholarly_sources"),
        createToolDef("web_search"),
      ],
      logPrefix: "TestScope",
    });

    const round3Tools = seenToolMessages[2].filter((m) => m.role === "tool");
    const ssOver = round3Tools.find((m) => m.tool_call_id === "ss-over");
    const wsForbidden = round3Tools.find(
      (m) => m.tool_call_id === "ws-forbidden",
    );

    assert.include(
      ssOver?.content || "",
      "Tool budget exhausted for search_scholarly_sources.",
    );
    assert.include(
      wsForbidden?.content || "",
      "Tool web_search is not authorized for execution in the current model round.",
    );
    assert.include(wsForbidden?.content || "", "Retryable: no");
  });

  it("demotes dynamic mid-turn system notices on Claude OpenAI-compatible gateways while keeping cache checkpoints and runtime context", function () {
    const claudeProvider = new OpenAICompatibleProvider({
      id: "paperchat",
      name: "PaperChat",
      type: "openai-compatible",
      enabled: true,
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      defaultModel: "claude-sonnet-4-6",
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
        id: "cache-checkpoint-history",
        role: "system",
        content: "Prompt cache checkpoint.",
        timestamp: 3,
      },
      {
        id: "runtime-context-history",
        role: "system",
        content: "Earlier runtime context",
        timestamp: 4,
      },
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
        timestamp: 5,
      },
      {
        id: "t-1",
        role: "tool",
        tool_call_id: "tc-1",
        content: "Error: Tool budget exhausted for web_fetch.",
        timestamp: 6,
      },
      {
        id: "sys-rec",
        role: "system",
        content: "Tool recovery notice:\nDo not repeat blocked calls.",
        timestamp: 7,
      },
      {
        id: "cache-checkpoint",
        role: "system",
        content: "Prompt cache checkpoint.",
        timestamp: 8,
      },
      {
        id: "runtime-context",
        role: "system",
        content: "Current runtime context",
        timestamp: 9,
      },
    ];

    const formatted = claudeProvider.formatOpenAIMessages(messages);
    assert.equal(formatted[0].role, "system");
    assert.equal(formatted[2].role, "system");
    assert.equal(formatted[3].role, "system");
    assert.equal(formatted[6].role, "user");
    assert.include(String(formatted[6].content), "[System Notice]");
    assert.include(String(formatted[6].content), "Tool recovery notice:");
    assert.equal(formatted[7].role, "system");
    assert.equal(formatted[8].role, "system");
  });

  it("keeps >10k tool outputs immutable across >6 tool calls on GPT/non-Gemini prefix-cache models", async function () {
    const tools: ToolDefinition[] = [createToolDef("web_fetch")];
    let round = 0;
    const seenToolMessagesByRound: ChatMessage[][] = [];

    const provider = {
      config: {
        id: "paperchat",
        type: "paperchat",
        defaultModel: "gpt-6.2-sol",
        resolvedModelOverride: "gpt-6.2-sol",
      },
      getResolvedModel: () => "gpt-6.2-sol",
      supportsToolCalling: () => true,
      supportsHostedWebSearch: () => false,
      chatCompletionWithTools: async (
        messages: ChatMessage[],
        _tools: ToolDefinition[],
        _signal?: AbortSignal,
        options?: { toolChoice?: "auto" | "none" },
      ) => {
        round += 1;
        seenToolMessagesByRound.push(messages.map((m) => ({ ...m })));
        if (options?.toolChoice === "none" || round >= 3) {
          return {
            content: "Synthesized GPT answer.",
            toolCalls: [],
            stopReason: "end_turn" as const,
          };
        }
        if (round === 1) {
          return {
            content: "",
            toolCalls: Array.from({ length: 4 }, (_, idx) => ({
              id: `gpt-wf-${idx + 1}`,
              type: "function" as const,
              function: {
                name: "web_fetch",
                arguments: JSON.stringify({
                  url: `https://example.org/gpt-${idx + 1}`,
                }),
              },
            })),
            stopReason: "tool_use" as const,
          };
        }
        return {
          content: "",
          toolCalls: Array.from({ length: 4 }, (_, idx) => ({
            id: `gpt-wf-${idx + 5}`,
            type: "function" as const,
            function: {
              name: "web_fetch",
              arguments: JSON.stringify({
                url: `https://example.org/gpt-${idx + 5}`,
              }),
            },
          })),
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
          return () => `gpt-m-${++seq}`;
        })(),
      } as any,
      {
        createExecutionBatches: (requests: any[]) => [requests],
        executeBatch: async (requests: any[]) =>
          requests.map((req) => ({
            toolCall: req.toolCall,
            args: JSON.parse(req.toolCall.function.arguments || "{}"),
            status: "completed" as const,
            content: `Large body for ${req.toolCall.id}: ${"B".repeat(12000)}`,
          })),
      },
    );

    const session = createSession();
    const assistantMessage: ChatMessage = {
      id: "assistant-gpt",
      role: "assistant",
      content: "",
      timestamp: Date.now(),
    };
    session.messages.push(assistantMessage);

    await runtime.executeNonStreamingToolLoop({
      sendingSession: session,
      sessionRunId: "run-gpt",
      abortSignal: new AbortController().signal,
      currentMessages: [
        { id: "u-1", role: "user", content: "Compare 8 pages", timestamp: 1 },
      ],
      assistantMessage,
      provider: provider as any,
      tools,
      requestTools: tools,
      logPrefix: "TestGPT",
    });

    assert.equal(round, 3);
    const wf1Round2 = seenToolMessagesByRound[1].find(
      (m) => m.role === "tool" && m.tool_call_id === "gpt-wf-1",
    );
    const wf1Round3 = seenToolMessagesByRound[2].find(
      (m) => m.role === "tool" && m.tool_call_id === "gpt-wf-1",
    );
    assert.isDefined(wf1Round2);
    assert.isDefined(wf1Round3);
    // Compacted once at creation time, never mutated after passing 6 total tool calls.
    assert.include(
      wf1Round2!.content,
      "[Tool result compacted to preserve prompt cache and context budget]",
    );
    assert.equal(wf1Round2!.content, wf1Round3!.content);
  });
});
