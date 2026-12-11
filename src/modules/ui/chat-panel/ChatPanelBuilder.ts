/**
 * ChatPanelBuilder - Build all DOM elements for the chat panel
 */

import { config } from "../../../../package.json";
import { getString } from "../../../utils/locale";
import { getPref } from "../../../utils/prefs";
import { MAX_SEARCH_QUERY_RAW_UTF16_LENGTH } from "../../chat/search/SearchQuery";
import {
  buildHourlyHealthBarSlots,
  formatAvailabilityRate,
  formatHealthLatency,
  type ModelAvailabilityLevel,
  type PaperChatModelHealth,
} from "../../preferences/paperchat-model-health";
import { darkTheme } from "./ChatPanelTheme";
import type { ThemeColors } from "./types";
import { HTML_NS } from "./types";
import { bindChatDisclosure, getChatChromeStyles } from "./ChatPanelChrome";
import {
  chatFontSize,
  registerChatTypographyRoot,
} from "./ChatPanelTypography";

/**
 * Helper to create an element with styles (using proper HTML namespace for XHTML)
 */
export function createElement(
  doc: Document,
  tag: string,
  styles: Partial<CSSStyleDeclaration> = {},
  attrs: Record<string, string> = {},
): HTMLElement {
  const el = doc.createElementNS(HTML_NS, tag) as HTMLElement;
  Object.assign(el.style, styles);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

/**
 * Create the chat container element using DOM API
 */
/**
 * Small circular "?" that reveals `text` on hover or focus, styled exactly
 * like the model selector's help marker. Shared so every help marker in the
 * panel reads the same.
 */
interface FloatingTooltipHandle {
  tooltip: HTMLElement;
  reposition: () => void;
  hide: () => void;
}

function attachFloatingTooltip(
  doc: Document,
  anchor: HTMLElement,
  theme: ThemeColors,
  options: {
    tooltipId?: string;
    focusable?: boolean;
  } = {},
): FloatingTooltipHandle {
  const tooltip = createElement(
    doc,
    "div",
    {
      display: "none",
      position: "fixed",
      left: "0",
      top: "0",
      width: "236px",
      padding: "8px 10px",
      border: `1px solid ${theme.borderColor}`,
      borderRadius: "8px",
      background: theme.dropdownBg,
      color: theme.textPrimary,
      boxShadow: "0 6px 18px rgba(0,0,0,0.22)",
      fontSize: chatFontSize(12),
      lineHeight: "1.4",
      whiteSpace: "normal",
      textAlign: "left",
      zIndex: "10003",
      pointerEvents: "none",
    },
    {
      role: "tooltip",
      ...(options.tooltipId ? { id: options.tooltipId } : {}),
    },
  );
  anchor.appendChild(tooltip);

  const reposition = () => {
    if (!tooltip.childNodes.length) {
      tooltip.style.display = "none";
      return;
    }
    tooltip.style.display = "block";
    tooltip.style.visibility = "hidden";
    const rect = anchor.getBoundingClientRect();
    const win = doc.defaultView;
    const viewportWidth = win?.innerWidth ?? 320;
    const viewportHeight = win?.innerHeight ?? 600;
    const tooltipWidth = tooltip.offsetWidth || 236;
    const tooltipHeight = tooltip.offsetHeight || 64;
    const left = Math.max(
      8,
      Math.min(rect.left, viewportWidth - tooltipWidth - 8),
    );
    const aboveTop = rect.top - tooltipHeight - 8;
    const belowTop = rect.bottom + 8;
    const top =
      aboveTop >= 8
        ? aboveTop
        : Math.min(belowTop, Math.max(8, viewportHeight - tooltipHeight - 8));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
    tooltip.style.visibility = "visible";
  };
  const hide = () => {
    tooltip.style.display = "none";
  };

  anchor.addEventListener("mouseenter", reposition);
  anchor.addEventListener("mouseleave", hide);
  if (options.focusable !== false) {
    anchor.addEventListener("focus", reposition);
    anchor.addEventListener("blur", hide);
  }
  return { tooltip, reposition, hide };
}

export function getModelHealthIndicatorColor(
  status: ModelAvailabilityLevel,
  isDark: boolean,
): string | null {
  switch (status) {
    case "excellent":
      return isDark ? "#16a34a" : "#15803d";
    case "good":
      return isDark ? "#86efac" : "#4ade80";
    case "warning":
      return isDark ? "#fbbf24" : "#f59e0b";
    case "critical":
      return isDark ? "#f87171" : "#ef4444";
    default:
      return null;
  }
}

function formatModelHealthSummaryText(health: PaperChatModelHealth): string {
  const rate = formatAvailabilityRate(health.successRate);
  const latency = formatHealthLatency(health.avgLatencyMs);
  if (latency) {
    return getString("chat-model-health-summary", {
      args: { rate, latency },
    });
  }
  return getString("chat-model-health-summary-no-latency", {
    args: { rate },
  });
}

function renderModelHealthTooltipSection(
  doc: Document,
  tooltip: HTMLElement,
  health: PaperChatModelHealth,
  theme: ThemeColors,
  hasHeaderAbove: boolean,
): void {
  const isDark = theme === darkTheme;
  const wrapper = createElement(doc, "div", {
    ...(hasHeaderAbove
      ? {
          marginTop: "6px",
          paddingTop: "6px",
          borderTop: `1px solid ${theme.borderColor}`,
        }
      : {}),
  });

  const summary = createElement(doc, "div", {
    fontSize: chatFontSize(11),
    color: theme.textPrimary,
    fontWeight: "500",
  });
  summary.textContent = formatModelHealthSummaryText(health);
  wrapper.appendChild(summary);

  const label = createElement(doc, "div", {
    marginTop: "4px",
    fontSize: chatFontSize(10),
    color: theme.textMuted,
  });
  label.textContent = getString("chat-model-health-24h-label");
  wrapper.appendChild(label);

  const strip = createElement(
    doc,
    "div",
    {
      display: "flex",
      alignItems: "center",
      gap: "2px",
      marginTop: "4px",
      height: "6px",
    },
    { class: "chat-model-health-24h-strip" },
  );
  const idleTrackColor = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)";
  for (const slot of buildHourlyHealthBarSlots(health)) {
    const slotColor =
      getModelHealthIndicatorColor(slot.status, isDark) ?? idleTrackColor;
    const bar = createElement(
      doc,
      "span",
      {
        flex: "1",
        height: "6px",
        borderRadius: "2px",
        background: slotColor,
      },
      { "data-health-status": slot.status },
    );
    strip.appendChild(bar);
  }
  wrapper.appendChild(strip);
  tooltip.appendChild(wrapper);
}

/**
 * Fixed-size 8px color status dot (or invisible spacer when no record exists)
 * so model names stay aligned vertically across all rows.
 */
export function createModelHealthDot(
  doc: Document,
  health: PaperChatModelHealth | undefined,
  theme: ThemeColors,
): {
  element: HTMLElement;
  update: (nextHealth: PaperChatModelHealth | undefined) => void;
} {
  const dot = createElement(
    doc,
    "span",
    {
      position: "relative",
      display: "inline-block",
      width: "8px",
      height: "8px",
      borderRadius: "50%",
      flexShrink: "0",
      background: "transparent",
      visibility: "hidden",
    },
    { class: "chat-model-health-dot", "aria-hidden": "true" },
  );
  const { tooltip, reposition, hide } = attachFloatingTooltip(doc, dot, theme, {
    focusable: false,
  });

  const update = (nextHealth: PaperChatModelHealth | undefined) => {
    const wasVisible = tooltip.style.display === "block";
    tooltip.textContent = "";
    const isDark = theme === darkTheme;
    const color = nextHealth
      ? getModelHealthIndicatorColor(nextHealth.status, isDark)
      : null;
    if (!nextHealth || !color) {
      dot.style.background = "transparent";
      dot.style.visibility = "hidden";
      dot.removeAttribute("data-health-status");
      dot.setAttribute("aria-hidden", "true");
      dot.removeAttribute("aria-label");
      hide();
      return;
    }

    dot.style.background = color;
    dot.style.visibility = "visible";
    dot.setAttribute("data-health-status", nextHealth.status);
    dot.removeAttribute("aria-hidden");
    dot.setAttribute("aria-label", formatModelHealthSummaryText(nextHealth));
    renderModelHealthTooltipSection(doc, tooltip, nextHealth, theme, false);
    if (wasVisible) {
      reposition();
    } else {
      hide();
    }
  };

  update(health);
  return { element: dot, update };
}

export function createHelpTooltip(
  doc: Document,
  text: string,
  theme: ThemeColors,
  tooltipId?: string,
): HTMLElement {
  const anchor = createElement(
    doc,
    "span",
    {
      position: "relative",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "14px",
      height: "14px",
      borderRadius: "50%",
      border: `1px solid ${theme.inputBorderColor}`,
      color: theme.textSecondary,
      fontSize: "10px",
      lineHeight: "14px",
      cursor: "help",
      opacity: "0.75",
      userSelect: "none",
    },
    { tabindex: "0", "aria-label": text },
  );
  anchor.textContent = "?";

  const { tooltip, reposition } = attachFloatingTooltip(doc, anchor, theme, {
    tooltipId,
  });
  tooltip.textContent = text;
  (
    anchor as HTMLElement & { repositionTooltip?: () => void }
  ).repositionTooltip = reposition;
  return anchor;
}

/** A confirmed group multiplier, separate from the model's billing ratio. */
export function createModelGroupRatioBadge(
  doc: Document,
  ratio: number | undefined,
  theme: ThemeColors,
  health?: PaperChatModelHealth,
):
  | (HTMLElement & { updateHealth?: (next?: PaperChatModelHealth) => void })
  | null {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio < 0) {
    return null;
  }
  const badge = createElement(
    doc,
    "span",
    {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      marginLeft: "auto",
      flexShrink: "0",
      color: theme.textSecondary,
      fontSize: chatFontSize(11),
      whiteSpace: "nowrap",
    },
    { class: "chat-model-group-ratio" },
  ) as HTMLElement & { updateHealth?: (next?: PaperChatModelHealth) => void };
  const value = createElement(doc, "span");
  value.textContent = `${ratio}×`;

  const ratioHelpText = getString("chat-model-group-ratio-help", {
    args: { ratio: String(ratio) },
  });
  const help = createHelpTooltip(doc, ratioHelpText, theme) as HTMLElement & {
    repositionTooltip?: () => void;
  };
  const tooltip = help.querySelector('[role="tooltip"]') as HTMLElement | null;
  const updateHealth = (nextHealth?: PaperChatModelHealth) => {
    if (!tooltip) return;
    const wasVisible = tooltip.style.display === "block";
    tooltip.textContent = "";
    const ratioLine = createElement(doc, "div");
    ratioLine.textContent = ratioHelpText;
    tooltip.appendChild(ratioLine);
    if (nextHealth) {
      renderModelHealthTooltipSection(doc, tooltip, nextHealth, theme, true);
      help.setAttribute(
        "aria-label",
        `${ratioHelpText} ${formatModelHealthSummaryText(nextHealth)}`,
      );
    } else {
      help.setAttribute("aria-label", ratioHelpText);
    }
    if (wasVisible) {
      help.repositionTooltip?.();
    }
  };
  updateHealth(health);

  help.style.flexShrink = "0";
  help.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  help.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  badge.appendChild(value);
  badge.appendChild(help);
  badge.updateHealth = updateHealth;
  return badge;
}

export function createChatContainer(
  doc: Document,
  theme: ThemeColors,
): HTMLElement {
  // Main container
  const container = createElement(
    doc,
    "div",
    {
      display: "none",
      position: "fixed",
      backgroundColor: theme.containerBg,
      overflow: "hidden",
      borderLeft: `1px solid ${theme.borderColor}`,
      zIndex: "10000",
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: chatFontSize(13),
      pointerEvents: "auto",
    },
    { id: `${config.addonRef}-chat-container` },
  );

  // Root wrapper
  const root = createElement(
    doc,
    "div",
    {
      display: "flex",
      flexDirection: "column",
      height: "100%",
    },
    { class: "chat-panel-root" },
  );

  // Drag bar (only visible in floating mode)
  const dragBar = createElement(
    doc,
    "div",
    {
      display: "none",
      alignItems: "center",
      justifyContent: "space-between",
      padding: "8px 12px",
      background: theme.toolbarBg,
      borderBottom: `1px solid ${theme.borderColor}`,
      cursor: "move",
      userSelect: "none",
    },
    { id: "chat-drag-bar" },
  );

  const dragTitle = createElement(doc, "span", {
    fontSize: chatFontSize(13),
    fontWeight: "600",
    color: theme.textPrimary,
    pointerEvents: "none",
  });
  dragTitle.textContent = getString("chat-panel-title");

  const closeBtn = createElement(
    doc,
    "button",
    {
      width: "20px",
      height: "20px",
      background: "transparent",
      border: "none",
      borderRadius: "4px",
      cursor: "pointer",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "0",
      fontSize: "14px",
      color: theme.textMuted,
    },
    { id: "chat-close-btn", title: getString("chat-close") },
  );
  closeBtn.textContent = "✕";

  dragBar.appendChild(dragTitle);
  dragBar.appendChild(closeBtn);

  const readingLoopStrip = createElement(
    doc,
    "div",
    {
      display: "none",
      alignItems: "center",
      gap: "8px",
      minHeight: "36px",
      padding: "0 10px",
      background: theme.toolbarBg,
      borderBottom: `1px solid ${theme.borderColor}`,
      color: theme.textPrimary,
      boxSizing: "border-box",
      flexShrink: "0",
    },
    { id: "reading-loop-suggestion-strip" },
  );

  const chromeStyles = createElement(
    doc,
    "style",
    {},
    { id: "chat-chrome-styles" },
  );
  chromeStyles.textContent = getChatChromeStyles(theme);
  container.appendChild(chromeStyles);

  const header = createElement(
    doc,
    "div",
    { position: "relative" },
    { id: "chat-header" },
  );
  const headerTitle = createElement(
    doc,
    "span",
    {},
    { id: "chat-header-title" },
  );
  headerTitle.textContent = getString("chat-new-chat");
  const sessionActions = createElement(
    doc,
    "div",
    {},
    { id: "chat-session-actions" },
  );
  const accountArea = createElement(
    doc,
    "div",
    { display: "none" },
    { id: "chat-account-area" },
  );
  const accountCaption = createElement(
    doc,
    "button",
    {},
    { id: "chat-account-balance", type: "button" },
  );

  const quotaArea = createElement(doc, "div", {}, { id: "chat-account-quota" });
  const quotaPopover = createElement(
    doc,
    "div",
    {},
    {
      id: "chat-quota-popover",
      role: "tooltip",
    },
  );
  for (const [id, label] of [
    ["subscription", getString("chat-quota-subscriptions")],
    ["wallet", getString("chat-quota-wallet")],
  ]) {
    const section = createElement(
      doc,
      "section",
      {},
      { class: "chat-quota-section", id: `chat-quota-${id}-section` },
    );
    const heading = createElement(
      doc,
      "div",
      {},
      { class: "chat-quota-heading" },
    );
    heading.textContent = label;
    const content = createElement(
      doc,
      "div",
      {},
      { id: `chat-quota-${id}-details` },
    );
    section.appendChild(heading);
    section.appendChild(content);
    quotaPopover.appendChild(section);
  }

  const userSubscription = createElement(
    doc,
    "div",
    {
      display: "none",
      flexDirection: "column",
      gap: "3px",
      width: "fit-content",
      maxWidth: "100%",
      flexShrink: "0",
    },
    { id: "chat-user-subscription" },
  );
  const userSubscriptionTotal = createElement(
    doc,
    "span",
    {
      fontSize: chatFontSize(10),
      fontWeight: "600",
      lineHeight: "1.2",
      opacity: "0.95",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    { id: "chat-user-subscription-total" },
  );
  const userSubscriptionProgress = createElement(
    doc,
    "div",
    {
      width: "100%",
      height: "4px",
      borderRadius: "999px",
      overflow: "hidden",
    },
    { id: "chat-user-subscription-progress" },
  );
  const userSubscriptionProgressFill = createElement(
    doc,
    "div",
    {
      width: "0%",
      height: "100%",
      borderRadius: "999px",
      transition: "width 160ms ease",
    },
    { id: "chat-user-subscription-progress-fill" },
  );
  userSubscriptionProgress.appendChild(userSubscriptionProgressFill);
  userSubscription.appendChild(userSubscriptionTotal);
  userSubscription.appendChild(userSubscriptionProgress);

  quotaArea.appendChild(userSubscription);
  quotaArea.appendChild(accountCaption);
  quotaArea.appendChild(quotaPopover);
  accountArea.appendChild(quotaArea);

  // Keep the original check-in element and its existing handler.
  const checkinBtn = createElement(
    doc,
    "button",
    { display: "none", whiteSpace: "nowrap", cursor: "pointer" },
    { id: "chat-checkin-btn", type: "button" },
  );

  accountArea.appendChild(checkinBtn);
  const editTitleButton = createElement(
    doc,
    "button",
    {},
    {
      id: "chat-edit-title",
      type: "button",
      title: getString("chat-edit-title"),
      "aria-label": getString("chat-edit-title"),
      disabled: "true",
    },
  );
  editTitleButton.appendChild(
    createElement(
      doc,
      "img",
      {
        width: "14px",
        height: "14px",
        display: "block",
        pointerEvents: "none",
      },
      {
        src: `chrome://${config.addonRef}/content/icons/write.svg`,
        alt: "",
      },
    ),
  );
  header.appendChild(editTitleButton);
  header.appendChild(headerTitle);
  const headerLogin = createElement(
    doc,
    "button",
    { display: "none" },
    { id: "chat-header-login", type: "button", disabled: "true" },
  );
  headerLogin.textContent = getString("user-panel-login-btn");
  header.appendChild(headerLogin);

  const announcementBtn = createElement(
    doc,
    "button",
    { display: "none" },
    {
      id: "chat-announcement-btn",
      type: "button",
      disabled: "true",
      title: getString("chat-announcements-title"),
      "aria-label": getString("chat-announcements-title"),
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
    },
  );
  announcementBtn.appendChild(
    createElement(
      doc,
      "img",
      {
        width: "15px",
        height: "15px",
        display: "block",
        pointerEvents: "none",
      },
      {
        src: `chrome://${config.addonRef}/content/icons/announcement.svg`,
        alt: "",
      },
    ),
  );
  const announcementUnreadDot = createElement(
    doc,
    "span",
    { display: "none" },
    {
      id: "chat-announcement-unread-dot",
      class: "chat-announcement-unread-dot",
      hidden: "true",
    },
  );
  announcementBtn.appendChild(announcementUnreadDot);
  header.appendChild(announcementBtn);

  const announcementsPopover = createElement(
    doc,
    "div",
    { display: "none" },
    {
      id: "chat-announcements-popover",
      role: "dialog",
      "aria-label": getString("chat-announcements-title"),
    },
  );
  const announcementsPopoverHeader = createElement(
    doc,
    "div",
    {},
    { id: "chat-announcements-popover-header" },
  );
  const announcementsPopoverTitle = createElement(
    doc,
    "span",
    {},
    { id: "chat-announcements-popover-title" },
  );
  announcementsPopoverTitle.textContent = getString("chat-announcements-title");
  const announcementsCloseBtn = createElement(
    doc,
    "button",
    {},
    {
      id: "chat-announcements-close",
      type: "button",
      title: getString("chat-announcements-close"),
      "aria-label": getString("chat-announcements-close"),
    },
  );
  announcementsCloseBtn.textContent = "×";
  announcementsPopoverHeader.appendChild(announcementsPopoverTitle);
  announcementsPopoverHeader.appendChild(announcementsCloseBtn);

  const announcementsPopoverBody = createElement(
    doc,
    "div",
    {},
    { id: "chat-announcements-popover-body" },
  );
  announcementsPopover.appendChild(announcementsPopoverHeader);
  announcementsPopover.appendChild(announcementsPopoverBody);
  header.appendChild(announcementsPopover);

  const balanceWarning = createElement(
    doc,
    "div",
    { display: "none" },
    {
      id: "chat-balance-warning",
      role: "status",
      "aria-live": "polite",
    },
  );
  const balanceWarningButton = createElement(
    doc,
    "button",
    {},
    {
      id: "chat-balance-warning-button",
      type: "button",
    },
  );
  balanceWarning.appendChild(balanceWarningButton);

  const announcementBanner = createElement(
    doc,
    "div",
    { display: "none" },
    {
      id: "chat-announcement-banner",
      role: "status",
      "aria-live": "polite",
    },
  );
  const announcementBannerBadge = createElement(
    doc,
    "span",
    {},
    { id: "chat-announcement-banner-badge" },
  );
  const announcementBannerText = createElement(
    doc,
    "button",
    {},
    { id: "chat-announcement-banner-text", type: "button" },
  );
  const announcementBannerDetails = createElement(
    doc,
    "button",
    {},
    { id: "chat-announcement-banner-details", type: "button" },
  );
  announcementBannerDetails.textContent = getString(
    "chat-announcements-view-details",
  );
  const announcementBannerClose = createElement(
    doc,
    "button",
    {},
    {
      id: "chat-announcement-banner-close",
      type: "button",
      title: getString("chat-announcements-dismiss"),
      "aria-label": getString("chat-announcements-dismiss"),
    },
  );
  announcementBannerClose.textContent = "×";
  announcementBanner.appendChild(announcementBannerBadge);
  announcementBanner.appendChild(announcementBannerText);
  announcementBanner.appendChild(announcementBannerDetails);
  announcementBanner.appendChild(announcementBannerClose);

  const chatViewport = createElement(
    doc,
    "div",
    {
      position: "relative",
      flex: "1",
      minHeight: "0",
      overflow: "hidden",
      background: theme.chatHistoryBg,
    },
    { id: "chat-viewport" },
  );

  const executionPlanPanel = createElement(
    doc,
    "div",
    {
      display: "block",
      position: "absolute",
      top: "0",
      left: "0",
      right: "0",
      height: "0",
      opacity: "0",
      transform: "translateY(-6px)",
      overflow: "hidden",
      padding: "0 14px",
      background: theme.chatHistoryBg,
      pointerEvents: "none",
      zIndex: "2",
      transition: "height 180ms ease, opacity 180ms ease, transform 180ms ease",
    },
    { id: "chat-execution-plan-panel" },
  );

  const executionApprovalPanel = createElement(
    doc,
    "div",
    {
      display: "block",
      position: "absolute",
      bottom: "0",
      left: "0",
      right: "0",
      height: "0",
      opacity: "0",
      transform: "translateY(6px)",
      overflow: "hidden",
      padding: "0 14px",
      background: theme.chatHistoryBg,
      pointerEvents: "none",
      zIndex: "2",
      transition: "height 180ms ease, opacity 180ms ease, transform 180ms ease",
    },
    { id: "chat-execution-approval-panel" },
  );

  // Chat History
  const chatHistory = createElement(
    doc,
    "div",
    {
      height: "100%",
      minHeight: "0",
      boxSizing: "border-box",
      overflowY: "auto",
      overflowX: "hidden",
      // Execution banners extend the vertical padding at runtime.
      padding: "12px 18px 18px",
      background: theme.chatHistoryBg,
    },
    { id: "chat-history" },
  );

  const scrollBottomBtn = createElement(
    doc,
    "button",
    {
      position: "absolute",
      right: "16px",
      bottom: "16px",
      width: "36px",
      height: "36px",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "0",
      border: `1px solid ${theme.borderColor}`,
      borderRadius: "999px",
      background: theme.buttonBg,
      color: theme.textPrimary,
      boxShadow: "0 6px 18px rgba(0,0,0,0.18)",
      cursor: "pointer",
      fontSize: "20px",
      lineHeight: "1",
      opacity: "0",
      transform: "translateY(8px) scale(0.92)",
      pointerEvents: "none",
      zIndex: "4",
      transition:
        "opacity 160ms ease, transform 160ms ease, background 120ms ease, box-shadow 120ms ease",
    },
    {
      id: "chat-scroll-bottom-btn",
      type: "button",
      title: "Scroll to bottom",
      "aria-label": "Scroll to bottom",
      "aria-hidden": "true",
      "data-visible": "false",
    },
  );
  scrollBottomBtn.textContent = "↓";

  // Empty State
  const emptyState = createElement(
    doc,
    "div",
    {
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      height: "100%",
      minHeight: "200px",
      color: theme.textMuted,
      textAlign: "center",
    },
    { id: "chat-empty-state" },
  );

  const emptyText = createElement(doc, "div", {
    fontSize: chatFontSize(15),
    color: theme.textMuted,
  });
  emptyText.textContent = getString("chat-start-conversation");

  emptyState.appendChild(emptyText);
  chatHistory.appendChild(emptyState);

  // Native disclosure: keep existing action buttons and their event handlers.
  const toolsMenu = createElement(
    doc,
    "details",
    {},
    {
      id: "chat-tools-menu",
    },
  ) as HTMLDetailsElement;
  const toolsTrigger = createElement(
    doc,
    "summary",
    {},
    {
      id: "chat-tools-trigger",
      title: getString("chat-more-actions"),
      "aria-label": getString("chat-more-actions"),
    },
  );
  toolsTrigger.textContent = "+";
  const toolbar = createElement(doc, "div", {}, { id: "chat-toolbar" });
  const toolbarButtons = createElement(
    doc,
    "div",
    {},
    {
      id: "chat-toolbar-primary-actions",
      role: "group",
      "aria-label": getString("chat-tools-add"),
    },
  );
  const toolbarRightActions = createElement(
    doc,
    "div",
    {},
    {
      id: "chat-toolbar-secondary-actions",
      role: "group",
      "aria-label": getString("chat-tools-create"),
    },
  );
  for (const [group, label] of [
    [toolbarButtons, getString("chat-tools-add")],
    [toolbarRightActions, getString("chat-tools-create")],
  ] as const) {
    const heading = createElement(
      doc,
      "div",
      {},
      { class: "chat-tools-heading" },
    );
    heading.textContent = label;
    group.appendChild(heading);
  }
  toolsMenu.appendChild(toolsTrigger);
  toolsMenu.appendChild(toolbar);
  bindChatDisclosure(container, toolsMenu, toolsTrigger);

  const btnStyle: Partial<CSSStyleDeclaration> = {
    background: theme.buttonBg,
    border: `1px solid ${theme.inputBorderColor}`,
    borderRadius: "4px",
    padding: "5px 10px",
    cursor: "pointer",
    fontSize: "15px",
    color: theme.textPrimary,
  };

  const iconStyle: Partial<CSSStyleDeclaration> = {
    width: "16px",
    height: "16px",
  };

  // New chat button
  const newChatBtn = createElement(doc, "button", btnStyle, {
    id: "chat-new",
    title: getString("chat-new-chat"),
  });
  const newChatIcon = createElement(doc, "img", iconStyle, {
    src: `chrome://${config.addonRef}/content/icons/newlybuild.svg`,
  });
  newChatBtn.appendChild(newChatIcon);

  // Upload file button (supports images and text files)
  const uploadFileBtn = createElement(doc, "button", btnStyle, {
    id: "chat-upload-file",
    title: getString("chat-upload-file"),
  });
  const uploadIcon = createElement(doc, "img", iconStyle, {
    src: `chrome://${config.addonRef}/content/icons/upload-one.svg`,
  });
  uploadFileBtn.appendChild(uploadIcon);

  const figureScreenshotBtn = createElement(doc, "button", btnStyle, {
    id: "chat-figure-screenshot-btn",
    title: getString("chat-reader-figure-screenshot"),
  });
  figureScreenshotBtn.setAttribute("type", "button");
  figureScreenshotBtn.setAttribute(
    "aria-label",
    getString("chat-reader-figure-screenshot"),
  );
  const figureScreenshotIcon = createElement(doc, "img", iconStyle, {
    src: `chrome://${config.addonRef}/content/icons/figure-screenshot.svg`,
    alt: "",
  });
  figureScreenshotBtn.appendChild(figureScreenshotIcon);

  // Keep the entry visible, but enable it only for the current visible source.
  const presentationBtn = createElement(doc, "button", btnStyle, {
    id: "chat-generate-presentation",
    title: getString("presentation-generate"),
  });
  (presentationBtn as HTMLButtonElement).disabled = true;
  presentationBtn.setAttribute("type", "button");
  presentationBtn.setAttribute(
    "aria-label",
    getString("presentation-generate"),
  );
  const presentationIcon = createElement(doc, "img", iconStyle, {
    src: `chrome://${config.addonRef}/content/icons/presentation.svg`,
    alt: "",
  });
  presentationBtn.appendChild(presentationIcon);

  // History button
  const historyBtn = createElement(doc, "button", btnStyle, {
    id: "chat-history-btn",
    title: getString("chat-history"),
  });
  const historyIcon = createElement(doc, "img", iconStyle, {
    src: `chrome://${config.addonRef}/content/icons/history.svg`,
  });
  historyBtn.appendChild(historyIcon);

  const summarizeConversationBtn = createElement(
    doc,
    "button",
    { ...btnStyle },
    {
      id: "chat-summarize-conversation-note",
      title: getString("chat-summarize-conversation-note"),
    },
  );
  (summarizeConversationBtn as HTMLButtonElement).disabled = true;
  summarizeConversationBtn.setAttribute("type", "button");
  summarizeConversationBtn.setAttribute(
    "aria-label",
    getString("chat-summarize-conversation-note"),
  );
  const summarizeConversationIcon = createElement(doc, "img", iconStyle, {
    src: `chrome://${config.addonRef}/content/icons/notes.svg`,
    alt: "",
  });
  summarizeConversationBtn.appendChild(summarizeConversationIcon);
  for (const [button, label] of [
    [uploadFileBtn, getString("chat-action-attach")],
    [figureScreenshotBtn, getString("chat-action-capture")],
    [summarizeConversationBtn, getString("chat-action-note")],
    [presentationBtn, "PPT"],
  ] as const) {
    const text = createElement(doc, "span", {}, { class: "chat-tool-label" });
    text.textContent = label;
    button.appendChild(text);
    // Register before the business handler so dialogs and capture can own focus.
    button.addEventListener("click", () => {
      toolsMenu.open = false;
      toolsTrigger.focus();
    });
  }

  // Quick phrases open a submenu, so this entry keeps the tools menu open.
  const quickPhrasesEntry = createElement(doc, "button", btnStyle, {
    id: "chat-quick-phrases-entry",
    type: "button",
    title: getString("chat-quick-phrases"),
    "aria-label": getString("chat-quick-phrases"),
    "aria-haspopup": "true",
    "aria-expanded": "false",
  });
  quickPhrasesEntry.appendChild(
    createElement(doc, "img", iconStyle, {
      src: `chrome://${config.addonRef}/content/icons/quote.svg`,
      alt: "",
    }),
  );
  const quickPhrasesLabel = createElement(
    doc,
    "span",
    {},
    { class: "chat-tool-label" },
  );
  quickPhrasesLabel.textContent = getString("chat-quick-phrases");
  const quickPhrasesArrow = createElement(
    doc,
    "span",
    {},
    { class: "chat-quick-phrases-arrow" },
  );
  quickPhrasesArrow.textContent = "›";
  quickPhrasesEntry.appendChild(quickPhrasesLabel);
  quickPhrasesEntry.appendChild(quickPhrasesArrow);
  toolbarButtons.appendChild(quickPhrasesEntry);

  sessionActions.appendChild(newChatBtn);
  toolbarButtons.appendChild(uploadFileBtn);
  toolbarButtons.appendChild(figureScreenshotBtn);
  sessionActions.appendChild(historyBtn);
  if (getPref("debugContextExportEnabled") === true) {
    // Internal debug-only export button. The pref defaults to false and is not exposed in settings.
    const debugContextBtn = createElement(doc, "button", btnStyle, {
      id: "chat-debug-context-btn",
      title: getString("chat-debug-context-export"),
    });
    debugContextBtn.textContent = "CTX";
    Object.assign(debugContextBtn.style, {
      minWidth: "32px",
      paddingLeft: "7px",
      paddingRight: "7px",
      fontSize: chatFontSize(11),
      fontWeight: "700",
      lineHeight: "1.45",
    });
    toolbarButtons.appendChild(debugContextBtn);
  }

  toolbarRightActions.appendChild(summarizeConversationBtn);
  toolbarRightActions.appendChild(presentationBtn);
  toolbar.appendChild(toolbarButtons);
  toolbar.appendChild(toolbarRightActions);

  // Attachments Preview
  const attachmentsPreview = createElement(
    doc,
    "div",
    {
      display: "none",
      flexWrap: "wrap",
      gap: "8px",
      padding: "10px 14px",
      background: theme.attachmentPreviewBg,
      borderTop: `1px solid ${theme.borderColor}`,
    },
    { id: "chat-attachments-preview" },
  );

  // Input Area - ChatBox style with vertical layout
  const inputArea = createElement(
    doc,
    "div",
    {
      display: "flex",
      flexDirection: "column",
      background: theme.inputAreaBg,
    },
    { id: "chat-input-area" },
  );
  const composer = createElement(
    doc,
    "div",
    { position: "relative" },
    { id: "chat-composer" },
  );

  const turnQueue = createElement(
    doc,
    "div",
    { display: "none", flexDirection: "column", marginBottom: "3px" },
    { id: "chat-turn-queue" },
  );

  // Input wrapper - contains textarea
  const inputWrapper = createElement(
    doc,
    "div",
    {
      display: "flex",
      border: `1px solid ${theme.inputBorderColor}`,
      borderRadius: "12px",
      background: theme.inputBg,
      overflow: "hidden",
    },
    { id: "chat-input-wrapper" },
  );

  const messageInput = createElement(
    doc,
    "textarea",
    {
      flex: "1",
      height: "60px",
      minHeight: "60px",
      maxHeight: "140px",
      padding: "12px 14px",
      border: "none",
      boxSizing: "border-box",
      fontFamily: "inherit",
      fontSize: chatFontSize(14),
      lineHeight: "1.3",
      resize: "none",
      outline: "none",
      overflowY: "hidden",
      background: "transparent",
      color: theme.textPrimary,
    },
    {
      id: "chat-message-input",
      rows: "1",
      placeholder: getString("chat-input-placeholder"),
    },
  ) as HTMLTextAreaElement;

  inputWrapper.appendChild(messageInput);

  // Composer controls: add menu, model selection, send.
  const inputBottomBar = createElement(
    doc,
    "div",
    {},
    { id: "chat-input-bottom-bar" },
  );

  // Outside the composer: session navigation and utility controls.
  const leftContainer = createElement(doc, "div", {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    flex: "1",
    minWidth: "0",
  });

  const modelSelectorHelp = createHelpTooltip(
    doc,
    getString("chat-switch-model-help"),
    theme,
    "chat-model-selector-tooltip",
  );
  // setAttribute rather than `.id`: the panel's fake documents in tests only
  // record attributes.
  modelSelectorHelp.setAttribute("id", "chat-model-selector-help");

  // Model selector container
  const modelSelectorContainer = createElement(doc, "div", {
    position: "relative",
    flex: "0 1 180px",
    width: "180px",
    marginLeft: "auto",
    minWidth: "0",
    maxWidth: "100%",
  });

  // Model selector button
  const modelSelectorBtn = createElement(
    doc,
    "button",
    {
      display: "flex",
      alignItems: "center",
      gap: "6px",
      padding: "6px 12px",
      background: theme.buttonBg,
      border: `1px solid ${theme.inputBorderColor}`,
      borderRadius: "8px",
      cursor: "pointer",
      fontSize: chatFontSize(11),
      color: theme.textSecondary,
      width: "max-content",
      maxWidth: "100%",
      minWidth: "0",
      overflow: "hidden",
    },
    { id: "chat-model-selector-btn" },
  );

  const modelSelectorText = createElement(
    doc,
    "span",
    {
      display: "block",
      flex: "1",
      minWidth: "0",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    { id: "chat-model-selector-text" },
  );
  modelSelectorText.textContent = getString("chat-select-model");

  const modelSelectorArrow = createElement(doc, "span", {
    fontSize: chatFontSize(10),
    opacity: "0.6",
  });
  modelSelectorArrow.textContent = "▼";

  modelSelectorBtn.appendChild(modelSelectorText);
  modelSelectorBtn.appendChild(modelSelectorArrow);

  // Model dropdown
  const modelDropdown = createElement(
    doc,
    "div",
    {
      display: "none",
      position: "absolute",
      bottom: "100%",
      right: "0",
      marginBottom: "4px",
      minWidth: "220px",
      maxWidth: "300px",
      boxSizing: "border-box",
      maxHeight: "300px",
      overflowY: "auto",
      background: theme.dropdownBg,
      border: `1px solid ${theme.borderColor}`,
      borderRadius: "8px",
      boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
      zIndex: "10002",
    },
    { id: "chat-model-dropdown" },
  );

  modelSelectorContainer.appendChild(modelSelectorBtn);
  modelSelectorContainer.appendChild(modelDropdown);

  // Settings button (gear icon)
  const settingsBtn = createElement(
    doc,
    "button",
    {
      width: "28px",
      height: "28px",
      background: "transparent",
      border: "none",
      borderRadius: "6px",
      cursor: "pointer",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "0",
    },
    { id: "chat-settings-btn" },
  );
  settingsBtn.title = getString("chat-open-settings");

  // Settings icon (SVG)
  const settingsIcon = createElement(doc, "img", {
    width: "16px",
    height: "16px",
    opacity: "0.6",
  });
  (settingsIcon as HTMLImageElement).src =
    `chrome://${config.addonRef}/content/icons/config.svg`;
  settingsBtn.appendChild(settingsIcon);

  // Panel mode toggle button (sidebar/floating)
  const panelModeBtn = createElement(
    doc,
    "button",
    {
      width: "28px",
      height: "28px",
      background: "transparent",
      border: "none",
      borderRadius: "6px",
      cursor: "pointer",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "0",
    },
    { id: "chat-panel-mode-btn" },
  );
  panelModeBtn.title = getString("chat-toggle-panel-mode");

  // Panel mode icon (SVG image)
  const panelModeIcon = createElement(
    doc,
    "img",
    {
      width: "16px",
      height: "16px",
      opacity: "0.6",
    },
    { id: "chat-panel-mode-icon" },
  );
  // Default: sidebar mode, show split icon (click to switch to floating)
  (panelModeIcon as HTMLImageElement).src =
    `chrome://${config.addonRef}/content/icons/split.svg`;
  panelModeBtn.appendChild(panelModeIcon);

  leftContainer.appendChild(sessionActions);
  const utilityActions = createElement(
    doc,
    "div",
    {},
    { id: "chat-utility-actions" },
  );
  utilityActions.appendChild(modelSelectorHelp);
  utilityActions.appendChild(settingsBtn);
  utilityActions.appendChild(panelModeBtn);

  // Send button
  const sendButton = createElement(
    doc,
    "button",
    {
      width: "32px",
      height: "32px",
      background: theme.userBubbleBg,
      color: theme.userBubbleText,
      border: "none",
      borderRadius: "50%",
      cursor: "pointer",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      flexShrink: "0",
      padding: "0",
    },
    { id: "chat-send-button", title: getString("chat-send") },
  );

  // Arrow up icon
  const sendIcon = createElement(
    doc,
    "img",
    {
      width: "16px",
      height: "16px",
      display: "block",
    },
    { id: "chat-send-icon", alt: "" },
  ) as HTMLImageElement;
  sendIcon.src = `chrome://${config.addonRef}/content/icons/send.svg`;
  sendButton.appendChild(sendIcon);

  inputBottomBar.appendChild(toolsMenu);
  inputBottomBar.appendChild(modelSelectorContainer);
  inputBottomBar.appendChild(sendButton);
  leftContainer.appendChild(accountArea);
  leftContainer.appendChild(utilityActions);
  leftContainer.setAttribute("id", "chat-footer");

  inputArea.appendChild(turnQueue);
  composer.appendChild(attachmentsPreview);
  composer.appendChild(inputWrapper);
  composer.appendChild(inputBottomBar);
  inputArea.appendChild(composer);
  inputArea.appendChild(leftContainer);

  // History dropdown panel - append to container for proper positioning
  const historyDropdown = createElement(
    doc,
    "div",
    {
      display: "none",
      position: "absolute",
      bottom: "56px",
      boxSizing: "border-box",
      left: "10px",
      width: "300px",
      maxWidth: "calc(100% - 20px)",
      maxHeight: "350px",
      overflow: "hidden",
      flexDirection: "column",
      background: theme.dropdownBg,
      border: `1px solid ${theme.borderColor}`,
      borderRadius: "8px",
      boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
      zIndex: "10001",
    },
    { id: "chat-history-dropdown" },
  );

  const historySearchHeader = createElement(
    doc,
    "div",
    {
      flexShrink: "0",
      padding: "10px",
      background: theme.dropdownBg,
      borderBottom: `1px solid ${theme.borderColor}`,
    },
    { id: "chat-history-search-header" },
  );
  const historySearchField = createElement(doc, "div", {
    position: "relative",
  });
  const historySearchInput = createElement(
    doc,
    "input",
    {
      display: "block",
      width: "100%",
      minHeight: "32px",
      boxSizing: "border-box",
      padding: "6px 32px 6px 10px",
      color: theme.textPrimary,
      background: theme.inputBg,
      border: `1px solid ${theme.inputBorderColor}`,
      borderRadius: "7px",
      outline: "none",
      fontFamily: "inherit",
      fontSize: chatFontSize(12),
    },
    {
      id: "chat-history-search-input",
      type: "text",
      role: "searchbox",
      placeholder: getString("chat-history-search-placeholder"),
      "aria-label": getString("chat-history-search-placeholder"),
      autocomplete: "off",
      spellcheck: "false",
      maxlength: String(MAX_SEARCH_QUERY_RAW_UTF16_LENGTH),
      "data-focus-border-color": theme.inputFocusBorderColor,
      "data-idle-border-color": theme.inputBorderColor,
    },
  ) as HTMLInputElement;
  historySearchInput.addEventListener("focus", () => {
    historySearchInput.style.borderColor =
      historySearchInput.getAttribute("data-focus-border-color") ||
      theme.inputFocusBorderColor;
  });
  historySearchInput.addEventListener("blur", () => {
    historySearchInput.style.borderColor =
      historySearchInput.getAttribute("data-idle-border-color") ||
      theme.inputBorderColor;
  });
  const historySearchClearButton = createElement(
    doc,
    "button",
    {
      position: "absolute",
      top: "50%",
      right: "5px",
      transform: "translateY(-50%)",
      width: "24px",
      height: "24px",
      display: "none",
      alignItems: "center",
      justifyContent: "center",
      padding: "0",
      color: theme.textMuted,
      background: "transparent",
      border: "none",
      borderRadius: "4px",
      cursor: "pointer",
      fontFamily: "inherit",
      fontSize: "16px",
      lineHeight: "1",
      opacity: "0.72",
    },
    {
      id: "chat-history-search-clear",
      type: "button",
      title: getString("chat-history-search-clear"),
      "aria-label": getString("chat-history-search-clear"),
    },
  ) as HTMLButtonElement;
  historySearchClearButton.textContent = "×";
  historySearchClearButton.addEventListener("mouseenter", () => {
    historySearchClearButton.style.opacity = "1";
  });
  historySearchClearButton.addEventListener("mouseleave", () => {
    historySearchClearButton.style.opacity = "0.72";
  });
  historySearchField.appendChild(historySearchInput);
  historySearchField.appendChild(historySearchClearButton);
  historySearchHeader.appendChild(historySearchField);

  const historyDropdownBody = createElement(
    doc,
    "div",
    {
      flex: "1 1 auto",
      minHeight: "0",
      overflowY: "auto",
      overscrollBehavior: "contain",
    },
    { id: "chat-history-dropdown-body" },
  );
  historyDropdown.appendChild(historySearchHeader);
  historyDropdown.appendChild(historyDropdownBody);

  // Mention selector popup (for @ mentions) - positioned relative to input area
  const mentionPopup = createElement(
    doc,
    "div",
    {
      display: "none",
      position: "absolute",
      bottom: "100%",
      marginBottom: "4px",
      left: "0",
      right: "0",
      maxHeight: "250px",
      overflowY: "auto",
      background: theme.dropdownBg,
      border: `1px solid ${theme.borderColor}`,
      borderRadius: "8px",
      boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
      zIndex: "10003",
    },
    { id: "chat-mention-popup" },
  );

  // Assemble
  root.appendChild(dragBar);
  root.appendChild(header);
  root.appendChild(balanceWarning);
  root.appendChild(announcementBanner);
  root.appendChild(readingLoopStrip);
  chatViewport.appendChild(chatHistory);
  chatViewport.appendChild(executionPlanPanel);
  chatViewport.appendChild(executionApprovalPanel);
  chatViewport.appendChild(scrollBottomBtn);
  root.appendChild(chatViewport);
  root.appendChild(inputArea);
  root.appendChild(historyDropdown);
  // Quick phrases submenu: anchored to the panel root so it inherits the panel
  // chrome styles, positioned in the window so the tools menu cannot clip it.
  root.appendChild(
    createElement(
      doc,
      "div",
      {},
      { id: "chat-quick-phrases-flyout", class: "chat-quick-phrases-flyout" },
    ),
  );
  composer.appendChild(mentionPopup);
  container.appendChild(root);

  doc.documentElement?.appendChild(container);
  registerChatTypographyRoot(container);
  return container;
}

/**
 * Copy text to clipboard using Zotero-compatible method
 */
export function copyToClipboard(text: string): void {
  try {
    const win = Zotero.getMainWindow() as Window & {
      navigator?: Navigator;
      document: Document;
    };

    // Use XPCOM clipboard
    const clipboardHelper = (
      Components.classes as Record<
        string,
        { getService(iface: unknown): { copyString(text: string): void } }
      >
    )["@mozilla.org/widget/clipboardhelper;1"]?.getService(
      (Components.interfaces as unknown as Record<string, unknown>)
        .nsIClipboardHelper,
    );

    if (clipboardHelper) {
      clipboardHelper.copyString(text);
      ztoolkit.log("Copied to clipboard via nsIClipboardHelper");
      return;
    }

    // Fallback: try native clipboard API
    if (win.navigator?.clipboard?.writeText) {
      win.navigator.clipboard.writeText(text);
      ztoolkit.log("Copied to clipboard via navigator.clipboard");
      return;
    }

    // Fallback: use execCommand
    const textarea = win.document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    win.document.body?.appendChild(textarea);
    textarea.select();
    win.document.execCommand("copy");
    win.document.body?.removeChild(textarea);
    ztoolkit.log("Copied to clipboard via execCommand");
  } catch (e) {
    ztoolkit.log("Copy to clipboard failed:", e);
  }
}
