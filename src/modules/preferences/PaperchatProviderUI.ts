/**
 * PaperchatProviderUI - PaperChat provider settings panel
 */

import { clearPref, getPref, setPref } from "../../utils/prefs";
import { getAuthManager } from "../auth";
import { getProviderManager } from "../providers";
import {
  DEFAULT_PAPERCHAT_SITE_BASE_URL,
  getPaperChatBaseUrlOverride,
  getPaperChatSiteBaseUrl,
  getPersistedPaperChatSiteBaseUrl,
  isPaperChatBaseUrlOverrideAllowed,
  normalizePaperChatSiteBaseUrl,
} from "../providers/PaperChatUrls";
import {
  deriveTierPools,
  getAvailablePaperChatTiers,
  getFallbackPaperChatTier,
  PAPERCHAT_TIERS,
  parseTierState,
  resolveSelectedTierModel,
  type PaperChatTier,
  type PaperChatTierState,
} from "../providers/paperchat-tier-routing";
import type { PaperChatProviderConfig } from "../../types/provider";
import {
  getModelRatios,
  getModelRoutingMeta,
  getPaperchatKeyModels,
  getSelectablePaperchatModels,
  setPaperchatChatModelsCache,
  getUpgradeOnlyPaperchatModels,
} from "./ModelsFetcher";
import { getMissingUpgradeModels } from "./paperchat-upgrade-models";
import { clearElement } from "./utils";
import { getString } from "../../utils/locale";
import {
  bindPaperChatNoticeEvents,
  refreshPaperChatNoticeUI,
  renderPaperChatNotice,
  syncPaperChatNoticeDebugUI,
} from "./PaperChatNoticeRenderer";
import {
  clearPaperChatNoticeDebugOverride,
  resetPaperChatNoticeCache,
  setPaperChatNoticeDebugOverride,
} from "../providers/PaperChatNoticeService";
import { resetPaperChatAnnouncementsCache } from "../providers/PaperChatAnnouncementsService";

const TIER_MODEL_SELECTORS: Record<PaperChatTier, string> = {
  "paperchat-promo": "pref-paperchat-promo-model",
  "paperchat-lite": "pref-paperchat-lite-model",
  "paperchat-standard": "pref-paperchat-standard-model",
  "paperchat-pro": "pref-paperchat-pro-model",
  "paperchat-ultra": "pref-paperchat-ultra-model",
};

const TIER_MODEL_POPUPS: Record<PaperChatTier, string> = {
  "paperchat-promo": "pref-paperchat-promo-model-popup",
  "paperchat-lite": "pref-paperchat-lite-model-popup",
  "paperchat-standard": "pref-paperchat-standard-model-popup",
  "paperchat-pro": "pref-paperchat-pro-model-popup",
  "paperchat-ultra": "pref-paperchat-ultra-model-popup",
};

const TIER_SELECTOR_IDS = [
  "pref-paperchat-tier",
  ...Object.values(TIER_MODEL_SELECTORS),
] as const;

/**
 * Entry value used for routes declared purchase-only that this account does not
 * have yet. The prefix keeps a locked entry from ever matching a stored model
 * id.
 */
const LOCKED_MODEL_VALUE_PREFIX = "locked:";

const PAPERCHAT_CONFIG_INPUT_IDS = [
  "pref-paperchat-temperature",
  "pref-paperchat-systemprompt",
] as const;

const TIER_LABEL_KEYS: Record<PaperChatTier, string> = {
  "paperchat-promo": "pref-paperchat-tier-promo",
  "paperchat-lite": "pref-paperchat-tier-lite",
  "paperchat-standard": "pref-paperchat-tier-standard",
  "paperchat-pro": "pref-paperchat-tier-pro",
  "paperchat-ultra": "pref-paperchat-tier-ultra",
};

function syncTierSelectorLabels(doc: Document): void {
  const tierSelect = doc.getElementById(
    "pref-paperchat-tier",
  ) as unknown as XULMenuListElement | null;
  const popup = doc.getElementById("pref-paperchat-tier-popup");
  if (!tierSelect || !popup) {
    return;
  }

  for (const tier of PAPERCHAT_TIERS) {
    const item = popup.querySelector(
      `menuitem[value="${tier}"]`,
    ) as Element | null;
    if (!item) {
      continue;
    }
    item.setAttribute("label", getString(TIER_LABEL_KEYS[tier]));
  }

  const selectedItem = tierSelect.selectedItem as XUL.MenuItem | null;
  if (selectedItem) {
    tierSelect.setAttribute("label", selectedItem.getAttribute("label") || "");
  }
}

function syncTierSelectorVisibility(
  doc: Document,
  tierPools: Record<PaperChatTier, string[]>,
): PaperChatTier {
  const tierSelect = doc.getElementById(
    "pref-paperchat-tier",
  ) as unknown as XULMenuListElement | null;
  const popup = doc.getElementById("pref-paperchat-tier-popup");
  const visibleTiers = getAvailablePaperChatTiers(tierPools);
  const fallbackTier = getFallbackPaperChatTier(tierPools) ?? "paperchat-pro";
  const selectedTier =
    tierSelect && visibleTiers.includes(tierSelect.value as PaperChatTier)
      ? (tierSelect.value as PaperChatTier)
      : fallbackTier;

  if (tierSelect) {
    tierSelect.value = selectedTier;
  }

  for (const tier of PAPERCHAT_TIERS) {
    const shouldShow = tierPools[tier].length > 0;
    const item = popup?.querySelector(`menuitem[value="${tier}"]`);
    if (item) {
      if (shouldShow) {
        item.removeAttribute("hidden");
      } else {
        item.setAttribute("hidden", "true");
      }
    }

    const select = doc.getElementById(TIER_MODEL_SELECTORS[tier]);
    const row = select?.parentElement as HTMLElement | null;
    if (row) {
      row.style.display = shouldShow ? "" : "none";
    }
  }

  return selectedTier;
}

function loadTierState(): PaperChatTierState {
  return parseTierState(getPref("paperchatTierState") as string | undefined);
}

function saveTierState(state: PaperChatTierState): void {
  setPref("paperchatTierState", JSON.stringify(state));
}

function populateTierOverridePopup(
  doc: Document,
  tier: PaperChatTier,
  models: string[],
  state: PaperChatTierState,
  lockedModels: string[] = [],
): void {
  const popup = doc.getElementById(TIER_MODEL_POPUPS[tier]);
  const select = doc.getElementById(
    TIER_MODEL_SELECTORS[tier],
  ) as unknown as XULMenuListElement | null;
  if (!popup || !select) {
    return;
  }

  clearElement(popup);

  const autoItem = doc.createXULElement("menuitem");
  autoItem.setAttribute("label", getString("pref-paperchat-model-auto"));
  autoItem.setAttribute("value", "auto");
  popup.appendChild(autoItem);

  for (const model of models) {
    const item = doc.createXULElement("menuitem");
    item.setAttribute("label", model);
    item.setAttribute("value", model);
    popup.appendChild(item);
  }

  if (lockedModels.length > 0) {
    popup.appendChild(doc.createXULElement("menuseparator"));
    for (const model of lockedModels) {
      const item = doc.createXULElement("menuitem");
      // Keep the model name readable: the lock is the only place a free
      // account learns what a purchase would add.
      item.setAttribute("label", `🔒 ${model}`);
      item.setAttribute("value", `${LOCKED_MODEL_VALUE_PREFIX}${model}`);
      item.setAttribute("disabled", "true");
      item.setAttribute(
        "tooltiptext",
        getString("pref-paperchat-locked-model-hint"),
      );
      popup.appendChild(item);
    }
  }

  const entry = state.tiers[tier];
  select.value =
    entry.mode === "manual" && entry.modelId && models.includes(entry.modelId)
      ? entry.modelId
      : "auto";
}

/**
 * "?" beside the tier selector. The caveat only matters while the free /
 * discounted tier is the selected one, so the note follows the selection; the
 * tier item itself stays hidden while nothing is declared for it.
 */
function syncTierPromoNote(doc: Document): void {
  const tierSelect = doc.getElementById(
    "pref-paperchat-tier",
  ) as unknown as XULMenuListElement | null;
  const note = doc.getElementById("pref-paperchat-tier-promo-note");
  if (!note) {
    return;
  }

  if (!tierSelect || tierSelect.value !== "paperchat-promo") {
    note.setAttribute("hidden", "true");
    return;
  }

  note.setAttribute("tooltiptext", getString("pref-paperchat-tier-promo-note"));
  note.removeAttribute("hidden");
}

/**
 * Populate PaperChat panel with settings from provider config
 */
export function populatePaperchatPanel(doc: Document): void {
  const providerManager = getProviderManager();
  const config = providerManager.getProviderConfig(
    "paperchat",
  ) as PaperChatProviderConfig;

  if (!config) return;

  bindPaperChatNoticeEvents(doc);
  renderPaperChatNotice(doc);
  syncPaperChatNoticeDebugUI(doc);
  syncPaperChatBaseUrlDebugUI(doc);

  // Populate tier selector and per-tier override dropdowns
  populatePaperchatModels(doc);

  // Populate other settings
  const temperatureEl = doc.getElementById(
    "pref-paperchat-temperature",
  ) as HTMLInputElement;
  const systemPromptEl = doc.getElementById(
    "pref-paperchat-systemprompt",
  ) as HTMLTextAreaElement;

  if (temperatureEl) temperatureEl.value = String(config.temperature ?? 0.7);
  if (systemPromptEl) systemPromptEl.value = config.systemPrompt || "";
}

function syncPaperChatBaseUrlDebugUI(doc: Document): void {
  const wrap = doc.getElementById(
    "pref-paperchat-baseurl-debug-wrap",
  ) as HTMLElement | null;
  const input = doc.getElementById(
    "pref-paperchat-baseurl-debug-input",
  ) as HTMLInputElement | null;
  const status = doc.getElementById(
    "pref-paperchat-baseurl-debug-status",
  ) as HTMLElement | null;
  const isAllowed = isPaperChatBaseUrlOverrideAllowed();
  const override = getPaperChatBaseUrlOverride();

  if (wrap) {
    wrap.hidden = !isAllowed;
  }
  if (!isAllowed) {
    return;
  }
  if (input) {
    input.value = override || "";
  }
  if (!status) {
    return;
  }
  if (override) {
    status.textContent = getString("pref-paperchat-baseurl-debug-active", {
      args: { url: getPaperChatSiteBaseUrl() },
    });
    status.hidden = false;
  } else {
    status.textContent = getString("pref-paperchat-baseurl-debug-default");
    status.hidden = false;
  }
}

function applyPaperChatServiceChange(doc: Document): void {
  getAuthManager().applyPaperChatBaseUrlChange();
  getProviderManager().refresh(true);
  populatePaperchatModels(doc);
  resetPaperChatNoticeCache();
  resetPaperChatAnnouncementsCache();
  renderPaperChatNotice(doc);
  void refreshPaperChatNoticeUI(doc);
  syncPaperChatBaseUrlDebugUI(doc);
}

function applyPaperChatBaseUrlOverride(doc: Document, rawUrl: string): void {
  if (!isPaperChatBaseUrlOverrideAllowed()) {
    return;
  }

  const status = doc.getElementById(
    "pref-paperchat-baseurl-debug-status",
  ) as HTMLElement | null;
  const normalized = normalizePaperChatSiteBaseUrl(rawUrl);
  if (!normalized) {
    if (status) {
      status.textContent = getString("pref-paperchat-baseurl-debug-invalid");
      status.hidden = false;
    }
    return;
  }
  const previousBaseUrl = getPaperChatSiteBaseUrl();
  if (
    normalized === DEFAULT_PAPERCHAT_SITE_BASE_URL &&
    !getPersistedPaperChatSiteBaseUrl()
  ) {
    clearPref("paperchatBaseUrlOverride");
  } else {
    setPref("paperchatBaseUrlOverride", normalized);
  }
  if (getPaperChatSiteBaseUrl() === previousBaseUrl) {
    syncPaperChatBaseUrlDebugUI(doc);
    return;
  }

  applyPaperChatServiceChange(doc);
}

function clearPaperChatBaseUrlOverride(doc: Document): void {
  if (!isPaperChatBaseUrlOverrideAllowed() || !getPaperChatBaseUrlOverride()) {
    return;
  }

  const previousBaseUrl = getPaperChatSiteBaseUrl();
  clearPref("paperchatBaseUrlOverride");
  if (getPaperChatSiteBaseUrl() === previousBaseUrl) {
    syncPaperChatBaseUrlDebugUI(doc);
  } else {
    applyPaperChatServiceChange(doc);
  }
}

/**
 * Populate PaperChat tier and override dropdowns from the key/routing intersection.
 */
export function populatePaperchatModels(
  doc: Document,
  models?: string[],
  saveToCache: boolean = false,
): void {
  const providerManager = getProviderManager();
  const tierSelect = doc.getElementById(
    "pref-paperchat-tier",
  ) as unknown as XULMenuListElement | null;

  if (!tierSelect) {
    return;
  }

  const chatModels = getSelectablePaperchatModels(models);

  if (saveToCache && models) {
    setPref("paperchatModelsCache", JSON.stringify(models));
    setPaperchatChatModelsCache(chatModels);
    providerManager.updateProviderConfig("paperchat", {
      availableModels: chatModels,
    });
  }

  const state = loadTierState();
  tierSelect.value = state.selectedTier;
  const tierPools = deriveTierPools(
    chatModels,
    getModelRatios(),
    getModelRoutingMeta(),
  );
  // Routes the admin marked as purchase-only and this account does not have:
  // the relay already leaves out everything the account's group cannot use, so
  // a declared route missing from the key's list is one a purchase is meant to
  // add.
  // Bucketed by the tier the routing config gives them, so a lock sits exactly
  // where the model appears once the account has it.
  const lockedModels = getMissingUpgradeModels(
    getUpgradeOnlyPaperchatModels(),
    models ?? getPaperchatKeyModels(),
  );
  const lockedTierPools = deriveTierPools(
    lockedModels,
    getModelRatios(),
    getModelRoutingMeta(),
  );
  state.selectedTier = syncTierSelectorVisibility(doc, tierPools);
  syncTierSelectorLabels(doc);
  syncTierPromoNote(doc);

  for (const tier of PAPERCHAT_TIERS) {
    populateTierOverridePopup(
      doc,
      tier,
      tierPools[tier],
      state,
      lockedTierPools[tier],
    );
  }
}

/**
 * Save PaperChat provider settings
 */
export function savePaperchatConfig(doc: Document): void {
  const providerManager = getProviderManager();

  const tierSelect = doc.getElementById(
    "pref-paperchat-tier",
  ) as unknown as XULMenuListElement | null;
  const temperatureEl = doc.getElementById(
    "pref-paperchat-temperature",
  ) as HTMLInputElement;
  const systemPromptEl = doc.getElementById(
    "pref-paperchat-systemprompt",
  ) as HTMLTextAreaElement;

  const state = loadTierState();
  const availableModels = getSelectablePaperchatModels();
  const tierPools = deriveTierPools(
    availableModels,
    getModelRatios(),
    getModelRoutingMeta(),
  );
  const visibleTiers = getAvailablePaperChatTiers(tierPools);
  const selectedTier = tierSelect?.value as PaperChatTier | "";
  state.selectedTier =
    selectedTier && visibleTiers.includes(selectedTier)
      ? selectedTier
      : (getFallbackPaperChatTier(tierPools) ?? "paperchat-pro");

  for (const tier of PAPERCHAT_TIERS) {
    const select = doc.getElementById(
      TIER_MODEL_SELECTORS[tier],
    ) as unknown as XULMenuListElement | null;
    const value = select?.value || "auto";
    state.tiers[tier] =
      value === "auto"
        ? { mode: "auto", modelId: null }
        : { mode: "manual", modelId: value };
  }

  saveTierState(state);
  const resolvedDefaultModel = resolveSelectedTierModel(
    state,
    availableModels,
    getModelRatios(),
    undefined,
    getModelRoutingMeta(),
  ).modelId;
  providerManager.updateProviderConfig("paperchat", {
    defaultModel: resolvedDefaultModel || undefined,
    temperature: parseFloat(temperatureEl?.value) || 0.7,
    systemPrompt: systemPromptEl?.value || "",
  });
}

/**
 * Bind PaperChat panel events
 */
export function bindPaperchatEvents(
  doc: Document,
  onRefreshModels: () => Promise<void>,
): void {
  for (const id of TIER_SELECTOR_IDS) {
    const select = doc.getElementById(
      id,
    ) as unknown as XULMenuListElement | null;
    select?.addEventListener("command", function () {
      savePaperchatConfig(doc);
      // The free / discounted caveat follows the selection.
      syncTierPromoNote(doc);
    });
  }

  for (const id of PAPERCHAT_CONFIG_INPUT_IDS) {
    const input = doc.getElementById(id) as HTMLElement | null;
    input?.addEventListener("blur", function () {
      savePaperchatConfig(doc);
    });
  }

  // PaperChat refresh models button
  const paperchatRefreshBtn = doc.getElementById(
    "pref-paperchat-refresh-models",
  );
  ztoolkit.log(
    "[Preferences] paperchatRefreshBtn element:",
    paperchatRefreshBtn ? "found" : "NOT FOUND",
  );
  paperchatRefreshBtn?.addEventListener("click", async () => {
    ztoolkit.log("[Preferences] Refresh models button clicked");
    await onRefreshModels();
  });

  const noticeDebugApplyBtn = doc.getElementById(
    "pref-paperchat-notice-debug-apply",
  ) as HTMLButtonElement | null;
  const noticeDebugClearBtn = doc.getElementById(
    "pref-paperchat-notice-debug-clear",
  ) as HTMLButtonElement | null;
  const noticeDebugInput = doc.getElementById(
    "pref-paperchat-notice-debug-input",
  ) as HTMLTextAreaElement | null;
  const baseUrlDebugApplyBtn = doc.getElementById(
    "pref-paperchat-baseurl-debug-apply",
  ) as HTMLButtonElement | null;
  const baseUrlDebugClearBtn = doc.getElementById(
    "pref-paperchat-baseurl-debug-clear",
  ) as HTMLButtonElement | null;
  const baseUrlDebugInput = doc.getElementById(
    "pref-paperchat-baseurl-debug-input",
  ) as HTMLInputElement | null;

  noticeDebugApplyBtn?.addEventListener("click", () => {
    const content = noticeDebugInput?.value || "";
    const applied = setPaperChatNoticeDebugOverride(content);
    if (!applied) {
      clearPaperChatNoticeDebugOverride();
    }
    renderPaperChatNotice(doc);
    syncPaperChatNoticeDebugUI(doc);
  });

  noticeDebugClearBtn?.addEventListener("click", () => {
    clearPaperChatNoticeDebugOverride();
    renderPaperChatNotice(doc);
    syncPaperChatNoticeDebugUI(doc);
  });

  baseUrlDebugApplyBtn?.addEventListener("click", () => {
    applyPaperChatBaseUrlOverride(doc, baseUrlDebugInput?.value || "");
  });

  baseUrlDebugClearBtn?.addEventListener("click", () => {
    clearPaperChatBaseUrlOverride(doc);
  });
}
