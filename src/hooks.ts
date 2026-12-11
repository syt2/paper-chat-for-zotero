import { getString, initLocale } from "./utils/locale";
import {
  registerPrefsScripts,
  togglePaperChatNoticeUI,
} from "./modules/preferences";
import { createZToolkit } from "./utils/ztoolkit";
import {
  registerToolbarButton,
  stopChatSearchBackfillForShutdown,
  unregisterChatPanel,
  togglePanel,
  openPresentationForItem,
  focusRunningPresentationTask,
} from "./modules/ui";
import { getAuthManager, destroyAuthManager } from "./modules/auth";
import { destroyProviderManager } from "./modules/providers";
import { syncPaperChatEndpoints } from "./modules/providers/PaperChatEndpointSync";
import { resetPaperChatNoticeCache } from "./modules/providers/PaperChatNoticeService";
import { resetPaperChatAnnouncementsCache } from "./modules/providers/PaperChatAnnouncementsService";
import {
  initAISummary,
  getAISummaryManager,
  initAISummaryService,
  destroyAISummaryService,
  getAISummaryService,
  openTaskWindow,
} from "./modules/ai-summary";
import {
  destroyRAGService,
  destroyVectorStore,
  destroyEmbeddingProviderFactory,
  destroyLibrarySummaryIndex,
} from "./modules/embedding";
import {
  getStorageDatabase,
  destroyStorageDatabase,
} from "./modules/chat/db/StorageDatabase";
import { destroyPdfToolManager } from "./modules/chat/pdf-tools";
import { checkAndMigrateToV3 } from "./modules/chat/migration/migrateToSQLite";
import { destroyMemoryStores } from "./modules/chat/memory/MemoryStore";
import {
  destroyMemoryIndexers,
  getMemoryIndexer,
} from "./modules/chat/memory/MemoryIndexer";
import { getTaskManager } from "./modules/chat/task-manager";
import {
  ANALYTICS_EVENTS,
  destroyAnalyticsService,
  getAnalyticsService,
  refreshAnalyticsEndpoint,
} from "./modules/analytics";
import {
  destroyReadingLoopService,
  initReadingLoopService,
} from "./modules/reading-loop";
import {
  startSelfUpdateScheduler,
  stopSelfUpdateScheduler,
} from "./utils/selfUpdate";
import {
  registerReaderChatEntries,
  unregisterReaderChatEntries,
} from "./modules/ui/ReaderChatEntry";
import {
  registerLibraryChatScopeMenus,
  unregisterLibraryChatScopeMenus,
} from "./modules/ui/LibraryChatScope";
import {
  canLaunchChatPresentationForItem,
  createChatPresentationToolLaunchSession,
  registerPresentationEntryMenu,
  registerPresentationTaskFocusHandler,
  unregisterPresentationEntryMenu,
  unregisterPresentationTaskFocusHandler,
} from "./modules/presentation/PresentationEntry";
import {
  registerPresentationChatLaunchBridge,
  unregisterPresentationChatLaunchBridge,
} from "./modules/presentation/PresentationChatLaunchBridge";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();

  // Register preference pane first — must not be blocked by storage/migration errors
  Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    id: "paperchat-prefpane",
    src: rootURI + "content/preferences.xhtml",
    label: getString("prefs-title"),
    image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.svg`,
  });

  // Initialize StorageDatabase + run migration
  // Wrapped in try/catch so that DB failure on Windows does not block UI registration
  let storageInitialized = false;
  try {
    await getStorageDatabase().init();
    await checkAndMigrateToV3();
    // Sweep up tasks that were running when the app last closed. Running here
    // (not in ChatManager.init) guarantees recovery even if the user never
    // opens the chat panel this session.
    try {
      await getTaskManager().recoverInterruptedTasks();
    } catch (recoverErr) {
      ztoolkit.log("[Startup] Task recovery failed:", recoverErr);
    }
    storageInitialized = true;
  } catch (error) {
    ztoolkit.log(
      "[Startup] StorageDatabase init failed (will retry on first use):",
      error,
    );
  }

  // Initialize auth manager (restores persisted state & cookies from current host)
  const authManager = getAuthManager();

  // Sync dynamic PaperChat & Analytics endpoints before startup network calls
  try {
    await syncPaperChatEndpoints({
      onSiteBaseUrlChanged: (previousBaseUrl) => {
        authManager.migratePaperChatBaseUrl(previousBaseUrl);
        resetPaperChatNoticeCache();
        resetPaperChatAnnouncementsCache();
      },
      onAnalyticsHostChanged: () => {
        refreshAnalyticsEndpoint();
      },
    });
  } catch (error) {
    ztoolkit.log("[Startup] PaperChat endpoint sync failed:", error);
  }

  if (storageInitialized) {
    // Kick off memory embedding check after DB and endpoint sync are ready (fire-and-forget)
    getMemoryIndexer()
      .checkAndReindex()
      .catch((err) => {
        ztoolkit.log("[Startup] Memory reindex failed:", err);
      });
  }

  await authManager.initialize();

  // Initialize AISummary
  try {
    await initAISummary();
    initAISummaryService();
    getAISummaryService().setOnOpenTaskWindow(openTaskWindow);
  } catch (error) {
    ztoolkit.log("[Startup] AISummary init failed:", error);
  }

  try {
    initReadingLoopService();
  } catch (error) {
    ztoolkit.log("[Startup] Reading Loop init failed:", error);
  }

  // Register UI (toolbar button, menus) — must always run
  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  addon.data.initialized = true;
  getAnalyticsService().track(ANALYTICS_EVENTS.pluginStarted, {
    startup_mode: "normal",
  });
  startSelfUpdateScheduler();
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  addon.data.ztoolkit = createZToolkit();

  win.MozXULElement.insertFTLIfNeeded(
    `${addon.data.config.addonRef}-mainWindow.ftl`,
  );

  // Register stylesheet
  const doc = win.document;
  const styles = ztoolkit.UI.createElement(doc, "link", {
    properties: {
      type: "text/css",
      rel: "stylesheet",
      href: `chrome://${addon.data.config.addonRef}/content/zoteroPane.css`,
    },
  });
  doc.documentElement?.appendChild(styles);

  // Register toolbar button for chat panel
  try {
    registerToolbarButton();
  } catch (error) {
    ztoolkit.log("Failed to register toolbar button:", error);
  }

  // Register AISummary menus (must be after createZToolkit)
  getAISummaryService().registerMenus();

  // Register reader-side chat entry points (selection popup + annotation menu)
  registerReaderChatEntries();
  registerLibraryChatScopeMenus();
  registerPresentationChatLaunchBridge({
    canLaunch: canLaunchChatPresentationForItem,
    createSession: createChatPresentationToolLaunchSession,
  });
  registerPresentationEntryMenu(openPresentationForItem);
  registerPresentationTaskFocusHandler((item, location) => {
    void focusRunningPresentationTask(
      item,
      "presentation_button",
      location.sessionId,
      location.assistantMessageId,
    );
  });

  // Register Chat Panel menu in Tools menu
  ztoolkit.Menu.register("menuTools", {
    tag: "menuitem",
    id: "paperchat-chat-menuitem",
    label: getString("chat-menu-open"),
    icon: `chrome://${addon.data.config.addonRef}/content/icons/favicon.svg`,
    commandListener: () => {
      togglePanel("menu");
    },
  });
}

async function onMainWindowUnload(_win: Window): Promise<void> {
  ztoolkit.unregisterAll();
  addon.data.dialog?.window?.close();
}

async function onShutdown(): Promise<void> {
  stopSelfUpdateScheduler();
  ztoolkit.unregisterAll();
  ztoolkit.Menu.unregister("paperchat-chat-menuitem");
  getAISummaryService().unregisterMenus();
  unregisterReaderChatEntries();
  unregisterLibraryChatScopeMenus();
  unregisterPresentationEntryMenu();
  unregisterPresentationChatLaunchBridge();
  unregisterPresentationTaskFocusHandler();
  // Await so ChatManager.destroy() (session meta write, extraction) finishes
  // before StorageDatabase is torn down below.
  await unregisterChatPanel();
  destroyProviderManager();
  destroyAuthManager();
  // Destroy AISummary
  destroyAISummaryService();
  getAISummaryManager().destroy();
  destroyReadingLoopService();
  // Destroy Embedding/RAG
  destroyLibrarySummaryIndex();
  destroyRAGService();
  destroyEmbeddingProviderFactory();
  await destroyVectorStore();
  // Destroy Memory stores
  destroyMemoryStores();
  destroyMemoryIndexers();
  // Destroy PdfToolManager (clears in-memory paper structure cache)
  destroyPdfToolManager();
  // Destroy StorageDatabase
  await destroyStorageDatabase();
  await destroyAnalyticsService();
  addon.data.dialog?.window?.close();
  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

async function onAppShutdown(): Promise<void> {
  // Full UI/service teardown during APP_SHUTDOWN can add work to Zotero's own
  // shutdown path. Stop DB-backed background work, then close only connections
  // that would otherwise block shutdown.
  try {
    await stopChatSearchBackfillForShutdown();
  } catch (error) {
    ztoolkit.log("[Shutdown] Failed to stop chat search backfill:", error);
  }

  try {
    destroyLibrarySummaryIndex();
  } catch (error) {
    ztoolkit.log("[Shutdown] Failed to stop LibrarySummaryIndex:", error);
  }

  try {
    await destroyVectorStore();
  } catch (error) {
    ztoolkit.log("[Shutdown] Failed to close VectorStore:", error);
  }

  try {
    await destroyStorageDatabase();
  } catch (error) {
    ztoolkit.log("[Shutdown] Failed to close StorageDatabase:", error);
  }
}

/**
 * Preference UI events dispatcher
 */
async function onPrefsEvent(type: string, data: { [key: string]: unknown }) {
  switch (type) {
    case "load":
      registerPrefsScripts(data.window as Window);
      break;
    case "paperchat-notice-toggle":
      togglePaperChatNoticeUI(data.window as Window);
      break;
    default:
      return;
  }
}

export default {
  onStartup,
  onShutdown,
  onAppShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
