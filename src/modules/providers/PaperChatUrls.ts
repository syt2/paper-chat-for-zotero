import { getPref, setPref } from "../../utils/prefs";

export const DEFAULT_PAPERCHAT_SITE_BASE_URL = "https://paperchat.zotero.store";
export const DEFAULT_PAPERCHAT_API_BASE_URL = `${DEFAULT_PAPERCHAT_SITE_BASE_URL}/v1`;
export const DEFAULT_PAPERCHAT_ANALYTICS_HOST = "https://aptabase.zotero.store";
export const PAPERCHAT_ENDPOINTS_PATH = "/ext/paperchat/endpoints.json";

export function isPaperChatBaseUrlOverrideAllowed(): boolean {
  return typeof __env__ !== "undefined" && __env__ !== "production";
}

function normalizeHttpUrl(
  value: string,
  options: {
    allowHttp: boolean;
    rejectQueryOrHash?: boolean;
    stripTrailingSegment?: string;
  },
): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    const allowedProtocols = options.allowHttp
      ? parsed.protocol === "http:" || parsed.protocol === "https:"
      : parsed.protocol === "https:";
    if (!allowedProtocols) {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (options.rejectQueryOrHash && (parsed.search || parsed.hash)) {
      return null;
    }

    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    if (
      options.stripTrailingSegment &&
      parsed.pathname
        .toLowerCase()
        .endsWith(options.stripTrailingSegment.toLowerCase())
    ) {
      parsed.pathname = parsed.pathname
        .slice(0, -options.stripTrailingSegment.length)
        .replace(/\/+$/, "");
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function normalizePaperChatSiteBaseUrl(value: string): string | null {
  return normalizeHttpUrl(value, {
    allowHttp: true,
    stripTrailingSegment: "/v1",
  });
}

export function normalizeRemotePaperChatSiteBaseUrl(
  value: string,
): string | null {
  return normalizeHttpUrl(value, {
    allowHttp: isPaperChatBaseUrlOverrideAllowed(),
    rejectQueryOrHash: true,
    stripTrailingSegment: "/v1",
  });
}

export function normalizeRemoteAnalyticsHost(value: string): string | null {
  return normalizeHttpUrl(value, {
    allowHttp: isPaperChatBaseUrlOverrideAllowed(),
    rejectQueryOrHash: true,
    stripTrailingSegment: "/api/v0/events",
  });
}

export function getPaperChatBaseUrlOverride(): string | null {
  if (!isPaperChatBaseUrlOverrideAllowed()) {
    return null;
  }

  try {
    const value = getPref("paperchatBaseUrlOverride");
    return typeof value === "string"
      ? normalizePaperChatSiteBaseUrl(value)
      : null;
  } catch {
    return null;
  }
}

export function getPersistedPaperChatSiteBaseUrl(): string | null {
  try {
    const value = getPref("paperchatRemoteSiteBaseUrl");
    return typeof value === "string"
      ? normalizeRemotePaperChatSiteBaseUrl(value)
      : null;
  } catch {
    return null;
  }
}

export function setPersistedPaperChatSiteBaseUrl(value: string | null): void {
  const normalized =
    value === null ? null : normalizeRemotePaperChatSiteBaseUrl(value);
  if (!normalized || normalized === DEFAULT_PAPERCHAT_SITE_BASE_URL) {
    setPref("paperchatRemoteSiteBaseUrl", "");
    return;
  }
  setPref("paperchatRemoteSiteBaseUrl", normalized);
}

export function getPersistedPaperChatAnalyticsHost(): string | null {
  try {
    const value = getPref("paperchatRemoteAnalyticsHost");
    return typeof value === "string"
      ? normalizeRemoteAnalyticsHost(value)
      : null;
  } catch {
    return null;
  }
}

export function setPersistedPaperChatAnalyticsHost(value: string | null): void {
  const normalized =
    value === null ? null : normalizeRemoteAnalyticsHost(value);
  if (!normalized || normalized === DEFAULT_PAPERCHAT_ANALYTICS_HOST) {
    setPref("paperchatRemoteAnalyticsHost", "");
    return;
  }
  setPref("paperchatRemoteAnalyticsHost", normalized);
}

export function getPaperChatSiteBaseUrl(): string {
  return (
    getPaperChatBaseUrlOverride() ||
    getPersistedPaperChatSiteBaseUrl() ||
    DEFAULT_PAPERCHAT_SITE_BASE_URL
  );
}

export function getPaperChatApiBaseUrl(): string {
  return `${getPaperChatSiteBaseUrl()}/v1`;
}

export function getPaperChatUrl(path: string): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${getPaperChatSiteBaseUrl()}${suffix}`;
}

export function getPaperChatAnalyticsHost(): string {
  return (
    getPersistedPaperChatAnalyticsHost() || DEFAULT_PAPERCHAT_ANALYTICS_HOST
  );
}
