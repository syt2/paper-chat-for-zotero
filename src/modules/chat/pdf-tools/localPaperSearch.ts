/**
 * Local Paper Search - 零延迟本地论文检索（BM25 + 短语 + 近邻 + 中英文支持）
 *
 * 专用于单篇论文内容检索（search_paper_content），完全离线、无网络/Embedding 阻塞。
 * 支持：
 * - 英文学术词项（含连字符/点号/版本号如 GPT-4o、F1-score、Eq.3、ResNet-50）与轻量词干归一
 * - 中日韩（CJK）双字切分与精确短语加权
 * - PDF 软连字符断行修复（仅用于匹配，返回引文保持原文逐字一致）
 * - 长段落/无空行 PDF 的页内分段与按命中位置居中的摘录窗口
 * - 多关键词/同义词/跨语言变体联合检索（queries）
 */

import type { PaperStructureExtended } from "../../../types/tool";
import { normalizeEvidenceQuote } from "../evidence";

export interface LocalPaperSearchOptions {
  query: string;
  queries?: string[];
  maxResults?: number;
}

export interface LocalPaperSearchResult {
  quote: string;
  score: number;
  charIndex: number;
  page?: number;
  section?: string;
  matchedQueries: string[];
}

interface IndexedPassage {
  text: string;
  normalizedText: string;
  startIndex: number;
  endIndex: number;
  page?: number;
  section?: string;
  exactTf: Map<string, number>;
  stemTf: Map<string, number>;
  length: number;
}

interface ParsedQuery {
  raw: string;
  normalized: string;
  exactTerms: Array<{ token: string; weight: number }>;
  stemTerms: Array<{ stem: string; exactToken: string; weight: number }>;
  contentTermCount: number;
  isMultiTermOrPhrase: boolean;
}

const MAX_QUOTE_CHARS = 500;
const TARGET_CHUNK_CHARS = 520;
const MAX_BLOCK_CHARS = 680;
const SHORT_HEADING_MERGE_CHARS = 45;
const MAX_QUERY_VARIANTS = 8;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const STEM_MATCH_WEIGHT = 0.65;
const STOPWORD_WEIGHT = 0.15;

const ENGLISH_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "by",
  "can",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "in",
  "into",
  "is",
  "it",
  "its",
  "may",
  "not",
  "of",
  "on",
  "or",
  "our",
  "such",
  "than",
  "that",
  "the",
  "their",
  "these",
  "they",
  "this",
  "those",
  "to",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "why",
  "with",
]);

const CJK_RUN_REGEX =
  /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_TOKEN_REGEX = /[a-z0-9]+(?:[-./_+][a-z0-9]+)*/g;

/**
 * Normalize text for matching only (never used as verbatim output quote).
 */
export function normalizeTextForSearch(text: string): string {
  return text
    .replace(/([A-Za-z0-9])-\s*\r?\n\s*([A-Za-z0-9])/g, "$1$2")
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Lightweight, conservative English stemmer for academic prose.
 * Only stems pure alphabetic words of length >= 4 so identifiers (gpt-4o, f1) stay intact.
 */
export function stemEnglishToken(token: string): string {
  if (token.length < 4 || !/^[a-z]+$/.test(token)) {
    return token;
  }

  let word = token;

  // Normalize plural first so "embeddings" -> "embedding" -> "embed".
  if (word.endsWith("ies") && word.length >= 5) {
    word = `${word.slice(0, -3)}y`;
  } else if (
    word.length >= 5 &&
    (word.endsWith("ches") ||
      word.endsWith("shes") ||
      word.endsWith("xes") ||
      word.endsWith("zes") ||
      word.endsWith("sses"))
  ) {
    word = word.slice(0, -2);
  } else if (
    word.endsWith("s") &&
    !word.endsWith("ss") &&
    !word.endsWith("us") &&
    !word.endsWith("is") &&
    word.length >= 4
  ) {
    word = word.slice(0, -1);
  }

  // Academic verb/noun families (e.g. regularize/regularized/regularizing/regularization -> regulariz)
  if (word.endsWith("ization") && word.length >= 9) {
    return `${word.slice(0, -7)}iz`;
  }
  if (word.endsWith("ize") && word.length >= 6) {
    return word.slice(0, -1);
  }
  if (word.endsWith("ation") && word.length >= 7) {
    return `${word.slice(0, -5)}at`;
  }
  if (word.endsWith("ate") && word.length >= 6) {
    return word.slice(0, -1);
  }
  if (word.endsWith("ment") && word.length >= 7) {
    return word.slice(0, -4);
  }
  if (word.endsWith("ing") && word.length >= 6) {
    const base = word.slice(0, -3);
    if (
      base.length >= 3 &&
      base[base.length - 1] === base[base.length - 2] &&
      !"lsz".includes(base[base.length - 1])
    ) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (word.endsWith("ied") && word.length >= 5) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("ed") && word.length >= 5) {
    const base = word.slice(0, -2);
    if (
      base.length >= 3 &&
      base[base.length - 1] === base[base.length - 2] &&
      !"lsz".includes(base[base.length - 1])
    ) {
      return base.slice(0, -1);
    }
    return base;
  }

  return word;
}

function tokenizeNormalized(normalized: string): {
  exactTokens: string[];
  stemTokens: string[];
} {
  const exactTokens: string[] = [];
  const stemTokens: string[] = [];

  for (const match of normalized.matchAll(LATIN_TOKEN_REGEX)) {
    const token = match[0];
    exactTokens.push(token);

    if (/[-./_+]/.test(token)) {
      const parts = token.split(/[-./_+]+/).filter(Boolean);
      for (const part of parts) {
        if (part !== token) {
          exactTokens.push(part);
        }
        const stem = stemEnglishToken(part);
        if (stem !== part) {
          stemTokens.push(stem);
        }
      }
    } else {
      const stem = stemEnglishToken(token);
      if (stem !== token) {
        stemTokens.push(stem);
      }
    }
  }

  for (const match of normalized.matchAll(CJK_RUN_REGEX)) {
    const run = match[0];
    if (run.length === 1) {
      exactTokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        exactTokens.push(run.slice(i, i + 2));
      }
    }
  }

  return { exactTokens, stemTokens };
}

function findSectionAtOffset(
  paperStructure: PaperStructureExtended,
  charIndex: number,
): string | undefined {
  if (charIndex < 0) return undefined;
  return paperStructure.sections.find(
    (section) =>
      charIndex >= section.startIndex && charIndex < section.endIndex,
  )?.name;
}

interface RawSpan {
  text: string;
  startIndex: number;
  endIndex: number;
  page?: number;
}

function trimSpan(
  fullText: string,
  start: number,
  end: number,
  page?: number,
): RawSpan | null {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(fullText[s])) s += 1;
  while (e > s && /\s/.test(fullText[e - 1])) e -= 1;
  if (e <= s) return null;
  return {
    text: fullText.slice(s, e),
    startIndex: s,
    endIndex: e,
    page,
  };
}

function splitLongSpan(fullText: string, span: RawSpan): RawSpan[] {
  if (span.text.length <= MAX_BLOCK_CHARS) {
    return [span];
  }

  // First try splitting by single lines with 1-line overlap.
  const lineSpans: Array<{ start: number; end: number }> = [];
  let cursor = span.startIndex;
  while (cursor < span.endIndex) {
    const nlIndex = fullText.indexOf("\n", cursor);
    const lineEnd =
      nlIndex === -1 || nlIndex >= span.endIndex ? span.endIndex : nlIndex;
    lineSpans.push({ start: cursor, end: lineEnd });
    cursor = lineEnd + 1;
  }

  if (lineSpans.length > 1) {
    const chunks: RawSpan[] = [];
    let i = 0;
    while (i < lineSpans.length) {
      const chunkStart = lineSpans[i].start;
      let j = i;
      while (
        j + 1 < lineSpans.length &&
        lineSpans[j + 1].end - chunkStart <= TARGET_CHUNK_CHARS
      ) {
        j += 1;
      }
      const chunkEnd = lineSpans[j].end;
      const trimmed = trimSpan(fullText, chunkStart, chunkEnd, span.page);
      if (trimmed) {
        if (trimmed.text.length > MAX_BLOCK_CHARS) {
          chunks.push(...splitSingleLineSpan(fullText, trimmed));
        } else {
          chunks.push(trimmed);
        }
      }
      if (j >= lineSpans.length - 1) {
        break;
      }
      // Overlap by 1 line when advancing across multiple lines so boundary phrases still match.
      i = j > i ? j : i + 1;
    }
    return chunks.length > 0 ? chunks : [span];
  }

  return splitSingleLineSpan(fullText, span);
}

function splitSingleLineSpan(fullText: string, span: RawSpan): RawSpan[] {
  const chunks: RawSpan[] = [];
  const stepOverlap = 80;
  let cursor = span.startIndex;

  while (cursor < span.endIndex) {
    const idealEnd = Math.min(cursor + TARGET_CHUNK_CHARS, span.endIndex);
    let cut = idealEnd;

    if (idealEnd < span.endIndex) {
      const windowSlice = fullText.slice(
        Math.max(cursor + Math.floor(TARGET_CHUNK_CHARS * 0.55), cursor),
        Math.min(idealEnd + 60, span.endIndex),
      );
      const offsetBase = Math.max(
        cursor + Math.floor(TARGET_CHUNK_CHARS * 0.55),
        cursor,
      );
      const sentenceBoundary = windowSlice.search(/[.!?。！？;；]\s/);
      if (sentenceBoundary !== -1) {
        cut = offsetBase + sentenceBoundary + 1;
      } else {
        const spaceIdx = fullText.lastIndexOf(" ", idealEnd);
        if (spaceIdx > cursor + Math.floor(TARGET_CHUNK_CHARS * 0.5)) {
          cut = spaceIdx;
        }
      }
    }

    const trimmed = trimSpan(fullText, cursor, cut, span.page);
    if (trimmed) {
      chunks.push(trimmed);
    }
    if (cut >= span.endIndex) {
      break;
    }
    const nextCursor = Math.max(cursor + 1, cut - stepOverlap);
    const spaceAfter = fullText.indexOf(" ", nextCursor);
    cursor =
      spaceAfter !== -1 && spaceAfter < cut ? spaceAfter + 1 : nextCursor;
  }

  return chunks.length > 0 ? chunks : [span];
}

function segmentPageText(
  fullText: string,
  pageStart: number,
  pageEnd: number,
  pageNumber: number | undefined,
  paperStructure: PaperStructureExtended,
): RawSpan[] {
  const slice = fullText.slice(pageStart, pageEnd);
  const blankLineRegex = /\r?\n[ \t]*\r?\n+/g;
  const rawBlocks: RawSpan[] = [];

  let blockStart = 0;
  let match: RegExpExecArray | null;
  while ((match = blankLineRegex.exec(slice)) !== null) {
    const span = trimSpan(
      fullText,
      pageStart + blockStart,
      pageStart + match.index,
      pageNumber,
    );
    if (span) {
      rawBlocks.push(span);
    }
    blockStart = match.index + match[0].length;
  }
  const trailing = trimSpan(
    fullText,
    pageStart + blockStart,
    pageEnd,
    pageNumber,
  );
  if (trailing) {
    rawBlocks.push(trailing);
  }

  // Merge very short leading headings/labels forward into the following paragraph
  // on the same page and section so captions and section titles stay anchored.
  const mergedBlocks: RawSpan[] = [];
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const current = rawBlocks[i];
    const next = rawBlocks[i + 1];
    if (
      next &&
      current.text.length < SHORT_HEADING_MERGE_CHARS &&
      next.endIndex - current.startIndex <= MAX_BLOCK_CHARS
    ) {
      const currentSection = findSectionAtOffset(
        paperStructure,
        current.startIndex,
      );
      const nextSection = findSectionAtOffset(paperStructure, next.startIndex);
      if (currentSection === nextSection) {
        const merged = trimSpan(
          fullText,
          current.startIndex,
          next.endIndex,
          pageNumber,
        );
        if (merged) {
          mergedBlocks.push(merged);
          i += 1;
          continue;
        }
      }
    }
    mergedBlocks.push(current);
  }

  const finalSpans: RawSpan[] = [];
  for (const block of mergedBlocks) {
    finalSpans.push(...splitLongSpan(fullText, block));
  }
  return finalSpans;
}

function segmentPaperPassages(
  paperStructure: PaperStructureExtended,
): IndexedPassage[] {
  const { fullText, pages } = paperStructure;
  if (!fullText || !fullText.trim()) {
    return [];
  }

  const rawSpans: RawSpan[] = [];
  const hasValidPages =
    pages.length > 0 &&
    pages.every(
      (p) =>
        Number.isSafeInteger(p.startIndex) &&
        Number.isSafeInteger(p.endIndex) &&
        p.startIndex >= 0 &&
        p.endIndex <= fullText.length &&
        p.endIndex >= p.startIndex,
    );

  if (hasValidPages) {
    for (const page of pages) {
      rawSpans.push(
        ...segmentPageText(
          fullText,
          page.startIndex,
          page.endIndex,
          page.pageNumber,
          paperStructure,
        ),
      );
    }
  } else {
    rawSpans.push(
      ...segmentPageText(
        fullText,
        0,
        fullText.length,
        undefined,
        paperStructure,
      ),
    );
  }

  const passages: IndexedPassage[] = [];
  for (const span of rawSpans) {
    const normalizedText = normalizeTextForSearch(span.text);
    if (!normalizedText) continue;
    const { exactTokens, stemTokens } = tokenizeNormalized(normalizedText);
    const exactTf = new Map<string, number>();
    for (const token of exactTokens) {
      exactTf.set(token, (exactTf.get(token) || 0) + 1);
    }
    const stemTf = new Map<string, number>();
    for (const stem of stemTokens) {
      stemTf.set(stem, (stemTf.get(stem) || 0) + 1);
    }
    passages.push({
      text: span.text,
      normalizedText,
      startIndex: span.startIndex,
      endIndex: span.endIndex,
      page: span.page,
      section: findSectionAtOffset(paperStructure, span.startIndex),
      exactTf,
      stemTf,
      length: Math.max(exactTokens.length, 1),
    });
  }

  return passages;
}

function parseQuery(rawQuery: string): ParsedQuery | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  const normalized = normalizeTextForSearch(trimmed);
  if (!normalized) return null;

  const { exactTokens } = tokenizeNormalized(normalized);
  const uniqueExact = Array.from(new Set(exactTokens));
  const hasContentToken = uniqueExact.some(
    (token) => !ENGLISH_STOPWORDS.has(token),
  );

  const exactTerms = uniqueExact.map((token) => ({
    token,
    weight:
      hasContentToken && ENGLISH_STOPWORDS.has(token) ? STOPWORD_WEIGHT : 1.0,
  }));

  const seenStems = new Set<string>();
  const stemTerms: Array<{
    stem: string;
    exactToken: string;
    weight: number;
  }> = [];
  for (const term of exactTerms) {
    if (term.weight < 1.0) continue;
    const stem = stemEnglishToken(term.token);
    if (stem.length >= 3 && /^[a-z]+$/.test(stem) && !seenStems.has(stem)) {
      seenStems.add(stem);
      stemTerms.push({
        stem,
        exactToken: term.token,
        weight: term.weight,
      });
    }
  }

  const contentTermCount = exactTerms.filter((t) => t.weight >= 1.0).length;
  const isMultiTermOrPhrase =
    normalized.includes(" ") ||
    exactTerms.length >= 2 ||
    (CJK_RUN_REGEX.test(normalized) && normalized.length >= 2);
  CJK_RUN_REGEX.lastIndex = 0;

  return {
    raw: trimmed,
    normalized,
    exactTerms,
    stemTerms,
    contentTermCount,
    isMultiTermOrPhrase,
  };
}

function computeProximityBonus(
  normalizedText: string,
  matchedTokens: string[],
): number {
  if (matchedTokens.length < 2) return 0;

  const positions: Array<{ tokenIdx: number; pos: number }> = [];
  for (let i = 0; i < matchedTokens.length; i += 1) {
    const token = matchedTokens[i];
    let from = 0;
    let count = 0;
    while (count < 8) {
      const idx = normalizedText.indexOf(token, from);
      if (idx === -1) break;
      positions.push({ tokenIdx: i, pos: idx });
      from = idx + Math.max(token.length, 1);
      count += 1;
    }
  }

  if (positions.length < 2) return 0;
  positions.sort((a, b) => a.pos - b.pos);

  // Sliding window to find shortest span covering all matched tokens (up to 6).
  const targetDistinct = Math.min(matchedTokens.length, 6);
  const windowCounts = new Map<number, number>();
  let distinctInWindow = 0;
  let left = 0;
  let minSpan = Infinity;

  for (let right = 0; right < positions.length; right += 1) {
    const rTok = positions[right].tokenIdx;
    const prev = windowCounts.get(rTok) || 0;
    if (prev === 0) distinctInWindow += 1;
    windowCounts.set(rTok, prev + 1);

    while (distinctInWindow >= targetDistinct && left <= right) {
      const span = positions[right].pos - positions[left].pos;
      if (span < minSpan) {
        minSpan = span;
      }
      const lTok = positions[left].tokenIdx;
      const nextCount = (windowCounts.get(lTok) || 1) - 1;
      if (nextCount === 0) {
        windowCounts.delete(lTok);
        distinctInWindow -= 1;
      } else {
        windowCounts.set(lTok, nextCount);
      }
      left += 1;
    }
  }

  if (!Number.isFinite(minSpan) || minSpan > 180) {
    return 0;
  }
  return 1.5 * (1 - minSpan / 200);
}

function extractCenteredSnippet(
  passageText: string,
  matchedQueries: ParsedQuery[],
): string {
  // Clean line endings and trailing line spaces first WITHOUT slicing to 500 chars,
  // so matches beyond char 500 in a 500..680-char passage can be centered properly.
  const normalizedFull = passageText
    .replace(/\r\n?/g, "\n")
    .replace(/[\t ]+\n/g, "\n")
    .trim();
  if (normalizedFull.length <= MAX_QUOTE_CHARS) {
    return normalizeEvidenceQuote(normalizedFull);
  }

  const lower = normalizedFull.toLowerCase();
  let anchorPos = -1;

  // Prefer exact phrase match position first.
  for (const pq of matchedQueries) {
    const rawLower = pq.raw.toLowerCase();
    const phraseIdx = lower.indexOf(rawLower);
    if (phraseIdx !== -1) {
      anchorPos = phraseIdx;
      break;
    }
  }

  // Otherwise locate the highest-density cluster of matched tokens.
  if (anchorPos === -1) {
    const terms: string[] = [];
    for (const pq of matchedQueries) {
      for (const t of pq.exactTerms) {
        if (t.weight >= 1.0 && !terms.includes(t.token)) {
          terms.push(t.token);
        }
      }
    }
    const hits: number[] = [];
    for (const term of terms) {
      let from = 0;
      let seen = 0;
      while (seen < 5) {
        const idx = lower.indexOf(term, from);
        if (idx === -1) break;
        hits.push(idx);
        from = idx + Math.max(term.length, 1);
        seen += 1;
      }
    }
    if (hits.length > 0) {
      hits.sort((a, b) => a - b);
      let bestCount = 0;
      let bestCenter = hits[0];
      for (let i = 0; i < hits.length; i += 1) {
        let j = i;
        while (j + 1 < hits.length && hits[j + 1] - hits[i] <= 320) {
          j += 1;
        }
        const count = j - i + 1;
        if (count > bestCount) {
          bestCount = count;
          bestCenter = Math.floor((hits[i] + hits[j]) / 2);
        }
      }
      anchorPos = bestCenter;
    }
  }

  // Fallback for PDF soft-hyphen line breaks or normalized matches:
  // locate match inside normalized text and map proportionally back into raw passage.
  if (anchorPos === -1) {
    const normalizedForSearch = normalizeTextForSearch(normalizedFull);
    if (normalizedForSearch.length > 0) {
      let normIdx = -1;
      for (const pq of matchedQueries) {
        normIdx = normalizedForSearch.indexOf(pq.normalized);
        if (normIdx !== -1) break;
        for (const t of pq.exactTerms) {
          if (t.weight < 1.0) continue;
          normIdx = normalizedForSearch.indexOf(t.token);
          if (normIdx !== -1) break;
        }
        if (normIdx !== -1) break;
      }
      if (normIdx !== -1) {
        anchorPos = Math.floor(
          (normIdx / normalizedForSearch.length) * normalizedFull.length,
        );
      }
    }
  }

  if (anchorPos === -1) {
    return normalizeEvidenceQuote(normalizedFull.slice(0, MAX_QUOTE_CHARS));
  }

  let start = Math.max(0, anchorPos - Math.floor(MAX_QUOTE_CHARS * 0.35));
  let end = Math.min(normalizedFull.length, start + MAX_QUOTE_CHARS);
  if (end - start < MAX_QUOTE_CHARS) {
    start = Math.max(0, end - MAX_QUOTE_CHARS);
  }

  // Snap start forward to a clean word/line boundary when nearby.
  if (start > 0) {
    const boundaryOffset = normalizedFull
      .slice(start, Math.min(start + 30, end))
      .search(/[\s\n]/);
    if (boundaryOffset > 0 && start + boundaryOffset + 1 < anchorPos) {
      start = start + boundaryOffset + 1;
      end = Math.min(normalizedFull.length, start + MAX_QUOTE_CHARS);
    }
  }

  // Snap end backward to a clean word/line boundary when not at passage end.
  if (end < normalizedFull.length) {
    const tailSlice = normalizedFull.slice(Math.max(start, end - 30), end);
    const lastSpace = Math.max(
      tailSlice.lastIndexOf(" "),
      tailSlice.lastIndexOf("\n"),
    );
    if (lastSpace > 0) {
      end = Math.max(start, end - 30) + lastSpace;
    }
  }

  return normalizeEvidenceQuote(normalizedFull.slice(start, end));
}

function spansOverlapSignificantly(
  a: { startIndex: number; endIndex: number },
  b: { startIndex: number; endIndex: number },
): boolean {
  const overlapStart = Math.max(a.startIndex, b.startIndex);
  const overlapEnd = Math.min(a.endIndex, b.endIndex);
  if (overlapEnd <= overlapStart) return false;
  const overlapLen = overlapEnd - overlapStart;
  const shorterLen = Math.min(
    a.endIndex - a.startIndex,
    b.endIndex - b.startIndex,
  );
  return shorterLen > 0 && overlapLen / shorterLen > 0.4;
}

/**
 * Collect and deduplicate query variants (`query` + optional `queries`).
 */
export function collectSearchQueries(
  query: string,
  queries?: string[],
): string[] {
  const rawList = [query, ...(Array.isArray(queries) ? queries : [])];
  const deduped: string[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = normalizeTextForSearch(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
    if (deduped.length >= MAX_QUERY_VARIANTS) break;
  }

  return deduped;
}

/**
 * Run local BM25 + phrase + proximity search across a parsed paper.
 */
export function searchPaperContentLocally(
  paperStructure: PaperStructureExtended,
  options: LocalPaperSearchOptions,
): LocalPaperSearchResult[] {
  const maxResults = Math.min(
    Math.max(1, Math.floor(options.maxResults ?? 5)),
    20,
  );

  const queryStrings = collectSearchQueries(options.query, options.queries);
  const parsedQueries = queryStrings
    .map(parseQuery)
    .filter((pq): pq is ParsedQuery => pq !== null);

  if (parsedQueries.length === 0) {
    return [];
  }

  const passages = segmentPaperPassages(paperStructure);
  if (passages.length === 0) {
    return [];
  }

  // Compute document frequency across passages for exact and stem terms.
  const exactDf = new Map<string, number>();
  const stemDf = new Map<string, number>();
  let totalLength = 0;

  for (const passage of passages) {
    totalLength += passage.length;
    for (const token of passage.exactTf.keys()) {
      exactDf.set(token, (exactDf.get(token) || 0) + 1);
    }
    for (const stem of passage.stemTf.keys()) {
      stemDf.set(stem, (stemDf.get(stem) || 0) + 1);
    }
  }

  const totalDocs = passages.length;
  const avgdl = Math.max(totalLength / totalDocs, 1);
  const idf = (df: number): number =>
    Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));

  const scored: Array<{
    passage: IndexedPassage;
    score: number;
    matchedQueries: ParsedQuery[];
  }> = [];

  for (const passage of passages) {
    const lengthNorm = 1 - BM25_B + BM25_B * (passage.length / avgdl);
    const queryScores: Array<{ pq: ParsedQuery; score: number }> = [];

    for (const pq of parsedQueries) {
      let bm25Score = 0;
      let matchedContentTerms = 0;
      const matchedExactTokensForProximity: string[] = [];
      let totalQueryIdf = 0;
      let idfTerms = 0;

      for (const term of pq.exactTerms) {
        const termIdf = idf(exactDf.get(term.token) || 0);
        totalQueryIdf += termIdf;
        idfTerms += 1;

        const tf = passage.exactTf.get(term.token) || 0;
        if (tf > 0) {
          const tfWeight = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm);
          bm25Score += term.weight * termIdf * tfWeight;
          if (term.weight >= 1.0) {
            matchedContentTerms += 1;
            matchedExactTokensForProximity.push(term.token);
          }
        }
      }

      // Stem fallback only for query terms that did NOT match exactly in this passage.
      for (const stemTerm of pq.stemTerms) {
        if ((passage.exactTf.get(stemTerm.exactToken) || 0) > 0) {
          continue;
        }
        const stemTf =
          (passage.stemTf.get(stemTerm.stem) || 0) +
          (passage.exactTf.get(stemTerm.stem) || 0);
        if (stemTf > 0) {
          const df = Math.max(
            stemDf.get(stemTerm.stem) || 0,
            exactDf.get(stemTerm.stem) || 0,
          );
          const stemIdf = idf(df);
          const tfWeight =
            (stemTf * (BM25_K1 + 1)) / (stemTf + BM25_K1 * lengthNorm);
          bm25Score += stemTerm.weight * STEM_MATCH_WEIGHT * stemIdf * tfWeight;
          matchedContentTerms += 1;
        }
      }

      // Exact normalized phrase boost (crucial for "Table 2", "Eq. (3)", CJK phrases, symbols).
      let phraseBonus = 0;
      if (
        pq.normalized.length >= 2 &&
        passage.normalizedText.includes(pq.normalized)
      ) {
        const avgIdf = idfTerms > 0 ? totalQueryIdf / idfTerms : 1;
        phraseBonus = (pq.isMultiTermOrPhrase ? 3.5 : 1.5) * (1 + avgIdf * 0.4);
      }

      if (bm25Score <= 0 && phraseBonus <= 0) {
        continue;
      }

      // Coverage & proximity bonuses for multi-term queries.
      let coverageBonus = 0;
      if (pq.contentTermCount >= 2 && matchedContentTerms > 0) {
        const ratio = Math.min(1, matchedContentTerms / pq.contentTermCount);
        coverageBonus = ratio * ratio * 2.5;
      }

      const proximityBonus = computeProximityBonus(
        passage.normalizedText,
        matchedExactTokensForProximity,
      );

      queryScores.push({
        pq,
        score: bm25Score + phraseBonus + coverageBonus + proximityBonus,
      });
    }

    if (queryScores.length === 0) {
      continue;
    }

    // Aggregate multi-query scores: best query match + diminishing bonus for additional variants.
    queryScores.sort((a, b) => b.score - a.score);
    let combinedScore = queryScores[0].score;
    for (let i = 1; i < queryScores.length; i += 1) {
      combinedScore += queryScores[i].score * 0.25;
    }

    scored.push({
      passage,
      score: combinedScore,
      matchedQueries: queryScores.map((entry) => entry.pq),
    });
  }

  if (scored.length === 0) {
    return [];
  }

  scored.sort(
    (a, b) => b.score - a.score || a.passage.startIndex - b.passage.startIndex,
  );

  // Deduplicate significantly overlapping passages while preserving top rank order.
  const selected: typeof scored = [];
  for (const candidate of scored) {
    if (
      selected.some((existing) =>
        spansOverlapSignificantly(existing.passage, candidate.passage),
      )
    ) {
      continue;
    }
    selected.push(candidate);
    if (selected.length >= maxResults) {
      break;
    }
  }

  return selected.map(({ passage, score, matchedQueries }) => ({
    quote: extractCenteredSnippet(passage.text, matchedQueries),
    score,
    charIndex: passage.startIndex,
    page: passage.page,
    section: passage.section,
    matchedQueries: matchedQueries.map((pq) => pq.raw),
  }));
}
