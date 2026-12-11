import type {
  PaperToolName,
  ToolCall,
  ToolExecutionResult,
} from "../../../types/tool";
import { preflightToolArguments } from "../tool-arguments/ToolArgumentPreflight";
import {
  formatToolError,
  parseToolError,
} from "../tool-errors/ToolErrorFormatter";
import { getToolRuntimeMetadata } from "../tool-scheduler/ToolMetadataRegistry";
import { normalizeAgentMaxPlanningIterations } from "../agent-runtime/IterationLimitConfig";

const CURRENT_PAPER_TARGET = "__current_paper__";
const MAX_FULL_TEXT_CEILING = 3;
const MAX_WEB_SEARCH_CEILING = 8;
const MAX_WEB_FETCH_CEILING = 8;
export const HOSTED_WEB_SEARCH_RESULT_ID_PREFIX = "hosted-web-search:";
const SEARCH_TOOL_NAMES = new Set<PaperToolName>([
  "web_search",
  "search_scholarly_sources",
]);
const NARROW_PAPER_TOOLS = new Set([
  "get_paper_section",
  "search_paper_content",
  "get_pages",
  "search_with_regex",
  "get_outline",
  "list_sections",
  "get_page_count",
  "get_paper_metadata",
]);

export interface ToolBudgetState {
  getFullTextCalls: number;
  webSearchCalls: number;
  webSearchQueries: string[];
  webSearchQueriesByTool: Record<
    "web_search" | "search_scholarly_sources",
    string[]
  >;
  webFetchCalls: number;
  webFetchUrls: string[];
  narrowPaperTargets: Set<string>;
}

export interface ToolBudgetLimits {
  maxFullTextCallsPerTurn: number;
  maxWebSearchCallsPerTurn: number;
  maxWebFetchCallsPerTurn?: number;
}

export function isSearchToolName(
  toolName: string,
): toolName is "web_search" | "search_scholarly_sources" {
  return SEARCH_TOOL_NAMES.has(toolName as PaperToolName);
}

export function isHostedWebSearchResult(result: ToolExecutionResult): boolean {
  return (
    result.toolCall.function.name === "web_search" &&
    result.toolCall.id.startsWith(HOSTED_WEB_SEARCH_RESULT_ID_PREFIX)
  );
}

export function countHostedWebSearchResults(
  results: ToolExecutionResult[],
): number {
  return results.filter(isHostedWebSearchResult).length;
}

export function createToolBudgetState(
  previousResults: ToolExecutionResult[],
): ToolBudgetState {
  const state: ToolBudgetState = {
    getFullTextCalls: 0,
    webSearchCalls: 0,
    webSearchQueries: [],
    webSearchQueriesByTool: {
      web_search: [],
      search_scholarly_sources: [],
    },
    webFetchCalls: 0,
    webFetchUrls: [],
    narrowPaperTargets: new Set<string>(),
  };

  for (const result of previousResults) {
    // Provider-hosted search is executed remotely and is not part of the
    // local Scholar/OpenAlex/Bing/DuckDuckGo request budget.
    if (isHostedWebSearchResult(result)) {
      continue;
    }
    if (!shouldCountResultTowardBudget(result)) {
      continue;
    }

    const toolName = result.toolCall.function.name;
    if (toolName === "get_full_text") {
      state.getFullTextCalls += 1;
      continue;
    }
    if (isSearchToolName(toolName)) {
      state.webSearchCalls += 1;
      const query = normalizeWebSearchQuery(result.args?.query);
      if (query) {
        state.webSearchQueries.push(query);
        state.webSearchQueriesByTool[toolName].push(query);
      }
      continue;
    }
    if (toolName === "web_fetch") {
      state.webFetchCalls += 1;
      const url = normalizeWebFetchUrl(result.args?.url);
      if (url) {
        state.webFetchUrls.push(url);
      }
      continue;
    }
    if (NARROW_PAPER_TOOLS.has(toolName)) {
      state.narrowPaperTargets.add(getPaperTargetKey(result.args));
    }
  }

  return state;
}

export function getToolBudgetLimits(maxIterations: number): ToolBudgetLimits {
  const normalizedIterations =
    normalizeAgentMaxPlanningIterations(maxIterations);
  return {
    maxFullTextCallsPerTurn: Math.min(
      normalizedIterations,
      MAX_FULL_TEXT_CEILING,
    ),
    maxWebSearchCallsPerTurn: Math.min(
      MAX_WEB_SEARCH_CEILING,
      Math.max(1, Math.floor(normalizedIterations / 3)),
    ),
    maxWebFetchCallsPerTurn: Math.min(
      MAX_WEB_FETCH_CEILING,
      Math.max(1, Math.floor(normalizedIterations / 3)),
    ),
  };
}

export function getRemainingBudgetReminderNote(
  result: ToolExecutionResult,
  state: ToolBudgetState,
  limits: ToolBudgetLimits,
): string | null {
  if (result.status !== "completed" || isHostedWebSearchResult(result)) {
    return null;
  }

  const toolName = result.toolCall.function.name;
  if (isSearchToolName(toolName)) {
    const limit = limits.maxWebSearchCallsPerTurn;
    const remaining = Math.max(0, limit - state.webSearchCalls);
    if (remaining === 1 && limit >= 2) {
      return "[Budget note: 1 local external-search call remaining in this turn. Plan to synthesize from gathered results soon.]";
    }
    if (remaining === 0) {
      return "[Budget note: Local external-search budget for this turn is now exhausted (0 remaining). Do not call local search tools again; synthesize from gathered results or use Zotero library tools (unless vendor-hosted web_search remains exposed and allowed).]";
    }
    return null;
  }

  if (toolName === "web_fetch") {
    const limit = limits.maxWebFetchCallsPerTurn ?? MAX_WEB_FETCH_CEILING;
    const remaining = Math.max(0, limit - state.webFetchCalls);
    if (remaining === 1 && limit >= 2) {
      return "[Budget note: 1 web_fetch call remaining in this turn. Plan to synthesize from gathered pages soon.]";
    }
    if (remaining === 0) {
      return "[Budget note: web_fetch budget for this turn is now exhausted (0 remaining). Do not call web_fetch again; synthesize from gathered pages or Zotero evidence.]";
    }
    return null;
  }

  return null;
}

export function applyToolBudgetPolicy(
  toolCall: ToolCall,
  state: ToolBudgetState,
  limits: ToolBudgetLimits,
): ToolExecutionResult | null {
  // This policy is intentionally stateful: allowed calls update the per-turn
  // budget snapshot so later calls in the same planning pass see the new usage.
  const toolName = toolCall.function.name;
  const args = getNormalizedArgsRecord(toolCall);

  if (NARROW_PAPER_TOOLS.has(toolName)) {
    state.narrowPaperTargets.add(getPaperTargetKey(args));
    return null;
  }

  if (toolName === "get_full_text") {
    const targetKey = getPaperTargetKey(args);
    if (state.getFullTextCalls >= limits.maxFullTextCallsPerTurn) {
      return createBudgetBlockedResult(toolCall, args, {
        summary: "Blocked get_full_text because the turn budget is exhausted.",
        cause: `High-cost tool limit reached: get_full_text may only run ${limits.maxFullTextCallsPerTurn} times per user turn.`,
        suggestedFix:
          "Use the full-text result already gathered in this turn, or wait for a new user turn before requesting full text again.",
        saferAlternative:
          "Continue with section/page tools or synthesize from evidence already collected.",
        data: {
          tool: toolName,
          targetKey,
          getFullTextCalls: state.getFullTextCalls,
          limit: limits.maxFullTextCallsPerTurn,
        },
      });
    }
    if (
      state.getFullTextCalls >= 1 &&
      !state.narrowPaperTargets.has(targetKey)
    ) {
      return createEvidenceRequiredResult(toolCall, args, {
        summary:
          "Blocked get_full_text because repeated full-text fetches need narrower evidence for the same target.",
        cause:
          "After the first get_full_text call in a turn, another full-text fetch requires narrower paper evidence for that target.",
        suggestedFix:
          "Use get_paper_section, search_paper_content, get_pages, get_outline, list_sections, get_page_count, or get_paper_metadata for this target first, then retry get_full_text if it is still necessary.",
        saferAlternative:
          "Continue with narrower paper tools or synthesize from the evidence already gathered.",
        data: {
          tool: toolName,
          targetKey,
          getFullTextCalls: state.getFullTextCalls,
          narrowPaperTargets: [...state.narrowPaperTargets],
        },
      });
    }

    state.getFullTextCalls += 1;
    return null;
  }

  if (isSearchToolName(toolName)) {
    const query = normalizeWebSearchQuery(args?.query);
    const previousQueriesForTool = state.webSearchQueriesByTool[toolName];
    if (query && hasObviouslyRepeatedWebSearch(query, previousQueriesForTool)) {
      return createBudgetBlockedResult(toolCall, args, {
        summary: `Blocked ${toolName} because this turn already used a similar search query.`,
        cause:
          "A similar external-search query already used this turn would likely return redundant results.",
        suggestedFix:
          "Use the search results already gathered, or materially narrow the question before searching again.",
        saferAlternative:
          "Use Zotero library tools or synthesize from current-turn evidence instead of repeating external search.",
        data: {
          tool: toolName,
          query,
          previousQueries: [...previousQueriesForTool],
        },
      });
    }
    if (state.webSearchCalls >= limits.maxWebSearchCallsPerTurn) {
      return createBudgetBlockedResult(toolCall, args, {
        summary: `Blocked ${toolName} because the turn search budget is exhausted.`,
        cause: `Local external-search limit reached: local web and scholarly search may only run ${limits.maxWebSearchCallsPerTurn} times per user turn. Vendor-hosted web_search does not use this budget.`,
        suggestedFix:
          "Use the local search results already gathered in this turn. If vendor-hosted web_search is currently exposed and ordinary web evidence is allowed, it may still be used; otherwise wait for a new user turn before searching locally again.",
        saferAlternative:
          "Prefer Zotero library tools or narrower local evidence before adding another external search.",
        data: {
          tool: toolName,
          query,
          webSearchCalls: state.webSearchCalls,
          limit: limits.maxWebSearchCallsPerTurn,
        },
      });
    }

    state.webSearchCalls += 1;
    if (query) {
      state.webSearchQueries.push(query);
      state.webSearchQueriesByTool[toolName].push(query);
    }
    return null;
  }

  if (toolName === "web_fetch") {
    const url = normalizeWebFetchUrl(args?.url);
    if (url && state.webFetchUrls.includes(url)) {
      return createBudgetBlockedResult(toolCall, args, {
        summary:
          "Blocked web_fetch because this exact page was already fetched in this turn.",
        cause:
          "The same URL was already fetched in this user turn; fetching it again would duplicate page content and cost.",
        suggestedFix:
          "Use the page content already gathered in this turn, or fetch a different canonical URL.",
        saferAlternative:
          "Use web_search or Zotero evidence if the existing page content is insufficient.",
        data: { tool: toolName, url, previousUrls: [...state.webFetchUrls] },
      });
    }
    const limit = limits.maxWebFetchCallsPerTurn ?? MAX_WEB_FETCH_CEILING;
    if (state.webFetchCalls >= limit) {
      return createBudgetBlockedResult(toolCall, args, {
        summary: `Blocked web_fetch because the turn fetch budget is exhausted.`,
        cause: `Web Fetch may only run ${limit} times per user turn.`,
        suggestedFix:
          "Use the page content already gathered in this turn, or ask for a new user turn before fetching more pages.",
        saferAlternative:
          "Synthesize from the search summaries, fetched pages, or Zotero evidence already gathered in this turn instead of calling web_fetch again.",
        data: {
          tool: toolName,
          url,
          webFetchCalls: state.webFetchCalls,
          limit,
        },
      });
    }
    state.webFetchCalls += 1;
    if (url) {
      state.webFetchUrls.push(url);
    }
    return null;
  }

  return null;
}

function normalizeWebFetchUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const url = new URL(trimmed);
    url.hash = "";
    return url.toString();
  } catch {
    return trimmed;
  }
}

function createBudgetBlockedResult(
  toolCall: ToolCall,
  args: Record<string, unknown> | null,
  options: {
    summary: string;
    cause: string;
    suggestedFix: string;
    saferAlternative: string;
    data?: Record<string, unknown>;
  },
): ToolExecutionResult {
  return {
    toolCall,
    args: args || undefined,
    metadata: getToolRuntimeMetadata(toolCall.function.name) || undefined,
    policyTrace: [
      {
        stage: "planner",
        policy: "budget_block",
        outcome: "blocked",
        summary: options.summary,
        detail: options.cause,
        data: options.data,
      },
    ],
    status: "failed",
    content: formatToolError({
      summary: `Tool budget exhausted for ${toolCall.function.name}.`,
      category: "budget_exhausted",
      retryable: false,
      cause: options.cause,
      suggestedFix: options.suggestedFix,
      saferAlternative: options.saferAlternative,
    }),
    error: options.cause,
  };
}

function createEvidenceRequiredResult(
  toolCall: ToolCall,
  args: Record<string, unknown> | null,
  options: {
    summary: string;
    cause: string;
    suggestedFix: string;
    saferAlternative: string;
    data?: Record<string, unknown>;
  },
): ToolExecutionResult {
  return {
    toolCall,
    args: args || undefined,
    metadata: getToolRuntimeMetadata(toolCall.function.name) || undefined,
    policyTrace: [
      {
        stage: "planner",
        policy: "budget_block",
        outcome: "blocked",
        summary: options.summary,
        detail: options.cause,
        data: options.data,
      },
    ],
    status: "failed",
    content: formatToolError({
      summary: `Additional evidence required before retrying ${toolCall.function.name}.`,
      category: "evidence_required",
      retryable: false,
      cause: options.cause,
      suggestedFix: options.suggestedFix,
      saferAlternative: options.saferAlternative,
    }),
    error: options.cause,
  };
}

function shouldCountResultTowardBudget(result: ToolExecutionResult): boolean {
  if (result.status === "denied") {
    return false;
  }

  const parsed = parseToolError(result.content);
  const summary = parsed?.summary || "";
  if (
    parsed?.category === "invalid_arguments" ||
    parsed?.category === "permission_denied" ||
    parsed?.category === "budget_exhausted" ||
    parsed?.category === "evidence_required" ||
    summary.startsWith("Repeated unchanged tool call blocked")
  ) {
    return false;
  }

  return true;
}

function getNormalizedArgsRecord(
  toolCall: ToolCall,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(toolCall.function.arguments);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return preflightToolArguments(
      toolCall.function.name,
      parsed as Record<string, unknown>,
    );
  } catch {
    return null;
  }
}

function getPaperTargetKey(args?: Record<string, unknown> | null): string {
  return typeof args?.itemKey === "string" && args.itemKey
    ? args.itemKey
    : CURRENT_PAPER_TARGET;
}

function normalizeWebSearchQuery(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }

  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasObviouslyRepeatedWebSearch(
  query: string,
  previousQueries: string[],
): boolean {
  return previousQueries.some((previous) =>
    isObviouslyRepeatedQuery(query, previous),
  );
}

function isObviouslyRepeatedQuery(query: string, previous: string): boolean {
  if (!query || !previous) {
    return false;
  }
  if (query === previous) {
    return true;
  }

  const shorter = query.length <= previous.length ? query : previous;
  const longer = query.length > previous.length ? query : previous;
  if (shorter.length >= 12 && longer.includes(shorter)) {
    return true;
  }

  const queryTokens = new Set(query.split(" ").filter(Boolean));
  const previousTokens = new Set(previous.split(" ").filter(Boolean));
  const intersectionSize = [...queryTokens].filter((token) =>
    previousTokens.has(token),
  ).length;
  const overlapRatio =
    intersectionSize /
    Math.max(1, Math.min(queryTokens.size, previousTokens.size));

  return (
    overlapRatio >= 0.75 && Math.min(queryTokens.size, previousTokens.size) >= 3
  );
}
