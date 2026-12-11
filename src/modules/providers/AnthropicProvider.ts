import {
  normalizeTokenUsage,
  type MessageTokenUsage,
} from "../chat/message-token-usage";
/**
 * AnthropicProvider - Claude API implementation
 * Uses Anthropic Messages API format (different from OpenAI)
 */

import { BaseProvider } from "./BaseProvider";
import type {
  ChatMessage,
  StreamCallbacks,
  StreamToolCallingCallbacks,
  ToolCallingStopReason,
} from "../../types/chat";
import type {
  PdfAttachment,
  AnthropicTool,
  AnthropicToolUseBlock,
  AnthropicToolResultBlock,
  AnthropicMessage,
  AnthropicTextBlock,
  AnthropicImageBlock,
  AnthropicDocumentBlock,
  ToolCallingCompletionResult,
  ToolCallingOptions,
} from "../../types/provider";
import type { ToolDefinition, ToolCall } from "../../types/tool";
import { parseSSEStreamWithToolCalling } from "./SSEParser";
import { normalizeToolCallingStopReason } from "./stopReason";

export class AnthropicProvider extends BaseProvider {
  private isDynamicMidTurnSystemNotice(
    message: ChatMessage,
    index: number,
    firstNonSystemIndex: number,
  ): boolean {
    if (message.role !== "system" || firstNonSystemIndex < 0) {
      return false;
    }
    if (index <= firstNonSystemIndex) {
      return false;
    }
    return (
      message.id !== "cache-checkpoint" &&
      message.id !== "cache-checkpoint-history" &&
      message.id !== "runtime-context" &&
      message.id !== "runtime-context-history"
    );
  }

  private buildSystemPrompt(messages: ChatMessage[]): string | undefined {
    const firstNonSystemIndex = messages.findIndex(
      (message) => message.role !== "system" && message.role !== "error",
    );
    const sections = [
      this._config.systemPrompt,
      ...messages
        .filter(
          (message, index) =>
            message.role === "system" &&
            !this.isDynamicMidTurnSystemNotice(
              message,
              index,
              firstNonSystemIndex,
            ),
        )
        .map((message) => message.content),
    ].filter(
      (section): section is string =>
        typeof section === "string" && section.trim().length > 0,
    );
    return sections.length > 0 ? sections.join("\n\n") : undefined;
  }

  async streamChatCompletion(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    pdfAttachment?: PdfAttachment,
    signal?: AbortSignal,
  ): Promise<void> {
    const { onError } = callbacks;

    if (!this.isReady()) {
      onError(new Error("Provider is not configured"));
      return;
    }

    try {
      const anthropicMessages = this.formatAnthropicMessages(
        messages,
        pdfAttachment,
      );

      const response = await fetch(`${this._config.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "x-api-key": this._config.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this._config.defaultModel,
          max_tokens: this._config.maxTokens || 8192,
          system: this.buildSystemPrompt(messages),
          messages: anthropicMessages,
          stream: true,
        }),
        signal,
      });

      await this.validateResponse(response);
      await this.streamWithCallbacks(response, "anthropic", callbacks);
    } catch (error) {
      onError(this.wrapError(error));
    }
  }

  async chatCompletion(
    messages: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.isReady()) {
      throw new Error("Provider is not configured");
    }

    const anthropicMessages = this.formatAnthropicMessages(messages);

    const response = await fetch(`${this._config.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "x-api-key": this._config.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this._config.defaultModel,
        max_tokens: this._config.maxTokens || 8192,
        system: this.buildSystemPrompt(messages),
        messages: anthropicMessages,
      }),
      signal,
    });

    await this.validateResponse(response);

    const data = (await response.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };

    return (
      data.content
        ?.filter((block) => block.type === "text")
        .map((block) => block.text || "")
        .join("") || ""
    );
  }

  async testConnection(): Promise<boolean> {
    if (!this._config.defaultModel) {
      return false;
    }
    return this.runTestConnection(() =>
      fetch(`${this._config.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "x-api-key": this._config.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this._config.defaultModel,
          max_tokens: 10,
          messages: [{ role: "user", content: "Hi" }],
        }),
      }),
    );
  }

  async getAvailableModels(): Promise<string[] | null> {
    // The plugin never lists Claude models from the API, so the settings panel
    // tells the user to add model ids by hand instead of pretending a refresh
    // happened.
    return null;
  }

  /**
   * Convert OpenAI tool definition format to Anthropic format
   */
  private convertToAnthropicTools(tools: ToolDefinition[]): AnthropicTool[] {
    return tools.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: {
        type: "object" as const,
        properties: tool.function.parameters.properties,
        required: tool.function.parameters.required,
      },
    }));
  }

  /**
   * Format messages for Anthropic API with tool calling support
   * Handles tool_calls from assistant and tool results from user
   *
   * Key differences from OpenAI:
   * - Tool results must be wrapped in a "user" message
   * - Consecutive tool results are combined into one user message
   * - Tool calls use "tool_use" blocks in assistant messages
   */
  private appendUserContent(
    result: AnthropicMessage[],
    content: AnthropicMessage["content"],
  ): void {
    const previous = result[result.length - 1];
    if (previous && previous.role === "user") {
      const prevBlocks =
        typeof previous.content === "string"
          ? [{ type: "text" as const, text: previous.content }]
          : previous.content;
      const nextBlocks =
        typeof content === "string"
          ? [{ type: "text" as const, text: content }]
          : content;
      previous.content = [...prevBlocks, ...nextBlocks];
      return;
    }
    result.push({
      role: "user",
      content,
    });
  }

  private appendInlineUserNotice(
    result: AnthropicMessage[],
    content: string,
  ): void {
    this.appendUserContent(result, `[System Notice]\n${content}`);
  }

  protected override formatAnthropicMessages(
    messages: ChatMessage[],
    pdfAttachment?: PdfAttachment,
  ): AnthropicMessage[] {
    const filteredMessages = this.filterMessages(messages);
    const firstNonSystemIndex = filteredMessages.findIndex(
      (msg) => msg.role !== "system",
    );
    const firstUserIndex = filteredMessages.findIndex(
      (msg) => msg.role === "user",
    );
    const result: AnthropicMessage[] = [];

    for (let index = 0; index < filteredMessages.length; index += 1) {
      const msg = filteredMessages[index];
      if (msg.role === "system") {
        if (
          this.isDynamicMidTurnSystemNotice(msg, index, firstNonSystemIndex) &&
          msg.content.trim().length > 0
        ) {
          this.appendInlineUserNotice(result, msg.content);
        }
        continue;
      }

      const shouldAttachPdf =
        pdfAttachment && msg.role === "user" && index === firstUserIndex;
      const hasImages = msg.images && msg.images.length > 0;

      let content: AnthropicMessage["content"];
      if (hasImages || shouldAttachPdf) {
        const blocks: (
          | AnthropicTextBlock
          | AnthropicImageBlock
          | AnthropicDocumentBlock
        )[] = [];

        if (shouldAttachPdf) {
          blocks.push({
            type: "document",
            source: {
              type: "base64",
              media_type: pdfAttachment.mimeType,
              data: pdfAttachment.data,
            },
          });
        }

        if (msg.images) {
          for (const img of msg.images) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: img.mimeType,
                data: img.data,
              },
            });
          }
        }

        blocks.push({ type: "text", text: msg.content });
        content = blocks;
      } else {
        content = msg.content;
      }

      if (msg.role === "user") {
        this.appendUserContent(result, content);
      } else if (msg.role === "assistant") {
        result.push({ role: "assistant", content });
      }
    }

    return result;
  }

  private formatMessagesWithTools(messages: ChatMessage[]): AnthropicMessage[] {
    const result: AnthropicMessage[] = [];
    const firstNonSystemIndex = messages.findIndex(
      (msg) => msg.role !== "system" && msg.role !== "error",
    );
    const filtered: Array<{ msg: ChatMessage; isInlineNotice: boolean }> = [];
    for (let idx = 0; idx < messages.length; idx += 1) {
      const msg = messages[idx];
      if (msg.role === "error") continue;
      if (msg.role === "system") {
        if (
          this.isDynamicMidTurnSystemNotice(msg, idx, firstNonSystemIndex) &&
          msg.content.trim().length > 0
        ) {
          filtered.push({ msg, isInlineNotice: true });
        }
        continue;
      }
      filtered.push({ msg, isInlineNotice: false });
    }

    for (let i = 0; i < filtered.length; i++) {
      const { msg, isInlineNotice } = filtered[i];

      if (isInlineNotice) {
        this.appendInlineUserNotice(result, msg.content);
        continue;
      }

      // Handle tool messages - combine consecutive tool results into one user message
      if (msg.role === "tool") {
        const toolResults: AnthropicToolResultBlock[] = [];
        let j = i;

        // Collect all consecutive tool result messages
        while (
          j < filtered.length &&
          !filtered[j].isInlineNotice &&
          filtered[j].msg.role === "tool"
        ) {
          const toolMsg = filtered[j].msg;
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolMsg.tool_call_id!,
            content: toolMsg.content,
          });
          j++;
        }

        // Skip the messages we've processed
        i = j - 1;

        // Anthropic requires tool results in a "user" message
        result.push({
          role: "user",
          content: toolResults,
        });
        continue;
      }

      // Handle assistant messages with tool_calls
      if (
        msg.role === "assistant" &&
        msg.tool_calls &&
        msg.tool_calls.length > 0
      ) {
        const content: (AnthropicTextBlock | AnthropicToolUseBlock)[] = [];

        // Add text content if present
        if (msg.content && msg.content.trim()) {
          content.push({ type: "text", text: msg.content });
        }

        // Convert OpenAI tool_calls to Anthropic tool_use blocks
        for (const tc of msg.tool_calls) {
          let parsedInput: Record<string, unknown> = {};
          try {
            parsedInput = JSON.parse(tc.function.arguments);
          } catch {
            // If JSON parse fails, wrap the raw string
            parsedInput = { raw: tc.function.arguments };
          }

          content.push({
            type: "tool_use",
            id: tc.id,
            name: tc.function.name,
            input: parsedInput,
          });
        }

        result.push({
          role: "assistant",
          content,
        });
        continue;
      }

      // Handle regular user/assistant messages
      if (msg.role === "user" || msg.role === "assistant") {
        const hasImages = msg.images && msg.images.length > 0;

        if (hasImages) {
          const content: (AnthropicTextBlock | AnthropicImageBlock)[] = [];

          // Add images first
          if (msg.images) {
            for (const img of msg.images) {
              content.push({
                type: "image",
                source: {
                  type: "base64",
                  media_type: img.mimeType,
                  data: img.data,
                },
              });
            }
          }

          // Add text
          content.push({ type: "text", text: msg.content });

          if (msg.role === "user") {
            this.appendUserContent(result, content);
          } else {
            result.push({
              role: msg.role,
              content,
            });
          }
        } else if (msg.role === "user") {
          // Plain text user message (merge if preceded by an inline notice)
          this.appendUserContent(result, msg.content);
        } else {
          // Plain text assistant message
          result.push({
            role: msg.role,
            content: msg.content,
          });
        }
      }
    }

    return result;
  }

  /**
   * Chat completion with tool calling support (non-streaming)
   * Returns both content and tool_calls
   */
  async chatCompletionWithTools(
    messages: ChatMessage[],
    tools?: ToolDefinition[],
    signal?: AbortSignal,
    options?: ToolCallingOptions,
  ): Promise<ToolCallingCompletionResult> {
    if (!this.isReady()) {
      throw new Error("Provider is not configured");
    }

    const anthropicMessages = this.formatMessagesWithTools(messages);

    const requestBody: Record<string, unknown> = {
      model: this._config.defaultModel,
      max_tokens: this._config.maxTokens || 8192,
      system: this.buildSystemPrompt(messages),
      messages: anthropicMessages,
    };

    // Add tools if provided
    if (tools && tools.length > 0) {
      requestBody.tools = this.convertToAnthropicTools(tools);
      requestBody.tool_choice = { type: options?.toolChoice || "auto" };
      ztoolkit.log(
        "[AnthropicProvider.chatCompletionWithTools] Sending request with",
        tools.length,
        "tools",
      );
    }

    const response = await fetch(`${this._config.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "x-api-key": this._config.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal,
    });

    await this.validateResponse(response);

    const data = (await response.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: unknown;
      stop_reason?: string;
    };

    // Extract text content
    const textContent =
      data.content
        ?.filter((block) => block.type === "text")
        .map((block) => block.text || "")
        .join("") || "";

    // Extract tool calls
    const toolUseBlocks =
      data.content?.filter((block) => block.type === "tool_use") || [];

    const toolCalls: ToolCall[] = toolUseBlocks.map((block) => ({
      id: block.id!,
      type: "function" as const,
      function: {
        name: block.name!,
        arguments: JSON.stringify(block.input || {}),
      },
    }));

    ztoolkit.log(
      "[AnthropicProvider.chatCompletionWithTools] Response stop_reason:",
      data.stop_reason,
    );
    ztoolkit.log(
      "[AnthropicProvider.chatCompletionWithTools] Tool calls count:",
      toolCalls.length,
    );

    return {
      tokenUsage: normalizeTokenUsage(data.usage, "anthropic"),
      content: textContent,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      stopReason: normalizeToolCallingStopReason(data.stop_reason),
    };
  }

  /**
   * Stream chat completion with tool calling support
   * 流式 tool calling，实时返回文本和工具调用
   */
  async streamChatCompletionWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    callbacks: StreamToolCallingCallbacks,
    signal?: AbortSignal,
    options?: ToolCallingOptions,
  ): Promise<void> {
    const {
      onTextDelta,
      onToolCallStart,
      onToolCallDelta,
      onComplete,
      onError,
    } = callbacks;

    if (!this.isReady()) {
      onError(new Error("Provider is not configured"));
      return;
    }

    try {
      const anthropicMessages = this.formatMessagesWithTools(messages);

      const requestBody: Record<string, unknown> = {
        model: this._config.defaultModel,
        max_tokens: this._config.maxTokens || 8192,
        system: this.buildSystemPrompt(messages),
        messages: anthropicMessages,
        stream: true,
      };

      if (tools.length > 0) {
        requestBody.tools = this.convertToAnthropicTools(tools);
        requestBody.tool_choice = { type: options?.toolChoice || "auto" };
      }

      ztoolkit.log(
        "[AnthropicProvider.streamChatCompletionWithTools] Sending streaming request with",
        tools.length,
        "tools",
      );

      const response = await fetch(`${this._config.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "x-api-key": this._config.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal,
      });

      await this.validateResponse(response);
      const reader = this.getResponseReader(response);

      // 累积状态
      let fullContent = "";
      const toolCallsMap = new Map<
        number,
        { id: string; name: string; arguments: string }
      >();
      let stopReason: ToolCallingStopReason = "end_turn";

      let tokenUsage: MessageTokenUsage | undefined;
      await parseSSEStreamWithToolCalling(reader, "anthropic", {
        onUsage: (usage) => {
          tokenUsage = usage;
        },
        onEvent: (event) => {
          switch (event.type) {
            case "text_delta":
              fullContent += event.text;
              onTextDelta(event.text);
              break;

            case "tool_call_start":
              toolCallsMap.set(event.index, {
                id: event.id,
                name: event.name,
                arguments: "",
              });
              onToolCallStart({
                index: event.index,
                id: event.id,
                name: event.name,
              });
              break;

            case "tool_call_delta": {
              const tc = toolCallsMap.get(event.index);
              if (tc) {
                tc.arguments += event.argumentsDelta;
              }
              onToolCallDelta(event.index, event.argumentsDelta);
              break;
            }

            case "done":
              stopReason = event.stopReason;
              break;

            case "error":
              onError(event.error);
              break;
          }
        },
      });

      // 构建最终的 toolCalls 数组
      const toolCalls: ToolCall[] = [];
      for (const [, tc] of toolCallsMap) {
        toolCalls.push({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        });
      }

      onComplete({
        tokenUsage,
        content: fullContent,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        stopReason,
      });
    } catch (error) {
      onError(this.wrapError(error));
    }
  }
}
