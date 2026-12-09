import { assert } from "chai";
import { isStablePrefixPromptCacheTarget } from "../src/modules/providers/prompt-cache-diagnostics.ts";

function provider(id: string, defaultModel: string) {
  return { config: { id, defaultModel } };
}

describe("isStablePrefixPromptCacheTarget", function () {
  it("uses the stable prefix path for Gemini models", function () {
    assert.isTrue(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "gemini-4-hydrogen"),
      ),
    );
    assert.isTrue(
      isStablePrefixPromptCacheTarget(
        provider("custom", "google/gemini-4-neon"),
      ),
    );
  });

  it("honors the resolved PaperChat model", function () {
    assert.isTrue(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "gpt-6.1-terra"),
        "gemini-4-carbon",
      ),
    );
    assert.isFalse(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "gemini-4-carbon"),
        "claude-sonnet-4-6",
      ),
    );
  });

  it("keeps the existing DeepSeek path and excludes unrelated models", function () {
    assert.isTrue(
      isStablePrefixPromptCacheTarget(provider("deepseek", "deepseek-chat")),
    );
    assert.isTrue(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "deepseek-v4.1-flash"),
      ),
    );
    assert.isFalse(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "claude-sonnet-4-6"),
      ),
    );
    assert.isFalse(
      isStablePrefixPromptCacheTarget(provider("openai", "gpt-6.1-terra")),
    );
  });
});
