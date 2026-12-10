import { assert } from "chai";
import {
  executeSearchFulltext,
  executeSearchItems,
} from "../src/modules/chat/pdf-tools/libraryExecutors.ts";

type FakeItem = {
  id: number;
  key: string;
  itemType: string;
  parentItemID?: number;
  isAttachment?: () => boolean;
  isNote?: () => boolean;
  getField: (field: string) => string;
  getCreators: () => Array<{ lastName?: string; name?: string }>;
  getDisplayTitle?: () => string;
};

type FakeCollection = {
  key: string;
  name: string;
  getChildItems: () => FakeItem[];
};

function paper(
  id: number,
  key: string,
  title: string,
  itemType = "journalArticle",
): FakeItem {
  return {
    id,
    key,
    itemType,
    isAttachment: () => false,
    isNote: () => false,
    getField: (field: string) => (field === "title" ? title : ""),
    getCreators: () => [{ lastName: "Shen" }],
    getDisplayTitle: () => title,
  };
}

function attachment(id: number, key: string, parentItemID?: number): FakeItem {
  return {
    id,
    key,
    itemType: "attachment",
    parentItemID,
    isAttachment: () => true,
    isNote: () => false,
    getField: () => "",
    getCreators: () => [],
  };
}

describe("search_fulltext tool", function () {
  let originalZotero: unknown;
  let hadZotero = false;
  let recordedConditions: Array<[string, string, string]>;
  let searchResultIDs: number[];
  let searchResultsByQuery: Map<string, number[]> | null;
  let itemsById: Map<number, FakeItem>;
  let collectionsByKey: Map<string, FakeCollection>;

  beforeEach(function () {
    hadZotero = "Zotero" in globalThis;
    originalZotero = (globalThis as any).Zotero;
    recordedConditions = [];
    searchResultIDs = [];
    searchResultsByQuery = null;
    itemsById = new Map();
    collectionsByKey = new Map();

    class FakeSearch {
      private lastValue = "";
      addCondition(field: string, operator: string, value: string): void {
        recordedConditions.push([field, operator, value]);
        this.lastValue = value;
      }
      async search(): Promise<number[]> {
        if (searchResultsByQuery) {
          return searchResultsByQuery.get(this.lastValue) || [];
        }
        return searchResultIDs;
      }
    }

    (globalThis as any).Zotero = {
      Libraries: { userLibraryID: 1 },
      Search: FakeSearch,
      Items: {
        getAsync: async (ids: number[]) =>
          ids.map((id) => itemsById.get(id)).filter(Boolean),
        get: (id: number) => itemsById.get(id) || false,
      },
      Collections: {
        getByLibraryAndKey: (_libraryID: number, key: string) =>
          collectionsByKey.get(key) || false,
      },
    };
  });

  afterEach(function () {
    if (hadZotero) (globalThis as any).Zotero = originalZotero;
    else delete (globalThis as any).Zotero;
  });

  it("queries the fulltextContent condition and maps attachments to deduped parents", async function () {
    const parentA = paper(1, "AAAA1111", "Attention Is All You Need");
    const parentB = paper(2, "BBBB2222", "BERT Pre-training");
    itemsById.set(1, parentA);
    itemsById.set(2, parentB);
    // Two attachments of the same parent + one of another: expect 2 papers.
    itemsById.set(11, attachment(11, "ATT1", 1));
    itemsById.set(12, attachment(12, "ATT2", 1));
    itemsById.set(21, attachment(21, "ATT3", 2));
    searchResultIDs = [11, 12, 21];

    const result = await executeSearchFulltext({ query: "transformer" });

    assert.deepEqual(recordedConditions, [
      ["fulltextContent", "contains", "transformer"],
    ]);
    assert.include(result, "[AAAA1111]");
    assert.include(result, "[BBBB2222]");
    assert.include(result, "showing 2 of 2 matches");
    assert.include(result, "search_paper_content");
  });

  it("filters by parent itemType after parent resolution and drops orphans", async function () {
    const article = paper(1, "AAAA1111", "An Article", "journalArticle");
    const book = paper(2, "BBBB2222", "A Book", "book");
    itemsById.set(1, article);
    itemsById.set(2, book);
    itemsById.set(11, attachment(11, "ATT1", 1));
    itemsById.set(21, attachment(21, "ATT2", 2));
    // Orphan attachment without a parent must be skipped, not crash.
    itemsById.set(31, attachment(31, "ATT3", undefined));
    searchResultIDs = [11, 21, 31];

    const result = await executeSearchFulltext({
      query: "methods",
      itemType: "book",
    });

    assert.include(result, "[BBBB2222]");
    assert.notInclude(result, "[AAAA1111]");
    assert.include(result, "showing 1 of 1 matches");
  });

  it("supports multi-variant queries and ranks papers matching more variants first", async function () {
    const parentA = paper(1, "AAAA1111", "Dropout Only Paper");
    const parentB = paper(2, "BBBB2222", "Dropout + Weight Decay Paper");
    itemsById.set(1, parentA);
    itemsById.set(2, parentB);
    itemsById.set(11, attachment(11, "ATT1", 1));
    itemsById.set(21, attachment(21, "ATT2", 2));

    searchResultsByQuery = new Map([
      ["dropout", [11, 21]],
      ["weight decay", [21]],
    ]);

    const result = await executeSearchFulltext({
      query: "dropout",
      queries: ["weight decay"],
    });

    assert.include(result, "showing 2 of 2 matches");
    assert.isBelow(result.indexOf("[BBBB2222]"), result.indexOf("[AAAA1111]"));
    assert.include(result, "[matched: dropout, weight decay]");
  });

  it("restricts search_fulltext to collectionKey or explicit itemKeys", async function () {
    const parentA = paper(1, "AAAA1111", "In Collection");
    const parentB = paper(2, "BBBB2222", "Outside Collection");
    itemsById.set(1, parentA);
    itemsById.set(2, parentB);
    itemsById.set(11, attachment(11, "ATT1", 1));
    itemsById.set(21, attachment(21, "ATT2", 2));
    collectionsByKey.set("COLL0001", {
      key: "COLL0001",
      name: "LLM Papers",
      getChildItems: () => [parentA],
    });
    searchResultIDs = [11, 21];

    const byCollection = await executeSearchFulltext({
      query: "attention",
      collectionKey: "COLL0001",
    });
    assert.include(byCollection, "[AAAA1111]");
    assert.notInclude(byCollection, "[BBBB2222]");
    assert.include(byCollection, 'in collection "LLM Papers"');

    const byItemKeys = await executeSearchFulltext({
      query: "attention",
      itemKeys: ["@[Outside](library:1,key:bbbb2222)"],
    });
    assert.include(byItemKeys, "[BBBB2222]");
    assert.notInclude(byItemKeys, "[AAAA1111]");
    assert.include(byItemKeys, "within 1 scoped item(s)");

    const missingCollection = await executeSearchFulltext({
      query: "attention",
      collectionKey: "MISSING",
    });
    assert.include(missingCollection, "Error");
  });

  it("supports search_items with abstract field and collectionKey scoping", async function () {
    const parentA = paper(1, "AAAA1111", "Paper A");
    const parentB = paper(2, "BBBB2222", "Paper B");
    itemsById.set(1, parentA);
    itemsById.set(2, parentB);
    collectionsByKey.set("COLL0001", {
      key: "COLL0001",
      name: "Core Reading",
      getChildItems: () => [parentB],
    });
    searchResultIDs = [1, 2];

    const result = await executeSearchItems({
      query: "regularization",
      field: "abstract",
      collectionKey: "COLL0001",
    });

    assert.deepEqual(recordedConditions, [
      ["abstractNote", "contains", "regularization"],
    ]);
    assert.include(result, "[BBBB2222]");
    assert.notInclude(result, "[AAAA1111]");
    assert.include(result, 'in collection "Core Reading"');
  });

  it("returns a helpful message when nothing matches", async function () {
    searchResultIDs = [];
    const result = await executeSearchFulltext({ query: "nonexistent" });
    assert.include(result, "No papers found");
    assert.include(result, "indexed");
  });

  it("rejects an empty query", async function () {
    const result = await executeSearchFulltext({ query: "   " });
    assert.include(result, "Error");
  });
});
