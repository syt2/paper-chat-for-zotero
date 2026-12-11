import { getString } from "../../../utils/locale";
import { getProviderManager } from "../../providers/ProviderManager";
import {
  ANNOUNCEMENT_BANNER_MAX_DURATION_MS,
  ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS,
  addAnnouncementBannerVisibleDuration,
  dismissAnnouncementBanner,
  extractAnnouncementSummary,
  getActiveBannerAnnouncement,
  getCachedPaperChatAnnouncements,
  getPersistedAnnouncementState,
  getRemainingBannerDurationMs,
  getUnreadAnnouncements,
  isImportantAnnouncement,
  markAnnouncementsRead,
  recordAnnouncementBannerImpression,
  refreshPaperChatAnnouncements,
  type PaperChatAnnouncement,
  type PaperChatAnnouncementType,
} from "../../providers/PaperChatAnnouncementsService";
import { renderSanitizedHtmlToElement } from "../../preferences/PaperChatNoticeRenderer";
import { renderMarkdownToElement } from "./MarkdownRenderer";

const HTML_NS = "http://www.w3.org/1999/xhtml";

export interface ChatAnnouncementsController {
  bind(): void;
  sync(): void;
  refresh(force?: boolean): Promise<void>;
  pauseBannerExposure(): void;
  closePopover(): void;
  dispose(): void;
}

export interface ChatAnnouncementsControllerOptions {
  isPaperChatActive?: () => boolean;
  isPanelVisible?: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  maxImpressions?: number;
  maxDurationMs?: number;
  renderRichContent?: (element: HTMLElement, content: string) => void;
}

const controllersByContainer = new WeakMap<
  HTMLElement,
  ChatAnnouncementsController
>();

export function getChatAnnouncementsController(
  container: HTMLElement | null | undefined,
): ChatAnnouncementsController | undefined {
  return container ? controllersByContainer.get(container) : undefined;
}

function createHtmlElement(
  doc: Document,
  tag: string,
  attrs: Record<string, string> = {},
): HTMLElement {
  const el =
    typeof doc.createElementNS === "function"
      ? (doc.createElementNS(HTML_NS, tag) as HTMLElement)
      : doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

function clearElement(element: HTMLElement): void {
  while (element.firstChild) {
    element.removeChild(element.firstChild);
  }
}

function looksLikeHtml(content: string): boolean {
  return /<\s*(?:a|div|p|span|strong|em|b|i|br|ul|ol|li|h[1-6]|meta)\b/i.test(
    content,
  );
}

function defaultRenderRichContent(element: HTMLElement, content: string): void {
  try {
    if (looksLikeHtml(content) && typeof DOMParser !== "undefined") {
      renderSanitizedHtmlToElement(element, content);
      return;
    }
    renderMarkdownToElement(element, content);
  } catch {
    clearElement(element);
    element.textContent = content;
  }
}

function getAnnouncementTypeLabel(type: PaperChatAnnouncementType): string {
  switch (type) {
    case "ongoing":
      return getString("chat-announcements-type-ongoing");
    case "success":
      return getString("chat-announcements-type-success");
    case "warning":
      return getString("chat-announcements-type-warning");
    case "error":
      return getString("chat-announcements-type-error");
    default:
      return getString("chat-announcements-type-default");
  }
}

function formatAnnouncementDate(item: PaperChatAnnouncement): string {
  if (item.publishedAtMs === null) {
    return item.publishDate;
  }
  const date = new Date(item.publishedAtMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function createChatAnnouncementsController(
  container: HTMLElement,
  options: ChatAnnouncementsControllerOptions = {},
): ChatAnnouncementsController {
  const existing = controllersByContainer.get(container);
  if (existing) {
    return existing;
  }

  const isPaperChatActive =
    options.isPaperChatActive ??
    (() => getProviderManager().getActiveProviderId() === "paperchat");
  const isPanelVisible =
    options.isPanelVisible ?? (() => container.style.display !== "none");
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
  const maxImpressions =
    options.maxImpressions ?? ANNOUNCEMENT_BANNER_MAX_IMPRESSIONS;
  const maxDurationMs =
    options.maxDurationMs ?? ANNOUNCEMENT_BANNER_MAX_DURATION_MS;
  const renderRichContent =
    options.renderRichContent ?? defaultRenderRichContent;

  let bound = false;
  let disposed = false;
  let popoverOpen = false;
  let highlightedNewKeys = new Set<string>();
  let activeVisibleBannerKey: string | null = null;
  let bannerVisibleSince: number | null = null;
  let autoDismissTimer: ReturnType<typeof setTimeout> | null = null;
  const disposers: Array<() => void> = [];

  const getHeaderBtn = () =>
    container.querySelector(
      "#chat-announcement-btn",
    ) as HTMLButtonElement | null;
  const getUnreadDot = () =>
    container.querySelector(
      "#chat-announcement-unread-dot",
    ) as HTMLElement | null;
  const getBanner = () =>
    container.querySelector("#chat-announcement-banner") as HTMLElement | null;
  const getBannerBadge = () =>
    container.querySelector(
      "#chat-announcement-banner-badge",
    ) as HTMLElement | null;
  const getBannerTextBtn = () =>
    container.querySelector(
      "#chat-announcement-banner-text",
    ) as HTMLButtonElement | null;
  const getBannerDetailsBtn = () =>
    container.querySelector(
      "#chat-announcement-banner-details",
    ) as HTMLButtonElement | null;
  const getBannerCloseBtn = () =>
    container.querySelector(
      "#chat-announcement-banner-close",
    ) as HTMLButtonElement | null;
  const getPopover = () =>
    container.querySelector(
      "#chat-announcements-popover",
    ) as HTMLElement | null;
  const getPopoverBody = () =>
    container.querySelector(
      "#chat-announcements-popover-body",
    ) as HTMLElement | null;
  const getPopoverCloseBtn = () =>
    container.querySelector(
      "#chat-announcements-close",
    ) as HTMLButtonElement | null;

  const clearAutoDismissTimer = (): void => {
    if (autoDismissTimer !== null) {
      clearTimer(autoDismissTimer);
      autoDismissTimer = null;
    }
  };

  const flushActiveBannerDuration = (): void => {
    clearAutoDismissTimer();
    if (activeVisibleBannerKey && bannerVisibleSince !== null) {
      const elapsed = Math.max(0, now() - bannerVisibleSince);
      if (elapsed > 0) {
        addAnnouncementBannerVisibleDuration(
          activeVisibleBannerKey,
          elapsed,
          maxDurationMs,
        );
      }
    }
    bannerVisibleSince = null;
    activeVisibleBannerKey = null;
  };

  const hideBannerDom = (): void => {
    const banner = getBanner();
    if (!banner) return;
    banner.style.display = "none";
    banner.removeAttribute("data-announcement-type");
    banner.removeAttribute("data-announcement-key");
  };

  const closePopover = (): void => {
    if (!popoverOpen) return;
    popoverOpen = false;
    highlightedNewKeys = new Set();
    const popover = getPopover();
    if (popover) {
      popover.style.display = "none";
    }
    getHeaderBtn()?.setAttribute("aria-expanded", "false");
  };

  const renderPopoverList = (items: PaperChatAnnouncement[]): void => {
    const body = getPopoverBody();
    if (!body) return;
    const doc = container.ownerDocument;
    clearElement(body);

    if (items.length === 0) {
      const empty = createHtmlElement(doc, "div", {
        class: "chat-announcements-empty",
      });
      empty.textContent = getString("chat-announcements-empty");
      body.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = createHtmlElement(doc, "article", {
        class: "chat-announcement-item",
        "data-announcement-type": item.type,
        "data-announcement-key": item.key,
      });

      const meta = createHtmlElement(doc, "div", {
        class: "chat-announcement-item-meta",
      });

      const badge = createHtmlElement(doc, "span", {
        class: "chat-announcement-type-badge",
        "data-announcement-type": item.type,
      });
      badge.textContent = getAnnouncementTypeLabel(item.type);
      meta.appendChild(badge);

      const dateText = formatAnnouncementDate(item);
      if (dateText) {
        const dateEl = createHtmlElement(doc, "span", {
          class: "chat-announcement-item-date",
        });
        dateEl.textContent = dateText;
        meta.appendChild(dateEl);
      }

      if (highlightedNewKeys.has(item.key)) {
        const newPill = createHtmlElement(doc, "span", {
          class: "chat-announcement-new-pill",
        });
        newPill.textContent = getString("chat-announcements-new");
        meta.appendChild(newPill);
      }

      card.appendChild(meta);

      const contentEl = createHtmlElement(doc, "div", {
        class: "chat-announcement-item-content",
      });
      renderRichContent(contentEl, item.content);
      card.appendChild(contentEl);

      if (item.extra) {
        const extraEl = createHtmlElement(doc, "div", {
          class: "chat-announcement-item-extra",
        });
        renderRichContent(extraEl, item.extra);
        card.appendChild(extraEl);
      }

      body.appendChild(card);
    }
  };

  const openPopover = (): void => {
    const snapshot = getCachedPaperChatAnnouncements();
    if (
      !isPaperChatActive() ||
      !snapshot.enabled ||
      snapshot.items.length === 0
    ) {
      closePopover();
      return;
    }
    const state = getPersistedAnnouncementState();
    const unread = getUnreadAnnouncements(snapshot.items, state);
    highlightedNewKeys = new Set(unread.map((item) => item.key));

    // Opening the announcement center marks all visible announcements read
    // and dismisses any active banner.
    flushActiveBannerDuration();
    hideBannerDom();
    if (snapshot.items.length > 0) {
      markAnnouncementsRead(snapshot.items.map((item) => item.key));
    }

    popoverOpen = true;
    renderPopoverList(snapshot.items);

    const popover = getPopover();
    if (popover) {
      popover.style.display = "flex";
    }
    getHeaderBtn()?.setAttribute("aria-expanded", "true");
    syncHeaderIndicator(snapshot.items);
  };

  const syncHeaderIndicator = (items: PaperChatAnnouncement[]): void => {
    const btn = getHeaderBtn();
    const dot = getUnreadDot();
    if (!btn) return;

    const show = isPaperChatActive() && items.length > 0;
    btn.style.display = show ? "inline-flex" : "none";
    btn.disabled = !show;
    if (!show) {
      if (dot) {
        dot.style.display = "none";
        dot.setAttribute("hidden", "true");
      }
      return;
    }

    const unreadCount = getUnreadAnnouncements(
      items,
      getPersistedAnnouncementState(),
    ).length;
    const tooltip =
      unreadCount > 0
        ? getString("chat-announcements-unread-tooltip", {
            args: { count: unreadCount },
          })
        : getString("chat-announcements-title");
    btn.title = tooltip;
    btn.setAttribute("aria-label", tooltip);

    if (dot) {
      if (unreadCount > 0) {
        dot.style.display = "block";
        dot.removeAttribute("hidden");
      } else {
        dot.style.display = "none";
        dot.setAttribute("hidden", "true");
      }
    }
  };

  const resolveActiveBannerCandidate = (
    items: PaperChatAnnouncement[],
  ): PaperChatAnnouncement | null => {
    const state = getPersistedAnnouncementState();
    const newestEligible = getActiveBannerAnnouncement(
      items,
      state,
      maxImpressions,
      maxDurationMs,
    );

    if (activeVisibleBannerKey) {
      // If a newer eligible announcement appeared, let it take precedence.
      if (newestEligible && newestEligible.key !== activeVisibleBannerKey) {
        return newestEligible;
      }
      // Otherwise keep the currently visible banner alive for the rest of this
      // open session (even if this is its 3rd impression) until read/dismissed
      // or the 5-minute cumulative timer expires.
      const currentItem = items.find(
        (item) => item.key === activeVisibleBannerKey,
      );
      if (
        currentItem &&
        isImportantAnnouncement(currentItem) &&
        !state.readKeys.includes(currentItem.key) &&
        !state.dismissedBannerKeys.includes(currentItem.key) &&
        getRemainingBannerDurationMs(currentItem.key, state, maxDurationMs) > 0
      ) {
        return currentItem;
      }
    }

    return newestEligible;
  };

  const scheduleBannerAutoDismiss = (key: string): void => {
    clearAutoDismissTimer();
    const remainingMs = getRemainingBannerDurationMs(
      key,
      getPersistedAnnouncementState(),
      maxDurationMs,
    );
    if (remainingMs <= 0) {
      flushActiveBannerDuration();
      hideBannerDom();
      return;
    }
    autoDismissTimer = setTimer(() => {
      autoDismissTimer = null;
      if (disposed || activeVisibleBannerKey !== key) {
        return;
      }
      flushActiveBannerDuration();
      hideBannerDom();
    }, remainingMs);
  };

  const sync = (): void => {
    if (disposed) return;
    const snapshot = getCachedPaperChatAnnouncements();
    const active = isPaperChatActive() && snapshot.enabled;
    const items = active ? snapshot.items : [];

    syncHeaderIndicator(items);

    if (!active || items.length === 0) {
      closePopover();
      flushActiveBannerDuration();
      hideBannerDom();
      return;
    }

    if (popoverOpen) {
      renderPopoverList(items);
    }

    if (!isPanelVisible() || popoverOpen) {
      flushActiveBannerDuration();
      hideBannerDom();
      return;
    }

    const bannerCandidate = resolveActiveBannerCandidate(items);
    if (!bannerCandidate) {
      flushActiveBannerDuration();
      hideBannerDom();
      return;
    }

    const banner = getBanner();
    if (!banner) return;

    const badge = getBannerBadge();
    const textBtn = getBannerTextBtn();
    const detailsBtn = getBannerDetailsBtn();

    if (badge) {
      badge.textContent = getAnnouncementTypeLabel(bannerCandidate.type);
    }
    if (textBtn) {
      const summary = extractAnnouncementSummary(bannerCandidate);
      textBtn.textContent = summary;
      textBtn.title = summary;
    }
    if (detailsBtn) {
      detailsBtn.textContent = getString("chat-announcements-view-details");
    }
    banner.setAttribute("data-announcement-type", bannerCandidate.type);
    banner.setAttribute("data-announcement-key", bannerCandidate.key);
    banner.style.display = "flex";

    // Record impression and start the visibility timer only when transitioning
    // into a visible state for this announcement key (not on redundant re-syncs).
    if (activeVisibleBannerKey !== bannerCandidate.key) {
      flushActiveBannerDuration();
      recordAnnouncementBannerImpression(bannerCandidate.key);
      activeVisibleBannerKey = bannerCandidate.key;
      bannerVisibleSince = now();
      scheduleBannerAutoDismiss(bannerCandidate.key);
    }
  };

  const pauseBannerExposure = (): void => {
    closePopover();
    flushActiveBannerDuration();
    hideBannerDom();
  };

  const refresh = async (force: boolean = false): Promise<void> => {
    if (disposed || !isPaperChatActive()) {
      sync();
      return;
    }
    await refreshPaperChatAnnouncements({ force, now: now() });
    if (!disposed) {
      sync();
    }
  };

  const bind = (): void => {
    if (bound || disposed) return;
    bound = true;

    const headerBtn = getHeaderBtn();
    const onHeaderClick = (event: Event) => {
      event.stopPropagation();
      if (popoverOpen) {
        closePopover();
      } else {
        openPopover();
      }
    };
    if (headerBtn) {
      headerBtn.addEventListener("click", onHeaderClick);
      disposers.push(() =>
        headerBtn.removeEventListener("click", onHeaderClick),
      );
    }

    const openDetailsHandler = (event: Event) => {
      event.stopPropagation();
      openPopover();
    };
    const bannerTextBtn = getBannerTextBtn();
    if (bannerTextBtn) {
      bannerTextBtn.addEventListener("click", openDetailsHandler);
      disposers.push(() =>
        bannerTextBtn.removeEventListener("click", openDetailsHandler),
      );
    }
    const bannerDetailsBtn = getBannerDetailsBtn();
    if (bannerDetailsBtn) {
      bannerDetailsBtn.addEventListener("click", openDetailsHandler);
      disposers.push(() =>
        bannerDetailsBtn.removeEventListener("click", openDetailsHandler),
      );
    }

    const bannerCloseBtn = getBannerCloseBtn();
    const onBannerClose = (event: Event) => {
      event.stopPropagation();
      const key =
        activeVisibleBannerKey ||
        getBanner()?.getAttribute("data-announcement-key") ||
        "";
      flushActiveBannerDuration();
      if (key) {
        dismissAnnouncementBanner(key);
      }
      hideBannerDom();
    };
    if (bannerCloseBtn) {
      bannerCloseBtn.addEventListener("click", onBannerClose);
      disposers.push(() =>
        bannerCloseBtn.removeEventListener("click", onBannerClose),
      );
    }

    const popoverCloseBtn = getPopoverCloseBtn();
    const onPopoverClose = (event: Event) => {
      event.stopPropagation();
      closePopover();
    };
    if (popoverCloseBtn) {
      popoverCloseBtn.addEventListener("click", onPopoverClose);
      disposers.push(() =>
        popoverCloseBtn.removeEventListener("click", onPopoverClose),
      );
    }

    const doc = container.ownerDocument;
    const onDocumentClick = (event: Event) => {
      if (!popoverOpen) return;
      const target = event.target as Node | null;
      const popover = getPopover();
      const btn = getHeaderBtn();
      const banner = getBanner();
      if (
        (popover && target && popover.contains?.(target)) ||
        (btn && target && btn.contains?.(target)) ||
        (banner && target && banner.contains?.(target))
      ) {
        return;
      }
      closePopover();
    };
    const onDocumentKeyDown = (event: Event) => {
      if (!popoverOpen) return;
      const key = (event as KeyboardEvent).key;
      if (key === "Escape") {
        closePopover();
        event.stopPropagation?.();
      }
    };
    if (doc && typeof doc.addEventListener === "function") {
      doc.addEventListener("click", onDocumentClick);
      doc.addEventListener("keydown", onDocumentKeyDown);
      disposers.push(() => {
        doc.removeEventListener?.("click", onDocumentClick);
        doc.removeEventListener?.("keydown", onDocumentKeyDown);
      });
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pauseBannerExposure();
    while (disposers.length > 0) {
      const disposeFn = disposers.pop();
      try {
        disposeFn?.();
      } catch {
        // Ignore teardown errors on closed windows
      }
    }
    controllersByContainer.delete(container);
  };

  const controller: ChatAnnouncementsController = {
    bind,
    sync,
    refresh,
    pauseBannerExposure,
    closePopover,
    dispose,
  };
  controllersByContainer.set(container, controller);
  return controller;
}
