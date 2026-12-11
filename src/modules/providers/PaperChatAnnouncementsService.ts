import { getPref, setPref } from "../../utils/prefs";
import { getPaperChatUrl } from "./PaperChatUrls";

export type PaperChatAnnouncementType =
  | "default"
  | "ongoing"
  | "success"
  | "warning"
  | "error";

export interface PaperChatAnnouncement {
  id: string;
  key: string;
  content: string;
  extra: string;
  publishDate: string;
  publishedAtMs: number | null;
  type: PaperChatAnnouncementType;
}

export interface PaperChatAnnouncementsSnapshot {
  enabled: boolean;
  items: PaperChatAnnouncement[];
  fetchedAt: number | null;
}

export interface AnnouncementBannerExposure {
  impressions: number;
  visibleDurationMs: number;
}

export interface PersistedAnnouncementState {
  readKeys: string[];
  dismissedBannerKeys: string[];
  bannerExposure: Record<string, AnnouncementBannerExposure>;
}

export interface AnnouncementStateStorage {
  read(): string;
  write(raw: string): void;
}

interface RawAnnouncementRecord {
  id?: unknown;
  content?: unknown;
  extra?: unknown;
  publishDate?: unknown;
  type?: unknown;
}

interface StatusApiResponse {
  success?: boolean;
  data?: {
    announcements_enabled?: unknown;
    announcements?: unknown;
  };
}

export const ANNOUNCEMENT_REFRESH_TTL_MS = 15 * 60 * 1000;
export const ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS = 3;
export const ANNOUNCEMENT_BANNER_MAX_DURATION_MS = 5 * 60 * 1000;

const MAX_PERSISTED_KEYS = 50;
const VALID_ANNOUNCEMENT_TYPES = new Set<PaperChatAnnouncementType>([
  "default",
  "ongoing",
  "success",
  "warning",
  "error",
]);
const IMPORTANT_ANNOUNCEMENT_TYPES = new Set<PaperChatAnnouncementType>([
  "ongoing",
  "success",
  "warning",
  "error",
]);

let cachedSnapshot: PaperChatAnnouncementsSnapshot = {
  enabled: false,
  items: [],
  fetchedAt: null,
};
let inFlightRequest: Promise<PaperChatAnnouncementsSnapshot> | null = null;
let requestGeneration = 0;

let memoryFallbackStateRaw = "";
let customStorage: AnnouncementStateStorage | null = null;

function logAnnouncement(...args: unknown[]): void {
  if (typeof ztoolkit !== "undefined" && typeof ztoolkit.log === "function") {
    ztoolkit.log(...args);
  }
}

function hashText(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizeAnnouncementType(value: unknown): PaperChatAnnouncementType {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase() as PaperChatAnnouncementType;
    if (VALID_ANNOUNCEMENT_TYPES.has(normalized)) {
      return normalized;
    }
  }
  return "default";
}

function parseTimestampMs(value: string): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseNumericId(value: string): number | null {
  if (!/^-?\d+$/.test(value)) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function normalizeAnnouncementsPayload(payload: unknown): {
  enabled: boolean;
  items: PaperChatAnnouncement[];
} {
  if (!payload || typeof payload !== "object") {
    return { enabled: false, items: [] };
  }
  const response = payload as StatusApiResponse;
  if (
    !response.success ||
    !response.data ||
    typeof response.data !== "object"
  ) {
    return { enabled: false, items: [] };
  }

  const enabled = response.data.announcements_enabled !== false;
  if (!enabled || !Array.isArray(response.data.announcements)) {
    return { enabled: false, items: [] };
  }

  const normalized: Array<{ item: PaperChatAnnouncement; index: number }> = [];
  const seenKeys = new Set<string>();

  response.data.announcements.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") {
      return;
    }
    const raw = entry as RawAnnouncementRecord;
    const content = typeof raw.content === "string" ? raw.content.trim() : "";
    if (!content) {
      return;
    }
    const extra = typeof raw.extra === "string" ? raw.extra.trim() : "";
    const publishDate =
      typeof raw.publishDate === "string" ? raw.publishDate.trim() : "";
    const publishedAtMs = parseTimestampMs(publishDate);
    const id =
      typeof raw.id === "number" || typeof raw.id === "string"
        ? String(raw.id).trim() || `idx-${index}`
        : `idx-${index}`;
    const type = normalizeAnnouncementType(raw.type);
    const key = `${id}|${publishDate}|${hashText(`${content}\0${extra}`)}`;
    if (seenKeys.has(key)) {
      return;
    }
    seenKeys.add(key);
    normalized.push({
      item: {
        id,
        key,
        content,
        extra,
        publishDate,
        publishedAtMs,
        type,
      },
      index,
    });
  });

  normalized.sort((a, b) => {
    const timeA = a.item.publishedAtMs;
    const timeB = b.item.publishedAtMs;
    if (timeA !== null && timeB !== null && timeA !== timeB) {
      return timeB - timeA;
    }
    if (timeA !== null && timeB === null) {
      return -1;
    }
    if (timeA === null && timeB !== null) {
      return 1;
    }
    const numA = parseNumericId(a.item.id);
    const numB = parseNumericId(b.item.id);
    if (numA !== null && numB !== null && numA !== numB) {
      return numB - numA;
    }
    return a.index - b.index;
  });

  return {
    enabled: true,
    items: normalized.map((entry) => entry.item),
  };
}

export function isImportantAnnouncement(
  announcement: Pick<PaperChatAnnouncement, "type">,
): boolean {
  return IMPORTANT_ANNOUNCEMENT_TYPES.has(announcement.type);
}

export function extractAnnouncementSummary(
  announcement: Pick<PaperChatAnnouncement, "content" | "extra">,
  maxLength: number = 120,
): string {
  const raw = announcement.content || announcement.extra || "";
  const plain = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~>#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (plain.length <= maxLength) {
    return plain;
  }
  return `${plain.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function createEmptyState(): PersistedAnnouncementState {
  return {
    readKeys: [],
    dismissedBannerKeys: [],
    bannerExposure: {},
  };
}

function readRawState(): string {
  if (customStorage) {
    return customStorage.read();
  }
  try {
    const raw = getPref("paperchatAnnouncementState");
    return typeof raw === "string" ? raw : "";
  } catch {
    return memoryFallbackStateRaw;
  }
}

function writeRawState(raw: string): void {
  if (customStorage) {
    customStorage.write(raw);
    return;
  }
  memoryFallbackStateRaw = raw;
  try {
    setPref("paperchatAnnouncementState", raw);
  } catch {
    // Non-Zotero test environments fall back to in-memory storage.
  }
}

function sanitizePersistedState(parsed: unknown): PersistedAnnouncementState {
  if (!parsed || typeof parsed !== "object") {
    return createEmptyState();
  }
  const obj = parsed as Partial<PersistedAnnouncementState>;
  const readKeys = Array.isArray(obj.readKeys)
    ? Array.from(
        new Set(
          obj.readKeys.filter(
            (key): key is string => typeof key === "string" && key.length > 0,
          ),
        ),
      ).slice(-MAX_PERSISTED_KEYS)
    : [];
  const dismissedBannerKeys = Array.isArray(obj.dismissedBannerKeys)
    ? Array.from(
        new Set(
          obj.dismissedBannerKeys.filter(
            (key): key is string => typeof key === "string" && key.length > 0,
          ),
        ),
      ).slice(-MAX_PERSISTED_KEYS)
    : [];
  const bannerExposure: Record<string, AnnouncementBannerExposure> = {};
  if (obj.bannerExposure && typeof obj.bannerExposure === "object") {
    const entries = Object.entries(obj.bannerExposure).slice(
      -MAX_PERSISTED_KEYS,
    );
    for (const [key, value] of entries) {
      if (!key || !value || typeof value !== "object") {
        continue;
      }
      const exp = value as Partial<AnnouncementBannerExposure>;
      const impressions =
        typeof exp.impressions === "number" &&
        Number.isFinite(exp.impressions) &&
        exp.impressions >= 0
          ? Math.floor(exp.impressions)
          : 0;
      const visibleDurationMs =
        typeof exp.visibleDurationMs === "number" &&
        Number.isFinite(exp.visibleDurationMs) &&
        exp.visibleDurationMs >= 0
          ? Math.floor(exp.visibleDurationMs)
          : 0;
      bannerExposure[key] = { impressions, visibleDurationMs };
    }
  }
  return {
    readKeys,
    dismissedBannerKeys,
    bannerExposure,
  };
}

export function getPersistedAnnouncementState(): PersistedAnnouncementState {
  const raw = readRawState().trim();
  if (!raw) {
    return createEmptyState();
  }
  try {
    return sanitizePersistedState(JSON.parse(raw));
  } catch {
    return createEmptyState();
  }
}

function savePersistedAnnouncementState(
  state: PersistedAnnouncementState,
): PersistedAnnouncementState {
  const sanitized = sanitizePersistedState(state);
  writeRawState(JSON.stringify(sanitized));
  return sanitized;
}

export function setAnnouncementStateStorageForTests(
  storage: AnnouncementStateStorage | null,
): void {
  customStorage = storage;
  memoryFallbackStateRaw = "";
}

export function getUnreadAnnouncements(
  items: PaperChatAnnouncement[],
  state: PersistedAnnouncementState = getPersistedAnnouncementState(),
): PaperChatAnnouncement[] {
  const readSet = new Set(state.readKeys);
  return items.filter((item) => !readSet.has(item.key));
}

export function isAnnouncementBannerAutoDismissed(
  exposure: AnnouncementBannerExposure | undefined,
  maxImpressions: number = ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS,
  maxDurationMs: number = ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
): boolean {
  if (!exposure) {
    return false;
  }
  return (
    exposure.impressions >= maxImpressions ||
    exposure.visibleDurationMs >= maxDurationMs
  );
}

export function isAnnouncementBannerEligible(
  item: PaperChatAnnouncement,
  state: PersistedAnnouncementState = getPersistedAnnouncementState(),
  maxImpressions: number = ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS,
  maxDurationMs: number = ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
): boolean {
  if (!isImportantAnnouncement(item)) {
    return false;
  }
  if (state.readKeys.includes(item.key)) {
    return false;
  }
  if (state.dismissedBannerKeys.includes(item.key)) {
    return false;
  }
  return !isAnnouncementBannerAutoDismissed(
    state.bannerExposure[item.key],
    maxImpressions,
    maxDurationMs,
  );
}

export function getActiveBannerAnnouncement(
  items: PaperChatAnnouncement[],
  state: PersistedAnnouncementState = getPersistedAnnouncementState(),
  maxImpressions: number = ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS,
  maxDurationMs: number = ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
): PaperChatAnnouncement | null {
  return (
    items.find((item) =>
      isAnnouncementBannerEligible(item, state, maxImpressions, maxDurationMs),
    ) || null
  );
}

export function getRemainingBannerDurationMs(
  key: string,
  state: PersistedAnnouncementState = getPersistedAnnouncementState(),
  maxDurationMs: number = ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
): number {
  const visibleDurationMs = state.bannerExposure[key]?.visibleDurationMs ?? 0;
  return Math.max(0, maxDurationMs - visibleDurationMs);
}

export function markAnnouncementsRead(
  keys: string[],
): PersistedAnnouncementState {
  const state = getPersistedAnnouncementState();
  const readSet = new Set(state.readKeys);
  const dismissedSet = new Set(state.dismissedBannerKeys);
  for (const key of keys) {
    if (!key) continue;
    readSet.add(key);
    dismissedSet.add(key);
  }
  return savePersistedAnnouncementState({
    ...state,
    readKeys: Array.from(readSet),
    dismissedBannerKeys: Array.from(dismissedSet),
  });
}

export function dismissAnnouncementBanner(
  key: string,
): PersistedAnnouncementState {
  const state = getPersistedAnnouncementState();
  if (!key) {
    return state;
  }
  const dismissedSet = new Set(state.dismissedBannerKeys);
  dismissedSet.add(key);
  return savePersistedAnnouncementState({
    ...state,
    dismissedBannerKeys: Array.from(dismissedSet),
  });
}

export function recordAnnouncementBannerImpression(
  key: string,
): AnnouncementBannerExposure {
  const state = getPersistedAnnouncementState();
  const current = state.bannerExposure[key] || {
    impressions: 0,
    visibleDurationMs: 0,
  };
  const next: AnnouncementBannerExposure = {
    impressions: current.impressions + 1,
    visibleDurationMs: current.visibleDurationMs,
  };
  savePersistedAnnouncementState({
    ...state,
    bannerExposure: {
      ...state.bannerExposure,
      [key]: next,
    },
  });
  return next;
}

export function addAnnouncementBannerVisibleDuration(
  key: string,
  elapsedMs: number,
  maxDurationMs: number = ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
): AnnouncementBannerExposure {
  const state = getPersistedAnnouncementState();
  const current = state.bannerExposure[key] || {
    impressions: 0,
    visibleDurationMs: 0,
  };
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return current;
  }
  const nextDuration = Math.min(
    maxDurationMs,
    current.visibleDurationMs + Math.round(elapsedMs),
  );
  const next: AnnouncementBannerExposure = {
    impressions: current.impressions,
    visibleDurationMs: nextDuration,
  };
  const dismissedSet = new Set(state.dismissedBannerKeys);
  if (nextDuration >= maxDurationMs) {
    dismissedSet.add(key);
  }
  savePersistedAnnouncementState({
    ...state,
    dismissedBannerKeys: Array.from(dismissedSet),
    bannerExposure: {
      ...state.bannerExposure,
      [key]: next,
    },
  });
  return next;
}

export function getCachedPaperChatAnnouncements(): PaperChatAnnouncementsSnapshot {
  return {
    enabled: cachedSnapshot.enabled,
    items: cachedSnapshot.items.slice(),
    fetchedAt: cachedSnapshot.fetchedAt,
  };
}

export function setCachedPaperChatAnnouncementsForTests(
  snapshot: PaperChatAnnouncementsSnapshot,
): void {
  cachedSnapshot = {
    enabled: snapshot.enabled,
    items: snapshot.items.slice(),
    fetchedAt: snapshot.fetchedAt,
  };
}

export function resetPaperChatAnnouncementsCache(): void {
  requestGeneration += 1;
  cachedSnapshot = {
    enabled: false,
    items: [],
    fetchedAt: null,
  };
  inFlightRequest = null;
}

export async function refreshPaperChatAnnouncements(options?: {
  force?: boolean;
  now?: number;
}): Promise<PaperChatAnnouncementsSnapshot> {
  const now = options?.now ?? Date.now();
  const force = options?.force === true;

  if (
    !force &&
    cachedSnapshot.fetchedAt !== null &&
    now - cachedSnapshot.fetchedAt < ANNOUNCEMENT_REFRESH_TTL_MS
  ) {
    return getCachedPaperChatAnnouncements();
  }

  if (inFlightRequest) {
    return inFlightRequest;
  }

  const url = getPaperChatUrl("/api/status");
  const generation = requestGeneration;
  inFlightRequest = (async () => {
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
      });

      if (!response.ok) {
        logAnnouncement(
          "[PaperChatAnnouncements] Request failed:",
          response.status,
          response.statusText,
        );
        return generation === requestGeneration
          ? getCachedPaperChatAnnouncements()
          : { enabled: false, items: [], fetchedAt: null };
      }

      const payload = (await response.json()) as unknown;
      const normalized = normalizeAnnouncementsPayload(payload);
      const nextSnapshot: PaperChatAnnouncementsSnapshot = {
        enabled: normalized.enabled,
        items: normalized.items,
        fetchedAt: options?.now ?? Date.now(),
      };
      if (generation === requestGeneration) {
        cachedSnapshot = nextSnapshot;
      }
      return {
        enabled: nextSnapshot.enabled,
        items: nextSnapshot.items.slice(),
        fetchedAt: nextSnapshot.fetchedAt,
      };
    } catch (error) {
      logAnnouncement("[PaperChatAnnouncements] Request error:", error);
      return generation === requestGeneration
        ? getCachedPaperChatAnnouncements()
        : { enabled: false, items: [], fetchedAt: null };
    } finally {
      if (generation === requestGeneration) {
        inFlightRequest = null;
      }
    }
  })();

  return inFlightRequest;
}
