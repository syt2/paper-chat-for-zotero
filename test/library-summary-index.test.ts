import { assert } from "chai";
import type {
  EmbeddingProvider,
  LibrarySummarySearchResult,
  LibrarySummaryVectorEntry,
} from "../src/types/embedding";
import {
  buildItemSummaryCard,
  destroyLibrarySummaryIndex,
  fuseHybridLibraryResults,
  getLibrarySummaryIndex,
  LibrarySummaryIndex,
  resetLibrarySummaryIndexForTests,
} from "../src/modules/embedding/LibrarySummaryIndex.ts";
import {
  destroyVectorStore,
  resetVectorStoreForTests,
  VectorStore,
} from "../src/modules/embedding/VectorStore.ts";
import { executeSearchItems } from "../src/modules/chat/pdf-tools/libraryExecutors.ts";
import { cosineSimilarity } from "../src/modules/embedding/utils/cosine.ts";

interface MockItem {
  id: number;
  key: string;
  itemType: string;
  fields: Record<string, string>;
  creators: Array<{ firstName?: string; lastName?: string; name?: string }>;
  tags: Array<{ tag: string }>;
  attachmentIds: number[];
  noteIds: number[];
  attachmentFilename?: string;
  attachmentContentType?: string;
  noteHtml?: string;
  isAttachment: () => boolean;
  isNote: () => boolean;
  isAnnotation: () => boolean;
  getField: (field: string) => string;
  getCreators: () => Array<{
    firstName?: string;
    lastName?: string;
    name?: string;
  }>;
  getTags: () => Array<{ tag: string }>;
  getAttachments: () => number[];
  getNotes: () => number[];
  getNote: () => string;
  getDisplayTitle: () => string;
}

function makeItem(params: {
  id: number;
  key: string;
  title?: string;
  abstractNote?: string;
  year?: string;
  publicationTitle?: string;
  tags?: string[];
  authors?: string[];
  attachmentIds?: number[];
  noteIds?: number[];
  itemType?: string;
}): MockItem {
  const fields: Record<string, string> = {
    title: params.title ?? "",
    abstractNote: params.abstractNote ?? "",
    year: params.year ?? "",
    publicationTitle: params.publicationTitle ?? "",
  };
  return {
    id: params.id,
    key: params.key,
    itemType: params.itemType ?? "journalArticle",
    fields,
    creators: (params.authors ?? []).map((lastName) => ({ lastName })),
    tags: (params.tags ?? []).map((tag) => ({ tag })),
    attachmentIds: params.attachmentIds ?? [],
    noteIds: params.noteIds ?? [],
    isAttachment: () => false,
    isNote: () => false,
    isAnnotation: () => false,
    getField: (field: string) => fields[field] ?? "",
    getCreators: () => (params.authors ?? []).map((lastName) => ({ lastName })),
    getTags: () => (params.tags ?? []).map((tag) => ({ tag })),
    getAttachments: () => params.attachmentIds ?? [],
    getNotes: () => params.noteIds ?? [],
    getNote: () => "",
    getDisplayTitle: () => fields.title || "",
  };
}

function makeAttachment(id: number, key: string, filename: string): MockItem {
  return {
    id,
    key,
    itemType: "attachment",
    fields: { title: filename },
    creators: [],
    tags: [],
    attachmentIds: [],
    noteIds: [],
    attachmentFilename: filename,
    attachmentContentType: "application/pdf",
    isAttachment: () => true,
    isNote: () => false,
    isAnnotation: () => false,
    getField: (field: string) => (field === "title" ? filename : ""),
    getCreators: () => [],
    getTags: () => [],
    getAttachments: () => [],
    getNotes: () => [],
    getNote: () => "",
    getDisplayTitle: () => filename,
  };
}

class InMemorySummaryStore {
  entries = new Map<string, LibrarySummaryVectorEntry>();

  async upsertLibrarySummaries(
    entries: LibrarySummaryVectorEntry[],
  ): Promise<void> {
    for (const entry of entries) {
      this.entries.set(entry.id, entry);
    }
  }

  async getLibrarySummaryHashes(
    libraryID: number,
    modelId: string,
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const entry of this.entries.values()) {
      if (entry.libraryID === libraryID && entry.modelId === modelId) {
        map.set(entry.itemKey, entry.contentHash);
      }
    }
    return map;
  }

  async deleteLibrarySummaries(
    libraryID: number,
    modelId: string,
    itemKeys: string[],
  ): Promise<void> {
    const target = new Set(itemKeys);
    for (const [id, entry] of this.entries.entries()) {
      if (
        entry.libraryID === libraryID &&
        entry.modelId === modelId &&
        target.has(entry.itemKey)
      ) {
        this.entries.delete(id);
      }
    }
  }

  async searchLibrarySummaries(
    queryVector: number[],
    options: {
      libraryID: number;
      modelId: string;
      topK?: number;
      minScore?: number;
      allowedItemKeys?: ReadonlySet<string> | null;
    },
  ): Promise<LibrarySummarySearchResult[]> {
    const results: LibrarySummarySearchResult[] = [];
    for (const entry of this.entries.values()) {
      if (
        entry.libraryID !== options.libraryID ||
        entry.modelId !== options.modelId
      ) {
        continue;
      }
      if (
        options.allowedItemKeys &&
        !options.allowedItemKeys.has(entry.itemKey)
      ) {
        continue;
      }
      const score = cosineSimilarity(queryVector, entry.vector);
      if (score >= (options.minScore ?? 0.35)) {
        results.push({
          itemKey: entry.itemKey,
          score,
          source: entry.source,
          summaryText: entry.summaryText,
        });
      }
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, options.topK ?? 20);
  }
}

/** Deterministic 3-axis semantic toy embedder: [hallucination/grounding, vision/cnn, optimization/lora] */
function createToyEmbeddingProvider(options?: {
  fail?: boolean;
  onBatch?: (texts: string[]) => void;
}): EmbeddingProvider {
  const vectorize = (text: string): number[] => {
    const lower = text.toLowerCase();
    const axis0 = /hallucinat|grounding|factual|retrieval|rag|幻觉|事实/.test(
      lower,
    )
      ? 1
      : 0.05;
    const axis1 = /vision|image|cnn|channel|resnet|视觉/.test(lower) ? 1 : 0.05;
    const axis2 = /lora|adapter|quantiz|微调|量化/.test(lower) ? 1 : 0.05;
    return [axis0, axis1, axis2];
  };

  return {
    type: "openai",
    modelId: "test-embed-v1",
    dimension: 3,
    isAvailable: async () => true,
    embed: async (text: string) => {
      if (options?.fail) throw new Error("embed failed");
      return vectorize(text);
    },
    embedBatch: async (texts: string[]) => {
      options?.onBatch?.(texts);
      if (options?.fail) throw new Error("batch failed");
      return texts.map(vectorize);
    },
  };
}

describe("lightweight library summary vector index", function () {
  let originalZotero: unknown;
  let originalZtoolkit: unknown;
  let itemsById: Map<number, MockItem>;
  let itemsByKey: Map<string, MockItem>;
  let collectionsByKey: Map<
    string,
    { key: string; name: string; getChildItems: () => MockItem[] }
  >;
  let lexicalResultIds: number[];

  beforeEach(function () {
    originalZotero = (globalThis as any).Zotero;
    originalZtoolkit = (globalThis as any).ztoolkit;
    itemsById = new Map();
    itemsByKey = new Map();
    collectionsByKey = new Map();
    lexicalResultIds = [];

    (globalThis as any).ztoolkit = {
      log: () => undefined,
    };

    class FakeSearch {
      private conditions: Array<[string, string, string]> = [];
      addCondition(field: string, op: string, value: string): void {
        this.conditions.push([field, op, value]);
      }
      async search(): Promise<number[]> {
        // loadRegularItems queries itemType isNot attachment/note/annotation
        if (this.conditions.some(([, op]) => op === "isNot")) {
          return [...itemsById.values()]
            .filter((item) => !item.isAttachment() && !item.isNote())
            .map((item) => item.id);
        }
        return lexicalResultIds;
      }
    }

    (globalThis as any).Zotero = {
      Libraries: { userLibraryID: 1 },
      Search: FakeSearch,
      Items: {
        getAsync: async (ids: number | number[]) => {
          if (Array.isArray(ids)) {
            return ids.map((id) => itemsById.get(id)).filter(Boolean);
          }
          return itemsById.get(ids) || false;
        },
        get: (id: number) => itemsById.get(id) || false,
        getByLibraryAndKey: (_libId: number, key: string) =>
          itemsByKey.get(key) || false,
      },
      Collections: {
        getByLibraryAndKey: (_libId: number, key: string) =>
          collectionsByKey.get(key) || false,
      },
    };
  });

  afterEach(function () {
    (globalThis as any).Zotero = originalZotero;
    (globalThis as any).ztoolkit = originalZtoolkit;
  });

  it("handles rich metadata and falls back gracefully when abstract/title are empty", async function () {
    // Tier 1: rich metadata (does not touch PDF/note fallbacks)
    let pdfReadCalled = false;
    const rich = makeItem({
      id: 1,
      key: "RICH0001",
      title: "Grounding Language Models",
      abstractNote:
        "We propose retrieval-guided grounding to significantly reduce factual hallucinations across open-domain QA benchmarks.",
      year: "2025",
      publicationTitle: "ACL",
      authors: ["Lin"],
      tags: ["factuality", "RAG"],
    });
    const richCard = await buildItemSummaryCard(
      rich as unknown as Zotero.Item,
      {
        readPdfHead: async () => {
          pdfReadCalled = true;
          return "should not be read";
        },
      },
    );
    assert.isFalse(pdfReadCalled);
    assert.equal(richCard?.source, "metadata");
    assert.include(richCard?.summaryText || "", "Abstract: We propose");

    // Tier 2: empty abstract -> PDF cached head fallback
    const noAbstract = makeItem({
      id: 2,
      key: "PDFH0002",
      title: "Factuality in Long-Form Generation",
      abstractNote: "",
    });
    const pdfHeadCard = await buildItemSummaryCard(
      noAbstract as unknown as Zotero.Item,
      {
        readPdfHead: async () =>
          "Abstract: This paper studies external knowledge grounding to mitigate hallucinations in large models.",
      },
    );
    assert.equal(pdfHeadCard?.source, "pdf_head");
    assert.include(pdfHeadCard?.summaryText || "", "Excerpt: Abstract:");

    // Tier 3: empty abstract + no PDF cache -> child note fallback
    const noteOnly = makeItem({
      id: 3,
      key: "NOTE0003",
      title: "Sparse Retrieval Notes",
      abstractNote: "",
    });
    const noteCard = await buildItemSummaryCard(
      noteOnly as unknown as Zotero.Item,
      {
        readPdfHead: async () => null,
        readNoteText: async () =>
          "Key takeaway: combines BM25 with dense passage re-ranking for better grounding.",
      },
    );
    assert.equal(noteCard?.source, "note_fallback");
    assert.include(noteCard?.summaryText || "", "Notes: Key takeaway:");

    // Tier 4: empty title & abstract (bare PDF dragged into Zotero) -> filename fallback
    const att = makeAttachment(99, "ATT00099", "factuality_grounding-2025.pdf");
    itemsById.set(99, att);
    const bareItem = makeItem({
      id: 4,
      key: "BARE0004",
      title: "",
      abstractNote: "",
      attachmentIds: [99],
    });
    const filenameCard = await buildItemSummaryCard(
      bareItem as unknown as Zotero.Item,
      {
        readPdfHead: async () => null,
        readNoteText: async () => null,
      },
    );
    assert.equal(filenameCard?.source, "filename");
    assert.include(
      filenameCard?.summaryText || "",
      "Title: factuality grounding 2025",
    );

    // Completely blank item -> skipped cleanly
    const blank = makeItem({
      id: 5,
      key: "BLNK0005",
      title: "",
      abstractNote: "",
    });
    const blankCard = await buildItemSummaryCard(
      blank as unknown as Zotero.Item,
      {
        readPdfHead: async () => null,
        readNoteText: async () => null,
      },
    );
    assert.isNull(blankCard);
  });

  it("performs incremental hash-based sync and prunes deleted items", async function () {
    const paperA = makeItem({
      id: 1,
      key: "AAAA1111",
      title: "Grounding and Factuality",
      abstractNote:
        "We reduce hallucination with retrieval-augmented grounding across knowledge-intensive tasks.",
    });
    const paperB = makeItem({
      id: 2,
      key: "BBBB2222",
      title: "ResNet Vision Channels",
      abstractNote:
        "Channel reassessment attention improves convolutional neural network image classification.",
    });
    itemsById.set(1, paperA);
    itemsById.set(2, paperB);
    itemsByKey.set(paperA.key, paperA);
    itemsByKey.set(paperB.key, paperB);

    const store = new InMemorySummaryStore();
    const batches: string[][] = [];
    const provider = createToyEmbeddingProvider({
      onBatch: (texts) => batches.push(texts),
    });

    const index = new LibrarySummaryIndex({
      providerFactory: { getProvider: async () => provider },
      vectorStore: store,
      batchPauseMs: 0,
    });

    // Pass 1: embeds both items
    const first = await index.syncItems(1, provider, null, null);
    assert.equal(first, 2);
    assert.equal(batches.length, 1);
    assert.equal(store.entries.size, 2);

    // Pass 2: unchanged -> 0 new embedding calls
    const second = await index.syncItems(1, provider, null, null);
    assert.equal(second, 0);
    assert.equal(batches.length, 1);

    // Pass 3: update paperA abstract and delete paperB -> re-embeds only paperA, prunes paperB
    paperA.fields.abstractNote =
      "Updated abstract: retrieval grounding and factual verification for long-form answers.";
    itemsById.delete(2);
    itemsByKey.delete(paperB.key);

    const third = await index.syncItems(1, provider, null, null);
    assert.equal(third, 1);
    assert.equal(batches.length, 2);
    assert.equal(store.entries.size, 1);
    assert.isTrue(store.entries.has("1:AAAA1111:test-embed-v1"));
  });

  it("fuses keyword and semantic results with RRF and supports fuzzy cross-lingual search_items", async function () {
    const fused = fuseHybridLibraryResults({
      lexicalKeys: ["AAAA1111", "CCCC3333"],
      semanticHits: [
        {
          itemKey: "BBBB2222",
          score: 0.92,
          source: "pdf_head",
          summaryText: "",
        },
        {
          itemKey: "AAAA1111",
          score: 0.88,
          source: "metadata",
          summaryText: "",
        },
      ],
      limit: 5,
    });
    assert.equal(fused[0].itemKey, "AAAA1111");
    assert.equal(fused[0].matchKind, "hybrid");
    assert.include(
      fused.map((f) => f.itemKey),
      "BBBB2222",
    );

    // Full integration through executeSearchItems:
    // Chinese fuzzy query "缓解幻觉" has 0 lexical hits on English titles,
    // but semantic summary index discovers the paper with "grounding" / "factuality".
    const paperGrounding = makeItem({
      id: 1,
      key: "GRND1111",
      title: "External Knowledge Grounding for Factuality",
      abstractNote:
        "We propose retrieval grounding to eliminate factual errors in open-domain generation.",
    });
    const paperLora = makeItem({
      id: 2,
      key: "LORA2222",
      title: "Low-Rank Adapter Quantization",
      abstractNote:
        "Efficient LoRA adapter quantization reduces GPU memory during fine-tuning.",
    });
    itemsById.set(1, paperGrounding);
    itemsById.set(2, paperLora);
    itemsByKey.set(paperGrounding.key, paperGrounding);
    itemsByKey.set(paperLora.key, paperLora);
    collectionsByKey.set("COLL0001", {
      key: "COLL0001",
      name: "NLP",
      getChildItems: () => [paperGrounding, paperLora],
    });

    const store = new InMemorySummaryStore();
    const provider = createToyEmbeddingProvider();
    const index = new LibrarySummaryIndex({
      providerFactory: { getProvider: async () => provider },
      vectorStore: store,
      batchPauseMs: 0,
    });

    // Small collection search tops up missing items inline and finds GRND1111 for Chinese "缓解幻觉"
    lexicalResultIds = [];
    const hybridResult = await executeSearchItems(
      { query: "缓解幻觉", collectionKey: "COLL0001" },
      index,
    );
    assert.include(hybridResult, "[GRND1111]");
    assert.include(hybridResult, "[semantic match]");
    assert.include(hybridResult, "hybrid keyword + semantic");

    // Explicit semantic mode
    const semanticOnly = await executeSearchItems(
      { query: "微调量化", field: "semantic" },
      index,
    );
    assert.include(semanticOnly, "[LORA2222]");
    assert.include(semanticOnly, "[semantic:");

    // Graceful degradation when no embedding provider exists
    const disabledIndex = new LibrarySummaryIndex({
      providerFactory: { getProvider: async () => null },
      vectorStore: store,
      batchPauseMs: 0,
    });
    lexicalResultIds = [2];
    const fallbackResult = await executeSearchItems(
      { query: "LoRA", field: "semantic" },
      disabledIndex,
    );
    assert.include(fallbackResult, "[LORA2222]");
  });

  it("warms up cold library on demand without collectionKey and deduplicates concurrent searches", async function () {
    const paperGrounding = makeItem({
      id: 1,
      key: "GRND1111",
      title: "External Knowledge Grounding for Factuality",
      abstractNote:
        "We propose retrieval grounding to eliminate factual errors in open-domain generation.",
    });
    const paperVision = makeItem({
      id: 2,
      key: "VISN2222",
      title: "Channel Attention in ResNet",
      abstractNote:
        "Convolutional channel attention improves visual recognition accuracy on ImageNet.",
    });
    itemsById.set(1, paperGrounding);
    itemsById.set(2, paperVision);
    itemsByKey.set(paperGrounding.key, paperGrounding);
    itemsByKey.set(paperVision.key, paperVision);

    const store = new InMemorySummaryStore();
    let batchCalls = 0;
    const baseProvider = createToyEmbeddingProvider({
      onBatch: () => {
        batchCalls += 1;
      },
    });
    const slowBatchProvider: EmbeddingProvider = {
      ...baseProvider,
      embedBatch: async (texts) => {
        await new Promise((r) => setTimeout(r, 15));
        return baseProvider.embedBatch(texts);
      },
    };

    const index = new LibrarySummaryIndex({
      providerFactory: { getProvider: async () => slowBatchProvider },
      vectorStore: store,
      batchPauseMs: 0,
    });

    let queryEmbedCalls = 0;
    const origEmbed = slowBatchProvider.embed.bind(slowBatchProvider);
    slowBatchProvider.embed = async (text: string) => {
      queryEmbedCalls += 1;
      return origEmbed(text);
    };

    // Staggered parallel cold-library calls: semantic + everywhere with identical queries
    // must share one inline warmup batch, deduplicate identical query embeds, and BOTH return results.
    lexicalResultIds = [];
    const [sem1, every1, sem2, every2] = await Promise.all([
      executeSearchItems({ query: "缓解幻觉", field: "semantic" }, index),
      executeSearchItems({ query: "缓解幻觉", field: "everywhere" }, index),
      executeSearchItems({ query: "视觉识别", field: "semantic" }, index),
      executeSearchItems({ query: "视觉识别", field: "everywhere" }, index),
    ]);

    assert.equal(batchCalls, 1);
    assert.equal(queryEmbedCalls, 2);
    assert.include(sem1, "[GRND1111]");
    assert.include(every1, "[GRND1111]");
    assert.notInclude(every1, "[VISN2222]");
    assert.include(sem2, "[VISN2222]");
    assert.include(every2, "[VISN2222]");
    assert.notInclude(every2, "[GRND1111]");
  });

  it("stays safe across old-version VectorStore upgrade, concurrent SQLite transactions, and shutdown", async function () {
    const originalPathUtils = (globalThis as any).PathUtils;
    const originalIOUtils = (globalThis as any).IOUtils;

    try {
      // Simulate an existing pre-upgrade vectors.sqlite with legacy chunk vectors already populated,
      // and enforce strict SQLite single-connection transaction exclusivity.
      const legacyVectors = new Map<string, any>([
        [
          "LEGACY01_0",
          {
            id: "LEGACY01_0",
            item_key: "LEGACY01",
            model_id: "paperchat:text-embedding-v4",
            chunk_index: 0,
            text: "Legacy RAG chunk preserved across upgrade",
            vector: new Uint8Array(new Float32Array([1, 0, 0]).buffer),
            metadata: JSON.stringify({ page: 1, hash: "abc" }),
            created_at: 1700000000000,
          },
        ],
      ]);
      const summaryRows = new Map<string, any>();
      const tablesCreated: string[] = [];
      let inTransaction = false;

      class StrictUpgradeFakeDB {
        async queryAsync(sql: string, params: any[] = []): Promise<any[]> {
          const normalized = sql.replace(/\s+/g, " ").trim();
          if (normalized === "BEGIN TRANSACTION") {
            if (inTransaction) {
              throw new Error(
                "SQLITE_ERROR: cannot start a transaction within a transaction",
              );
            }
            inTransaction = true;
            await new Promise((r) => setTimeout(r, 5));
            return [];
          }
          if (normalized === "COMMIT" || normalized === "ROLLBACK") {
            if (!inTransaction) {
              throw new Error("SQLITE_ERROR: no transaction is active");
            }
            inTransaction = false;
            return [];
          }
          if (normalized.startsWith("CREATE TABLE IF NOT EXISTS ")) {
            await new Promise((r) => setTimeout(r, 4));
            const name = normalized.split(" ")[5];
            tablesCreated.push(name);
            return [];
          }
          if (normalized.startsWith("CREATE INDEX IF NOT EXISTS ")) {
            return [];
          }
          if (normalized.startsWith("INSERT OR REPLACE INTO vectors")) {
            await new Promise((r) => setTimeout(r, 3));
            legacyVectors.set(params[0], {
              id: params[0],
              item_key: params[1],
              model_id: params[2],
              chunk_index: params[3],
              text: params[4],
              vector: params[5],
              metadata: params[6],
              created_at: params[7],
            });
            return [];
          }
          if (
            normalized.startsWith(
              "INSERT OR REPLACE INTO library_summary_vectors",
            )
          ) {
            await new Promise((r) => setTimeout(r, 3));
            summaryRows.set(params[0], {
              id: params[0],
              library_id: params[1],
              item_key: params[2],
              model_id: params[3],
              content_hash: params[4],
              source: params[5],
              summary_text: params[6],
              vector: params[7],
              updated_at: params[8],
            });
            return [];
          }
          if (
            normalized.startsWith(
              "SELECT item_key, content_hash FROM library_summary_vectors",
            )
          ) {
            if (!tablesCreated.includes("library_summary_vectors")) {
              throw new Error(
                "SQLITE_ERROR: no such table: library_summary_vectors",
              );
            }
            const [libId, modelId] = params;
            return [...summaryRows.values()].filter(
              (r) => r.library_id === libId && r.model_id === modelId,
            );
          }
          if (
            normalized.startsWith(
              "SELECT item_key, source, summary_text, vector FROM library_summary_vectors",
            )
          ) {
            const [libId, modelId] = params;
            return [...summaryRows.values()].filter(
              (r) => r.library_id === libId && r.model_id === modelId,
            );
          }
          if (
            normalized.startsWith("SELECT * FROM vectors WHERE model_id = ?")
          ) {
            return [...legacyVectors.values()].filter(
              (r) => r.model_id === params[0],
            );
          }
          if (
            normalized.startsWith(
              "DELETE FROM library_summary_vectors WHERE library_id = ? AND model_id = ? AND item_key IN",
            )
          ) {
            const [libId, modelId, ...keys] = params;
            const keySet = new Set(keys);
            for (const [id, r] of summaryRows.entries()) {
              if (
                r.library_id === libId &&
                r.model_id === modelId &&
                keySet.has(r.item_key)
              ) {
                summaryRows.delete(id);
              }
            }
            return [];
          }
          if (normalized === "DELETE FROM vectors WHERE item_key = ?") {
            for (const [id, r] of legacyVectors.entries()) {
              if (r.item_key === params[0]) legacyVectors.delete(id);
            }
            return [];
          }
          if (
            normalized ===
            "DELETE FROM library_summary_vectors WHERE item_key = ?"
          ) {
            for (const [id, r] of summaryRows.entries()) {
              if (r.item_key === params[0]) summaryRows.delete(id);
            }
            return [];
          }
          if (normalized === "DELETE FROM vectors") {
            legacyVectors.clear();
            return [];
          }
          if (normalized === "DELETE FROM library_summary_vectors") {
            summaryRows.clear();
            return [];
          }
          return [];
        }

        async closeDatabase(): Promise<void> {}
      }

      (globalThis as any).PathUtils = {
        join: (...parts: string[]) => parts.join("/"),
      };
      (globalThis as any).IOUtils = {
        makeDirectory: async () => undefined,
      };
      (globalThis as any).Zotero.DataDirectory = { dir: "/tmp/fake-zotero" };
      (globalThis as any).Zotero.DBConnection = StrictUpgradeFakeDB;

      const store = new VectorStore();

      // Staggered concurrent read during cold initDatabase() must wait until library_summary_vectors DDL completes
      const coldInitRead = (async () => {
        await new Promise((r) => setTimeout(r, 2));
        return store.getLibrarySummaryHashes(1, "paperchat:text-embedding-v4");
      })();
      await Promise.all([
        store.upsert([
          {
            id: "NEWCHUNK_0",
            itemKey: "NEWITEM1",
            modelId: "paperchat:text-embedding-v4",
            chunkIndex: 0,
            text: "chunk text",
            vector: [0, 1, 0],
            metadata: { page: 2, hash: "h1" },
            createdAt: Date.now(),
          },
        ]),
        store.upsertLibrarySummaries([
          {
            id: "1:LEGACY01:paperchat:text-embedding-v4",
            libraryID: 1,
            itemKey: "LEGACY01",
            modelId: "paperchat:text-embedding-v4",
            contentHash: "hash1",
            source: "metadata",
            summaryText: "Title: Legacy Paper",
            vector: [1, 0, 0],
            updatedAt: Date.now(),
          },
        ]),
        store.upsertLibrarySummaries([
          {
            id: "1:NEWITEM1:paperchat:text-embedding-v4",
            libraryID: 1,
            itemKey: "NEWITEM1",
            modelId: "paperchat:text-embedding-v4",
            contentHash: "hash2",
            source: "pdf_head",
            summaryText: "Title: New Paper",
            vector: [0, 1, 0],
            updatedAt: Date.now(),
          },
        ]),
      ]);

      await coldInitRead;
      assert.include(tablesCreated, "library_summary_vectors");

      // Legacy chunk vectors survived upgrade untouched
      const legacySearch = await store.search([1, 0, 0], {
        modelId: "paperchat:text-embedding-v4",
        topK: 5,
        minScore: 0.5,
      });
      assert.equal(legacySearch.length, 1);
      assert.equal(legacySearch[0].itemKey, "LEGACY01");

      // New summary vectors round-trip through Float32Array BLOB cleanly
      const summaryHits = await store.searchLibrarySummaries([0, 1, 0], {
        libraryID: 1,
        modelId: "paperchat:text-embedding-v4",
      });
      assert.equal(summaryHits.length, 1);
      assert.equal(summaryHits[0].itemKey, "NEWITEM1");
      assert.equal(summaryHits[0].source, "pdf_head");

      // Item deletion cleans both tables consistently
      await store.delete("LEGACY01");
      assert.isFalse(legacyVectors.has("LEGACY01_0"));
      assert.isFalse(summaryRows.has("1:LEGACY01:paperchat:text-embedding-v4"));

      await store.close();

      // Shutdown ordering check: calling getLibrarySummaryIndex() after destroyLibrarySummaryIndex() + destroyVectorStore() must not throw
      destroyLibrarySummaryIndex();
      await destroyVectorStore();
      const postShutdownOutcome = await getLibrarySummaryIndex().search({
        query: "after shutdown",
      });
      assert.isFalse(postShutdownOutcome.available);
    } finally {
      resetLibrarySummaryIndexForTests();
      await resetVectorStoreForTests();
      (globalThis as any).PathUtils = originalPathUtils;
      (globalThis as any).IOUtils = originalIOUtils;
    }
  });
});
