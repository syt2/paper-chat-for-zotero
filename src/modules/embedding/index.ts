/**
 * Embedding Module - RAG and semantic search capabilities
 */

// Lightweight library-wide summary vector index
export {
  LibrarySummaryIndex,
  getLibrarySummaryIndex,
  destroyLibrarySummaryIndex,
  resetLibrarySummaryIndexForTests,
  buildItemSummaryCard,
  fuseHybridLibraryResults,
} from "./LibrarySummaryIndex";
export type {
  ItemSummaryCard,
  BuildSummaryCardOptions,
  LibrarySummarySearchParams,
  LibrarySummarySearchOutcome,
  LibrarySummarySearchService,
  HybridFusedItem,
} from "./LibrarySummaryIndex";

// Main service
export { RAGService, getRAGService, destroyRAGService } from "./RAGService";

// Provider factory
export {
  EmbeddingProviderFactory,
  getEmbeddingProviderFactory,
  destroyEmbeddingProviderFactory,
} from "./EmbeddingProviderFactory";

// Vector store
export {
  VectorStore,
  getVectorStore,
  destroyVectorStore,
  resetVectorStoreForTests,
} from "./VectorStore";

// Chunk splitter
export { ChunkSplitter, splitText, splitTextWithPages } from "./ChunkSplitter";

// Providers
export { GeminiEmbedding, OpenAIEmbedding, OllamaEmbedding } from "./providers";

// Utils
export { cosineSimilarity, findTopKSimilar } from "./utils/cosine";
export { hashText, hashTexts } from "./utils/hash";

// Re-export types
export type {
  EmbeddingProvider,
  EmbeddingProviderType,
  EmbeddingStatus,
  TextChunk,
  VectorEntry,
  SemanticSearchResult,
  SemanticSearchOptions,
  ItemIndexStatus,
  ChunkOptions,
} from "../../types/embedding";
