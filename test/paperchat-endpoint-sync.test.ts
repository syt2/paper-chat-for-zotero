import { assert } from "chai";
import {
  DEFAULT_PAPERCHAT_ANALYTICS_HOST,
  DEFAULT_PAPERCHAT_SITE_BASE_URL,
  getPaperChatAnalyticsHost,
  getPaperChatApiBaseUrl,
  getPaperChatSiteBaseUrl,
  getPaperChatUrl,
  normalizeRemoteAnalyticsHost,
  normalizeRemotePaperChatSiteBaseUrl,
} from "../src/modules/providers/PaperChatUrls";
import {
  syncPaperChatEndpoints,
  type EndpointSyncHttpGet,
} from "../src/modules/providers/PaperChatEndpointSync";
import {
  AnalyticsService,
  type AnalyticsHttpRequest,
} from "../src/modules/analytics/AnalyticsService";
import { AuthService } from "../src/modules/auth/AuthService";

const PREF_PREFIX = "extensions.zotero.paperchat.";

describe("PaperChat dynamic endpoint sync and same-backend migration", function () {
  let originalZotero: unknown;
  let originalServices: unknown;
  let originalCi: unknown;
  let originalZtoolkit: unknown;
  let originalEnv: unknown;
  let hadEnv: boolean;
  let prefStore: Map<string, unknown>;

  beforeEach(function () {
    originalZotero = (globalThis as any).Zotero;
    originalServices = (globalThis as any).Services;
    originalCi = (globalThis as any).Ci;
    originalZtoolkit = (globalThis as any).ztoolkit;
    originalEnv = (globalThis as any).__env__;
    hadEnv = Object.prototype.hasOwnProperty.call(globalThis, "__env__");
    prefStore = new Map();

    (globalThis as any).__env__ = "production";
    (globalThis as any).Zotero = {
      Prefs: {
        get: (key: string) => prefStore.get(key),
        set: (key: string, value: unknown) => prefStore.set(key, value),
        clear: (key: string) => prefStore.delete(key),
      },
    };
    (globalThis as any).ztoolkit = {
      log: () => {},
    };
  });

  afterEach(function () {
    (globalThis as any).Zotero = originalZotero;
    (globalThis as any).Services = originalServices;
    (globalThis as any).Ci = originalCi;
    (globalThis as any).ztoolkit = originalZtoolkit;
    if (hadEnv) {
      (globalThis as any).__env__ = originalEnv;
    } else {
      delete (globalThis as any).__env__;
    }
  });

  it("requires https for remote synced endpoints in production", function () {
    assert.equal(
      normalizeRemotePaperChatSiteBaseUrl("https://example.a.com/v1/"),
      "https://example.a.com",
    );
    assert.equal(
      normalizeRemoteAnalyticsHost("https://stats.a.com/api/v0/events/"),
      "https://stats.a.com",
    );
    assert.isNull(normalizeRemotePaperChatSiteBaseUrl("http://example.a.com"));
    assert.isNull(normalizeRemoteAnalyticsHost("http://stats.a.com"));
    assert.isNull(
      normalizeRemotePaperChatSiteBaseUrl("https://example.a.com/?x=1"),
    );
  });

  it("relays siteBaseUrl and analyticsHost across successive startups without revisiting old domains", async function () {
    const requestedUrls: string[] = [];
    const siteChanges: Array<[string, string]> = [];
    const analyticsChanges: Array<[string, string]> = [];

    const httpGetFirst: EndpointSyncHttpGet = async (url) => {
      requestedUrls.push(url);
      if (
        url === "https://paperchat.zotero.store/ext/paperchat/endpoints.json"
      ) {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: "https://example.a.com",
            analyticsHost: "https://analytics.a.com",
          },
        };
      }
      if (url === "https://example.a.com/ext/paperchat/endpoints.json") {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: "https://example.a.com",
            analyticsHost: "https://analytics.a.com",
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const first = await syncPaperChatEndpoints({
      httpGet: httpGetFirst,
      onSiteBaseUrlChanged: (prev, next) => siteChanges.push([prev, next]),
      onAnalyticsHostChanged: (prev, next) =>
        analyticsChanges.push([prev, next]),
    });

    assert.equal(first.status, "updated");
    assert.isTrue(first.siteBaseUrlChanged);
    assert.isTrue(first.analyticsHostChanged);
    assert.equal(getPaperChatSiteBaseUrl(), "https://example.a.com");
    assert.equal(getPaperChatApiBaseUrl(), "https://example.a.com/v1");
    assert.equal(
      getPaperChatUrl("/ext/paperchat/model-routing.json"),
      "https://example.a.com/ext/paperchat/model-routing.json",
    );
    assert.equal(getPaperChatAnalyticsHost(), "https://analytics.a.com");
    assert.deepEqual(siteChanges, [
      [DEFAULT_PAPERCHAT_SITE_BASE_URL, "https://example.a.com"],
    ]);
    assert.deepEqual(analyticsChanges, [
      [DEFAULT_PAPERCHAT_ANALYTICS_HOST, "https://analytics.a.com"],
    ]);

    // Second startup: must query example.a.com directly (never paperchat.zotero.store)
    requestedUrls.length = 0;
    const httpGetSecond: EndpointSyncHttpGet = async (url) => {
      requestedUrls.push(url);
      if (url === "https://example.a.com/ext/paperchat/endpoints.json") {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: "https://example.b.com",
            analyticsHost: "https://analytics.b.com",
          },
        };
      }
      if (url === "https://example.b.com/ext/paperchat/endpoints.json") {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: "https://example.b.com",
            analyticsHost: "https://analytics.b.com",
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const second = await syncPaperChatEndpoints({ httpGet: httpGetSecond });

    assert.equal(second.status, "updated");
    assert.deepEqual(requestedUrls, [
      "https://example.a.com/ext/paperchat/endpoints.json",
      "https://example.b.com/ext/paperchat/endpoints.json",
    ]);
    assert.equal(getPaperChatSiteBaseUrl(), "https://example.b.com");
    assert.equal(getPaperChatAnalyticsHost(), "https://analytics.b.com");
  });

  it("refuses to switch siteBaseUrl when the candidate domain probe fails", async function () {
    let siteCallbackCalled = false;
    const httpGet: EndpointSyncHttpGet = async (url) => {
      if (
        url === "https://paperchat.zotero.store/ext/paperchat/endpoints.json"
      ) {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: "https://broken.example.com",
            analyticsHost: DEFAULT_PAPERCHAT_ANALYTICS_HOST,
          },
        };
      }
      return { status: 502, data: null };
    };

    const result = await syncPaperChatEndpoints({
      httpGet,
      onSiteBaseUrlChanged: () => {
        siteCallbackCalled = true;
      },
    });

    assert.equal(result.status, "probe_failed");
    assert.isFalse(result.siteBaseUrlChanged);
    assert.isFalse(siteCallbackCalled);
    assert.equal(getPaperChatSiteBaseUrl(), DEFAULT_PAPERCHAT_SITE_BASE_URL);
  });

  it("refuses to switch siteBaseUrl when the candidate points straight back to the current domain", async function () {
    let siteCallbackCalled = false;
    const httpGet: EndpointSyncHttpGet = async (url) => {
      if (
        url === "https://paperchat.zotero.store/ext/paperchat/endpoints.json"
      ) {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: "https://stale.example.com",
            analyticsHost: DEFAULT_PAPERCHAT_ANALYTICS_HOST,
          },
        };
      }
      if (url === "https://stale.example.com/ext/paperchat/endpoints.json") {
        return {
          status: 200,
          data: {
            version: 1,
            siteBaseUrl: DEFAULT_PAPERCHAT_SITE_BASE_URL,
            analyticsHost: DEFAULT_PAPERCHAT_ANALYTICS_HOST,
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await syncPaperChatEndpoints({
      httpGet,
      onSiteBaseUrlChanged: () => {
        siteCallbackCalled = true;
      },
    });

    assert.equal(result.status, "probe_failed");
    assert.isFalse(result.siteBaseUrlChanged);
    assert.isFalse(siteCallbackCalled);
    assert.equal(getPaperChatSiteBaseUrl(), DEFAULT_PAPERCHAT_SITE_BASE_URL);
  });

  it("keeps the migrated domain when offline or fetch fails on later startup", async function () {
    prefStore.set(
      `${PREF_PREFIX}paperchatRemoteSiteBaseUrl`,
      "https://example.a.com",
    );
    prefStore.set(
      `${PREF_PREFIX}paperchatRemoteAnalyticsHost`,
      "https://analytics.a.com",
    );

    const result = await syncPaperChatEndpoints({
      httpGet: async () => {
        throw new Error("offline");
      },
    });

    assert.equal(result.status, "fetch_failed");
    assert.equal(getPaperChatSiteBaseUrl(), "https://example.a.com");
    assert.equal(getPaperChatAnalyticsHost(), "https://analytics.a.com");
  });

  it("skips remote sync when dev baseUrl override is active", async function () {
    (globalThis as any).__env__ = "development";
    prefStore.set(
      `${PREF_PREFIX}paperchatBaseUrlOverride`,
      "http://localhost:9002",
    );
    let called = false;

    const result = await syncPaperChatEndpoints({
      httpGet: async () => {
        called = true;
        return { status: 200, data: {} };
      },
    });

    assert.equal(result.status, "skipped_override");
    assert.isFalse(called);
    assert.equal(getPaperChatSiteBaseUrl(), "http://localhost:9002");
  });

  it("updates AnalyticsService endpoint dynamically for queued batches", async function () {
    const httpCalls: AnalyticsHttpRequest[] = [];
    const service = new AnalyticsService({
      appKey: "A-SH-TEST",
      endpoint: "https://aptabase.zotero.store/api/v0/events",
      appVersion: "3.9.9",
      isDebug: false,
      flushIntervalMs: 0,
      http: async (request) => {
        httpCalls.push(request);
        return { status: 200, responseText: "" };
      },
    });

    service.track("plugin_started");
    service.setEndpoint("https://analytics.a.com/api/v0/events");
    await service.flush();

    assert.lengthOf(httpCalls, 1);
    assert.equal(httpCalls[0].url, "https://analytics.a.com/api/v0/events");
  });

  it("migrates AuthService host and copies auth cookies for same-backend domain switch", function () {
    const cookieJar = new Map<
      string,
      Array<{ name: string; path: string; value: string }>
    >();
    const addCookie = (
      host: string,
      path: string,
      name: string,
      value: string,
    ) => {
      const list = cookieJar.get(host) || [];
      const filtered = list.filter(
        (c) => !(c.name === name && c.path === path),
      );
      filtered.push({ name, path, value });
      cookieJar.set(host, filtered);
    };

    addCookie("paperchat.zotero.store", "/", "session", "legacy-sess");
    addCookie(
      "paperchat.zotero.store",
      "/api/user/auth",
      "new_api_refresh",
      "refresh-tok",
    );
    addCookie(
      "paperchat.zotero.store",
      "/",
      "paperchat_zotero_session",
      "bridge-tok",
    );

    const observers: unknown[] = [];
    (globalThis as any).Ci = {
      nsICookie: {
        SAMESITE_LAX: 1,
        SAMESITE_STRICT: 2,
        SCHEME_HTTPS: 2,
      },
    };
    (globalThis as any).Services = {
      obs: {
        addObserver: (obs: unknown) => observers.push(obs),
        removeObserver: (obs: unknown) => {
          const idx = observers.indexOf(obs);
          if (idx >= 0) observers.splice(idx, 1);
        },
      },
      cookies: {
        getCookiesFromHost: (host: string) => cookieJar.get(host) || [],
        add: (host: string, path: string, name: string, value: string) => {
          addCookie(host, path, name, value);
        },
        remove: () => {},
      },
    };

    const authService = new AuthService("https://paperchat.zotero.store");
    authService.restoreSessionFromCookieJar();
    authService.setUserId(123);
    authService.setDashboardAccessToken("dash-access-token");

    authService.migrateBaseUrl(
      "https://example.a.com",
      "https://paperchat.zotero.store",
    );

    assert.equal(authService.getUserId(), 123);
    assert.isTrue(authService.hasDashboardAccessToken());
    assert.isTrue(authService.hasDashboardRefreshCookie());
    assert.isTrue(authService.hasZoteroBridgeSession());
    assert.equal(authService.getSessionToken(), "legacy-sess");

    // Verify cookies were copied into the new host so a fresh restart finds them
    const newHostCookies = cookieJar.get("example.a.com") || [];
    assert.equal(newHostCookies.length, 3);
    assert.deepEqual(newHostCookies.map((c) => [c.name, c.value]).sort(), [
      ["new_api_refresh", "refresh-tok"],
      ["paperchat_zotero_session", "bridge-tok"],
      ["session", "legacy-sess"],
    ]);

    // Simulate next restart directly on example.a.com
    const nextRestartAuth = new AuthService("https://example.a.com");
    nextRestartAuth.restoreSessionFromCookieJar();
    assert.equal(nextRestartAuth.getSessionToken(), "legacy-sess");
    assert.isTrue(nextRestartAuth.hasDashboardRefreshCookie());
    assert.isTrue(nextRestartAuth.hasZoteroBridgeSession());

    authService.destroy();
    nextRestartAuth.destroy();
  });
});
