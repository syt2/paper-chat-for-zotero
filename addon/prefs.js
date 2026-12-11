// API Configuration
pref("apiKey", "");
pref("baseUrl", "https://paperchat.zotero.store/v1");
pref("model", "auto-smart");
pref("maxTokens", 0);
pref("temperature", "0.7");
pref(
  "systemPrompt",
  "You are a helpful research assistant. Help the user understand and analyze academic papers and documents.",
);

pref("username", "");
pref("userDisplayName", "");
pref("loginPassword", ""); // 存储密码用于自动重新登录
pref("userId", 0);
pref("userQuotaJson", "");
pref("userSubscriptionJson", "");

// Cache
pref("paperchatModelsCache", "");
pref("paperchatChatModelsCache", "");
pref("paperchatRatiosCache", "");
pref("paperchatGroupRatiosCache", "");
pref("paperchatRoutingConfigCache", "");
pref("paperchatRoutingDefaultsCache", "");
pref("paperchatEmbeddingConfigCache", "");
pref("paperchatModelCacheClientVersion", "");
pref("paperchatTierState", "");
pref("paperchatSuppressHighTierWarning", false);
pref("paperchatPresentationSlideCount", 6);
pref("paperchatPresentationDesignSystem", "teal-green-academic-defense");
pref("reasoningEffort", "default");
pref("paperchatBaseUrlOverride", "");
pref("paperchatRemoteSiteBaseUrl", "");
pref("paperchatRemoteAnalyticsHost", "");
pref("paperchatAnnouncementState", "");

// UI Settings
pref("panelMode", "sidebar");
pref("debugContextExportEnabled", false);
pref("readerSelectionEntryEnabled", true);
pref("readingLoopEnabled", true);
pref("readingLoopHistory", "");
pref("quickPhrases", ""); // 聊天输入框的快捷短语（JSON 数组）

// Guide Settings
pref("firstInstalledVersion", "");
pref("guideStatus", 0);

// Context Management Settings
pref("contextMaxRecentPairs", 10);
pref("contextEnableSummary", true);
pref("contextAutoCompactBufferTokens", 13000);
pref("contextAutoCompactWindowTokens", 250000);

// AI Tools Settings
pref("toolPermissionDefaultModes", ""); // 各工具默认权限模式映射（JSON）
pref("webSearchProvider", "auto"); // Web 搜索后端
pref("agentMaxPlanningIterations", 30); // 单个 agent turn 的最大 planning 轮次

// Automatic uses the API translation default for PaperChat, otherwise the chat model.
pref("translationModel", "auto");

pref("translationLanguage", "auto");
