import { NO_RETRY_ON_THROTTLE } from "../../utils/http";
import {
  getPaperChatAnalyticsHost,
  getPaperChatBaseUrlOverride,
  getPaperChatSiteBaseUrl,
  normalizeRemoteAnalyticsHost,
  normalizeRemotePaperChatSiteBaseUrl,
  PAPERCHAT_ENDPOINTS_PATH,
  setPersistedPaperChatAnalyticsHost,
  setPersistedPaperChatSiteBaseUrl,
} from "./PaperChatUrls";

const ENDPOINT_SYNC_TIMEOUT_MS = 3_000;

export interface EndpointSyncHttpResponse {
  status: number;
  data: unknown;
}

export type EndpointSyncHttpGet = (
  url: string,
  timeoutMs: number,
) => Promise<EndpointSyncHttpResponse>;

export interface EndpointSyncLogger {
  log: (message: string, context?: unknown) => void;
}

export interface SyncPaperChatEndpointsOptions {
  httpGet?: EndpointSyncHttpGet;
  logger?: EndpointSyncLogger;
  timeoutMs?: number;
  onSiteBaseUrlChanged?: (
    previousSiteBaseUrl: string,
    nextSiteBaseUrl: string,
  ) => void;
  onAnalyticsHostChanged?: (
    previousAnalyticsHost: string,
    nextAnalyticsHost: string,
  ) => void;
}

export interface SyncPaperChatEndpointsResult {
  status:
    | "skipped_override"
    | "fetch_failed"
    | "probe_failed"
    | "unchanged"
    | "updated";
  siteBaseUrl: string;
  analyticsHost: string;
  siteBaseUrlChanged: boolean;
  analyticsHostChanged: boolean;
}

interface ParsedEndpointsPayload {
  siteBaseUrl: string | null;
  analyticsHost: string | null;
}

function defaultHttpGet(
  url: string,
  timeoutMs: number,
): Promise<EndpointSyncHttpResponse> {
  return Zotero.HTTP.request("GET", url, {
    responseType: "text",
    noCache: true,
    timeout: timeoutMs,
    successCodes: false as const,
    ...NO_RETRY_ON_THROTTLE,
  }).then((response) => {
    let data: unknown = null;
    if (typeof response.responseText === "string" && response.responseText) {
      try {
        data = JSON.parse(response.responseText);
      } catch {
        data = null;
      }
    }
    return {
      status: response.status,
      data,
    };
  });
}

const defaultLogger: EndpointSyncLogger = {
  log: (message, context) => {
    if (typeof ztoolkit !== "undefined" && ztoolkit?.log) {
      ztoolkit.log(message, context);
    }
  },
};

function parseEndpointsPayload(data: unknown): ParsedEndpointsPayload | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  const record = data as Record<string, unknown>;
  const siteBaseUrl =
    typeof record.siteBaseUrl === "string"
      ? normalizeRemotePaperChatSiteBaseUrl(record.siteBaseUrl)
      : null;
  const analyticsHost =
    typeof record.analyticsHost === "string"
      ? normalizeRemoteAnalyticsHost(record.analyticsHost)
      : null;

  if (!siteBaseUrl && !analyticsHost) {
    return null;
  }

  return {
    siteBaseUrl,
    analyticsHost,
  };
}

async function fetchEndpointsFromBaseUrl(
  baseUrl: string,
  httpGet: EndpointSyncHttpGet,
  timeoutMs: number,
): Promise<ParsedEndpointsPayload | null> {
  const url = `${baseUrl}${PAPERCHAT_ENDPOINTS_PATH}`;
  const response = await httpGet(url, timeoutMs);
  if (response.status !== 200) {
    return null;
  }
  return parseEndpointsPayload(response.data);
}

export async function syncPaperChatEndpoints(
  options: SyncPaperChatEndpointsOptions = {},
): Promise<SyncPaperChatEndpointsResult> {
  const currentSiteBaseUrl = getPaperChatSiteBaseUrl();
  const currentAnalyticsHost = getPaperChatAnalyticsHost();

  if (getPaperChatBaseUrlOverride()) {
    return {
      status: "skipped_override",
      siteBaseUrl: currentSiteBaseUrl,
      analyticsHost: currentAnalyticsHost,
      siteBaseUrlChanged: false,
      analyticsHostChanged: false,
    };
  }

  const httpGet = options.httpGet ?? defaultHttpGet;
  const logger = options.logger ?? defaultLogger;
  const timeoutMs = options.timeoutMs ?? ENDPOINT_SYNC_TIMEOUT_MS;

  let initialPayload: ParsedEndpointsPayload | null = null;
  try {
    initialPayload = await fetchEndpointsFromBaseUrl(
      currentSiteBaseUrl,
      httpGet,
      timeoutMs,
    );
  } catch (error) {
    logger.log("[EndpointSync] Failed to fetch remote endpoints", {
      baseUrl: currentSiteBaseUrl,
      error,
    });
    return {
      status: "fetch_failed",
      siteBaseUrl: currentSiteBaseUrl,
      analyticsHost: currentAnalyticsHost,
      siteBaseUrlChanged: false,
      analyticsHostChanged: false,
    };
  }

  if (!initialPayload) {
    logger.log("[EndpointSync] Ignored invalid or non-200 endpoints response", {
      baseUrl: currentSiteBaseUrl,
    });
    return {
      status: "fetch_failed",
      siteBaseUrl: currentSiteBaseUrl,
      analyticsHost: currentAnalyticsHost,
      siteBaseUrlChanged: false,
      analyticsHostChanged: false,
    };
  }

  let effectiveSiteBaseUrl = currentSiteBaseUrl;
  let siteBaseUrlChanged = false;
  let siteProbeFailed = false;
  let candidateAnalyticsHost = initialPayload.analyticsHost;

  if (
    initialPayload.siteBaseUrl &&
    initialPayload.siteBaseUrl !== currentSiteBaseUrl
  ) {
    let probedPayload: ParsedEndpointsPayload | null = null;
    try {
      probedPayload = await fetchEndpointsFromBaseUrl(
        initialPayload.siteBaseUrl,
        httpGet,
        timeoutMs,
      );
    } catch (error) {
      logger.log("[EndpointSync] New siteBaseUrl probe failed", {
        previousSiteBaseUrl: currentSiteBaseUrl,
        candidateSiteBaseUrl: initialPayload.siteBaseUrl,
        error,
      });
    }

    if (
      probedPayload?.siteBaseUrl &&
      probedPayload.siteBaseUrl !== currentSiteBaseUrl
    ) {
      setPersistedPaperChatSiteBaseUrl(initialPayload.siteBaseUrl);
      effectiveSiteBaseUrl = getPaperChatSiteBaseUrl();
      siteBaseUrlChanged = effectiveSiteBaseUrl !== currentSiteBaseUrl;
      if (probedPayload.analyticsHost) {
        candidateAnalyticsHost = probedPayload.analyticsHost;
      }
      if (siteBaseUrlChanged) {
        logger.log("[EndpointSync] Migrated PaperChat siteBaseUrl", {
          previousSiteBaseUrl: currentSiteBaseUrl,
          nextSiteBaseUrl: effectiveSiteBaseUrl,
        });
        options.onSiteBaseUrlChanged?.(
          currentSiteBaseUrl,
          effectiveSiteBaseUrl,
        );
      }
    } else {
      siteProbeFailed = true;
      logger.log(
        "[EndpointSync] Refused to switch siteBaseUrl because probe did not return a valid endpoints config",
        {
          previousSiteBaseUrl: currentSiteBaseUrl,
          candidateSiteBaseUrl: initialPayload.siteBaseUrl,
        },
      );
    }
  }

  let effectiveAnalyticsHost = currentAnalyticsHost;
  let analyticsHostChanged = false;
  if (
    candidateAnalyticsHost &&
    candidateAnalyticsHost !== currentAnalyticsHost
  ) {
    setPersistedPaperChatAnalyticsHost(candidateAnalyticsHost);
    effectiveAnalyticsHost = getPaperChatAnalyticsHost();
    analyticsHostChanged = effectiveAnalyticsHost !== currentAnalyticsHost;
    if (analyticsHostChanged) {
      logger.log("[EndpointSync] Updated PaperChat analyticsHost", {
        previousAnalyticsHost: currentAnalyticsHost,
        nextAnalyticsHost: effectiveAnalyticsHost,
      });
      options.onAnalyticsHostChanged?.(
        currentAnalyticsHost,
        effectiveAnalyticsHost,
      );
    }
  }

  const status =
    siteBaseUrlChanged || analyticsHostChanged
      ? "updated"
      : siteProbeFailed
        ? "probe_failed"
        : "unchanged";

  return {
    status,
    siteBaseUrl: effectiveSiteBaseUrl,
    analyticsHost: effectiveAnalyticsHost,
    siteBaseUrlChanged,
    analyticsHostChanged,
  };
}
