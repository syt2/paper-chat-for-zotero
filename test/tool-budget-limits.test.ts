import { assert } from "chai";
import type { ToolExecutionResult } from "../src/types/tool";

describe("ToolBudgetLimits", function () {
  it("caps get_full_text at 3 regardless of iteration count", async function () {
    const { getToolBudgetLimits } =
      await import("../src/modules/chat/tool-budget/ToolBudgetPolicy.ts");

    assert.equal(getToolBudgetLimits(2).maxFullTextCallsPerTurn, 2);
    assert.equal(getToolBudgetLimits(3).maxFullTextCallsPerTurn, 3);
    assert.equal(getToolBudgetLimits(15).maxFullTextCallsPerTurn, 3);
    assert.equal(getToolBudgetLimits(50).maxFullTextCallsPerTurn, 3);
  });

  it("scales web_search with iterations but caps at 8", async function () {
    const { getToolBudgetLimits } =
      await import("../src/modules/chat/tool-budget/ToolBudgetPolicy.ts");

    assert.equal(getToolBudgetLimits(2).maxWebSearchCallsPerTurn, 1);
    assert.equal(getToolBudgetLimits(3).maxWebSearchCallsPerTurn, 1);
    assert.equal(getToolBudgetLimits(6).maxWebSearchCallsPerTurn, 2);
    assert.equal(getToolBudgetLimits(15).maxWebSearchCallsPerTurn, 5);
    assert.equal(getToolBudgetLimits(24).maxWebSearchCallsPerTurn, 8);
    assert.equal(getToolBudgetLimits(50).maxWebSearchCallsPerTurn, 8);
  });

  it("applies iteration normalization for garbage input", async function () {
    const { getToolBudgetLimits } =
      await import("../src/modules/chat/tool-budget/ToolBudgetPolicy.ts");
    const { DEFAULT_AGENT_MAX_PLANNING_ITERATIONS } =
      await import("../src/modules/chat/agent-runtime/IterationLimitConfig.ts");

    const fromNaN = getToolBudgetLimits(Number.NaN);
    const fromDefault = getToolBudgetLimits(
      DEFAULT_AGENT_MAX_PLANNING_ITERATIONS,
    );
    assert.deepEqual(fromNaN, fromDefault);
  });

  it("does not count evidence_required get_full_text blocks toward the full-text budget", async function () {
    const { createToolBudgetState } =
      await import("../src/modules/chat/tool-budget/ToolBudgetPolicy.ts");

    const previousResults: ToolExecutionResult[] = [
      {
        toolCall: {
          id: "tool-fulltext-1",
          type: "function",
          function: {
            name: "get_full_text",
            arguments: JSON.stringify({ itemKey: "ITEM-1" }),
          },
        },
        args: { itemKey: "ITEM-1" },
        status: "completed",
        content: "Full text content",
      },
      {
        toolCall: {
          id: "tool-fulltext-2",
          type: "function",
          function: {
            name: "get_full_text",
            arguments: JSON.stringify({ itemKey: "ITEM-1" }),
          },
        },
        args: { itemKey: "ITEM-1" },
        status: "failed",
        content: [
          "Error: Additional evidence required before retrying get_full_text.",
          "Category: evidence_required",
          "Retryable: no",
          "Cause: After the first get_full_text call in a turn, another full-text fetch requires narrower paper evidence for that target.",
        ].join("\n"),
      },
    ];

    const state = createToolBudgetState(previousResults);
    assert.equal(state.getFullTextCalls, 1);
  });

  it("blocks repeated web_fetch URLs and caps fetches per turn", async function () {
    const { applyToolBudgetPolicy, createToolBudgetState } =
      await import("../src/modules/chat/tool-budget/ToolBudgetPolicy.ts");
    const state = createToolBudgetState([]);
    const limits = {
      maxFullTextCallsPerTurn: 1,
      maxWebSearchCallsPerTurn: 2,
      maxWebFetchCallsPerTurn: 1,
    };
    const call = {
      id: "fetch-1",
      type: "function" as const,
      function: {
        name: "web_fetch",
        arguments: JSON.stringify({ url: "https://example.com/a#one" }),
      },
    };

    assert.isNull(applyToolBudgetPolicy(call, state, limits));
    const duplicate = applyToolBudgetPolicy(
      {
        ...call,
        id: "fetch-2",
        function: {
          ...call.function,
          arguments: JSON.stringify({ url: "https://example.com/a#two" }),
        },
      },
      state,
      limits,
    );
    assert.equal(duplicate?.status, "failed");
    assert.include(duplicate?.content || "", "already fetched");
  });

  it("scales web_fetch up to 8 and emits soft reminders at 1 and 0 remaining", async function () {
    const {
      getToolBudgetLimits,
      createToolBudgetState,
      getRemainingBudgetReminderNote,
    } = await import("../src/modules/chat/tool-budget/ToolBudgetPolicy.ts");

    assert.equal(getToolBudgetLimits(15).maxWebFetchCallsPerTurn, 5);
    assert.equal(getToolBudgetLimits(24).maxWebFetchCallsPerTurn, 8);
    assert.equal(getToolBudgetLimits(50).maxWebFetchCallsPerTurn, 8);

    const limits = getToolBudgetLimits(30); // maxWebSearch=8, maxWebFetch=8
    const makeFetchResult = (idx: number): ToolExecutionResult => ({
      toolCall: {
        id: `wf-${idx}`,
        type: "function",
        function: {
          name: "web_fetch",
          arguments: JSON.stringify({ url: `https://example.org/${idx}` }),
        },
      },
      args: { url: `https://example.org/${idx}` },
      status: "completed",
      content: "ok",
    });

    const sixFetches = Array.from({ length: 6 }, (_, i) =>
      makeFetchResult(i + 1),
    );
    assert.isNull(
      getRemainingBudgetReminderNote(
        sixFetches[5],
        createToolBudgetState(sixFetches),
        limits,
      ),
    );

    const sevenFetches = [...sixFetches, makeFetchResult(7)];
    const oneLeftNote = getRemainingBudgetReminderNote(
      sevenFetches[6],
      createToolBudgetState(sevenFetches),
      limits,
    );
    assert.include(oneLeftNote || "", "1 web_fetch call remaining");

    const eightFetches = [...sevenFetches, makeFetchResult(8)];
    const zeroLeftNote = getRemainingBudgetReminderNote(
      eightFetches[7],
      createToolBudgetState(eightFetches),
      limits,
    );
    assert.include(
      zeroLeftNote || "",
      "web_fetch budget for this turn is now exhausted (0 remaining)",
    );
  });
});
