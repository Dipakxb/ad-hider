// Service worker for Ad Hider (Manifest V3)
const SESSION_TRASHED_KEY = "sessionTrashedIds";

const SUPPORTED_URL_PATTERNS = [
  "*://*.olx.in/*",
  "*://*.olx.com.pk/*",
  "*://*.olx.pl/*",
  "*://*.olx.com.br/*",
  "*://*.olx.ua/*",
  "*://*.olx.co.za/*",
  "*://*.olx.pt/*",
  "*://*.olx.ro/*",
  "*://*.olx.bg/*",
  "*://*.facebook.com/*"
];

function isSupportedTabUrl(url) {
  if (!url) return false;
  return url.includes("olx.") || url.includes("facebook.com");
}

async function ensureContentScriptInTab(tabId) {
  if (!tabId) return;
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "GET_CONTROLS_STATE" });
    if (res && typeof res.controlsVisible === "boolean") return;
  } catch {
    // Not injected yet — proceed to inject below
  }
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content/content.css"]
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/content.js"]
    });
  } catch {
    // Restricted or loading tab, safe to ignore
  }
}

async function injectIntoOpenSupportedTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: SUPPORTED_URL_PATTERNS });
    const eligible = tabs.filter((tab) => {
      if (!tab.id || tab.discarded || tab.status === "unloaded") return false;
      const u = (tab.url || "").toLowerCase();
      if (u.includes("facebook.com") && !u.includes("/marketplace")) return false;
      return true;
    });
    await Promise.allSettled(eligible.map((tab) => ensureContentScriptInTab(tab.id)));
  } catch {
    // Ignored
  }
}

async function getSessionTrashedList() {
  const [sessionData, localData] = await Promise.all([
    chrome.storage.session.get([SESSION_TRASHED_KEY]),
    chrome.storage.local.get(["hiddenAds"])
  ]);
  const hiddenAds = localData.hiddenAds || {};
  const list = Array.isArray(sessionData[SESSION_TRASHED_KEY]) ? sessionData[SESSION_TRASHED_KEY] : [];
  const filtered = list.filter((id) => Boolean(hiddenAds[id]));
  if (filtered.length !== list.length) {
    await chrome.storage.session.set({ [SESSION_TRASHED_KEY]: filtered });
  }
  return filtered;
}

async function broadcastToSupportedTabs(payload, excludeTabId = null) {
  try {
    const tabs = await chrome.tabs.query({ url: SUPPORTED_URL_PATTERNS });
    for (const tab of tabs) {
      if (tab.id && tab.id !== excludeTabId) {
        try {
          await chrome.tabs.sendMessage(tab.id, payload);
        } catch {
          // Tab might not have content script injected yet, safe to ignore
        }
      }
    }
  } catch {
    // Ignored
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  // Ensure default storage values exist and drop legacy pinnedChats if present
  const data = await chrome.storage.local.get(["hiddenAds", "blockedKeywords", "settings"]);
  const updates = {};
  
  if (!data.hiddenAds) {
    updates.hiddenAds = {}; // map of adId -> { title, price, location, url, image, timestamp }
  }
  if (!data.blockedKeywords) {
    updates.blockedKeywords = []; // array of lowercase string keywords
  }
  if (!data.settings) {
    updates.settings = {
      enabled: true,
      showToast: true,
      hideAnimation: true,
      shortcutOnly: true
    };
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }
  await chrome.storage.local.remove(["pinnedChats"]);
  await injectIntoOpenSupportedTabs();
});

chrome.runtime.onStartup.addListener(() => {
  injectIntoOpenSupportedTabs();
});

// Handle incoming messages from content scripts & popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "ENSURE_INJECTED" && message.tabId) {
    (async () => {
      await ensureContentScriptInTab(message.tabId);
      sendResponse({ status: "ok" });
    })();
    return true;
  }
  if (message.type === "UPDATE_BADGE") {
    (async () => {
      const tabId = sender.tab?.id;
      if (tabId) {
        const count = message.count || 0;
        const text = count > 0 ? String(count) : "";
        await chrome.action.setBadgeText({ tabId, text });
        await chrome.action.setBadgeBackgroundColor({ tabId, color: "#18181b" });
        if (typeof chrome.action.setBadgeTextColor === "function") {
          await chrome.action.setBadgeTextColor({ tabId, color: "#fafafa" });
        }
      }
      sendResponse({ status: "ok" });
    })();
    return true; // Keep message channel open for async response
  }

  if (message.type === "GET_SESSION_TRASHED") {
    (async () => {
      const list = await getSessionTrashedList();
      sendResponse({ sessionTrashedIds: list });
    })();
    return true;
  }

  if (message.type === "ADD_SESSION_TRASHED" && (message.adId || Array.isArray(message.adIds))) {
    (async () => {
      const incoming = Array.isArray(message.adIds)
        ? message.adIds.map((x) => String(x)).filter(Boolean)
        : [String(message.adId)];
      const sessionData = await chrome.storage.session.get([SESSION_TRASHED_KEY]);
      const list = Array.isArray(sessionData[SESSION_TRASHED_KEY]) ? sessionData[SESSION_TRASHED_KEY] : [];
      const existing = new Set(list);
      let changed = false;
      for (const id of incoming) {
        if (!existing.has(id)) {
          existing.add(id);
          list.push(id);
          changed = true;
        }
      }
      if (changed) {
        await chrome.storage.session.set({ [SESSION_TRASHED_KEY]: list });
        await broadcastToSupportedTabs(
          { type: "SESSION_TRASHED_UPDATED", sessionTrashedIds: list },
          sender.tab?.id || null
        );
      }
      sendResponse({ sessionTrashedIds: list });
    })();
    return true;
  }

  if (message.type === "REMOVE_SESSION_TRASHED" && message.adId) {
    (async () => {
      const id = String(message.adId);
      const sessionData = await chrome.storage.session.get([SESSION_TRASHED_KEY]);
      const prev = Array.isArray(sessionData[SESSION_TRASHED_KEY]) ? sessionData[SESSION_TRASHED_KEY] : [];
      const list = prev.filter((item) => item !== id);
      if (list.length !== prev.length) {
        await chrome.storage.session.set({ [SESSION_TRASHED_KEY]: list });
        await broadcastToSupportedTabs(
          { type: "SESSION_TRASHED_UPDATED", sessionTrashedIds: list },
          sender.tab?.id || null
        );
      }
      sendResponse({ sessionTrashedIds: list });
    })();
    return true;
  }

  if (message.type === "GO_BACK_TAB") {
    (async () => {
      const tabId = sender.tab?.id;
      if (tabId) {
        try {
          await chrome.tabs.goBack(tabId);
          sendResponse({ status: "ok" });
          return;
        } catch {
          // Tab might not have a back entry
        }
      }
      sendResponse({ status: "no_history" });
    })();
    return true;
  }
});

// Notify active OLX & Facebook tabs only when session trashed items are pruned due to hiddenAds removal/reset
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === "local" && changes.hiddenAds) {
    const nextHidden = changes.hiddenAds.newValue || {};
    const sessionData = await chrome.storage.session.get([SESSION_TRASHED_KEY]);
    const list = Array.isArray(sessionData[SESSION_TRASHED_KEY]) ? sessionData[SESSION_TRASHED_KEY] : [];
    const filtered = list.filter((id) => Boolean(nextHidden[id]));
    if (filtered.length !== list.length) {
      await chrome.storage.session.set({ [SESSION_TRASHED_KEY]: filtered });
      await broadcastToSupportedTabs({ type: "SESSION_TRASHED_UPDATED", sessionTrashedIds: filtered });
    }
  }
});
