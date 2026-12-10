import { assert } from "chai";
import { getAuthManager, destroyAuthManager } from "../src/modules/auth";
import {
  clearPaperchatModelCaches,
  fetchPaperchatModelHealth,
  getModelHealth,
} from "../src/modules/preferences/ModelsFetcher";
import {
  buildHourlyHealthBarSlots,
  classifyModelAvailabilityStatus,
  parsePerfMetricsSummary,
} from "../src/modules/preferences/paperchat-model-health";
import {
  createModelGroupRatioBadge,
  createModelHealthDot,
  getModelHealthIndicatorColor,
} from "../src/modules/ui/chat-panel/ChatPanelBuilder";
import {
  darkTheme,
  lightTheme,
} from "../src/modules/ui/chat-panel/ChatPanelTheme";

class FakeDomElement {
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeDomElement[] = [];
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private _text = "";

  constructor(readonly tagName: string) {}

  get childNodes(): FakeDomElement[] {
    return this.children;
  }

  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join("");
  }

  set textContent(value: string) {
    this._text = value;
    this.children.length = 0;
  }

  appendChild(child: FakeDomElement): FakeDomElement {
    this.children.push(child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  offsetWidth = 236;
  offsetHeight = 64;

  getBoundingClientRect() {
    return {
      left: 120,
      top: 300,
      right: 134,
      bottom: 314,
      width: 14,
      height: 14,
    };
  }

  addEventListener(name: string, cb: (event: unknown) => void): void {
    const list = this.listeners.get(name) || [];
    list.push(cb);
    this.listeners.set(name, list);
  }

  dispatch(name: string): void {
    for (const cb of this.listeners.get(name) || []) {
      cb({});
    }
  }

  querySelector(selector: string): FakeDomElement | null {
    const attrMatch = selector.match(/^\[([^=]+)="([^"]+)"\]$/);
    const classMatch = selector.match(/^\.([A-Za-z0-9_-]+)$/);
    for (const child of this.children) {
      if (attrMatch && child.getAttribute(attrMatch[1]) === attrMatch[2]) {
        return child;
      }
      if (
        classMatch &&
        (child.getAttribute("class") || "").split(/\s+/).includes(classMatch[1])
      ) {
        return child;
      }
      const nested = child.querySelector(selector);
      if (nested) {
        return nested;
      }
    }
    return null;
  }
}

function createFakeDocument(): Document {
  return {
    defaultView: { innerWidth: 420, innerHeight: 720 },
    createElementNS: (_ns: string, tag: string) => new FakeDomElement(tag),
  } as unknown as Document;
}

describe("PaperChat 24h model health indicator", function () {
  let originalZotero: unknown;
  let originalServices: unknown;
  let originalZtoolkit: unknown;
  let originalAddon: unknown;
  let prefStore: Map<string, unknown>;

  beforeEach(function () {
    originalZotero = (globalThis as any).Zotero;
    originalServices = (globalThis as any).Services;
    originalZtoolkit = (globalThis as any).ztoolkit;
    originalAddon = (globalThis as any).addon;
    prefStore = new Map();

    (globalThis as any).Zotero = {
      Prefs: {
        get: (key: string) => prefStore.get(key),
        set: (key: string, value: unknown) => prefStore.set(key, value),
        clear: (key: string) => prefStore.delete(key),
      },
      Intl: {
        strings: null,
      },
      getMainWindow: () => null,
    };
    (globalThis as any).ztoolkit = {
      log: () => {},
    };
    (globalThis as any).addon = {
      data: {
        config: {
          addonRef: "paperchat",
        },
        locale: {
          current: {
            formatMessagesSync: (
              requests: Array<{ id: string; args?: Record<string, unknown> }>,
            ) =>
              requests.map((req) => {
                if (req.id === "paperchat-chat-model-group-ratio-help") {
                  return {
                    value: `官方 API 价格的 ${req.args?.ratio} 倍。`,
                    attributes: null,
                  };
                }
                if (req.id === "paperchat-chat-model-health-summary") {
                  return {
                    value: `24h 可用率：${req.args?.rate} · 平均延迟 ${req.args?.latency}`,
                    attributes: null,
                  };
                }
                if (
                  req.id === "paperchat-chat-model-health-summary-no-latency"
                ) {
                  return {
                    value: `24h 可用率：${req.args?.rate}`,
                    attributes: null,
                  };
                }
                if (req.id === "paperchat-chat-model-health-24h-label") {
                  return {
                    value: "近 24 小时逐时状态",
                    attributes: null,
                  };
                }
                return { value: req.id, attributes: null };
              }),
          },
        },
      },
    };
    destroyAuthManager();
    clearPaperchatModelCaches();
  });

  afterEach(function () {
    destroyAuthManager();
    clearPaperchatModelCaches();
    (globalThis as any).Zotero = originalZotero;
    (globalThis as any).Services = originalServices;
    (globalThis as any).ztoolkit = originalZtoolkit;
    (globalThis as any).addon = originalAddon;
  });

  it("classifies success rates into the four pricing status tiers", function () {
    assert.equal(classifyModelAvailabilityStatus(100), "excellent");
    assert.equal(classifyModelAvailabilityStatus(100.5), "excellent");
    assert.equal(classifyModelAvailabilityStatus(99.9), "good");
    assert.equal(classifyModelAvailabilityStatus(90), "good");
    assert.equal(classifyModelAvailabilityStatus(89.99), "warning");
    assert.equal(classifyModelAvailabilityStatus(70), "warning");
    assert.equal(classifyModelAvailabilityStatus(69.99), "critical");
    assert.equal(classifyModelAvailabilityStatus(0), "critical");
    assert.equal(classifyModelAvailabilityStatus(undefined), "unknown");
    assert.equal(classifyModelAvailabilityStatus(null), "unknown");
    assert.equal(classifyModelAvailabilityStatus(-1), "unknown");
    assert.equal(classifyModelAvailabilityStatus(NaN), "unknown");
  });

  it("parses /api/perf-metrics/summary data and aligns 24 hourly slots", function () {
    const parsed = parsePerfMetricsSummary({
      window_start: 1796810400,
      window_end: 1796895876,
      models: [
        {
          model_name: "deepseek-flash",
          success_rate: 99.9,
          avg_latency_ms: 8458,
          avg_tps: 127.8,
          recent_success_series: [
            { ts: 1796814000, success_rate: 99.4 },
            { ts: 1796810400, success_rate: 100 },
            { ts: 1796817600, success_rate: 75 },
            { ts: 1796821200, success_rate: 50 },
          ],
        },
        {
          model_name: "broken-entry",
          success_rate: "not-a-number",
        },
      ],
    });

    assert.isUndefined(parsed["broken-entry"]);
    const ds = parsed["deepseek-flash"];
    assert.ok(ds);
    assert.equal(ds.status, "good");
    assert.equal(ds.avgLatencyMs, 8458);
    assert.deepEqual(
      ds.hourlySeries.map((p) => p.ts),
      [1796810400, 1796814000, 1796817600, 1796821200],
    );

    const slots = buildHourlyHealthBarSlots(ds);
    assert.equal(slots.length, 24);
    assert.equal(slots[0].status, "excellent");
    assert.equal(slots[1].status, "good");
    assert.equal(slots[2].status, "warning");
    assert.equal(slots[3].status, "critical");
    assert.equal(slots[4].status, "unknown");
  });

  it("fetches 24h model health when logged in, respects 60s cache, and drops stale responses", async function () {
    const manager = getAuthManager();
    const originalIsLoggedIn = manager.isLoggedIn;
    const originalGetPerf = manager.getPerfMetricsSummary;
    let loggedIn = false;
    let calls = 0;

    manager.isLoggedIn = () => loggedIn;
    manager.getPerfMetricsSummary = async () => {
      calls += 1;
      return {
        success: true,
        data: {
          window_start: 1796810400,
          window_end: 1796895876,
          models: [
            {
              model_name: "gemini-4-hydrogen",
              success_rate: 100,
              avg_latency_ms: 5534,
              avg_tps: 423.3,
              recent_success_series: [{ ts: 1796810400, success_rate: 100 }],
            },
          ],
        },
      };
    };

    try {
      assert.isFalse(await fetchPaperchatModelHealth({ now: 1_000_000 }));
      assert.equal(calls, 0);

      loggedIn = true;
      assert.isTrue(await fetchPaperchatModelHealth({ now: 1_000_000 }));
      assert.equal(calls, 1);
      assert.equal(getModelHealth("gemini-4-hydrogen")?.status, "excellent");

      // Within 60s window without force -> cached, no HTTP request
      assert.isFalse(await fetchPaperchatModelHealth({ now: 1_030_000 }));
      assert.equal(calls, 1);

      // After 60s -> refreshes
      assert.isTrue(await fetchPaperchatModelHealth({ now: 1_061_000 }));
      assert.equal(calls, 2);

      // Generation invalidated while request is in flight -> discards response
      let resolvePending!: (value: any) => void;
      manager.getPerfMetricsSummary = () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        });
      const inflight = fetchPaperchatModelHealth({
        force: true,
        now: 1_062_000,
      });
      clearPaperchatModelCaches();
      resolvePending({
        success: true,
        data: {
          models: [{ model_name: "old-env-model", success_rate: 100 }],
        },
      });
      assert.isFalse(await inflight);
      assert.isUndefined(getModelHealth("old-env-model"));
    } finally {
      manager.isLoggedIn = originalIsLoggedIn;
      manager.getPerfMetricsSummary = originalGetPerf;
    }
  });

  it("renders a fixed-size placeholder when unrecorded and distinct four-tier dots with 24h tooltip details", function () {
    const doc = createFakeDocument();

    const dotControl = createModelHealthDot(doc, undefined, lightTheme);
    const dotEl = dotControl.element as unknown as FakeDomElement;
    assert.equal(dotEl.style.width, "8px");
    assert.equal(dotEl.style.height, "8px");
    assert.equal(dotEl.style.visibility, "hidden");
    assert.equal(dotEl.style.background, "transparent");
    assert.equal(dotEl.getAttribute("aria-hidden"), "true");

    const lightColors = (
      ["excellent", "good", "warning", "critical"] as const
    ).map((status) => getModelHealthIndicatorColor(status, false));
    assert.equal(new Set(lightColors).size, 4);

    const darkColors = (
      ["excellent", "good", "warning", "critical"] as const
    ).map((status) => getModelHealthIndicatorColor(status, true));
    assert.equal(new Set(darkColors).size, 4);

    const health = parsePerfMetricsSummary({
      window_start: 1796810400,
      window_end: 1796895876,
      models: [
        {
          model_name: "gpt-6.1-terra",
          success_rate: 84.94,
          avg_latency_ms: 12212,
          recent_success_series: [
            { ts: 1796810400, success_rate: 100 },
            { ts: 1796814000, success_rate: 92 },
            { ts: 1796817600, success_rate: 75 },
            { ts: 1796821200, success_rate: 40 },
          ],
        },
      ],
    })["gpt-6.1-terra"];

    dotControl.update(health);
    assert.equal(dotEl.style.visibility, "visible");
    assert.equal(
      dotEl.style.background,
      getModelHealthIndicatorColor("warning", false),
    );
    assert.equal(dotEl.getAttribute("data-health-status"), "warning");
    assert.isNull(dotEl.getAttribute("aria-hidden"));

    const badge = createModelGroupRatioBadge(doc, 1, darkTheme, undefined)!;
    assert.ok(badge);
    const fakeBadge = badge as unknown as FakeDomElement;
    assert.isNull(fakeBadge.querySelector(".chat-model-health-24h-strip"));

    badge.updateHealth?.(health);
    const tooltip = fakeBadge.querySelector('[role="tooltip"]');
    assert.ok(tooltip);
    assert.include(tooltip!.textContent, "84.94%");
    assert.include(tooltip!.textContent, "12.21s");

    const strip = fakeBadge.querySelector(".chat-model-health-24h-strip");
    assert.ok(strip);
    assert.equal(strip!.children.length, 24);
    assert.equal(
      strip!.children[0].getAttribute("data-health-status"),
      "excellent",
    );
    assert.equal(strip!.children[1].getAttribute("data-health-status"), "good");
    assert.equal(
      strip!.children[2].getAttribute("data-health-status"),
      "warning",
    );
    assert.equal(
      strip!.children[3].getAttribute("data-health-status"),
      "critical",
    );
    assert.equal(
      strip!.children[4].getAttribute("data-health-status"),
      "unknown",
    );
  });

  it("keeps the latest hour in mid-hour rolling windows and averages sub-hour points", function () {
    // Mid-hour window: window_end is 10:24, window_start is 10:24 yesterday (25 distinct hour buckets)
    const latestHour = 1796893200;
    const windowEnd = latestHour + 1476;
    const windowStart = windowEnd - 86400;
    const slots = buildHourlyHealthBarSlots({
      windowStart,
      windowEnd,
      hourlySeries: [
        // Two 5-min points in the latest hour: 100% and 60% -> avg 80% ("warning")
        { ts: latestHour + 300, successRate: 100 },
        { ts: latestHour + 600, successRate: 60 },
      ],
    });

    assert.equal(slots.length, 24);
    assert.equal(slots[23].ts, latestHour);
    assert.equal(slots[23].status, "warning");
    assert.equal(slots[23].successRate, 80);
  });

  it("repositions an already-visible '?' tooltip when health data arrives asynchronously", function () {
    const doc = createFakeDocument();
    const badge = createModelGroupRatioBadge(doc, 1, lightTheme, undefined)!;
    const fakeBadge = badge as unknown as FakeDomElement;
    const helpAnchor = fakeBadge.children[1];
    const tooltip = fakeBadge.querySelector('[role="tooltip"]')!;

    tooltip.offsetHeight = 40;
    helpAnchor.dispatch("mouseenter");
    assert.equal(tooltip.style.display, "block");
    assert.equal(tooltip.style.top, "252px"); // 300 - 40 - 8

    // Health section arrives while hovered, increasing tooltip height
    tooltip.offsetHeight = 96;
    const health = parsePerfMetricsSummary({
      window_start: 1796810400,
      window_end: 1796895876,
      models: [{ model_name: "deepseek-flash", success_rate: 100 }],
    })["deepseek-flash"];
    badge.updateHealth?.(health);

    assert.equal(tooltip.style.display, "block");
    assert.equal(tooltip.style.top, "196px"); // 300 - 96 - 8
  });
});
