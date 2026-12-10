import { assert } from "chai";
import type { PaperStructureExtended, ToolCall } from "../src/types/tool";
import {
  searchPaperContentLocally,
  stemEnglishToken,
} from "../src/modules/chat/pdf-tools/localPaperSearch.ts";
import { executeSearchPaperContent } from "../src/modules/chat/pdf-tools/toolExecutors.ts";
import { deriveToolEvidenceRecords } from "../src/modules/chat/evidence/index.ts";
import { preflightToolArguments } from "../src/modules/chat/tool-arguments/ToolArgumentPreflight.ts";

function buildPaper(pagesText: string[]): PaperStructureExtended {
  const fullText = pagesText.join("\f");
  const pages = [];
  const sections = [];
  let cursor = 0;

  for (let i = 0; i < pagesText.length; i += 1) {
    const content = pagesText[i];
    const startIndex = cursor;
    const endIndex = startIndex + content.length;
    pages.push({
      pageNumber: i + 1,
      startIndex,
      endIndex,
      content,
    });
    const firstLine = content.split("\n")[0]?.trim() || `Page ${i + 1}`;
    sections.push({
      name: firstLine,
      normalizedName: firstLine.toLowerCase().replace(/\s+/g, "_"),
      content,
      startIndex,
      endIndex,
    });
    cursor = endIndex + 1;
  }

  return {
    metadata: {},
    fullText,
    pages,
    sections,
    pageCount: pages.length,
  };
}

describe("local paper search (BM25 + phrase + proximity)", function () {
  let originalZtoolkit: unknown;

  beforeEach(function () {
    originalZtoolkit = (globalThis as { ztoolkit?: unknown }).ztoolkit;
    (globalThis as { ztoolkit?: unknown }).ztoolkit = {
      log: () => undefined,
    };
  });

  afterEach(function () {
    (globalThis as { ztoolkit?: unknown }).ztoolkit = originalZtoolkit;
  });

  it("ranks rare academic terms and full multi-term matches above generic noise", function () {
    const paper = buildPaper([
      "Introduction\n\nThis model improves accuracy on general benchmarks. The model is fast and simple.",
      "Methods\n\nTo mitigate overfitting, we apply LoRA adapters with cosine learning-rate decay and weight decay regularization.",
      "Results\n\nTable 2 summarizes the ablation study on CIFAR-10 showing p < 0.05 significance and 92.4 F1-score.",
    ]);

    const results = searchPaperContentLocally(paper, {
      query: "LoRA weight decay",
      maxResults: 3,
    });

    assert.isAtLeast(results.length, 1);
    assert.equal(results[0].page, 2);
    assert.include(results[0].quote, "LoRA adapters");
  });

  it("matches exact tables, equations, hyphenated PDF wraps, and English stems", function () {
    const paper = buildPaper([
      "Architecture\n\nThe multi-head trans-\nformer architecture uses GPT-4o as an evaluator and Eq. (3) for loss.",
      "Training\n\nWe regularized the embeddings during fine-tuning to improve generalization.",
      "Evaluation\n\nTable 2: Ablation study on ResNet-50 with p<0.05.",
    ]);

    const wrapped = searchPaperContentLocally(paper, {
      query: "transformer GPT-4o",
    });
    assert.equal(wrapped[0].page, 1);
    assert.include(wrapped[0].quote, "trans-\nformer");

    const stemmed = searchPaperContentLocally(paper, {
      query: "regularization embedding",
    });
    assert.equal(stemmed[0].page, 2);
    assert.include(stemmed[0].quote, "regularized the embeddings");
    assert.equal(
      stemEnglishToken("regularization"),
      stemEnglishToken("regularized"),
    );
    assert.equal(stemEnglishToken("embeddings"), stemEnglishToken("embedded"));

    const tableHit = searchPaperContentLocally(paper, {
      query: "Table 2 ResNet-50",
    });
    assert.equal(tableHit[0].page, 3);
    assert.include(tableHit[0].quote, "Table 2");
  });

  it("supports CJK phrases and bigrams without spaces", function () {
    const paper = buildPaper([
      "引言\n\n本文提出了一种面向长文本的稀疏自注意力机制，用于降低显存占用。",
      "实验\n\n在消融实验中，移除权重衰减会导致验证集明显过拟合。",
    ]);

    const cjkHit = searchPaperContentLocally(paper, {
      query: "注意力机制",
    });
    assert.equal(cjkHit[0].page, 1);
    assert.include(cjkHit[0].quote, "稀疏自注意力机制");

    const ablationHit = searchPaperContentLocally(paper, {
      query: "消融实验 过拟合",
    });
    assert.equal(ablationHit[0].page, 2);
    assert.include(ablationHit[0].quote, "消融实验");
  });

  it("supports multi-query synonym/bilingual variants and boosts multi-variant hits", function () {
    const paper = buildPaper([
      "Setup\n\nWe train with standard AdamW optimizer for 10 epochs.",
      "Regularization\n\nWe prevent overfitting by combining dropout (p=0.2) and weight decay (1e-2).",
      "Appendix\n\nDropout alone was evaluated on a smaller split.",
    ]);

    const results = searchPaperContentLocally(paper, {
      query: "过拟合",
      queries: ["overfitting", "dropout", "weight decay"],
      maxResults: 3,
    });

    assert.isAtLeast(results.length, 2);
    assert.equal(results[0].page, 2);
    assert.include(results[0].quote, "dropout");
    assert.include(results[0].quote, "weight decay");
  });

  it("centers snippet around match in long single-newline passages and emits valid evidence", async function () {
    const prefix = Array.from(
      { length: 18 },
      (_, i) =>
        `Background sentence ${i + 1} describing standard baseline setup.`,
    ).join("\n");
    const target =
      "Key finding: SpectralNorm-Q reduces variance by 41.7% on the held-out benchmark.";
    const suffix = Array.from(
      { length: 10 },
      (_, i) => `Follow-up note ${i + 1} discussing implementation details.`,
    ).join("\n");
    const paper = buildPaper([`Experiments\n${prefix}\n${target}\n${suffix}`]);

    const raw = await executeSearchPaperContent(
      { query: "SpectralNorm-Q variance", max_results: 3 },
      paper,
      "ITEM0001",
    );

    assert.include(raw, "SpectralNorm-Q reduces variance by 41.7%");

    // Verify EvidenceExtractor validates the emitted manifest and quote cleanly.
    const toolCall: ToolCall = {
      id: "call-local-1",
      type: "function",
      function: {
        name: "search_paper_content",
        arguments: JSON.stringify({ query: "SpectralNorm-Q variance" }),
      },
    };
    const withSourceHeader = `Source item key: ITEM0001\n${raw}`;
    const records = deriveToolEvidenceRecords(toolCall, withSourceHeader, [
      { type: "item", key: "ITEM0001" },
      { type: "page", itemKey: "ITEM0001", page: 1 },
    ]);
    assert.equal(records.length, 1);
    assert.equal(records[0].page, 1);
    assert.include(records[0].quote, "SpectralNorm-Q");
  });

  it("never invokes embedding indexing on single-paper search and skips semantic search when local hits", async function () {
    const paper = buildPaper([
      "Methods\n\nFlashAttention fuses softmax tiling inside SRAM to avoid HBM reads.",
    ]);

    let isAvailableCalled = false;
    let indexCalled = false;
    let searchCalled = false;

    const semanticStub = {
      isAvailable: async () => {
        isAvailableCalled = true;
        return true;
      },
      isIndexed: async () => false,
      indexPaper: async () => {
        indexCalled = true;
      },
      searchPaper: async () => {
        searchCalled = true;
        return [];
      },
    };

    // Case 1: Local match -> semantic service is never touched.
    const hitResult = await executeSearchPaperContent(
      { query: "FlashAttention SRAM" },
      paper,
      "ITEM0001",
      semanticStub,
    );
    assert.include(hitResult, "FlashAttention fuses softmax");
    assert.isFalse(isAvailableCalled);
    assert.isFalse(indexCalled);
    assert.isFalse(searchCalled);

    // Case 2: Local miss + not indexed -> still never blocks to call indexPaper.
    const missResult = await executeSearchPaperContent(
      { query: "unrelated nonexistent concept" },
      paper,
      "ITEM0001",
      semanticStub,
    );
    assert.include(missResult, "No results found");
    assert.include(missResult, "queries");
    assert.isTrue(isAvailableCalled);
    assert.isFalse(indexCalled);
    assert.isFalse(searchCalled);
  });

  it("repairs search_paper_content and search_fulltext argument aliases in preflight", function () {
    const paperArgs = preflightToolArguments("search_paper_content", {
      keywords: ["dropout", "weight decay"],
      maxResults: "8",
    });
    assert.equal(paperArgs.query, "dropout");
    assert.deepEqual(paperArgs.queries, ["dropout", "weight decay"]);
    assert.equal(paperArgs.max_results, 8);

    const fulltextArgs = preflightToolArguments("search_fulltext", {
      terms: '["LoRA", "adapter"]',
      collection_key: "COLL1234",
      item_keys: "AAAA1111, BBBB2222",
    });
    assert.equal(fulltextArgs.query, "LoRA");
    assert.deepEqual(fulltextArgs.queries, ["LoRA", "adapter"]);
    assert.equal(fulltextArgs.collectionKey, "COLL1234");
    assert.deepEqual(fulltextArgs.itemKeys, ["AAAA1111", "BBBB2222"]);

    const itemArgs = preflightToolArguments("search_items", {
      query: "attention",
      collection_key: "COLL1234",
      item_type: null,
    });
    assert.equal(itemArgs.collectionKey, "COLL1234");
    assert.isUndefined(itemArgs.itemType);

    const nullOptArgs = preflightToolArguments("search_paper_content", {
      query: "dropout",
      queries: null,
      max_results: "",
    });
    assert.deepEqual(nullOptArgs, { query: "dropout" });
  });

  it("centers 500-char snippet when match sits past char 500 inside a single 630-char paragraph", async function () {
    const filler = "A".repeat(42) + " "; // 43 chars
    // 13 * 43 = 559 chars before the target phrase, total ~635 chars (< 680 MAX_BLOCK_CHARS)
    const singleParagraph =
      filler.repeat(13) +
      "TargetTokenZ99 achieves 98.2% precision at the tail.";
    assert.isAbove(singleParagraph.length, 580);
    assert.isBelow(singleParagraph.length, 675);

    const paper = buildPaper([`Results\n\n${singleParagraph}`]);
    const raw = await executeSearchPaperContent(
      { query: "TargetTokenZ99 precision" },
      paper,
      "ITEM0001",
    );

    assert.include(raw, "TargetTokenZ99 achieves 98.2% precision");

    const toolCall: ToolCall = {
      id: "call-tail-1",
      type: "function",
      function: {
        name: "search_paper_content",
        arguments: JSON.stringify({ query: "TargetTokenZ99 precision" }),
      },
    };
    const records = deriveToolEvidenceRecords(
      toolCall,
      `Source item key: ITEM0001\n${raw}`,
      [
        { type: "item", key: "ITEM0001" },
        { type: "page", itemKey: "ITEM0001", page: 1 },
      ],
    );
    assert.equal(records.length, 1);
    assert.include(records[0].quote, "TargetTokenZ99 achieves 98.2% precision");
    assert.isAtMost(records[0].quote.length, 500);
  });
});
