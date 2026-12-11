import { assert } from "chai";
import { createChatContainer } from "../src/modules/ui/chat-panel/ChatPanelBuilder.ts";
import { lightTheme } from "../src/modules/ui/chat-panel/ChatPanelTheme.ts";
import {
  ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
  ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS,
  ANNOUNCEMENT_REFRESH_TTL_MS,
  extractAnnouncementSummary,
  getActiveBannerAnnouncement,
  getCachedPaperChatAnnouncements,
  getPersistedAnnouncementState,
  normalizeAnnouncementsPayload,
  refreshPaperChatAnnouncements,
  resetPaperChatAnnouncementsCache,
  setAnnouncementStateStorageForTests,
  setCachedPaperChatAnnouncementsForTests,
} from "../src/modules/providers/PaperChatAnnouncementsService.ts";
import { createChatAnnouncementsController } from "../src/modules/ui/chat-panel/ChatAnnouncementsController.ts";

class FakeElement {
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Set<(event: any) => void>>();
  parentElement: FakeElement | null = null;
  textContent = "";
  disabled = false;
  title = "";

  constructor(
    readonly ownerDocument: FakeDocument,
    readonly tagName: string,
  ) {}

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "disabled") this.disabled = true;
    if (name === "title") this.title = value;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: {
    type: string;
    target?: unknown;
    key?: string;
    stopPropagation?: () => void;
  }): void {
    const evt = {
      target: event.target ?? this,
      stopPropagation: () => undefined,
      ...event,
    };
    for (const listener of Array.from(this.listeners.get(event.type) || [])) {
      listener(evt);
    }
  }

  click(): void {
    this.dispatchEvent({ type: "click", target: this });
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  getBoundingClientRect(): DOMRect {
    return {
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const simpleSelectors = selector.split(",").map((part) => part.trim());
    const matches = (element: FakeElement): boolean =>
      simpleSelectors.some((part) => {
        if (part.startsWith("#") && !part.includes(" ")) {
          return element.getAttribute("id") === part.slice(1);
        }
        if (part.startsWith(".") && !part.includes(" ")) {
          return (element.getAttribute("class") || "")
            .split(/\s+/)
            .includes(part.slice(1));
        }
        return !part.includes(" ") && element.tagName === part.toLowerCase();
      });
    const result: FakeElement[] = [];
    const visit = (element: FakeElement): void => {
      for (const child of element.children) {
        if (matches(child)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
}

class FakeDocument {
  readonly documentElement: FakeElement;
  readonly listeners = new Map<string, Set<(event: any) => void>>();

  constructor() {
    this.documentElement = new FakeElement(this, "html");
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag.toLowerCase());
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(this, tag.toLowerCase());
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: {
    type: string;
    target?: unknown;
    key?: string;
    stopPropagation?: () => void;
  }): void {
    const evt = {
      stopPropagation: () => undefined,
      ...event,
    };
    for (const listener of Array.from(this.listeners.get(event.type) || [])) {
      listener(evt);
    }
  }
}

function createFakeClockAndTimers(startMs: number = 1_700_000_000_000) {
  let currentMs = startMs;
  let nextTimerId = 1;
  const timers = new Map<
    number,
    { id: number; runAt: number; fn: () => void }
  >();

  return {
    now: () => currentMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { id, runAt: currentMs + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    },
    advanceBy: (ms: number) => {
      currentMs += ms;
      while (true) {
        const due = Array.from(timers.values())
          .filter((timer) => timer.runAt <= currentMs)
          .sort((a, b) => a.runAt - b.runAt);
        if (due.length === 0) {
          break;
        }
        const next = due[0];
        timers.delete(next.id);
        next.fn();
      }
    },
    pendingCount: () => timers.size,
  };
}

function createMemoryStorage() {
  let raw = "";
  return {
    read: () => raw,
    write: (next: string) => {
      raw = next;
    },
  };
}

describe("PaperChat announcements service & chat panel UI", function () {
  let originalZotero: unknown;
  let originalAddon: unknown;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(function () {
    originalZotero = (globalThis as { Zotero?: unknown }).Zotero;
    originalAddon = (globalThis as { addon?: unknown }).addon;
    originalFetch = globalThis.fetch;
    resetPaperChatAnnouncementsCache();
    setAnnouncementStateStorageForTests(createMemoryStorage());

    const prefs = new Map<string, unknown>();
    (globalThis as { Zotero?: unknown }).Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
        clear: (key: string) => prefs.delete(key),
      },
      getMainWindow: () => null,
    };
    (globalThis as { addon?: unknown }).addon = {
      data: {
        locale: {
          current: {
            formatMessagesSync: (
              entries: Array<{ id: string; args?: Record<string, unknown> }>,
            ) =>
              entries.map(({ id, args }) => ({
                value: args ? `${id}:${JSON.stringify(args)}` : id,
                attributes: [],
              })),
          },
        },
      },
    };
  });

  afterEach(function () {
    resetPaperChatAnnouncementsCache();
    setAnnouncementStateStorageForTests(null);
    globalThis.fetch = originalFetch;
    if (originalZotero === undefined) {
      delete (globalThis as { Zotero?: unknown }).Zotero;
    } else {
      (globalThis as { Zotero?: unknown }).Zotero = originalZotero;
    }
    if (originalAddon === undefined) {
      delete (globalThis as { addon?: unknown }).addon;
    } else {
      (globalThis as { addon?: unknown }).addon = originalAddon;
    }
  });

  it("normalizes, filters, sorts announcements newest-first, and updates key when content changes", function () {
    const normalized = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 1,
            content: "Older notice",
            extra: "",
            publishDate: "2026-12-10T08:00:00.000Z",
            type: "default",
          },
          {
            id: 2,
            content: "   ",
            extra: "ignored empty content",
            publishDate: "2026-12-11T10:00:00.000Z",
            type: "warning",
          },
          {
            id: 3,
            content:
              "**Gemini 异常费用已返还** [查看详情](https://example.com)",
            extra: "2026-12-11 10:00-16:00 期间消费已自动退回。",
            publishDate: "2026-12-11T09:53:21.198Z",
            type: "SUCCESS",
          },
          {
            id: 4,
            content: "Unknown type falls back to default",
            publishDate: "2026-12-09T08:00:00.000Z",
            type: "custom_unknown",
          },
        ],
      },
    });

    assert.isTrue(normalized.enabled);
    assert.equal(normalized.items.length, 3);
    assert.deepEqual(
      normalized.items.map((item) => item.id),
      ["3", "1", "4"],
    );
    assert.equal(normalized.items[0].type, "success");
    assert.equal(normalized.items[2].type, "default");
    assert.equal(
      extractAnnouncementSummary(normalized.items[0]),
      "Gemini 异常费用已返还 查看详情",
    );

    const edited = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 3,
            content: "Updated refund details",
            extra: "",
            publishDate: "2026-12-11T09:53:21.198Z",
            type: "success",
          },
        ],
      },
    });
    assert.notEqual(normalized.items[0].key, edited.items[0].key);

    const disabled = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: false,
        announcements: [
          {
            id: 1,
            content: "Hidden when disabled",
            publishDate: "2026-12-11T09:53:21.198Z",
            type: "warning",
          },
        ],
      },
    });
    assert.isFalse(disabled.enabled);
    assert.deepEqual(disabled.items, []);
  });

  it("caches /api/status announcements within TTL and drops stale responses after cache reset", async function () {
    let fetchCount = 0;
    let resolveFirst: ((res: Response) => void) | null = null;

    globalThis.fetch = (async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return await new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            announcements_enabled: true,
            announcements: [
              {
                id: 9,
                content: "Fresh host announcement",
                publishDate: "2026-12-11T10:00:00.000Z",
                type: "warning",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const firstPromise = refreshPaperChatAnnouncements({ now: 1_000 });
    resetPaperChatAnnouncementsCache();
    const secondSnapshot = await refreshPaperChatAnnouncements({ now: 2_000 });
    resolveFirst?.(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            announcements_enabled: true,
            announcements: [
              {
                id: 1,
                content: "Stale host announcement",
                publishDate: "2026-12-11T09:00:00.000Z",
                type: "default",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await firstPromise;

    assert.equal(fetchCount, 2);
    assert.equal(secondSnapshot.items[0].id, "9");
    assert.equal(getCachedPaperChatAnnouncements().items[0].id, "9");

    // Within TTL: does not re-fetch
    await refreshPaperChatAnnouncements({ now: 2_000 + 60_000 });
    assert.equal(fetchCount, 2);

    // Past TTL: fetches again
    await refreshPaperChatAnnouncements({
      now: 2_000 + ANNOUNCEMENT_REFRESH_TTL_MS + 1,
    });
    assert.equal(fetchCount, 3);
  });

  it("shows header icon + unread dot for default notices without banner, and shows dismissible banner + popover for important notices", function () {
    const doc = new FakeDocument();
    const container = createChatContainer(
      doc as unknown as Document,
      lightTheme,
    ) as unknown as FakeElement;
    container.style.display = "block";

    let isPaperChat = true;
    const clock = createFakeClockAndTimers();
    const controller = createChatAnnouncementsController(
      container as unknown as HTMLElement,
      {
        isPaperChatActive: () => isPaperChat,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        renderRichContent: (el, content) => {
          el.textContent = content;
        },
      },
    );
    controller.bind();

    const btn = container.querySelector("#chat-announcement-btn")!;
    const dot = container.querySelector("#chat-announcement-unread-dot")!;
    const banner = container.querySelector("#chat-announcement-banner")!;
    const popover = container.querySelector("#chat-announcements-popover")!;

    // 1. Default announcement -> bell + unread dot visible, banner hidden
    const defaultPayload = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 1,
            content: "Routine update",
            publishDate: "2026-12-11T08:00:00.000Z",
            type: "default",
          },
        ],
      },
    });
    setCachedPaperChatAnnouncementsForTests({
      ...defaultPayload,
      fetchedAt: clock.now(),
    });
    controller.sync();

    assert.equal(btn.style.display, "inline-flex");
    assert.equal(dot.style.display, "block");
    assert.equal(banner.style.display, "none");

    // 2. Important announcement arrives -> banner appears
    const importantPayload = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 2,
            content: "Gemini 异常期间费用已全额返还",
            extra: "请在账户明细中查看返还记录。",
            publishDate: "2026-12-11T10:00:00.000Z",
            type: "success",
          },
          {
            id: 1,
            content: "Routine update",
            publishDate: "2026-12-11T08:00:00.000Z",
            type: "default",
          },
        ],
      },
    });
    setCachedPaperChatAnnouncementsForTests({
      ...importantPayload,
      fetchedAt: clock.now(),
    });
    controller.sync();

    assert.equal(banner.style.display, "flex");
    assert.equal(banner.getAttribute("data-announcement-type"), "success");
    assert.include(
      container.querySelector("#chat-announcement-banner-text")!.textContent,
      "Gemini 异常期间费用已全额返还",
    );

    // 3. Switching away from PaperChat hides everything cleanly
    isPaperChat = false;
    controller.sync();
    assert.equal(btn.style.display, "none");
    assert.equal(banner.style.display, "none");
    assert.equal(popover.style.display, "none");

    // Switching back restores icon & banner
    isPaperChat = true;
    controller.sync();
    assert.equal(btn.style.display, "inline-flex");
    assert.equal(banner.style.display, "flex");

    // 4. Clicking Details opens popover, marks all read, hides dot & banner, shows New pills
    container.querySelector("#chat-announcement-banner-details")!.click();
    assert.equal(popover.style.display, "flex");
    assert.equal(banner.style.display, "none");
    assert.equal(dot.style.display, "none");
    assert.equal(popover.querySelectorAll(".chat-announcement-item").length, 2);
    assert.equal(
      popover.querySelectorAll(".chat-announcement-new-pill").length,
      2,
    );

    // 5. Escape closes popover
    doc.dispatchEvent({ type: "keydown", key: "Escape" });
    assert.equal(popover.style.display, "none");

    controller.dispose();
  });

  it("auto-dismisses the important banner after 3 impressions across panel opens without double-counting re-syncs", function () {
    const doc = new FakeDocument();
    const container = createChatContainer(
      doc as unknown as Document,
      lightTheme,
    ) as unknown as FakeElement;
    container.style.display = "block";

    const clock = createFakeClockAndTimers();
    const payload = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 10,
            content: "Gemini 费用返还说明",
            publishDate: "2026-12-11T10:00:00.000Z",
            type: "warning",
          },
        ],
      },
    });
    setCachedPaperChatAnnouncementsForTests({
      ...payload,
      fetchedAt: clock.now(),
    });

    const controller = createChatAnnouncementsController(
      container as unknown as HTMLElement,
      {
        isPaperChatActive: () => true,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        renderRichContent: (el, content) => {
          el.textContent = content;
        },
      },
    );
    controller.bind();

    const banner = container.querySelector("#chat-announcement-banner")!;
    const key = payload.items[0].key;

    // Impressions 1, 2, 3: shown on each open; multiple sync() calls within one open count once.
    for (let open = 1; open <= ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS; open += 1) {
      container.style.display = "block";
      controller.sync();
      assert.equal(
        banner.style.display,
        "flex",
        `banner should be visible on open #${open}`,
      );

      // Redundant syncs during the same open session must keep banner visible & not inflate impressions
      controller.sync();
      controller.sync();
      assert.equal(banner.style.display, "flex");
      assert.equal(
        getPersistedAnnouncementState().bannerExposure[key]?.impressions,
        open,
      );

      // Hide panel after 10 seconds
      clock.advanceBy(10_000);
      controller.pauseBannerExposure();
      container.style.display = "none";
      assert.equal(banner.style.display, "none");
      assert.equal(clock.pendingCount(), 0);
    }

    // Open #4: already shown 3 times -> auto-dismissed!
    container.style.display = "block";
    controller.sync();
    assert.equal(banner.style.display, "none");
    assert.isNull(
      getActiveBannerAnnouncement(
        payload.items,
        getPersistedAnnouncementState(),
      ),
    );
    // Announcement still remains accessible from header bell icon
    assert.equal(
      container.querySelector("#chat-announcement-btn")!.style.display,
      "inline-flex",
    );

    controller.dispose();
  });

  it("auto-dismisses the important banner once cumulative visible time exceeds 5 minutes", function () {
    const doc = new FakeDocument();
    const container = createChatContainer(
      doc as unknown as Document,
      lightTheme,
    ) as unknown as FakeElement;
    container.style.display = "block";

    const clock = createFakeClockAndTimers();
    const payload = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 11,
            content: "Gemini 故障恢复与补偿",
            publishDate: "2026-12-11T10:30:00.000Z",
            type: "error",
          },
        ],
      },
    });
    setCachedPaperChatAnnouncementsForTests({
      ...payload,
      fetchedAt: clock.now(),
    });

    const controller = createChatAnnouncementsController(
      container as unknown as HTMLElement,
      {
        isPaperChatActive: () => true,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        renderRichContent: (el, content) => {
          el.textContent = content;
        },
      },
    );
    controller.bind();

    const banner = container.querySelector("#chat-announcement-banner")!;
    const key = payload.items[0].key;

    // Open #1: visible for 2 minutes, then panel hides -> pauses clock
    controller.sync();
    assert.equal(banner.style.display, "flex");
    clock.advanceBy(2 * 60 * 1000);
    assert.equal(banner.style.display, "flex");
    controller.pauseBannerExposure();
    container.style.display = "none";

    assert.equal(
      getPersistedAnnouncementState().bannerExposure[key]?.visibleDurationMs,
      2 * 60 * 1000,
    );

    // Wait 10 minutes while hidden -> hidden time MUST NOT count toward visible duration
    clock.advanceBy(10 * 60 * 1000);

    // Open #2: still has 3 minutes remaining
    container.style.display = "block";
    controller.sync();
    assert.equal(banner.style.display, "flex");

    // Advance 2m59s -> still visible
    clock.advanceBy(3 * 60 * 1000 - 1_000);
    assert.equal(banner.style.display, "flex");

    // Advance final 1s -> hits 5 minutes cumulative visible duration -> auto-dismisses immediately!
    clock.advanceBy(1_000);
    assert.equal(banner.style.display, "none");
    assert.equal(
      getPersistedAnnouncementState().bannerExposure[key]?.visibleDurationMs,
      ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
    );

    // Open #3 -> stays permanently hidden
    controller.pauseBannerExposure();
    controller.sync();
    assert.equal(banner.style.display, "none");

    controller.dispose();
  });

  it("dismisses banner permanently when clicking close while keeping announcement accessible in popover", function () {
    const doc = new FakeDocument();
    const container = createChatContainer(
      doc as unknown as Document,
      lightTheme,
    ) as unknown as FakeElement;
    container.style.display = "block";

    const clock = createFakeClockAndTimers();
    const payload = normalizeAnnouncementsPayload({
      success: true,
      data: {
        announcements_enabled: true,
        announcements: [
          {
            id: 12,
            content: "维护通知",
            publishDate: "2026-12-11T11:00:00.000Z",
            type: "ongoing",
          },
        ],
      },
    });
    setCachedPaperChatAnnouncementsForTests({
      ...payload,
      fetchedAt: clock.now(),
    });

    const controller = createChatAnnouncementsController(
      container as unknown as HTMLElement,
      {
        isPaperChatActive: () => true,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        renderRichContent: (el, content) => {
          el.textContent = content;
        },
      },
    );
    controller.bind();
    controller.sync();

    const banner = container.querySelector("#chat-announcement-banner")!;
    const dot = container.querySelector("#chat-announcement-unread-dot")!;
    assert.equal(banner.style.display, "flex");

    container.querySelector("#chat-announcement-banner-close")!.click();
    assert.equal(banner.style.display, "none");
    assert.equal(clock.pendingCount(), 0);
    // Still unread in header bell until opened
    assert.equal(dot.style.display, "block");

    // Re-syncing does not bring the dismissed banner back
    controller.sync();
    assert.equal(banner.style.display, "none");

    // Clicking bell icon shows the announcement in the popover and clears unread dot
    container.querySelector("#chat-announcement-btn")!.click();
    assert.equal(
      container.querySelector("#chat-announcements-popover")!.style.display,
      "flex",
    );
    assert.equal(dot.style.display, "none");

    controller.dispose();
  });
});
