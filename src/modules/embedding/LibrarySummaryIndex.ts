/**
 * LibrarySummaryIndex - Lightweight per-paper summary vector index (1 vector/paper)
 *
 * Enables library-wide fuzzy/cross-lingual discovery without full-PDF chunk embedding.
 * Handles missing metadata gracefully via a 4-tier fallback chain:
 *   1. Title + Abstract + Authors/Venue/Tags ("metadata")
 *   2. Cached Zotero PDF fulltext head (~1000 chars from .zotero-ft-cache, zero PDF re-parsing) ("pdf_head")
 *   3. Child notes excerpt (~800 chars) ("note_fallback")
 *   4. Cleaned display title / PDF filename ("filename")
 */

import type {
  EmbeddingProvider,
  LibrarySummarySearchResult,
  LibrarySummarySource,
  LibrarySummaryVectorEntry,
} from "../../types/embedding";
import { getErrorMessage } from "../../utils/common";
import {
  EmbeddingProviderFactory,
  getEmbeddingProviderFactory,
} from "./EmbeddingProviderFactory";
import { tryNormalizeEmbeddingInput } from "./EmbeddingInput";
import { getVectorStore } from "./VectorStore";

export interface ItemSummaryCard {
  itemKey: string;
  summaryText: string;
  contentHash: string;
  source: LibrarySummarySource;
}

export interface BuildSummaryCardOptions {
  readPdfHead?: (item: Zotero.Item) => Promise<string | null>;
  readNoteText?: (item: Zotero.Item) => Promise<string | null>;
}

export interface LibrarySummarySearchParams {
  query: string;
  libraryID?: number;
  allowedItemKeys?: ReadonlySet<string> | null;
  itemType?: string;
  limit?: number;
  minScore?: number;
}

export interface LibrarySummarySearchOutcome {
  available: boolean;
  results: LibrarySummarySearchResult[];
  indexedCount: number;
  totalCount: number;
  syncing: boolean;
}

export interface LibrarySummarySearchService {
  search(
    params: LibrarySummarySearchParams,
  ): Promise<LibrarySummarySearchOutcome>;
}

export interface HybridFusedItem {
  itemKey: string;
  matchKind: "hybrid" | "keyword" | "semantic";
  rrfScore: number;
  semanticScore?: number;
  source?: LibrarySummarySource;
}

interface SummaryVectorStore {
  upsertLibrarySummaries(entries: LibrarySummaryVectorEntry[]): Promise<void>;
  getLibrarySummaryHashes(
    libraryID: number,
    modelId: string,
  ): Promise<Map<string, string>>;
  deleteLibrarySummaries(
    libraryID: number,
    modelId: string,
    itemKeys: string[],
  ): Promise<void>;
  searchLibrarySummaries(
    queryVector: number[],
    options: {
      libraryID: number;
      modelId: string;
      topK?: number;
      minScore?: number;
      allowedItemKeys?: ReadonlySet<string> | null;
    },
  ): Promise<LibrarySummarySearchResult[]>;
}

const MIN_RICH_ABSTRACT_CHARS = 60;
const PDF_HEAD_MAX_CHARS = 1000;
const NOTE_FALLBACK_MAX_CHARS = 800;
const MAX_SUMMARY_CHARS = 1400;
const MAX_TAGS = 12;
const MAX_AUTHORS = 4;

const BACKGROUND_BATCH_SIZE = 16;
const BACKGROUND_BATCH_PAUSE_MS = 150;
const MAX_CONSECUTIVE_BATCH_FAILURES = 3;
const SMALL_SCOPE_INLINE_SYNC_MAX_ITEMS = 32;
const INLINE_SYNC_BATCH_CAP = 16;
const MAX_BACKGROUND_ITEMS_PER_SYNC = 200;
const DEFAULT_MIN_SEMANTIC_SCORE = 0.55;
const RELATIVE_TOP_SCORE_MARGIN = 0.14;
const QUERY_VECTOR_CACHE_LIMIT = 32;
const QUERY_VECTOR_CACHE_TTL_MS = 5 * 60 * 1000;
const RRF_K = 60;

function normalizeSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stripNoteHtml(html: string): string {
  return normalizeSpaces(
    html
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"'),
  );
}

function cleanFilenameTitle(rawName: string): string {
  return normalizeSpaces(
    rawName.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_-]+/g, " "),
  );
}

function hashText(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 33) ^ text.charCodeAt(i);
  }
  return `${(hash >>> 0).toString(16).padStart(8, "0")}_${text.length}`;
}

function safeGetField(item: Zotero.Item, field: string): string {
  try {
    const value = item.getField?.(field);
    return typeof value === "string" ? normalizeSpaces(value) : "";
  } catch {
    return "";
  }
}

async function defaultReadCachedPdfHead(
  item: Zotero.Item,
): Promise<string | null> {
  try {
    const attachmentIDs = item.getAttachments?.() || [];
    for (const attachmentID of attachmentIDs) {
      const attachment = await Zotero.Items.getAsync(attachmentID);
      if (
        !attachment ||
        attachment.attachmentContentType !== "application/pdf"
      ) {
        continue;
      }

      // Read Zotero's existing .zotero-ft-cache file directly without spawning PDF parsing.
      const cacheFile = Zotero.Fulltext?.getItemCacheFile?.(attachment);
      const cachePath = cacheFile?.path;
      if (
        cachePath &&
        typeof IOUtils !== "undefined" &&
        (await IOUtils.exists(cachePath))
      ) {
        const raw = await IOUtils.readUTF8(cachePath);
        const cleaned = normalizeSpaces(raw.slice(0, 4000)).slice(
          0,
          PDF_HEAD_MAX_CHARS,
        );
        if (cleaned.length >= 30) {
          return cleaned;
        }
      }
    }
  } catch {
    // Non-fatal: continue to next fallback tier.
  }
  return null;
}

async function defaultReadChildNoteText(
  item: Zotero.Item,
): Promise<string | null> {
  try {
    const noteIDs = item.getNotes?.() || [];
    if (noteIDs.length === 0) return null;

    const parts: string[] = [];
    let totalLen = 0;
    for (const noteID of noteIDs.slice(0, 3)) {
      const note = await Zotero.Items.getAsync(noteID);
      const rawHtml = note?.getNote?.();
      if (!rawHtml) continue;
      const plain = stripNoteHtml(rawHtml);
      if (!plain) continue;
      parts.push(plain);
      totalLen += plain.length;
      if (totalLen >= NOTE_FALLBACK_MAX_CHARS) break;
    }

    const joined = normalizeSpaces(parts.join(" ")).slice(
      0,
      NOTE_FALLBACK_MAX_CHARS,
    );
    return joined.length >= 20 ? joined : null;
  } catch {
    return null;
  }
}

async function readPdfFilenameTitle(item: Zotero.Item): Promise<string> {
  try {
    const attachmentIDs = item.getAttachments?.() || [];
    for (const attachmentID of attachmentIDs) {
      const attachment = await Zotero.Items.getAsync(attachmentID);
      if (!attachment) continue;
      const filename =
        attachment.attachmentFilename || safeGetField(attachment, "title");
      if (filename) {
        const cleaned = cleanFilenameTitle(filename);
        if (cleaned) return cleaned;
      }
    }
  } catch {
    // Ignore
  }
  return "";
}

/**
 * Build a compact, deterministic per-item summary card for embedding.
 * Gracefully falls back when title/abstract metadata are missing.
 */
export async function buildItemSummaryCard(
  item: Zotero.Item,
  options: BuildSummaryCardOptions = {},
): Promise<ItemSummaryCard | null> {
  if (
    !item ||
    item.isAttachment?.() ||
    item.isNote?.() ||
    item.isAnnotation?.()
  ) {
    return null;
  }

  const readPdfHead = options.readPdfHead ?? defaultReadCachedPdfHead;
  const readNoteText = options.readNoteText ?? defaultReadChildNoteText;

  const rawTitle = safeGetField(item, "title");
  const abstract = safeGetField(item, "abstractNote");
  const year = safeGetField(item, "year");
  const venue =
    safeGetField(item, "publicationTitle") ||
    safeGetField(item, "proceedingsTitle") ||
    safeGetField(item, "bookTitle");

  const creators = (item.getCreators?.() || [])
    .slice(0, MAX_AUTHORS)
    .map((creator) => {
      const last = creator.lastName || "";
      const first = creator.firstName || "";
      const name = (creator as { name?: string }).name || "";
      return normalizeSpaces(name || `${first} ${last}`);
    })
    .filter(Boolean);

  const tags = (item.getTags?.() || [])
    .map((entry) => normalizeSpaces(entry?.tag || ""))
    .filter(Boolean)
    .slice(0, MAX_TAGS);

  let title = rawTitle;
  let usedFilenameTitle = false;
  if (!title) {
    const displayTitle = normalizeSpaces(item.getDisplayTitle?.() || "");
    const isGenericUntitled =
      !displayTitle ||
      displayTitle.toLowerCase() === "untitled" ||
      displayTitle === "无标题";
    if (!isGenericUntitled) {
      title = cleanFilenameTitle(displayTitle);
      usedFilenameTitle = true;
    } else {
      const pdfTitle = await readPdfFilenameTitle(item);
      if (pdfTitle) {
        title = pdfTitle;
        usedFilenameTitle = true;
      }
    }
  }

  let bodyLabel = "Abstract";
  let bodyText = abstract;
  let source: LibrarySummarySource = "metadata";

  if (abstract.length < MIN_RICH_ABSTRACT_CHARS) {
    const pdfHead = await readPdfHead(item);
    if (pdfHead) {
      bodyLabel = "Excerpt";
      bodyText = abstract ? `${abstract} ${pdfHead}` : pdfHead;
      source = "pdf_head";
    } else {
      const noteText = await readNoteText(item);
      if (noteText) {
        bodyLabel = "Notes";
        bodyText = abstract ? `${abstract} ${noteText}` : noteText;
        source = "note_fallback";
      } else if (
        !abstract &&
        usedFilenameTitle &&
        creators.length === 0 &&
        !venue &&
        tags.length === 0
      ) {
        source = "filename";
      }
    }
  }

  const lines: string[] = [];
  if (title) {
    lines.push(`Title: ${title}`);
  }
  const metaParts: string[] = [];
  if (creators.length > 0) {
    metaParts.push(`Authors: ${creators.join(", ")}`);
  }
  if (year) {
    metaParts.push(`Year: ${year}`);
  }
  if (venue) {
    metaParts.push(`Venue: ${venue}`);
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(" | "));
  }
  if (tags.length > 0) {
    lines.push(`Tags: ${tags.join(", ")}`);
  }
  if (bodyText) {
    lines.push(`${bodyLabel}: ${bodyText}`);
  }

  const summaryText = lines
    .join("\n")
    .trim()
    .slice(0, MAX_SUMMARY_CHARS)
    .trim();
  if (summaryText.length < 3) {
    return null;
  }

  return {
    itemKey: item.key,
    summaryText,
    contentHash: hashText(summaryText),
    source,
  };
}

/**
 * Reciprocal Rank Fusion (RRF) combining lexical metadata hits and summary-vector hits.
 */
export function fuseHybridLibraryResults(params: {
  lexicalKeys: string[];
  semanticHits: LibrarySummarySearchResult[];
  limit: number;
}): HybridFusedItem[] {
  const { lexicalKeys, semanticHits, limit } = params;
  const byKey = new Map<
    string,
    {
      itemKey: string;
      hasLexical: boolean;
      hasSemantic: boolean;
      rrfScore: number;
      semanticScore?: number;
      source?: LibrarySummarySource;
      firstOrder: number;
    }
  >();

  let orderCounter = 0;

  lexicalKeys.forEach((itemKey, index) => {
    const score = 1.2 / (RRF_K + index + 1);
    const existing = byKey.get(itemKey);
    if (existing) {
      existing.hasLexical = true;
      existing.rrfScore += score;
    } else {
      byKey.set(itemKey, {
        itemKey,
        hasLexical: true,
        hasSemantic: false,
        rrfScore: score,
        firstOrder: orderCounter++,
      });
    }
  });

  semanticHits.forEach((hit, index) => {
    const score = 1.0 / (RRF_K + index + 1);
    const existing = byKey.get(hit.itemKey);
    if (existing) {
      existing.hasSemantic = true;
      existing.rrfScore += score;
      existing.semanticScore = hit.score;
      existing.source = hit.source;
    } else {
      byKey.set(hit.itemKey, {
        itemKey: hit.itemKey,
        hasLexical: false,
        hasSemantic: true,
        rrfScore: score,
        semanticScore: hit.score,
        source: hit.source,
        firstOrder: orderCounter++,
      });
    }
  });

  return [...byKey.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore || a.firstOrder - b.firstOrder)
    .slice(0, limit)
    .map((entry) => ({
      itemKey: entry.itemKey,
      matchKind:
        entry.hasLexical && entry.hasSemantic
          ? "hybrid"
          : entry.hasLexical
            ? "keyword"
            : "semantic",
      rrfScore: entry.rrfScore,
      ...(entry.semanticScore !== undefined
        ? { semanticScore: entry.semanticScore }
        : {}),
      ...(entry.source ? { source: entry.source } : {}),
    }));
}

function isRegularTopLevelItem(
  item: Zotero.Item | false | null | undefined,
): item is Zotero.Item {
  return Boolean(
    item &&
    !item.isAttachment?.() &&
    !item.isNote?.() &&
    !item.isAnnotation?.() &&
    !(item as { deleted?: boolean }).deleted,
  );
}

export class LibrarySummaryIndex implements LibrarySummarySearchService {
  private readonly getProviderFn: () => Promise<EmbeddingProvider | null>;
  private readonly injectedStore?: SummaryVectorStore;
  private readonly cardOptions: BuildSummaryCardOptions;
  private readonly batchPauseMs: number;
  private readonly runningSyncs = new Map<string, Promise<void>>();
  private readonly inlineWarmups = new Map<string, Promise<void>>();
  private readonly inflightQueryEmbeds = new Map<string, Promise<number[]>>();
  private readonly queryVectorCache = new Map<
    string,
    { vector: number[]; expiresAt: number }
  >();
  private disposed = false;

  constructor(deps?: {
    providerFactory?: Pick<EmbeddingProviderFactory, "getProvider">;
    vectorStore?: SummaryVectorStore;
    cardOptions?: BuildSummaryCardOptions;
    batchPauseMs?: number;
  }) {
    const factory = deps?.providerFactory;
    this.getProviderFn = factory
      ? () => factory.getProvider()
      : () => getEmbeddingProviderFactory().getProvider();
    this.injectedStore = deps?.vectorStore;
    this.cardOptions = deps?.cardOptions ?? {};
    this.batchPauseMs = deps?.batchPauseMs ?? BACKGROUND_BATCH_PAUSE_MS;
  }

  private getStore(): SummaryVectorStore {
    return this.injectedStore ?? getVectorStore();
  }

  dispose(): void {
    this.disposed = true;
    this.runningSyncs.clear();
    this.inlineWarmups.clear();
    this.inflightQueryEmbeds.clear();
    this.queryVectorCache.clear();
  }

  private async embedQueryCached(
    provider: EmbeddingProvider,
    normalizedQuery: string,
  ): Promise<number[]> {
    const cacheKey = `${provider.modelId}\0${normalizedQuery}`;
    const now = Date.now();
    const cached = this.queryVectorCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.vector;
    }

    const inflight = this.inflightQueryEmbeds.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    const req = provider.embed(normalizedQuery).then((vector) => {
      if (vector?.length && vector.every((v) => Number.isFinite(v))) {
        if (this.queryVectorCache.size >= QUERY_VECTOR_CACHE_LIMIT) {
          const oldestKey = this.queryVectorCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.queryVectorCache.delete(oldestKey);
          }
        }
        this.queryVectorCache.set(cacheKey, {
          vector,
          expiresAt: Date.now() + QUERY_VECTOR_CACHE_TTL_MS,
        });
      }
      return vector;
    });

    this.inflightQueryEmbeds.set(cacheKey, req);
    try {
      return await req;
    } finally {
      if (this.inflightQueryEmbeds.get(cacheKey) === req) {
        this.inflightQueryEmbeds.delete(cacheKey);
      }
    }
  }

  /**
   * Kick off a non-blocking incremental background sync for the library.
   */
  async syncLibraryInBackground(libraryID?: number): Promise<void> {
    if (this.disposed) return;

    const provider = await this.safeGetProvider();
    if (!provider || this.disposed) return;

    const libId = libraryID ?? Zotero.Libraries.userLibraryID;
    const syncKey = `${libId}:${provider.modelId}`;
    if (this.runningSyncs.has(syncKey)) {
      return;
    }

    const run = this.syncItems(
      libId,
      provider,
      null,
      MAX_BACKGROUND_ITEMS_PER_SYNC,
    )
      .then(() => undefined)
      .catch((error) => {
        ztoolkit.log(
          "[LibrarySummaryIndex] Background sync failed:",
          getErrorMessage(error),
        );
      });
    this.runningSyncs.set(syncKey, run);
    void run.finally(() => {
      this.runningSyncs.delete(syncKey);
    });
  }

  /**
   * Search the library's summary vectors. Never blocks for a full-library embed;
   * small scoped subsets (<= 25 items) can top up up to 16 missing items inline.
   */
  async search(
    params: LibrarySummarySearchParams,
  ): Promise<LibrarySummarySearchOutcome> {
    const empty: LibrarySummarySearchOutcome = {
      available: false,
      results: [],
      indexedCount: 0,
      totalCount: 0,
      syncing: false,
    };
    if (this.disposed) return empty;

    const normalizedQuery = tryNormalizeEmbeddingInput(params.query);
    if (!normalizedQuery) return empty;

    const provider = await this.safeGetProvider();
    if (!provider || this.disposed) return empty;

    const libraryID = params.libraryID ?? Zotero.Libraries.userLibraryID;
    const limit = Math.min(Math.max(1, params.limit ?? 20), 50);
    const minScore = params.minScore ?? DEFAULT_MIN_SEMANTIC_SCORE;
    const allowedItemKeys = params.allowedItemKeys ?? null;

    try {
      const syncKey = `${libraryID}:${provider.modelId}`;

      // If another caller already started an inline warmup, wait for it BEFORE reading hashes.
      const pendingWarmup = this.inlineWarmups.get(syncKey);
      if (pendingWarmup) {
        await pendingWarmup;
      }

      const regularItems = await this.loadRegularItems(
        libraryID,
        allowedItemKeys,
      );
      const totalCount = regularItems.length;

      let existingHashes = await this.getStore().getLibrarySummaryHashes(
        libraryID,
        provider.modelId,
      );
      let indexedCount = regularItems.filter((item) =>
        existingHashes.has(item.key),
      ).length;

      // Synchronously check-or-register inlineWarmups with zero intervening awaits so
      // N concurrent callers deterministically share the exact same warmup promise.
      const activeWarmup = this.inlineWarmups.get(syncKey);
      if (activeWarmup) {
        await activeWarmup;
        existingHashes = await this.getStore().getLibrarySummaryHashes(
          libraryID,
          provider.modelId,
        );
        indexedCount = regularItems.filter((item) =>
          existingHashes.has(item.key),
        ).length;
      } else if (
        totalCount > 0 &&
        indexedCount < totalCount &&
        !this.runningSyncs.has(syncKey) &&
        (totalCount <= SMALL_SCOPE_INLINE_SYNC_MAX_ITEMS || indexedCount === 0)
      ) {
        const inlineRun = this.syncItems(
          libraryID,
          provider,
          regularItems,
          INLINE_SYNC_BATCH_CAP,
        ).then(() => undefined);
        this.runningSyncs.set(syncKey, inlineRun);
        this.inlineWarmups.set(syncKey, inlineRun);
        try {
          await inlineRun;
        } finally {
          if (this.runningSyncs.get(syncKey) === inlineRun) {
            this.runningSyncs.delete(syncKey);
          }
          if (this.inlineWarmups.get(syncKey) === inlineRun) {
            this.inlineWarmups.delete(syncKey);
          }
        }
        // Always re-read actual persisted hashes rather than adding delta to a potentially stale count.
        existingHashes = await this.getStore().getLibrarySummaryHashes(
          libraryID,
          provider.modelId,
        );
        indexedCount = regularItems.filter((item) =>
          existingHashes.has(item.key),
        ).length;
      }

      if (indexedCount < totalCount) {
        // Continue warming up remaining papers in background without blocking the search.
        void this.syncLibraryInBackground(libraryID);
      }

      const syncing = this.runningSyncs.has(syncKey);

      if (indexedCount === 0) {
        return {
          available: true,
          results: [],
          indexedCount: 0,
          totalCount,
          syncing,
        };
      }

      const queryVector = await this.embedQueryCached(
        provider,
        normalizedQuery,
      );
      if (
        !queryVector?.length ||
        queryVector.some((v) => !Number.isFinite(v))
      ) {
        return {
          available: true,
          results: [],
          indexedCount,
          totalCount,
          syncing,
        };
      }

      const rawHits = await this.getStore().searchLibrarySummaries(
        queryVector,
        {
          libraryID,
          modelId: provider.modelId,
          topK: params.itemType ? limit * 3 : limit,
          minScore,
          allowedItemKeys,
        },
      );

      // Apply relative score floor against the strongest hit so weak background noise (e.g. 52% vs 81%) is pruned.
      const topScore = rawHits[0]?.score ?? 0;
      const effectiveMinScore = Math.max(
        minScore,
        topScore - RELATIVE_TOP_SCORE_MARGIN,
      );
      const relevantHits = rawHits.filter(
        (hit) => hit.score >= effectiveMinScore,
      );

      const filteredHits = params.itemType
        ? relevantHits
            .filter((hit) => {
              const item = Zotero.Items.getByLibraryAndKey(
                libraryID,
                hit.itemKey,
              );
              return (
                isRegularTopLevelItem(item) && item.itemType === params.itemType
              );
            })
            .slice(0, limit)
        : relevantHits.slice(0, limit);

      return {
        available: true,
        results: filteredHits,
        indexedCount,
        totalCount,
        syncing,
      };
    } catch (error) {
      ztoolkit.log(
        "[LibrarySummaryIndex] Semantic library search failed:",
        getErrorMessage(error),
      );
      return empty;
    }
  }

  /**
   * Synchronize summary embeddings for the given items (or all regular library items).
   * Returns number of newly embedded/updated items.
   */
  async syncItems(
    libraryID: number,
    provider: EmbeddingProvider,
    scopedItems: Zotero.Item[] | null,
    maxItemsToEmbed: number | null,
  ): Promise<number> {
    if (this.disposed) return 0;

    const items = scopedItems ?? (await this.loadRegularItems(libraryID, null));
    const existingHashes = await this.getStore().getLibrarySummaryHashes(
      libraryID,
      provider.modelId,
    );

    // Prune deleted/trashed items on full-library sweeps.
    if (scopedItems === null) {
      const liveKeys = new Set(items.map((item) => item.key));
      const staleKeys: string[] = [];
      for (const existingKey of existingHashes.keys()) {
        if (!liveKeys.has(existingKey)) {
          staleKeys.push(existingKey);
        }
      }
      if (staleKeys.length > 0 && !this.disposed) {
        await this.getStore().deleteLibrarySummaries(
          libraryID,
          provider.modelId,
          staleKeys,
        );
      }
    }

    const dirtyCards: ItemSummaryCard[] = [];
    for (const item of items) {
      if (this.disposed) break;
      const card = await buildItemSummaryCard(item, this.cardOptions);
      if (!card) continue;
      if (existingHashes.get(card.itemKey) === card.contentHash) {
        continue;
      }
      dirtyCards.push(card);
      if (maxItemsToEmbed !== null && dirtyCards.length >= maxItemsToEmbed) {
        break;
      }
    }

    if (dirtyCards.length === 0 || this.disposed) {
      return 0;
    }

    let embeddedCount = 0;
    let consecutiveFailures = 0;

    for (let i = 0; i < dirtyCards.length; i += BACKGROUND_BATCH_SIZE) {
      if (this.disposed) break;

      const batch = dirtyCards
        .slice(i, i + BACKGROUND_BATCH_SIZE)
        .map((card) => ({
          card,
          input: tryNormalizeEmbeddingInput(card.summaryText),
        }))
        .filter(
          (entry): entry is { card: ItemSummaryCard; input: string } =>
            entry.input !== null,
        );

      if (batch.length === 0) continue;

      try {
        const vectors = await provider.embedBatch(batch.map((b) => b.input));
        if (vectors.length !== batch.length) {
          throw new Error("Library summary embedding count mismatch");
        }

        const now = Date.now();
        const entries: LibrarySummaryVectorEntry[] = [];
        for (let j = 0; j < batch.length; j += 1) {
          const vector = vectors[j];
          if (!vector?.length || vector.some((v) => !Number.isFinite(v))) {
            continue;
          }
          const { card } = batch[j];
          entries.push({
            id: `${libraryID}:${card.itemKey}:${provider.modelId}`,
            libraryID,
            itemKey: card.itemKey,
            modelId: provider.modelId,
            contentHash: card.contentHash,
            source: card.source,
            summaryText: card.summaryText,
            vector,
            updatedAt: now,
          });
        }

        if (entries.length > 0 && !this.disposed) {
          await this.getStore().upsertLibrarySummaries(entries);
          embeddedCount += entries.length;
        }
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        ztoolkit.log(
          `[LibrarySummaryIndex] Batch embed failed (${consecutiveFailures}/${MAX_CONSECUTIVE_BATCH_FAILURES}):`,
          getErrorMessage(error),
        );
        if (consecutiveFailures >= MAX_CONSECUTIVE_BATCH_FAILURES) {
          break;
        }
      }

      if (
        scopedItems === null &&
        this.batchPauseMs > 0 &&
        i + BACKGROUND_BATCH_SIZE < dirtyCards.length &&
        !this.disposed
      ) {
        await new Promise((resolve) => setTimeout(resolve, this.batchPauseMs));
      }
    }

    return embeddedCount;
  }

  private async safeGetProvider(): Promise<EmbeddingProvider | null> {
    try {
      return await this.getProviderFn();
    } catch {
      return null;
    }
  }

  private async loadRegularItems(
    libraryID: number,
    allowedItemKeys: ReadonlySet<string> | null,
  ): Promise<Zotero.Item[]> {
    if (allowedItemKeys && allowedItemKeys.size > 0) {
      const items: Zotero.Item[] = [];
      for (const key of allowedItemKeys) {
        const item = Zotero.Items.getByLibraryAndKey(libraryID, key);
        if (isRegularTopLevelItem(item)) {
          items.push(item);
        }
      }
      return items;
    }

    const search = new Zotero.Search({ libraryID });
    search.addCondition("itemType", "isNot", "attachment");
    search.addCondition("itemType", "isNot", "note");
    search.addCondition("itemType", "isNot", "annotation");
    const ids = (await search.search()) || [];
    if (ids.length === 0) return [];
    // Prioritize most recently added items first during bounded warmup/background sync.
    const newestFirstIds = [...ids].sort((a, b) => b - a);
    const loaded = (await Zotero.Items.getAsync(newestFirstIds)) || [];
    return loaded.filter(isRegularTopLevelItem);
  }
}

let librarySummaryIndex: LibrarySummaryIndex | null = null;
let librarySummaryIndexDestroyed = false;

export function getLibrarySummaryIndex(): LibrarySummaryIndex {
  if (librarySummaryIndexDestroyed) {
    const inert = new LibrarySummaryIndex();
    inert.dispose();
    return inert;
  }
  if (!librarySummaryIndex) {
    librarySummaryIndex = new LibrarySummaryIndex();
  }
  return librarySummaryIndex;
}

export function destroyLibrarySummaryIndex(): void {
  librarySummaryIndexDestroyed = true;
  if (librarySummaryIndex) {
    librarySummaryIndex.dispose();
    librarySummaryIndex = null;
  }
}

export function resetLibrarySummaryIndexForTests(): void {
  if (librarySummaryIndex) {
    librarySummaryIndex.dispose();
    librarySummaryIndex = null;
  }
  librarySummaryIndexDestroyed = false;
}
