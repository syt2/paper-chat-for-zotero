import { assert } from "chai";
import { isStablePrefixPromptCacheTarget } from "../src/modules/providers/prompt-cache-diagnostics.ts";

function provider(id: string, defaultModel: string, type?: string) {
  return { config: { id, type, defaultModel } };
}

describe("isStablePrefixPromptCacheTarget", function () {
  it("uses the stable prefix path for provider-managed cache families", function () {
    for (const model of [
      "gemini-4-hydrogen",
      "deepseek-v4.1-flash",
      "gpt-6.1-terra",
      "glm-5.3",
      "kimi-k3.1-pro",
      "minimax-m3",
      "step-5-preview",
      "muse-spark-1.3-contributor",
      "mimo-v2.6-flash",
      "hy4-flash",
    ]) {
      assert.isTrue(
        isStablePrefixPromptCacheTarget(
          provider("paperchat", model, "paperchat"),
        ),
        model,
      );
    }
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

  it("keeps provider-managed cache paths outside PaperChat", function () {
    assert.isTrue(
      isStablePrefixPromptCacheTarget(provider("deepseek", "deepseek-chat")),
    );
    assert.isTrue(
      isStablePrefixPromptCacheTarget(
        provider("custom", "google/gemini-4-neon"),
      ),
    );
  });

  it("keeps explicit checkpoints only for Claude", function () {
    assert.isFalse(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "claude-sonnet-4-6"),
      ),
    );
    assert.isFalse(
      isStablePrefixPromptCacheTarget(
        provider("paperchat", "custom-anthropic-model", "paperchat"),
        "claude-opus-4-6",
      ),
    );
    assert.isFalse(
      isStablePrefixPromptCacheTarget(provider("claude", "claude-opus-4-6")),
    );
  });
});
