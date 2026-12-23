// Ad Hider Content Script (OLX & Facebook Marketplace) - Drag & Crush to Dumpster (Manifest V3)

(async function () {
  "use strict";

  if (window.__adHiderContentLoaded) return;
  window.__adHiderContentLoaded = true;

  const HOSTNAME = (window.location.hostname || "").toLowerCase();
  const IS_FACEBOOK = HOSTNAME === "facebook.com" || HOSTNAME.endsWith(".facebook.com");
  const IS_OLX = !IS_FACEBOOK;
  const FB_ITEM_LINK_SELECTOR = 'a[href*="/marketplace/"][href*="/item/"]';
  const SCRIPT_INSTANCE_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const HOLD_DELAY_MS = 160;
  const DRAG_THRESHOLD_PX = 8;
  const BIN_ASSET_URL = chrome.runtime.getURL("assets/dumpster.png");
  const PAPER_ASSET_URL = chrome.runtime.getURL("assets/crumpled-paper.png");
  const UNDO_ASSET_URL = chrome.runtime.getURL("assets/undo-scrap.png");
  const TRASHED_ASSET_URL = chrome.runtime.getURL("assets/trashed-label.png");
  const VACUUM_ASSET_URL = chrome.runtime.getURL("assets/vacuum.png");
  const preloadedAssetCache = [];
  let assetsPreloaded = false;

  let idlePreloadScheduled = false;

  function preloadExtensionAssets() {
    if (assetsPreloaded) return;
    assetsPreloaded = true;
    const urls = [
      TRASHED_ASSET_URL,
      PAPER_ASSET_URL,
      BIN_ASSET_URL,
      UNDO_ASSET_URL,
      VACUUM_ASSET_URL
    ];
    for (const url of urls) {
      try {
        const img = new Image();
        img.decoding = "async";
        img.loading = "lazy";
        img.src = url;
        preloadedAssetCache.push(img);
      } catch {
        // Ignore
      }
    }
  }

  function scheduleIdleAssetPreload() {
    if (assetsPreloaded || idlePreloadScheduled) return;
    idlePreloadScheduled = true;
    setTimeout(() => {
      if (!isSiteActive()) {
        idlePreloadScheduled = false;
        return;
      }
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(() => preloadExtensionAssets(), { timeout: 5000 });
      } else {
        preloadExtensionAssets();
      }
    }, 1800);
  }

  let hiddenAds = {};
  let blockedKeywords = [];
  let settings = { enabled: true, showToast: true, hideAnimation: true, shortcutOnly: false };
  let controlsVisible = true;
  let extensionBooted = false;
  let isScanning = false;
  let scanPending = false;
  let filterRevision = 1;
  let persistHiddenTimer = null;
  let pendingLocalHiddenWrites = 0;

  function schedulePersistHiddenAds() {
    if (persistHiddenTimer) clearTimeout(persistHiddenTimer);
    persistHiddenTimer = setTimeout(async () => {
      persistHiddenTimer = null;
      pendingLocalHiddenWrites += 1;
      try {
        await chrome.storage.local.set({ hiddenAds });
      } catch {
        // Ignore
      } finally {
        setTimeout(() => {
          pendingLocalHiddenWrites = Math.max(0, pendingLocalHiddenWrites - 1);
        }, 120);
      }
    }, 160);
  }

  function flushPersistHiddenAdsSync() {
    if (!persistHiddenTimer) return;
    clearTimeout(persistHiddenTimer);
    persistHiddenTimer = null;
    pendingLocalHiddenWrites += 1;
    chrome.storage.local.set({ hiddenAds }).finally(() => {
      pendingLocalHiddenWrites = Math.max(0, pendingLocalHiddenWrites - 1);
    });
  }

  window.addEventListener("pagehide", flushPersistHiddenAdsSync, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPersistHiddenAdsSync();
  });

  const cardDetailsMap = new Map();
  let undoStack = [];
  const sessionTrashedIds = new Set();
  let activeDrag = null;
  let activeVacuum = null;
  let suppressClickUntil = 0;
  let binHideTimer = null;

  function suppressClicksFor(ms = 220) {
    suppressClickUntil = performance.now() + ms;
  }

  function clearSuppressedClicks() {
    suppressClickUntil = 0;
  }

  const CRUSH_SPARKS_SVG = `
    <svg class="olx-wad-sparks" viewBox="-40 -40 280 280" aria-hidden="true">
      <line x1="-14" y1="30" x2="10" y2="46" />
      <line x1="214" y1="26" x2="188" y2="46" />
      <line x1="-16" y1="168" x2="12" y2="150" />
      <line x1="216" y1="170" x2="186" y2="150" />
      <line x1="100" y1="-22" x2="100" y2="2" />
      <line x1="100" y1="198" x2="100" y2="222" />
    </svg>
  `;

  // 1. Initialize data from chrome.storage (never block startup waiting on MV3 service worker wake-up)
  function fetchSessionTrashedFromBackground() {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 1500);
      try {
        chrome.runtime.sendMessage({ type: "GET_SESSION_TRASHED" }, (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError || !res || !Array.isArray(res.sessionTrashedIds)) {
            resolve(null);
            return;
          }
          resolve(res.sessionTrashedIds);
        });
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  function syncSessionTrashedAsync() {
    fetchSessionTrashedFromBackground().then((sharedSessionList) => {
      if (!Array.isArray(sharedSessionList)) return;
      const preservePending = Boolean(persistHiddenTimer || pendingLocalHiddenWrites > 0);
      const pendingLocal = preservePending ? Array.from(sessionTrashedIds).filter((id) => Boolean(hiddenAds[id])) : [];
      sessionTrashedIds.clear();
      for (const id of sharedSessionList) {
        if (hiddenAds[id]) sessionTrashedIds.add(String(id));
      }
      for (const id of pendingLocal) {
        sessionTrashedIds.add(String(id));
      }
      if (extensionBooted && isSiteActive()) {
        updateTrashedCounter();
      }
    });
  }

  function notifySessionTrashed(type, adIdOrIds) {
    try {
      const payload = Array.isArray(adIdOrIds)
        ? { type, adIds: adIdOrIds.map((id) => String(id)) }
        : { type, adId: String(adIdOrIds) };
      chrome.runtime.sendMessage(payload, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore
    }
  }

  async function loadStorageData(syncSession = true) {
    const data = await chrome.storage.local.get(["hiddenAds", "blockedKeywords", "settings"]);
    hiddenAds = data.hiddenAds || {};
    blockedKeywords = (data.blockedKeywords || []).map((k) => k.toLowerCase().trim()).filter(Boolean);
    settings = Object.assign({ enabled: true, showToast: true, hideAnimation: true, shortcutOnly: false }, data.settings || {});
    undoStack = undoStack.filter((entry) => Boolean(hiddenAds[entry.id]));

    for (const id of Array.from(sessionTrashedIds)) {
      if (!hiddenAds[id]) sessionTrashedIds.delete(id);
    }
    if (syncSession && isSiteActive()) {
      syncSessionTrashedAsync();
    }
    if (extensionBooted) {
      applyActiveState();
    }
  }

  function applyActiveState() {
    if (!settings.enabled || !controlsVisible || !isSiteActive()) {
      cancelActiveDrag(true);
      stopVacuumMode(true);
      hideBin(0);
      document.documentElement.classList.add("olx-hider-paused");
    } else {
      document.documentElement.classList.remove("olx-hider-paused");
    }
    if (extensionBooted) {
      updateUndoButton();
    }
  }

  function toggleControlsVisibility(forceState = null) {
    controlsVisible = forceState !== null ? forceState : !controlsVisible;
    applyActiveState();
  }

  // 2. Site routing & fast zero-reflow ID lookup / lazy listing detail extraction
  function isFacebookMarketplaceRoute() {
    if (!IS_FACEBOOK) return false;
    const path = (window.location.pathname || "").toLowerCase();
    if (!/^\/marketplace(?:\/|$)/i.test(path)) return false;
    if (/^\/marketplace\/(inbox|notifications)(?:\/|$)/i.test(path)) return false;
    return true;
  }

  function isSiteActive() {
    return IS_OLX || isFacebookMarketplaceRoute();
  }

  let cachedDarkMode = false;
  let cachedDarkModeAt = -99999;

  function isPageDarkMode() {
    const root = document.documentElement;
    if (root.classList.contains("__fb-dark-mode")) return true;
    if (root.classList.contains("__fb-light-mode")) return false;
    const now = performance.now();
    if (now - cachedDarkModeAt < 2500) return cachedDarkMode;
    cachedDarkModeAt = now;

    const targets = [document.body, root].filter(Boolean);
    for (const el of targets) {
      const bg = window.getComputedStyle(el).backgroundColor;
      const match = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
      if (match) {
        const alpha = match[4] !== undefined ? parseFloat(match[4]) : 1;
        if (alpha > 0.1) {
          const lum = 0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3]);
          cachedDarkMode = lum < 128;
          return cachedDarkMode;
        }
      }
    }
    cachedDarkMode = false;
    return false;
  }

  function extractFbItemIdFromHref(href) {
    const match = (href || "").match(/\/marketplace\/(?:[^/?#]+\/)?item\/(\d+)/i);
    return match ? match[1] : null;
  }

  // Strictly O(1) bounded subtree probe (visits at most maxNodes elements; NEVER runs unbounded querySelectorAll on large containers)
  function findFbItemLinksBounded(root, maxLinks = 2, maxNodes = 44, excludeSubtree = null) {
    const foundLinks = [];
    const seenIds = new Set();
    const stack = [root];
    let visited = 0;

    while (stack.length > 0 && visited < maxNodes) {
      const node = stack.pop();
      if (!node || node === excludeSubtree || !(node instanceof Element)) continue;
      visited += 1;

      if (node.tagName === "A") {
        const href = node.getAttribute("href") || "";
        if (href.includes("/marketplace/") && href.includes("/item/")) {
          const id = extractFbItemIdFromHref(href);
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            foundLinks.push({ link: node, id });
            if (seenIds.size >= maxLinks) {
              return { links: foundLinks, ids: seenIds, hitLimit: false };
            }
          }
        }
      }

      const children = node.children;
      if (children.length > 10) {
        return { links: foundLinks, ids: seenIds, hitLimit: true };
      }
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }

    return { links: foundLinks, ids: seenIds, hitLimit: visited >= maxNodes };
  }

  function hasDirectLandmarkChild(parent) {
    const children = parent.children;
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      const tag = ch.tagName;
      if (tag === "HEADER" || tag === "NAV") return true;
      const role = ch.getAttribute("role");
      if (role === "banner" || role === "search" || role === "navigation") return true;
    }
    return false;
  }

  function countDistinctFbItemIds(container, maxCount = 2) {
    const res = findFbItemLinksBounded(container, maxCount, 90, null);
    return res.hitLimit && res.ids.size === 0 ? maxCount : res.ids.size;
  }

  function getCardLink(card) {
    const sel = IS_FACEBOOK ? FB_ITEM_LINK_SELECTOR : 'a[href*="/item/"]';
    if (card.matches(sel)) return card;
    return card.querySelector(sel) || card.closest(sel);
  }

  function extractAdIdFromCard(card) {
    if (card.dataset.olxAdId) return card.dataset.olxAdId;
    const link = getCardLink(card);
    if (!link) return null;

    const href = link.getAttribute("href") || "";
    if (IS_FACEBOOK) {
      const fbId = extractFbItemIdFromHref(href);
      return fbId ? `fb_${fbId}` : null;
    }
    const idMatch = href.match(/iid-(\d+)/) || href.match(/-(\d+)(?:\?|$)/);
    return idMatch ? idMatch[1] : (href.split("?")[0].replace(/\/+$/, "") || null);
  }

  function isItemPage() {
    if (!isSiteActive()) return false;
    const path = window.location.pathname || "";
    return IS_FACEBOOK ? /\/marketplace\/(?:[^/?#]+\/)?item\/\d+/i.test(path) : /\/item\//i.test(path);
  }

  function findItemPageRoot() {
    if (IS_FACEBOOK) {
      const dialogs = document.querySelectorAll('[role="dialog"]');
      const minModalW = Math.min(560, window.innerWidth * 0.55);
      for (const dlg of dialogs) {
        if (dlg.id?.startsWith("olx-hider")) continue;
        const label = (dlg.getAttribute("aria-label") || "").toLowerCase();
        if (label.includes("messenger") || label.includes("chat") || label.includes("notification")) continue;
        const r = dlg.getBoundingClientRect();
        if (r.width >= minModalW && r.height >= 280 && dlg.querySelector("img, h1")) {
          return dlg;
        }
      }
      const fbMain = document.querySelector('[role="main"]') || document.querySelector("main");
      if (fbMain && !fbMain.id?.startsWith("olx-hider") && countDistinctFbItemIds(fbMain, 3) <= 1) {
        return fbMain;
      }
      return null;
    }

    const candidates = [
      document.querySelector("main"),
      document.querySelector('[data-aut-id="item-page"]'),
      document.querySelector('[role="main"]')
    ].filter(Boolean);

    for (const el of candidates) {
      if (!el.id?.startsWith("olx-hider") && !el.querySelector("header")) {
        return el;
      }
    }
    return candidates[0] || null;
  }

  function extractCurrentPageAdDetails() {
    const path = window.location.pathname || "";

    if (IS_FACEBOOK) {
      const fbId = extractFbItemIdFromHref(path);
      if (!fbId) return null;
      const adId = `fb_${fbId}`;
      const root = findItemPageRoot() || document.body;
      const titleEl = root ? root.querySelector("h1") : document.querySelector("h1");
      const rawDocTitle = (document.title || "")
        .replace(/^\(\d+\)\s*/, "")
        .replace(/\s*[-|]\s*Facebook.*$/i, "")
        .replace(/^Marketplace\s*[-–|]\s*/i, "")
        .trim();
      const title = (titleEl?.innerText || rawDocTitle || "Marketplace Listing").trim();

      let price = "";
      let location = "";
      if (root) {
        const nodes = root.querySelectorAll("span, div");
        for (let i = 0; i < Math.min(nodes.length, 200); i++) {
          const t = (nodes[i].innerText || "").trim();
          if (!t || t.includes("\n")) continue;
          if (!price && t.length < 36 && (/^[₹$£€]/.test(t) || /^(?:Rs\.?|INR)\s*[\d,]/i.test(t) || /^free$/i.test(t))) {
            price = t;
            continue;
          }
          if (!location && /listed\b/i.test(t) && t.length < 80) {
            const locMatch = t.match(/\bin\s+(.+)$/i);
            if (locMatch) location = locMatch[1].trim();
          }
        }
      }

      let image = "";
      if (root) {
        const imgs = root.querySelectorAll("img");
        for (const img of imgs) {
          const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
          if (!src || src.startsWith("chrome-extension://") || src.startsWith("data:") || src.includes("emoji.php")) continue;
          const r = img.getBoundingClientRect();
          if (r.width >= 100 && r.height >= 80) {
            image = src;
            break;
          }
        }
      }

      return {
        id: adId,
        title,
        price: price || "Price not listed",
        location: location || "Marketplace",
        url: `https://www.facebook.com/marketplace/item/${fbId}/`,
        image,
        timestamp: Date.now()
      };
    }

    const idMatch = path.match(/iid-(\d+)/) || path.match(/-(\d+)(?:\/|$)/);
    const adId = idMatch ? idMatch[1] : path.replace(/\/+$/, "");
    if (!adId) return null;

    const titleEl = document.querySelector('[data-aut-id="itemTitle"], h1');
    const rawDocTitle = (document.title || "").replace(/\s*[-|]\s*OLX.*$/i, "").trim();
    const title = (titleEl?.innerText || rawDocTitle || "OLX Listing").trim();

    const priceEl = document.querySelector('[data-aut-id="itemPrice"]');
    let price = (priceEl?.innerText || "").trim();
    const root = findItemPageRoot() || document.body;
    if (!price && root) {
      const nodes = root.querySelectorAll("span, div, p");
      for (let i = 0; i < Math.min(nodes.length, 160); i++) {
        const t = (nodes[i].textContent || "").trim();
        if (t.length > 1 && t.length < 32 && (t.includes("₹") || /^Rs\.?\s*\d/i.test(t))) {
          price = t;
          break;
        }
      }
    }

    const locEl = document.querySelector('[data-aut-id="item-location"], [data-aut-id="location"]');
    const location = (locEl?.innerText || "").trim() || "India";

    let image = "";
    if (root) {
      const imgs = root.querySelectorAll("img");
      for (const img of imgs) {
        const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
        if (!src || src.startsWith("chrome-extension://") || src.startsWith("data:")) continue;
        const r = img.getBoundingClientRect();
        if (r.width >= 100 && r.height >= 80) {
          image = src;
          break;
        }
      }
    }

    return {
      id: String(adId),
      title,
      price: price || "Price not listed",
      location,
      url: window.location.href,
      image,
      timestamp: Date.now()
    };
  }

  const resolvedCardCache = new WeakMap();

  function resolveCardContainer(el) {
    if (!el || !(el instanceof Element)) return null;
    if (el.dataset.olxItemPage === "true" || el.closest('[data-olx-item-page="true"]')) return null;

    const alreadyWired = el.closest('[data-olx-wired="true"]');
    if (alreadyWired && alreadyWired.dataset.olxItemPage !== "true") {
      return alreadyWired;
    }

    if (resolvedCardCache.has(el)) {
      const cached = resolvedCardCache.get(el);
      if (cached === null) return null;
      if (cached && cached.isConnected && cached.dataset.olxItemPage !== "true") {
        return cached;
      }
      resolvedCardCache.delete(el);
    }

    if (IS_FACEBOOK) {
      let link = el.matches(FB_ITEM_LINK_SELECTOR) ? el : el.closest(FB_ITEM_LINK_SELECTOR);

      // Bounded check for small sibling hover overlays inside a single FB card (never scans large containers)
      if (!link && el.childElementCount <= 4) {
        const innerProbe = findFbItemLinksBounded(el, 2, 28, null);
        if (!innerProbe.hitLimit && innerProbe.links.length === 1) {
          link = innerProbe.links[0].link;
        }
      }
      if (!link) {
        let prev = el;
        let anc = el.parentElement;
        for (let step = 0; step < 8 && anc && anc !== document.body; step++) {
          if (anc.childElementCount > 4) break;
          if (anc.matches("main, [role='main'], [role='dialog'], [role='feed'], nav, header")) break;
          const probe = findFbItemLinksBounded(anc, 2, 36, null);
          if (probe.hitLimit || probe.ids.size > 1) break;
          if (probe.links.length === 1) {
            link = probe.links[0].link;
            break;
          }
          prev = anc;
          anc = anc.parentElement;
          void prev;
        }
      }

      if (!link) {
        resolvedCardCache.set(el, null);
        return null;
      }

      if (resolvedCardCache.has(link)) {
        const cachedFromLink = resolvedCardCache.get(link);
        if (cachedFromLink === null) {
          resolvedCardCache.set(el, null);
          return null;
        }
        if (cachedFromLink && cachedFromLink.isConnected) {
          resolvedCardCache.set(el, cachedFromLink);
          return cachedFromLink;
        }
      }

      const itemId = extractFbItemIdFromHref(link.getAttribute("href") || "");
      if (!itemId || link.closest('nav, header, [role="navigation"], [role="banner"], [role="search"]')) {
        resolvedCardCache.set(link, null);
        resolvedCardCache.set(el, null);
        return null;
      }

      const linkRect = link.getBoundingClientRect();
      const hasLinkBox = linkRect.width > 20 && linkRect.height > 20;
      const maxCardW = hasLinkBox ? Math.min(540, Math.max(linkRect.width * 1.4 + 48, 360)) : 480;
      const maxCardH = hasLinkBox ? Math.min(720, Math.max(linkRect.height * 1.5 + 64, 480)) : 640;

      let current = link;
      let bestCard = link;
      for (let depth = 0; depth < 12; depth++) {
        const parent = current.parentElement;
        if (
          !parent ||
          parent.childElementCount > 4 ||
          parent.matches("main, [role='main'], body, html, [role='dialog'], [role='feed'], ul, ol, section") ||
          parent.id?.startsWith("olx-hider") ||
          hasDirectLandmarkChild(parent)
        ) {
          break;
        }
        // Only inspect sibling branches of `current` with a strict 36-node cap
        let siblingHasOtherCardOrHugeTree = false;
        const pChildren = parent.children;
        for (let cIdx = 0; cIdx < pChildren.length; cIdx++) {
          const sib = pChildren[cIdx];
          if (sib === current) continue;
          const sibProbe = findFbItemLinksBounded(sib, 2, 36, null);
          if (sibProbe.hitLimit) {
            siblingHasOtherCardOrHugeTree = true;
            break;
          }
          for (const id of sibProbe.ids) {
            if (id !== itemId) {
              siblingHasOtherCardOrHugeTree = true;
              break;
            }
          }
          if (siblingHasOtherCardOrHugeTree) break;
        }
        if (siblingHasOtherCardOrHugeTree) {
          break;
        }

        // Strict single-card geometric guard: NEVER climb into a grid row or feed wrapper (e.g. 960x1600)
        // even when only 1 card has streamed in so far or siblings are shimmer skeletons!
        const pRect = parent.getBoundingClientRect();
        if (pRect.width > maxCardW || pRect.height > maxCardH) {
          break;
        }
        if (pRect.width === 0 && pRect.height === 0) {
          // Only query getComputedStyle on 0x0 wrappers (handles display:contents without forcing style on every node)
          if (window.getComputedStyle(parent).display === "contents") {
            current = parent;
            continue;
          }
          break;
        }
        current = parent;
        bestCard = parent;
      }

      if (hasLinkBox) {
        resolvedCardCache.set(link, bestCard);
        resolvedCardCache.set(el, bestCard);
      }
      return bestCard;
    }

    const explicitBox = el.closest('li[data-aut-id*="itemBox"], [data-aut-id*="itemBox"]');
    if (explicitBox) {
      if (
        explicitBox.dataset.olxItemPage === "true" ||
        explicitBox.matches("main, [role='main'], body, ul, ol") ||
        explicitBox.querySelector('[data-aut-id="btnLoadMore"]')
      ) {
        resolvedCardCache.set(el, null);
        return null;
      }
      resolvedCardCache.set(el, explicitBox);
      return explicitBox;
    }

    const olxLink = el.matches('a[href*="/item/"]') ? el : el.closest('a[href*="/item/"]');
    if (olxLink) {
      const parentLi = olxLink.closest("li");
      if (
        parentLi &&
        parentLi.dataset.olxItemPage !== "true" &&
        !parentLi.querySelector('[data-aut-id="btnLoadMore"]') &&
        parentLi.querySelectorAll('a[href*="/item/"]').length <= 2
      ) {
        resolvedCardCache.set(el, parentLi);
        return parentLi;
      }
      const parent = olxLink.parentElement;
      const res =
        parent &&
        parent.childElementCount <= 6 &&
        !parent.matches("main, [role='main'], body, ul, ol, section") &&
        !parent.querySelector('[data-aut-id="btnLoadMore"]') &&
        parent.querySelectorAll('a[href*="/item/"]').length <= 1
          ? parent
          : olxLink;
      resolvedCardCache.set(el, res);
      return res;
    }

    resolvedCardCache.set(el, null);
    return null;
  }

  function extractAdDetails(card) {
    const link = getCardLink(card);
    if (!link) return null;

    const adId = extractAdIdFromCard(card);
    if (!adId) return null;

    const href = link.getAttribute("href") || "";
    const fbId = IS_FACEBOOK ? extractFbItemIdFromHref(href) : null;
    const url = fbId
      ? `https://www.facebook.com/marketplace/item/${fbId}/`
      : (href.startsWith("http") ? href : `https://${window.location.host}${href}`);
    const fullText = card.innerText || "";
    const lines = fullText.split("\n").map((l) => l.trim()).filter(Boolean);

    let price = "";
    let title = "";
    let location = "";

    for (const l of lines) {
      const lower = l.toLowerCase();
      const isPriceLine =
        l.length < 36 &&
        (l.includes("₹") ||
          l.includes("$") ||
          l.includes("£") ||
          l.includes("€") ||
          /\bRs\.?\s*\d/i.test(l) ||
          /\bINR\s*\d/i.test(l) ||
          (IS_FACEBOOK && lower === "free"));

      if (isPriceLine) {
        if (!price) price = l;
        continue;
      }

      if (
        ["featured", "today", "yesterday", "just listed", "pending", "sale pending", "sponsored", "नुकतेच"].includes(lower) ||
        l.includes("ago") ||
        /^\d{1,2}\s+[A-Za-z]+$/.test(l)
      ) {
        continue;
      }

      if (!title && l.length > 2) {
        title = l;
      } else if (!location && l.length > 2) {
        location = l;
      }
    }

    let image = "";
    const imgs = card.querySelectorAll("img");
    for (const img of imgs) {
      const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
      if (!src || src.startsWith("chrome-extension://") || src.startsWith("data:") || src.includes("emoji.php")) continue;
      image = src;
      break;
    }

    const details = {
      id: String(adId),
      title: title || (IS_FACEBOOK ? "Marketplace Listing" : "OLX Listing"),
      price: price || "Price not listed",
      location: location || (IS_FACEBOOK ? "Marketplace" : "India"),
      url,
      image,
      timestamp: Date.now()
    };
    cardDetailsMap.set(card, details);
    return details;
  }

  // 3. Realistic Dumpster Bin Element (appears on the right during drag)
  function ensureBinElement() {
    let bin = document.getElementById("olx-hider-bin-zone");
    if (bin && bin.dataset.olxInstance !== SCRIPT_INSTANCE_ID) {
      bin.remove();
      bin = null;
    }
    if (!bin) {
      bin = document.createElement("div");
      bin.id = "olx-hider-bin-zone";
      bin.dataset.olxInstance = SCRIPT_INSTANCE_ID;
      bin.setAttribute("aria-hidden", "true");
      bin.innerHTML = `
        <div class="olx-bin-floor-shadow"></div>
        <div class="olx-bin-body">
          <img src="${BIN_ASSET_URL}" class="olx-bin-img" alt="" draggable="false" loading="eager" decoding="async">
          <div class="olx-bin-debris">
            <span></span><span></span><span></span><span></span><span></span>
          </div>
        </div>
      `;
      document.body.appendChild(bin);
    }
    return bin;
  }

  function showBin() {
    if (binHideTimer) {
      clearTimeout(binHideTimer);
      binHideTimer = null;
    }
    const bin = ensureBinElement();
    bin.classList.remove("olx-bin-over", "olx-bin-impact");
    // Force reflow if re-entering immediately so entrance transition always plays smoothly
    void bin.offsetWidth;
    bin.classList.add("olx-bin-visible");
    return bin;
  }

  function hideBin(delayMs = 0) {
    if (binHideTimer) clearTimeout(binHideTimer);
    binHideTimer = setTimeout(() => {
      const bin = document.getElementById("olx-hider-bin-zone");
      if (bin) {
        bin.classList.remove("olx-bin-visible", "olx-bin-over");
      }
      binHideTimer = null;
    }, delayMs);
  }

  function triggerBinImpact() {
    const bin = document.getElementById("olx-hider-bin-zone");
    if (!bin) return;
    bin.classList.remove("olx-bin-over", "olx-bin-impact");
    void bin.offsetWidth;
    bin.classList.add("olx-bin-impact");
  }

  function isPointerOverBin(clientX, clientY) {
    const bin = document.getElementById("olx-hider-bin-zone");
    if (!bin || !bin.classList.contains("olx-bin-visible")) return false;
    const rect = bin.getBoundingClientRect();
    const padX = 56;
    const padY = 56;
    return (
      clientX >= rect.left - padX &&
      clientX <= rect.right + padX &&
      clientY >= rect.top - padY &&
      clientY <= rect.bottom + padY
    );
  }

  // FLIP grid helper: single-pass batched measurement (caps animated siblings to <= 20 visible viewport items)
  const siblingFlipAnimations = new WeakMap();

  function batchSetCardsGridHiddenWithFlip(cards, shouldHide) {
    const targets = [];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (!c) continue;
      if (c.classList.contains("olx-hider-hidden") !== shouldHide) {
        targets.push(c);
      }
    }
    if (targets.length === 0) return;

    const nonItemTargets = [];
    for (let i = 0; i < targets.length; i++) {
      const c = targets[i];
      if (c.dataset.olxItemPage === "true") {
        if (shouldHide) {
          c.classList.remove("olx-hider-collapsing");
          c.classList.add("olx-hider-hidden");
        } else {
          c.classList.remove("olx-hider-hidden", "olx-hider-collapsing");
        }
      } else {
        nonItemTargets.push(c);
      }
    }
    if (nonItemTargets.length === 0) return;

    const firstParent = nonItemTargets[0].parentElement;
    const reducedMotion =
      nonItemTargets.length > 4 ||
      (firstParent && firstParent.childElementCount > 140) ||
      !settings.hideAnimation ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const targetSet = new Set(nonItemTargets);
    const firstRects = new Map();

    if (!reducedMotion && firstParent) {
      const children = firstParent.children;
      const vh = window.innerHeight;
      // Bound sibling checks around the changed card index instead of scanning thousands of children
      const anchorIdx = Array.prototype.indexOf.call(children, nonItemTargets[0]);
      const startIdx = Math.max(0, anchorIdx - 12);
      const endIdx = Math.min(children.length, startIdx + 36);
      for (let i = startIdx; i < endIdx && firstRects.size < 20; i++) {
        const sib = children[i];
        if (targetSet.has(sib) || sib.classList.contains("olx-hider-hidden")) continue;
        const prev = siblingFlipAnimations.get(sib);
        if (prev) {
          prev.cancel();
          siblingFlipAnimations.delete(sib);
        }
        const r = sib.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.bottom > -80 && r.top < vh + 80) {
          firstRects.set(sib, r);
        }
      }
    }

    // Single tight DOM write pass (no interleaved reads!)
    for (let i = 0; i < nonItemTargets.length; i++) {
      const c = nonItemTargets[i];
      if (shouldHide) {
        c.classList.remove("olx-hider-collapsing");
        c.classList.add("olx-hider-hidden");
      } else {
        c.classList.remove("olx-hider-hidden", "olx-hider-collapsing");
      }
    }

    if (firstRects.size === 0) return;

    // Single post-write read pass
    for (const [sib, first] of firstRects.entries()) {
      const last = sib.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

      const anim = sib.animate(
        [
          { transform: `translate3d(${dx}px, ${dy}px, 0)` },
          { transform: "translate3d(0px, 0px, 0)" }
        ],
        {
          duration: 240,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "none"
        }
      );
      siblingFlipAnimations.set(sib, anim);
      anim.finished
        .then(() => {
          if (siblingFlipAnimations.get(sib) === anim) siblingFlipAnimations.delete(sib);
        })
        .catch(() => {});
    }
  }

  function setCardGridHiddenWithFlip(card, shouldHide) {
    batchSetCardsGridHiddenWithFlip([card], shouldHide);
  }

  // 4. Drag, Hold-to-Crush into Attached Paper Ball, and Throw Logic
  function engageDragCrush(drag) {
    if (drag.engaged) return;
    drag.engaged = true;
    drag.engagedAt = performance.now();
    suppressClicksFor(4000);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore
    }

    const { card, rect } = drag;
    card.classList.add("olx-hider-card-slot-dim");
    document.documentElement.classList.add("olx-hider-dragging-active");

    const ghost = document.createElement("div");
    ghost.id = "olx-hider-drag-ghost";
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;

    // Layer 1: velocity tilt + bin hover squeeze (JS controlled)
    const tiltWrap = document.createElement("div");
    tiltWrap.className = "olx-wad-tilt";

    // Layer 2A: cloned card folding inward cleanly
    const cardLayer = document.createElement("div");
    cardLayer.className = "olx-wad-card-layer";

    const clone = card.cloneNode(true);
    clone.classList.remove("olx-hider-card-slot-dim", "olx-hider-card-parent", "olx-hider-hidden");
    clone.removeAttribute("data-olx-wired");
    clone.removeAttribute("data-olx-item-page");
    if (drag.isItemPage && drag.rawRect) {
      clone.style.position = "relative";
      clone.style.left = `${Math.round(drag.rawRect.left - rect.left)}px`;
      clone.style.top = `${Math.round(drag.rawRect.top - rect.top)}px`;
      clone.style.width = `${Math.round(drag.rawRect.width)}px`;
      clone.style.height = `${Math.round(drag.rawRect.height)}px`;
    } else {
      clone.style.width = "100%";
      clone.style.height = "100%";
    }
    clone.style.margin = "0";
    clone.style.pointerEvents = "none";
    cardLayer.appendChild(clone);

    // Layer 2B: user's illustrated crumpled paper ball popping out of the folded card
    const ballWrap = document.createElement("div");
    ballWrap.className = "olx-wad-ball-wrap";
    ballWrap.innerHTML = `<img src="${PAPER_ASSET_URL}" class="olx-paper-ball-img" alt="" draggable="false" loading="eager" decoding="async">`;

    // Layer 2C: subtle kinetic crunch lines around the ball on pop
    const sparksLayer = document.createElement("div");
    sparksLayer.className = "olx-wad-sparks-layer";
    sparksLayer.innerHTML = CRUSH_SPARKS_SVG;

    tiltWrap.appendChild(cardLayer);
    tiltWrap.appendChild(ballWrap);
    tiltWrap.appendChild(sparksLayer);
    ghost.appendChild(tiltWrap);
    document.body.appendChild(ghost);

    // Start card-to-paper-ball conversion animation on next frame
    requestAnimationFrame(() => {
      if (ghost.isConnected) {
        tiltWrap.classList.add("olx-crushing");
      }
    });

    drag.ghost = ghost;
    drag.tiltWrap = tiltWrap;
    drag.binEl = showBin();
    updateUndoButton();

    // Once card finishes folding into paper ball (~145ms), smoothly adjust other ads to take its space
    if (!drag.isItemPage) {
      drag.collapseTimer = setTimeout(() => {
        if (activeDrag === drag && drag.engaged) {
          setCardGridHiddenWithFlip(card, true);
        }
      }, 145);
    }

    updateGhostPosition(drag);
  }

  function updateGhostPosition(drag) {
    if (!drag || !drag.engaged || !drag.ghost) return;

    const elapsed = performance.now() - (drag.engagedAt || performance.now());
    const pullRaw = Math.min(1, elapsed / 240);
    // Ease-out cubic pull so card smoothly centers under your hand as it crushes
    const pull = 1 - Math.pow(1 - pullRaw, 3);

    const originCenterX = drag.rect.left + drag.rect.width / 2;
    const originCenterY = drag.rect.top + drag.rect.height / 2;
    const grabOffsetX = drag.startX - originCenterX;
    const grabOffsetY = drag.startY - originCenterY;

    const dx = drag.currentX - originCenterX - grabOffsetX * (1 - pull);
    const dy = drag.currentY - originCenterY - grabOffsetY * (1 - pull);
    drag.lastDx = dx;
    drag.lastDy = dy;

    const overBin = isPointerOverBin(drag.currentX, drag.currentY);
    drag.overBin = overBin;
    if (drag.binEl) {
      drag.binEl.classList.toggle("olx-bin-over", overBin);
    }

    const tilt = Math.max(-20, Math.min(20, drag.vx * 14));
    const hoverScale = overBin ? 0.8 : 1;

    drag.ghost.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    if (drag.tiltWrap) {
      drag.tiltWrap.style.transform = `rotate(${tilt.toFixed(1)}deg) scale(${hoverScale})`;
    }

    // Keep animating pull-in smoothly until the paper ball centers under cursor
    if (pullRaw < 1 && !drag.pullRafId) {
      drag.pullRafId = requestAnimationFrame(() => {
        if (activeDrag === drag) {
          drag.pullRafId = null;
          updateGhostPosition(drag);
        }
      });
    }
  }

  async function throwCardIntoBin(drag) {
    const { card, details, ghost, tiltWrap, rect, currentX, currentY } = drag;
    if (drag.collapseTimer) clearTimeout(drag.collapseTimer);
    if (drag.pullRafId) cancelAnimationFrame(drag.pullRafId);

    const bin = drag.binEl || ensureBinElement();
    const binRect = bin.getBoundingClientRect();

    // Aim for the open mouth of the dumpster
    const targetX = binRect.left + binRect.width * 0.47;
    const targetY = binRect.top + binRect.height * 0.25;

    const originCenterX = rect.left + rect.width / 2;
    const originCenterY = rect.top + rect.height / 2;
    const startDx = typeof drag.lastDx === "number" ? drag.lastDx : currentX - originCenterX;
    const startDy = typeof drag.lastDy === "number" ? drag.lastDy : currentY - originCenterY;
    const endDx = targetX - originCenterX;
    const endDy = targetY - originCenterY;
    const midDx = (startDx + endDx) * 0.5;
    const midDy = Math.min(startDy, endDy) - 70;

    document.documentElement.classList.remove("olx-hider-dragging-active");

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (ghost && ghost.isConnected && !reducedMotion) {
      const flyAnim = ghost.animate(
        [
          { transform: `translate3d(${startDx}px, ${startDy}px, 0)` },
          { transform: `translate3d(${midDx}px, ${midDy}px, 0)`, offset: 0.45 },
          { transform: `translate3d(${endDx}px, ${endDy}px, 0)` }
        ],
        { duration: 240, easing: "cubic-bezier(0.32, 0, 0.78, 0.4)", fill: "forwards" }
      );

      if (tiltWrap) {
        tiltWrap.style.transition = "none";
        tiltWrap.animate(
          [
            { transform: tiltWrap.style.transform || "rotate(0deg) scale(1)", opacity: 1 },
            { transform: "rotate(165deg) scale(0.7)", opacity: 1, offset: 0.55 },
            { transform: "rotate(340deg) scale(0.28)", opacity: 0 }
          ],
          { duration: 240, easing: "ease-in", fill: "forwards" }
        );
      }

      flyAnim.finished.then(() => {
        triggerBinImpact();
        ghost.remove();
      }).catch(() => {
        ghost.remove();
      });
    } else if (ghost) {
      ghost.remove();
      triggerBinImpact();
    }

    hideBin(650);
    await hideAd(card, details, true, 650);

    if (drag.isItemPage) {
      const trashedId = details.id;
      setTimeout(() => {
        if (!isItemPage() || !hiddenAds[trashedId]) return;
        try {
          chrome.runtime.sendMessage({ type: "GO_BACK_TAB" }, (res) => {
            if (chrome.runtime.lastError && window.history.length > 1) {
              window.history.back();
            } else if (res && res.status === "no_history" && window.history.length > 1) {
              window.history.back();
            }
          });
        } catch {
          if (window.history.length > 1) {
            window.history.back();
          }
        }
      }, reducedMotion ? 120 : 520);
    }
  }

  function snapGhostBackToSlot(drag) {
    const { card, ghost, tiltWrap } = drag;
    if (drag.collapseTimer) clearTimeout(drag.collapseTimer);
    if (drag.pullRafId) cancelAnimationFrame(drag.pullRafId);

    document.documentElement.classList.remove("olx-hider-dragging-active");
    hideBin(120);
    updateUndoButton(120);

    // Re-open the card's grid slot so other ads smoothly slide apart to give space back
    setCardGridHiddenWithFlip(card, false);
    let targetDx = 0;
    let targetDy = 0;
    if (!drag.isItemPage) {
      const targetRect = card.getBoundingClientRect();
      targetDx = targetRect.width > 0 ? targetRect.left - drag.rect.left : 0;
      targetDy = targetRect.height > 0 ? targetRect.top - drag.rect.top : 0;
    }

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (ghost && ghost.isConnected && !reducedMotion) {
      ghost.style.transition = "transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)";
      ghost.style.transform = `translate3d(${targetDx}px, ${targetDy}px, 0)`;
      if (tiltWrap) {
        tiltWrap.style.transition = "transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)";
        tiltWrap.style.transform = "rotate(0deg) scale(1)";
        tiltWrap.classList.remove("olx-crushing");
        tiltWrap.classList.add("olx-uncrushing");
      }
      setTimeout(() => {
        ghost.remove();
        card.classList.remove("olx-hider-card-slot-dim");
      }, 290);
    } else {
      if (ghost) ghost.remove();
      card.classList.remove("olx-hider-card-slot-dim");
    }
  }

  function cancelActiveDrag(instant = false) {
    if (!activeDrag) return;
    const drag = activeDrag;
    activeDrag = null;

    if (drag.holdTimer) clearTimeout(drag.holdTimer);
    if (drag.collapseTimer) clearTimeout(drag.collapseTimer);
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    if (drag.pullRafId) cancelAnimationFrame(drag.pullRafId);
    document.documentElement.classList.remove("olx-hider-dragging-active");

    if (!drag.engaged) return;

    clearSuppressedClicks();
    if (instant) {
      if (drag.ghost) drag.ghost.remove();
      setCardGridHiddenWithFlip(drag.card, false);
      drag.card.classList.remove("olx-hider-card-slot-dim");
      hideBin(0);
      updateUndoButton(0);
    } else {
      snapGhostBackToSlot(drag);
    }
  }

  // 4B. Ctrl + Left Click Vacuum Mode
  let vacuumHeadHideTimer = null;
  let lastPointerX = null;
  let lastPointerY = null;

  function ensureVacuumHead() {
    let head = document.getElementById("olx-hider-vacuum-head");
    if (head && head.dataset.olxInstance !== SCRIPT_INSTANCE_ID) {
      head.remove();
      head = null;
    }
    if (!head) {
      head = document.createElement("div");
      head.id = "olx-hider-vacuum-head";
      head.dataset.olxInstance = SCRIPT_INSTANCE_ID;
      head.hidden = true;
      head.setAttribute("aria-hidden", "true");
      head.innerHTML = `
        <div class="olx-vacuum-tilt">
          <div class="olx-vacuum-vibration">
            <svg class="olx-vacuum-suction-svg" viewBox="0 0 220 90" aria-hidden="true">
              <path d="M24,10 Q66,46 102,60" />
              <path d="M110,4 Q110,36 110,60" />
              <path d="M196,10 Q154,46 118,60" />
            </svg>
            <img src="${VACUUM_ASSET_URL}" class="olx-vacuum-img" alt="" draggable="false" loading="eager" decoding="async">
          </div>
        </div>
      `;
      document.body.appendChild(head);
    }
    return head;
  }

  function positionVacuumHead(vac) {
    if (!vac || !vac.headEl) return;
    const tilt = Math.max(-16, Math.min(16, vac.vx * 11));
    // Anchor cursor near the wide nozzle brush bar (slightly upper-center of image)
    const offsetX = vac.x - 102;
    const offsetY = vac.y - 42;
    vac.headEl.style.transform = `translate3d(${Math.round(offsetX)}px, ${Math.round(offsetY)}px, 0)`;
    if (vac.tiltEl) {
      vac.tiltEl.style.transform = `rotate(${tilt.toFixed(1)}deg)`;
    }
  }

  let lastGulpAt = -99999;

  function triggerVacuumGulp() {
    const now = performance.now();
    if (now - lastGulpAt < 65) return;
    lastGulpAt = now;
    const tiltEl = activeVacuum?.tiltEl || document.querySelector("#olx-hider-vacuum-head .olx-vacuum-tilt");
    if (!tiltEl || typeof tiltEl.animate !== "function") return;
    tiltEl.animate(
      [
        { scale: "1" },
        { scale: "1.09", offset: 0.45 },
        { scale: "1" }
      ],
      { duration: 150, easing: "ease-out" }
    );
  }

  function markCardForVacuum(vac, card, details) {
    if (!vac || !card || vac.targets.has(card)) return;
    vac.targets.set(card, details);
    card.classList.add("olx-vacuum-targeted");
    triggerVacuumGulp();
  }

  async function finishVacuumTargets(targets, nozzleX, nozzleY) {
    const reducedMotion = !settings.hideAnimation || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const addedIds = [];
    const items = [];
    const cardsToHide = [];

    // Cap animated suck-in ghosts to at most 6 visible cards so bulk vacuuming 40+ items stays instant
    const MAX_GHOSTS = 6;
    let measuredGhosts = 0;

    // Pass 1: Pure layout reads BEFORE any class removals or DOM insertions (zero layout thrashing!)
    for (const [card, details] of targets.entries()) {
      if (!card.isConnected || !details || !details.id) continue;
      let rect = null;
      if (!reducedMotion && measuredGhosts < MAX_GHOSTS) {
        const r = card.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight) {
          rect = r;
          measuredGhosts += 1;
        }
      }
      items.push({ card, details, rect });
      cardsToHide.push(card);
    }

    // Pass 2: Pure DOM writes (remove targeted classes, hide cards in one batch, spawn capped ghosts)
    for (const card of targets.keys()) {
      card.classList.remove("olx-vacuum-targeted");
    }

    // Single batched layout pass for all vacuumed cards BEFORE appending body ghosts
    batchSetCardsGridHiddenWithFlip(cardsToHide, true);

    if (!reducedMotion && measuredGhosts > 0) {
      const ghostFrag = document.createDocumentFragment();
      const ghostAnims = [];
      for (let i = 0; i < items.length; i++) {
        const { card, rect } = items[i];
        if (!rect) continue;
        const ghost = document.createElement("div");
        ghost.className = "olx-vacuum-sucked-ghost";
        ghost.style.left = `${rect.left}px`;
        ghost.style.top = `${rect.top}px`;
        ghost.style.width = `${rect.width}px`;
        ghost.style.height = `${rect.height}px`;

        const clone = card.cloneNode(true);
        clone.classList.remove("olx-hider-card-slot-dim", "olx-hider-card-parent", "olx-vacuum-targeted", "olx-hider-hidden");
        clone.removeAttribute("data-olx-wired");
        clone.style.width = "100%";
        clone.style.height = "100%";
        clone.style.margin = "0";
        clone.style.pointerEvents = "none";
        ghost.appendChild(clone);
        ghostFrag.appendChild(ghost);
        ghostAnims.push({ ghost, rect });
      }
      document.body.appendChild(ghostFrag);

      for (let i = 0; i < ghostAnims.length; i++) {
        const { ghost, rect } = ghostAnims[i];
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const endDx = nozzleX - centerX;
        const endDy = nozzleY - centerY;

        const suckAnim = ghost.animate(
          [
            { transform: "translate3d(0px, 0px, 0) scale(1, 1) skewX(0deg) rotate(0deg)", opacity: 0.6 },
            {
              transform: `translate3d(${(endDx * 0.55).toFixed(1)}px, ${(endDy * 0.55).toFixed(1)}px, 0) scale(0.48, 0.24) skewX(18deg) rotate(-14deg)`,
              opacity: 0.78,
              offset: 0.5
            },
            {
              transform: `translate3d(${endDx.toFixed(1)}px, ${endDy.toFixed(1)}px, 0) scale(0.05, 0.14) skewX(26deg) rotate(22deg)`,
              opacity: 0
            }
          ],
          { duration: 220, easing: "cubic-bezier(0.55, 0.05, 0.85, 0.35)", fill: "forwards" }
        );

        suckAnim.finished.then(() => ghost.remove()).catch(() => ghost.remove());
      }
    }

    for (let i = 0; i < items.length; i++) {
      const { details } = items[i];
      hiddenAds[details.id] = details;
      sessionTrashedIds.add(details.id);
      addedIds.push(details.id);
      undoStack = undoStack.filter((item) => item.id !== details.id);
      undoStack.push({ id: details.id, title: details.title || (IS_FACEBOOK ? "Marketplace Listing" : "OLX Listing") });
    }

    if (addedIds.length > 0) {
      undoDismissedByTimer = false;
      notifySessionTrashed("ADD_SESSION_TRASHED", addedIds);
      updateUndoButton();
      updateBadgeCount();
      schedulePersistHiddenAds();
      if (IS_FACEBOOK) {
        window.dispatchEvent(new Event("scroll"));
      }
    }
  }

  let lastSweepX = -9999;
  let lastSweepY = -9999;
  let lastSweepTime = 0;

  function sweepVacuumAt(clientX, clientY) {
    if (!activeVacuum) return;
    const now = performance.now();
    if (now - lastSweepTime < 22 && Math.hypot(clientX - lastSweepX, clientY - lastSweepY) < 5) {
      return;
    }
    lastSweepTime = now;
    lastSweepX = clientX;
    lastSweepY = clientY;

    let hoveredCard = null;
    if (typeof document.elementsFromPoint === "function") {
      const hitEls = document.elementsFromPoint(clientX, clientY);
      for (let i = 0; i < hitEls.length; i++) {
        const hit = hitEls[i];
        if (isExtensionElement(hit)) continue;
        if (hit === document.body || hit === document.documentElement) break;
        const candidate = resolveCardContainer(hit);
        if (candidate) {
          if (candidate.dataset.olxWired !== "true") {
            processCard(candidate);
          }
          if (
            !candidate.classList.contains("olx-hider-hidden") &&
            !candidate.classList.contains("olx-hider-collapsing") &&
            !candidate.classList.contains("olx-vacuum-targeted")
          ) {
            hoveredCard = candidate;
          }
          // Always stop climbing hitEls once any card (even an already-targeted one!) is hit
          break;
        }
      }
    }

    if (hoveredCard) {
      const details = cardDetailsMap.get(hoveredCard) || extractAdDetails(hoveredCard);
      if (details && details.id) {
        markCardForVacuum(activeVacuum, hoveredCard, details);
      }
    }
  }

  function startVacuumMode(clientX = lastPointerX, clientY = lastPointerY) {
    if (activeVacuum) return activeVacuum;
    cancelActiveDrag(true);
    if (vacuumHeadHideTimer) {
      clearTimeout(vacuumHeadHideTimer);
      vacuumHeadHideTimer = null;
    }

    const headEl = ensureVacuumHead();
    const hasPointer = typeof clientX === "number" && typeof clientY === "number";
    headEl.hidden = !hasPointer;
    headEl.classList.remove("olx-vacuum-running", "olx-vacuum-gulp");

    activeVacuum = {
      hasPointer,
      x: hasPointer ? clientX : 0,
      y: hasPointer ? clientY : 0,
      lastX: hasPointer ? clientX : 0,
      lastTime: performance.now(),
      vx: 0,
      isPressing: false,
      activePointerId: null,
      headEl,
      tiltEl: headEl.querySelector(".olx-vacuum-tilt"),
      targets: new Map(),
      rafId: null
    };

    document.documentElement.classList.add("olx-hider-vacuum-active");
    if (hasPointer) {
      positionVacuumHead(activeVacuum);
    }
    return activeVacuum;
  }

  function stopVacuumMode(cancelled = false) {
    if (!activeVacuum) return;
    const vac = activeVacuum;
    activeVacuum = null;

    if (vac.rafId) cancelAnimationFrame(vac.rafId);
    document.documentElement.classList.remove("olx-hider-vacuum-active");

    const hasTargets = !cancelled && vac.targets.size > 0;
    if (cancelled) {
      for (const card of vac.targets.keys()) {
        card.classList.remove("olx-vacuum-targeted");
      }
    } else if (hasTargets) {
      triggerVacuumGulp();
      finishVacuumTargets(vac.targets, vac.x, vac.y);
    }

    if (vac.headEl) {
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (hasTargets && !reducedMotion) {
        vac.headEl.classList.add("olx-vacuum-running");
        vacuumHeadHideTimer = setTimeout(() => {
          vac.headEl.classList.remove("olx-vacuum-running", "olx-vacuum-gulp");
          vac.headEl.hidden = true;
          vacuumHeadHideTimer = null;
        }, 230);
      } else {
        vac.headEl.classList.remove("olx-vacuum-running", "olx-vacuum-gulp");
        vac.headEl.hidden = true;
      }
    }

    if (cancelled) {
      clearSuppressedClicks();
    } else {
      suppressClicksFor(140);
    }
  }

  function getEventTargetElement(e) {
    if (!e || !e.target) return null;
    if (e.target instanceof Element) return e.target;
    return e.target.parentElement instanceof Element ? e.target.parentElement : null;
  }

  // Window-level capture listeners so React/Comet cannot swallow pointermove/pointerup or blue-select card images
  window.addEventListener(
    "dragstart",
    (e) => {
      if (!settings.enabled || !controlsVisible || !isSiteActive()) return;
      const targetEl = getEventTargetElement(e);
      if (
        activeDrag ||
        activeVacuum ||
        (e.ctrlKey && isItemPage()) ||
        (targetEl && !isItemPage() && Boolean(resolveCardContainer(targetEl)))
      ) {
        e.preventDefault();
      }
    },
    true
  );

  window.addEventListener(
    "selectstart",
    (e) => {
      if (!settings.enabled || !controlsVisible || !isSiteActive()) return;
      const targetEl = getEventTargetElement(e);
      if (
        activeDrag ||
        activeVacuum ||
        (targetEl && !isItemPage() && Boolean(resolveCardContainer(targetEl)))
      ) {
        e.preventDefault();
      }
    },
    true
  );

  window.addEventListener(
    "mousedown",
    (e) => {
      if (!settings.enabled || !controlsVisible || !isSiteActive()) return;
      if (e.button !== 0) return;
      const targetEl = getEventTargetElement(e);
      if (!targetEl || targetEl.closest("input, textarea, select, [contenteditable='true']")) return;
      if (activeDrag || activeVacuum || (!isItemPage() && Boolean(resolveCardContainer(targetEl)))) {
        // Prevent Chromium SelectionController from initiating blue range-selection on <img draggable="false">
        // while keeping pointermove, pointerup, and normal click navigation intact.
        e.preventDefault();
      }
    },
    true
  );

  window.addEventListener(
    "pointerdown",
    (e) => {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      if (!settings.enabled || !controlsVisible || !isSiteActive()) return;
      if (e.button !== 0) return;
      const targetEl = getEventTargetElement(e);
      if (targetEl && targetEl.closest("#olx-hider-undo-btn")) return;

      if (!e.ctrlKey) {
        if (!isItemPage() && !activeDrag && targetEl) {
          const card = resolveCardContainer(targetEl);
          if (card) {
            if (card.dataset.olxWired !== "true") {
              processCard(card);
            }
            tryStartCardDrag(card, e);
          }
        }
        return;
      }

      if (isItemPage()) {
        if (
          targetEl &&
          targetEl.closest('header, nav, [role="banner"], button[aria-label*="Close" i], [role="button"][aria-label*="Close" i]')
        ) {
          return;
        }
        const pageRoot = findItemPageRoot();
        const details = extractCurrentPageAdDetails();
        if (
          !pageRoot ||
          !details ||
          pageRoot.classList.contains("olx-hider-hidden") ||
          pageRoot.classList.contains("olx-hider-card-slot-dim")
        ) {
          return;
        }

        pageRoot.dataset.olxItemPage = "true";
        pageRoot.dataset.olxAdId = details.id;
        trackedItemPageEls.add(pageRoot);

        const rawRect = pageRoot.getBoundingClientRect();
        const visLeft = Math.max(0, rawRect.left);
        const visTop = Math.max(0, rawRect.top);
        const visRight = Math.min(window.innerWidth, rawRect.right);
        const visBottom = Math.min(window.innerHeight, rawRect.bottom);
        if (visRight <= visLeft || visBottom <= visTop) return;

        e.preventDefault();
        const rect = {
          left: visLeft,
          top: visTop,
          width: Math.max(240, visRight - visLeft),
          height: Math.max(200, visBottom - visTop)
        };

        const dragState = {
          card: pageRoot,
          details,
          isItemPage: true,
          rawRect,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          currentX: e.clientX,
          currentY: e.clientY,
          lastX: e.clientX,
          lastTime: performance.now(),
          vx: 0,
          rect,
          ghost: null,
          tiltWrap: null,
          binEl: null,
          engaged: false,
          overBin: false,
          rafId: null,
          holdTimer: setTimeout(() => {
            if (activeDrag === dragState && !dragState.engaged) {
              engageDragCrush(dragState);
            }
          }, 90)
        };

        activeDrag = dragState;
        return;
      }

      e.preventDefault();
      suppressClicksFor(4000);
      const vac = activeVacuum || startVacuumMode(e.clientX, e.clientY);
      vac.hasPointer = true;
      vac.x = e.clientX;
      vac.y = e.clientY;
      vac.lastX = e.clientX;
      vac.lastTime = performance.now();
      vac.isPressing = true;
      vac.activePointerId = e.pointerId;
      if (vac.headEl) {
        vac.headEl.hidden = false;
        vac.headEl.classList.add("olx-vacuum-running");
      }
      positionVacuumHead(vac);
      sweepVacuumAt(e.clientX, e.clientY);
    },
    true
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;

      if (activeVacuum) {
        if (!e.ctrlKey) {
          stopVacuumMode(false);
          return;
        }

        const now = performance.now();
        const dt = Math.max(1, now - activeVacuum.lastTime);
        activeVacuum.vx = activeVacuum.hasPointer ? (e.clientX - activeVacuum.lastX) / dt : 0;
        activeVacuum.hasPointer = true;
        activeVacuum.lastX = e.clientX;
        activeVacuum.lastTime = now;
        activeVacuum.x = e.clientX;
        activeVacuum.y = e.clientY;
        if (activeVacuum.headEl && activeVacuum.headEl.hidden) {
          activeVacuum.headEl.hidden = false;
        }

        if (!activeVacuum.rafId) {
          activeVacuum.rafId = requestAnimationFrame(() => {
            if (activeVacuum) {
              activeVacuum.rafId = null;
              positionVacuumHead(activeVacuum);
              if (activeVacuum.isPressing) {
                sweepVacuumAt(activeVacuum.x, activeVacuum.y);
              }
            }
          });
        }
        return;
      }

      if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;

      const now = performance.now();
      const dt = Math.max(1, now - activeDrag.lastTime);
      activeDrag.vx = (e.clientX - activeDrag.lastX) / dt;
      activeDrag.lastX = e.clientX;
      activeDrag.lastTime = now;
      activeDrag.currentX = e.clientX;
      activeDrag.currentY = e.clientY;

      if (!activeDrag.engaged) {
        const dist = Math.hypot(e.clientX - activeDrag.startX, e.clientY - activeDrag.startY);
        if (dist >= DRAG_THRESHOLD_PX) {
          if (activeDrag.holdTimer) {
            clearTimeout(activeDrag.holdTimer);
            activeDrag.holdTimer = null;
          }
          engageDragCrush(activeDrag);
        }
        return;
      }

      if (!activeDrag.rafId) {
        activeDrag.rafId = requestAnimationFrame(() => {
          if (activeDrag) {
            activeDrag.rafId = null;
            updateGhostPosition(activeDrag);
          }
        });
      }
    },
    true
  );

  window.addEventListener(
    "pointerup",
    async (e) => {
      if (activeVacuum && activeVacuum.isPressing && e.pointerId === activeVacuum.activePointerId) {
        activeVacuum.isPressing = false;
        activeVacuum.activePointerId = null;
        if (activeVacuum.headEl) {
          activeVacuum.headEl.classList.remove("olx-vacuum-running");
        }
        suppressClicksFor(140);
        if (!e.ctrlKey) {
          stopVacuumMode(false);
        }
        return;
      }

      if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;

      const drag = activeDrag;
      activeDrag = null;
      if (drag.holdTimer) clearTimeout(drag.holdTimer);
      if (drag.rafId) cancelAnimationFrame(drag.rafId);

      if (!drag.engaged) {
        return;
      }

      suppressClicksFor(140);

      const fastRightFlick = drag.vx > 0.65 && e.clientX > window.innerWidth * 0.5;
      if (isPointerOverBin(e.clientX, e.clientY) || fastRightFlick) {
        await throwCardIntoBin(drag);
      } else {
        snapGhostBackToSlot(drag);
      }
    },
    true
  );

  window.addEventListener(
    "pointercancel",
    (e) => {
      clearSuppressedClicks();
      if (activeVacuum && activeVacuum.isPressing && e.pointerId === activeVacuum.activePointerId) {
        activeVacuum.isPressing = false;
        activeVacuum.activePointerId = null;
        if (activeVacuum.headEl) {
          activeVacuum.headEl.classList.remove("olx-vacuum-running");
        }
        if (!e.ctrlKey) {
          stopVacuumMode(false);
        }
        return;
      }
      if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
      cancelActiveDrag(false);
    },
    true
  );

  window.addEventListener("keyup", (e) => {
    if (activeVacuum && (e.key === "Control" || !e.ctrlKey)) {
      stopVacuumMode(false);
    }
  });

  window.addEventListener("blur", () => {
    clearSuppressedClicks();
    cancelActiveDrag(true);
    stopVacuumMode(true);
  });

  // Suppress accidental link click immediately after dragging/moving, and support Load More past OLX's 5-page limit
  let lastSearchFilterKey = "";
  let nativeLoadMoreClicks = 0;
  let deepPageCursor = null;
  let isDeepLoadingMore = false;

  function getSearchFilterKey() {
    const url = new URL(window.location.href);
    url.searchParams.delete("page");
    return `${url.pathname}?${url.searchParams.toString()}`;
  }

  function syncPaginationKey() {
    const key = getSearchFilterKey();
    if (key !== lastSearchFilterKey) {
      lastSearchFilterKey = key;
      nativeLoadMoreClicks = 0;
      deepPageCursor = null;
      isDeepLoadingMore = false;
    }
  }

  async function loadNextOlxPageAppend(trigger) {
    if (isDeepLoadingMore) return;
    syncPaginationKey();

    const firstLiveCard = document.querySelector('li[data-aut-id*="itemBox"]');
    const liveList = firstLiveCard?.closest("ul") || document.querySelector('[data-aut-id="itemsList"]');
    if (!liveList) return;

    isDeepLoadingMore = true;
    const savedScrollY = window.scrollY;
    const origText = trigger.textContent;
    trigger.textContent = "Loading more...";
    trigger.setAttribute("aria-busy", "true");

    try {
      const existingIds = new Set();
      liveList.querySelectorAll("[data-olx-ad-id]").forEach((el) => {
        if (el.dataset.olxAdId) existingIds.add(String(el.dataset.olxAdId));
      });
      if (existingIds.size === 0) {
        liveList.querySelectorAll('li[data-aut-id*="itemBox"], a[href*="/item/"]').forEach((el) => {
          const id = extractAdIdFromCard(el);
          if (id) existingIds.add(String(id));
        });
      }

      if (deepPageCursor === null) {
        const urlPage = parseInt(new URL(window.location.href).searchParams.get("page") || "1", 10) || 1;
        deepPageCursor = Math.max(2, urlPage + nativeLoadMoreClicks);
      }

      const btnRow = trigger.closest("li");
      const insertBeforeNode = btnRow && btnRow.parentElement === liveList ? btnRow : null;
      const nsTpl = document.createElement("template");
      let appendedCount = 0;

      for (let probe = 0; probe < 4; probe++) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set("page", String(deepPageCursor));
        deepPageCursor += 1;

        const res = await fetch(nextUrl.toString(), { credentials: "same-origin" });
        if (!res.ok) break;

        const html = await res.text();
        if (!html) break;

        const doc = new DOMParser().parseFromString(html, "text/html");
        let fetchedCards = Array.from(doc.querySelectorAll('li[data-aut-id*="itemBox"]'));
        if (fetchedCards.length === 0) {
          const fallbackLinks = doc.querySelectorAll('a[href*="/item/"]');
          const seenLi = new Set();
          for (const a of fallbackLinks) {
            const li = a.closest("li");
            if (li && !seenLi.has(li)) {
              seenLi.add(li);
              fetchedCards.push(li);
            }
          }
        }
        if (fetchedCards.length === 0) break;

        // Optional JSON-LD fallback map in case fetched SSR images use lazy attributes
        const ldImageByHref = new Map();
        doc.querySelectorAll('script[type="application/ld+json"]').forEach((sc) => {
          try {
            const data = JSON.parse(sc.textContent || "");
            const items = data?.["@graph"]?.itemListElement || data?.itemListElement || [];
            for (const entry of items) {
              if (entry?.url && entry?.image) {
                ldImageByHref.set(entry.url, entry.image);
              }
            }
          } catch {
            // Ignore
          }
        });

        const freshCards = [];
        for (const card of fetchedCards) {
          const adId = extractAdIdFromCard(card);
          if (!adId || existingIds.has(String(adId))) continue;
          existingIds.add(String(adId));

          const imported = document.importNode(card, true);

          // Hydrate SSR <noscript><img> placeholders using a single reusable <template>
          imported.querySelectorAll("noscript").forEach((ns) => {
            const parent = ns.parentElement;
            if (!parent) {
              ns.remove();
              return;
            }
            const hasLiveImg = Array.from(parent.children).some((ch) => ch.tagName === "IMG");
            if (!hasLiveImg) {
              let nsImg = ns.querySelector("img");
              if (!nsImg) {
                const rawNs = (ns.textContent || ns.innerHTML || "").trim();
                if (rawNs) {
                  nsTpl.innerHTML = rawNs;
                  nsImg = nsTpl.content.querySelector("img");
                }
              }
              if (nsImg) {
                const liveImg = document.importNode(nsImg, true);
                const shimmer = parent.querySelector("._1apxS, .LnPDR");
                if (shimmer) shimmer.remove();
                parent.insertBefore(liveImg, ns);
              }
            }
            ns.remove();
          });

          imported.querySelectorAll("img").forEach((img) => {
            if (img.getAttribute("loading") === "lazy") {
              img.setAttribute("loading", "eager");
            }
            if (!img.getAttribute("src")) {
              const lazy = img.getAttribute("data-src");
              if (lazy) {
                img.setAttribute("src", lazy);
              } else {
                const href = imported.querySelector('a[href*="/item/"]')?.getAttribute("href") || "";
                const fallbackImg = ldImageByHref.get(href);
                if (fallbackImg) img.setAttribute("src", fallbackImg);
              }
            }
          });
          freshCards.push(imported);
        }

        if (freshCards.length > 0) {
          const frag = document.createDocumentFragment();
          for (const c of freshCards) {
            frag.appendChild(c);
          }
          if (insertBeforeNode) {
            liveList.insertBefore(frag, insertBeforeNode);
          } else {
            liveList.appendChild(frag);
          }
          for (const c of freshCards) {
            processCard(c);
          }
          appendedCount += freshCards.length;
          break;
        }
      }

      updateBadgeCount();
      if (Math.abs(window.scrollY - savedScrollY) > 180) {
        window.scrollTo({ top: savedScrollY, behavior: "instant" });
      }
      if (appendedCount === 0) {
        trigger.textContent = "No more ads";
        trigger.disabled = true;
        return;
      }
      trigger.textContent = /top/i.test(origText || "") ? "Load more" : (origText || "Load more");
    } catch {
      trigger.textContent = /top/i.test(origText || "") ? "Load more" : (origText || "Load more");
    } finally {
      trigger.removeAttribute("aria-busy");
      isDeepLoadingMore = false;
    }
  }

  document.addEventListener(
    "click",
    (e) => {
      const clickTarget = e.target instanceof Element ? e.target : null;
      if (clickTarget && clickTarget.closest("#olx-hider-undo-btn")) {
        return;
      }
      if (performance.now() < suppressClickUntil || activeVacuum) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        clearSuppressedClicks();
        return;
      }

      if (
        IS_OLX &&
        settings.enabled &&
        !isItemPage() &&
        e.target instanceof Element &&
        e.target.closest('[data-aut-id="btnLoadMore"], button, a')
      ) {
        const trigger = e.target.closest('[data-aut-id="btnLoadMore"], button, a');
        if (!trigger) return;
        const btnText = (trigger.textContent || "").trim();
        const isLoadMoreBtn =
          trigger.matches('[data-aut-id="btnLoadMore"]') ||
          /^(load\s*more|show\s*more)$/i.test(btnText);
        const isBackToTopLimitBtn =
          nativeLoadMoreClicks >= 4 &&
          /^(back\s*to\s*top|go\s*to\s*top)$/i.test(btnText) &&
          Boolean(trigger.closest('ul, main, [data-aut-id="itemsList"]'));

        if (isLoadMoreBtn || isBackToTopLimitBtn) {
          syncPaginationKey();
          if (isBackToTopLimitBtn || nativeLoadMoreClicks >= 5) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            loadNextOlxPageAppend(trigger);
            return;
          }

          nativeLoadMoreClicks += 1;
          const prevScrollY = window.scrollY;
          const prevCardCount = document.querySelectorAll('li[data-aut-id*="itemBox"]').length;
          setTimeout(() => {
            const afterCount = document.querySelectorAll('li[data-aut-id*="itemBox"]').length;
            if (window.scrollY < 160 && prevScrollY > 500 && afterCount <= prevCardCount) {
              window.scrollTo({ top: prevScrollY, behavior: "instant" });
              nativeLoadMoreClicks = Math.max(nativeLoadMoreClicks, 5);
              loadNextOlxPageAppend(trigger);
            }
          }, 550);
        }
      }
    },
    true
  );

  // 5. Torn Paper Scrap Undo Button (Fixed at bin position, animates in/out & auto-exits after a few seconds like the bin)
  const UNDO_AUTO_HIDE_MS = 3500;
  let undoImpactTimer = null;
  let undoHideTimer = null;
  let undoShowTimer = null;
  let undoAutoHideTimer = null;
  let undoDismissedByTimer = false;
  let isUndoHovered = false;

  function clearUndoShowTimer() {
    if (undoShowTimer) {
      clearTimeout(undoShowTimer);
      undoShowTimer = null;
    }
  }

  function clearUndoHideTimer() {
    if (undoHideTimer) {
      clearTimeout(undoHideTimer);
      undoHideTimer = null;
    }
  }

  function clearUndoAutoHideTimer() {
    if (undoAutoHideTimer) {
      clearTimeout(undoAutoHideTimer);
      undoAutoHideTimer = null;
    }
  }

  function scheduleUndoAutoHide() {
    clearUndoAutoHideTimer();
    if (
      isUndoHovered ||
      undoDismissedByTimer ||
      !settings.enabled ||
      !controlsVisible ||
      !settings.showToast ||
      !getNextUndoTarget()
    ) {
      return;
    }
    undoAutoHideTimer = setTimeout(() => {
      undoAutoHideTimer = null;
      if (isUndoHovered) return;
      undoDismissedByTimer = true;
      hideUndoButton(0);
    }, UNDO_AUTO_HIDE_MS);
  }

  function triggerUndoImpact() {
    const btn = document.getElementById("olx-hider-undo-btn");
    if (!btn || !btn.classList.contains("olx-undo-visible")) return;
    if (undoImpactTimer) {
      clearTimeout(undoImpactTimer);
      undoImpactTimer = null;
    }
    btn.classList.remove("olx-undo-impact");
    void btn.offsetWidth;
    btn.classList.add("olx-undo-impact");
    undoImpactTimer = setTimeout(() => {
      btn.classList.remove("olx-undo-impact");
      undoImpactTimer = null;
    }, 460);
  }

  function showUndoButton(delayMs = 0) {
    clearUndoHideTimer();
    clearUndoShowTimer();

    const applyShow = () => {
      undoShowTimer = null;
      const btn = ensureUndoButton();
      const target = getNextUndoTarget();
      const isDragging = document.documentElement.classList.contains("olx-hider-dragging-active");
      if (!target || !settings.enabled || !controlsVisible || !settings.showToast || isDragging || undoDismissedByTimer) {
        return;
      }
      if (!btn.classList.contains("olx-undo-visible")) {
        btn.classList.remove("olx-undo-impact");
        // Force reflow so slide-in from the right edge always plays identically to showBin()
        void btn.offsetWidth;
        btn.classList.add("olx-undo-visible");
      }
      btn.tabIndex = 0;
      btn.removeAttribute("aria-hidden");
      scheduleUndoAutoHide();
    };

    if (delayMs <= 0) {
      applyShow();
      return;
    }
    clearUndoAutoHideTimer();
    undoShowTimer = setTimeout(applyShow, delayMs);
  }

  function hideUndoButton(delayMs = 0) {
    clearUndoShowTimer();
    clearUndoHideTimer();
    clearUndoAutoHideTimer();
    const applyHide = () => {
      const btn = document.getElementById("olx-hider-undo-btn");
      if (btn) {
        btn.classList.remove("olx-undo-visible", "olx-undo-impact");
        btn.tabIndex = -1;
        btn.setAttribute("aria-hidden", "true");
      }
      undoHideTimer = null;
    };
    if (delayMs <= 0) {
      applyHide();
      return;
    }
    undoHideTimer = setTimeout(applyHide, delayMs);
  }

  const WACKY_DIGIT_PATHS = {
    "0": [
      { d: "M17,8 L9,15 L7,31 L12,44 L23,46 L29,34 L30,17 L22,9 L12,12", w: 3.1 },
      { d: "M24,13 L11,39", w: 1.4 }
    ],
    "1": [
      { d: "M11,17 L20,7 L18,45", w: 3.2 },
      { d: "M8,43 L27,40", w: 2.6 }
    ],
    "2": [
      { d: "M8,17 L14,8 L25,9 L28,18 L21,28 L8,44 L29,41", w: 3.2 },
      { d: "M14,44 L31,43", w: 1.5 }
    ],
    "3": [
      { d: "M9,13 L23,8 L27,16 L17,25 L28,31 L27,42 L15,46 L8,40", w: 3.2 }
    ],
    "4": [
      { d: "M21,7 L7,31 L31,27", w: 3.2 },
      { d: "M24,12 L20,46", w: 3.2 }
    ],
    "5": [
      { d: "M28,9 L11,12 L10,26 L22,23 L29,32 L25,43 L13,46 L8,40", w: 3.2 }
    ],
    "6": [
      { d: "M25,8 L14,14 L8,29 L11,44 L23,45 L28,35 L20,27 L10,33", w: 3.2 }
    ],
    "7": [
      { d: "M6,13 L29,7 L14,46", w: 3.2 },
      { d: "M12,26 L25,24", w: 2.3 }
    ],
    "8": [
      { d: "M19,24 L11,18 L12,9 L24,8 L27,17 L17,25 L9,34 L12,45 L25,44 L28,33 L18,24", w: 3.2 }
    ],
    "9": [
      { d: "M26,20 L21,10 L10,12 L9,24 L19,27 L27,20 L21,46", w: 3.2 }
    ]
  };

  let lastRenderedTrashedCount = -1;

  function renderWackyCountMarkup(count) {
    const str = String(Math.max(0, count));
    return Array.from(str)
      .map((ch, idx) => {
        const strokes = WACKY_DIGIT_PATHS[ch] || WACKY_DIGIT_PATHS["0"];
        const tilt = idx % 2 === 0 ? -11 : 8;
        const shiftY = idx % 2 === 0 ? -2 : 2.5;
        const paths = strokes
          .map(
            (s) =>
              `<path d="${s.d}" fill="none" stroke="#121214" stroke-width="${s.w}" stroke-linecap="round" stroke-linejoin="bevel" />`
          )
          .join("");
        return `<svg class="olx-wacky-digit" viewBox="0 0 36 52" style="transform: rotate(${tilt}deg) translateY(${shiftY}px);" aria-hidden="true">${paths}</svg>`;
      })
      .join("");
  }

  function updateTrashedCounter() {
    const countEl = document.getElementById("olxTrashedCount");
    if (!countEl) return;

    const total = sessionTrashedIds.size;
    if (lastRenderedTrashedCount === total && countEl.childElementCount > 0) return;

    countEl.innerHTML = renderWackyCountMarkup(total);
    countEl.setAttribute("aria-label", `${total} trashed this session`);
    lastRenderedTrashedCount = total;
  }

  function ensureTrashedBadge() {
    let badge = document.getElementById("olx-hider-trashed-badge");
    if (badge && badge.dataset.olxInstance !== SCRIPT_INSTANCE_ID) {
      badge.remove();
      badge = null;
    }
    if (!badge) {
      badge = document.createElement("div");
      badge.id = "olx-hider-trashed-badge";
      badge.dataset.olxInstance = SCRIPT_INSTANCE_ID;
      badge.setAttribute("aria-hidden", "true");
      badge.innerHTML = `
        <img src="${TRASHED_ASSET_URL}" class="olx-trashed-img" alt="Trashed" draggable="false" loading="eager" decoding="async">
        <span class="olx-trashed-count" id="olxTrashedCount"></span>
      `;
      document.body.appendChild(badge);
      updateTrashedCounter();
    }
    return badge;
  }

  function isSearchPage() {
    if (!isSiteActive() || isItemPage()) return false;
    if (IS_FACEBOOK) return true;
    const path = window.location.pathname.toLowerCase();
    const search = window.location.search.toLowerCase();
    if (
      path.includes("/items") ||
      path.includes("/q-") ||
      path.includes("/oferty") ||
      path.includes("/ads") ||
      /\/[^/]+_c\d+/i.test(path) ||
      /[?&](q|query|search|filter)=/i.test(search)
    ) {
      return true;
    }

    const searchInput = document.querySelector(
      'input[data-aut-id="searchBox"], header input[type="search"], form[role="search"] input'
    );
    if (searchInput && searchInput.value && searchInput.value.trim().length > 0 && !path.includes("/item/")) {
      return true;
    }
    return false;
  }

  const replacedAppElements = new Set();

  function clearReplacedAppElements() {
    if (replacedAppElements.size === 0) return;
    for (const el of replacedAppElements) {
      el.classList.remove("olx-hider-qr-replaced", "olx-hider-span-replaced");
    }
    replacedAppElements.clear();
  }

  let cachedDownloadAnchor = null;
  let cachedQrElement = null;
  let lastHomepageAnchorProbeAt = -99999;

  function findDownloadAppAnchor() {
    if (cachedDownloadAnchor && cachedDownloadAnchor.isConnected) {
      return cachedDownloadAnchor;
    }
    const now = performance.now();
    if (now - lastHomepageAnchorProbeAt < 3000) {
      return null;
    }
    lastHomepageAnchorProbeAt = now;

    const candidates = document.querySelectorAll("._1hvXg");
    for (const el of candidates) {
      const hasAppSpan = Array.from(el.querySelectorAll("span")).some(
        (s) => s.textContent && s.textContent.trim().toLowerCase().includes("download the olx app")
      );
      if (hasAppSpan) {
        cachedDownloadAnchor = el;
        return el;
      }
    }

    const fallbackSpans = document.querySelectorAll("footer span, ._1hvXg span");
    const spanLimit = Math.min(fallbackSpans.length, 200);
    for (let i = 0; i < spanLimit; i++) {
      const span = fallbackSpans[i];
      if (span.textContent && span.textContent.trim().toLowerCase() === "download the olx app") {
        cachedDownloadAnchor = span.closest("._1hvXg") || span;
        return cachedDownloadAnchor;
      }
    }

    cachedDownloadAnchor = candidates[0] || null;
    return cachedDownloadAnchor;
  }

  function findQrScannerElement(appAnchor) {
    if (cachedQrElement && cachedQrElement.isConnected) {
      return cachedQrElement;
    }
    const appRect = appAnchor ? appAnchor.getBoundingClientRect() : null;

    for (const el of document.querySelectorAll("._AOLM")) {
      const r = el.getBoundingClientRect();
      if (r.width < 32 || r.height < 32) continue;

      const containsApp = appAnchor && (el === appAnchor || el.contains(appAnchor));
      if (!containsApp && r.width <= 260 && r.height <= 260) {
        cachedQrElement = el;
        return el;
      }

      if (containsApp && appRect) {
        const innerCandidates = el.querySelectorAll("img, svg, canvas, div");
        for (const child of innerCandidates) {
          if (child === appAnchor || child.contains(appAnchor) || appAnchor.contains(child)) continue;
          const cr = child.getBoundingClientRect();
          if (cr.width >= 32 && cr.width <= 240 && cr.height >= 32 && cr.height <= 240 && cr.right <= appRect.left + 20) {
            cachedQrElement = child;
            return child;
          }
        }
      }
    }

    if (!appAnchor || !appRect) return null;

    let parent = appAnchor.parentElement;
    for (let depth = 0; depth < 3 && parent; depth++) {
      for (const child of parent.children) {
        if (child === appAnchor || child.contains(appAnchor)) continue;
        const cr = child.getBoundingClientRect();
        const isLeftOfAnchor = cr.right <= appRect.left + 24 && Math.abs(cr.top - appRect.top) < 120;
        const isCompactBox = cr.width >= 32 && cr.width <= 260 && cr.height >= 32 && cr.height <= 260;
        if (isLeftOfAnchor && isCompactBox) {
          cachedQrElement = child;
          return child;
        }
      }
      parent = parent.parentElement;
    }

    return null;
  }

  function hideAnchorSpanCompletely(anchor, qrEl) {
    if (!anchor) return;
    const isAnchorSeparateFromQr = !qrEl || (anchor !== qrEl && !anchor.contains(qrEl));
    if (isAnchorSeparateFromQr) {
      anchor.classList.add("olx-hider-span-replaced");
      replacedAppElements.add(anchor);
    }
    anchor.querySelectorAll("span").forEach((sp) => {
      if (!qrEl || (sp !== qrEl && !sp.contains(qrEl) && !qrEl.contains(sp))) {
        sp.classList.add("olx-hider-span-replaced");
        replacedAppElements.add(sp);
      }
    });
  }

  function resetBadgeToTopLeft(badge) {
    badge.style.removeProperty("width");
    badge.style.removeProperty("height");
    badge.style.removeProperty("left");
    badge.style.removeProperty("top");
  }

  function positionTrashedAndUndo() {
    const active = settings.enabled && controlsVisible && isSiteActive();
    const badge = ensureTrashedBadge();

    clearReplacedAppElements();
    document.documentElement.classList.toggle("olx-hider-dark-theme", active && isPageDarkMode());

    if (!active) {
      badge.classList.remove("olx-trashed-visible", "olx-trashed-fb-corner");
      return;
    }

    if (IS_FACEBOOK) {
      resetBadgeToTopLeft(badge);
      badge.classList.add("olx-trashed-fb-corner");
      updateTrashedCounter();
      if (!badge.classList.contains("olx-trashed-visible")) {
        void badge.offsetWidth;
        badge.classList.add("olx-trashed-visible");
      }
      return;
    }

    badge.classList.remove("olx-trashed-fb-corner");

    if (isSearchPage() || isItemPage()) {
      resetBadgeToTopLeft(badge);
      updateTrashedCounter();
      if (!badge.classList.contains("olx-trashed-visible")) {
        void badge.offsetWidth;
        badge.classList.add("olx-trashed-visible");
      }
      return;
    }

    // Homepage (https://www.olx.in/): replace QR scanner & "Download The OLX App" space
    const anchor = findDownloadAppAnchor();
    const qrEl = findQrScannerElement(anchor);
    const qrRect = qrEl ? qrEl.getBoundingClientRect() : null;
    const appRect = anchor ? anchor.getBoundingClientRect() : null;

    const qrVisible = Boolean(
      qrRect && qrRect.width > 0 && qrRect.height > 0 && qrRect.bottom > 0 && qrRect.top < window.innerHeight
    );
    const appVisible = Boolean(
      appRect && appRect.width > 0 && appRect.height > 0 && appRect.bottom > 0 && appRect.top < window.innerHeight
    );

    if (!qrVisible && !appVisible) {
      badge.classList.remove("olx-trashed-visible");
      return;
    }

    if (qrVisible && qrEl) {
      qrEl.classList.add("olx-hider-qr-replaced");
      replacedAppElements.add(qrEl);
    }
    if (appVisible && anchor) hideAnchorSpanCompletely(anchor, qrEl);

    const unionLeft = Math.min(qrVisible ? qrRect.left : Infinity, appVisible ? appRect.left : Infinity);
    const unionTop = Math.min(qrVisible ? qrRect.top : Infinity, appVisible ? appRect.top : Infinity);
    const rightEdge = Math.max(qrVisible ? qrRect.right : -Infinity, appVisible ? appRect.right : -Infinity);
    const bottomEdge = Math.max(qrVisible ? qrRect.bottom : -Infinity, appVisible ? appRect.bottom : -Infinity);
    const unionW = rightEdge - unionLeft;
    const unionH = bottomEdge - unionTop;

    const badgeW = Math.max(176, Math.round(unionW + 14));
    const badgeH = Math.max(64, Math.round(unionH));
    const badgeLeft = Math.max(8, Math.min(window.innerWidth - badgeW - 8, unionLeft + (unionW - badgeW) / 2));
    const badgeTop = Math.max(8, Math.min(window.innerHeight - badgeH - 8, unionTop + (unionH - badgeH) / 2));

    badge.style.setProperty("width", `${badgeW}px`, "important");
    badge.style.setProperty("height", `${badgeH}px`, "important");
    badge.style.setProperty("left", `${Math.round(badgeLeft)}px`, "important");
    badge.style.setProperty("top", `${Math.round(badgeTop)}px`, "important");

    updateTrashedCounter();
    if (!badge.classList.contains("olx-trashed-visible")) {
      void badge.offsetWidth;
      badge.classList.add("olx-trashed-visible");
    }
  }

  function getNextUndoTarget() {
    while (undoStack.length > 0) {
      const top = undoStack[undoStack.length - 1];
      if (hiddenAds[top.id]) return top;
      undoStack.pop();
    }
    return null;
  }

  function ensureUndoButton() {
    let btn = document.getElementById("olx-hider-undo-btn");
    if (btn && btn.dataset.olxInstance !== SCRIPT_INSTANCE_ID) {
      btn.remove();
      btn = null;
    }
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = "olx-hider-undo-btn";
      btn.dataset.olxInstance = SCRIPT_INSTANCE_ID;
      btn.tabIndex = -1;
      btn.setAttribute("aria-hidden", "true");
      btn.setAttribute("aria-label", "Undo last trashed ad");
      btn.innerHTML = `
        <span class="olx-undo-body">
          <img src="${UNDO_ASSET_URL}" class="olx-undo-scrap-img" alt="Undo" draggable="false" loading="eager" decoding="async">
        </span>
      `;

      btn.addEventListener("pointerenter", () => {
        isUndoHovered = true;
        clearUndoAutoHideTimer();
      });

      btn.addEventListener("pointerleave", () => {
        isUndoHovered = false;
        if (btn.classList.contains("olx-undo-visible")) {
          scheduleUndoAutoHide();
        }
      });

      btn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const target = getNextUndoTarget();
        if (!target) {
          updateUndoButton();
          return;
        }
        undoDismissedByTimer = false;
        triggerUndoImpact();
        undoStack = undoStack.filter((item) => item.id !== target.id);
        await unhideAd(target.id);
      });

      document.body.appendChild(btn);
    }
    return btn;
  }

  function updateUndoButton(showDelayMs = 0, repositionBadge = true) {
    const target = getNextUndoTarget();
    const enabledForUi = Boolean(settings.enabled && controlsVisible && settings.showToast && isSiteActive());
    const isDragging = document.documentElement.classList.contains("olx-hider-dragging-active");
    const visible = Boolean(enabledForUi && target && !isDragging && !undoDismissedByTimer);
    let btn = document.getElementById("olx-hider-undo-btn");

    if (!visible) {
      if (btn) {
        const wasVisible = btn.classList.contains("olx-undo-visible");
        const delayMs = enabledForUi && !isDragging && !undoDismissedByTimer && wasVisible ? 280 : 0;
        if (delayMs > 0 && undoHideTimer) return;
        if (delayMs === 0 && undoImpactTimer) {
          clearTimeout(undoImpactTimer);
          undoImpactTimer = null;
        }
        hideUndoButton(delayMs);
      }
      if (repositionBadge) positionTrashedAndUndo();
      return;
    }

    if (!btn) btn = ensureUndoButton();
    const wasVisible = btn.classList.contains("olx-undo-visible");
    const shortTitle = target.title.length > 32 ? `${target.title.slice(0, 32)}...` : target.title;
    btn.title = `Undo: ${shortTitle}`;
    btn.setAttribute("aria-label", `Undo: ${shortTitle}`);
    showUndoButton(wasVisible ? 0 : showDelayMs);
    if (repositionBadge) positionTrashedAndUndo();
  }

  let undoRepositionRaf = null;
  function scheduleUndoReposition() {
    if (undoRepositionRaf) return;
    undoRepositionRaf = requestAnimationFrame(() => {
      undoRepositionRaf = null;
      processItemPage();
      positionTrashedAndUndo();
    });
  }

  function scheduleHomepageBadgeReposition() {
    if (IS_FACEBOOK || !isSiteActive() || isSearchPage() || isItemPage()) {
      return;
    }
    scheduleUndoReposition();
  }

  window.addEventListener("scroll", scheduleHomepageBadgeReposition, { passive: true });
  window.addEventListener("resize", scheduleHomepageBadgeReposition, { passive: true });
  window.addEventListener(
    "popstate",
    () => {
      if (!handlePossibleRouteChange()) {
        applyActiveState();
        scheduleUndoReposition();
        if (isSiteActive()) scanListings();
      }
    },
    { passive: true }
  );
  window.addEventListener("pageshow", async (e) => {
    if (e.persisted) {
      await loadStorageData();
      filterRevision += 1;
      if (isSiteActive()) scanListings();
    }
  });

  // 6. Hide / Unhide an ad card
  async function hideAd(card, details, userTriggered = false, uiDelayMs = 0) {
    const adId = details.id;

    if (userTriggered) {
      hiddenAds[adId] = details;
      sessionTrashedIds.add(adId);
      undoStack = undoStack.filter((item) => item.id !== adId);
      undoStack.push({ id: adId, title: details.title || (IS_FACEBOOK ? "Marketplace Listing" : "OLX Listing") });
      undoDismissedByTimer = false;
      schedulePersistHiddenAds();
      notifySessionTrashed("ADD_SESSION_TRASHED", adId);
      updateUndoButton(uiDelayMs);
    }

    if (card.classList.contains("olx-hider-hidden")) {
      card.classList.remove("olx-hider-collapsing", "olx-hider-card-slot-dim");
      updateBadgeCount();
      return;
    }

    card.classList.remove("olx-hider-card-slot-dim");
    setCardGridHiddenWithFlip(card, true);
    updateBadgeCount();
    if (IS_FACEBOOK && card.dataset.olxItemPage !== "true") {
      window.dispatchEvent(new Event("scroll"));
    }
  }

  async function unhideAd(adId) {
    delete hiddenAds[adId];
    sessionTrashedIds.delete(adId);
    undoStack = undoStack.filter((item) => item.id !== adId);
    schedulePersistHiddenAds();
    notifySessionTrashed("REMOVE_SESSION_TRASHED", adId);

    const escapedId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(String(adId)) : String(adId);
    const cards = document.querySelectorAll(`[data-olx-ad-id="${escapedId}"]`);
    cards.forEach((c) => {
      c.classList.remove("olx-hider-card-slot-dim");
      setCardGridHiddenWithFlip(c, false);
      c.classList.add("olx-hider-restoring");
      setTimeout(() => c.classList.remove("olx-hider-restoring"), 260);
    });

    updateBadgeCount();
    updateUndoButton();
  }

  let lastReportedBadgeCount = -1;
  let badgeUpdateTimer = null;

  function updateBadgeCount() {
    if (badgeUpdateTimer) return;
    badgeUpdateTimer = setTimeout(() => {
      badgeUpdateTimer = null;
      const hiddenOnPage = document.getElementsByClassName("olx-hider-hidden").length;
      if (hiddenOnPage === lastReportedBadgeCount) return;
      lastReportedBadgeCount = hiddenOnPage;
      try {
        chrome.runtime.sendMessage({
          type: "UPDATE_BADGE",
          count: hiddenOnPage
        });
      } catch {
        // Ignore
      }
    }, 60);
  }

  const trackedItemPageEls = new Set();

  function processItemPage() {
    if (!isItemPage()) {
      if (trackedItemPageEls.size === 0) return;
      for (const el of trackedItemPageEls) {
        el.classList.remove("olx-hider-hidden", "olx-hider-card-slot-dim", "olx-hider-collapsing");
        delete el.dataset.olxItemPage;
        delete el.dataset.olxAdId;
      }
      trackedItemPageEls.clear();
      return;
    }

    const pageRoot = findItemPageRoot();
    if (!pageRoot) return;

    if (activeDrag && activeDrag.engaged && activeDrag.card === pageRoot) {
      return;
    }

    const details = extractCurrentPageAdDetails();
    if (!details) return;

    pageRoot.dataset.olxItemPage = "true";
    pageRoot.dataset.olxAdId = details.id;
    trackedItemPageEls.add(pageRoot);

    if (!settings.enabled) {
      pageRoot.classList.remove("olx-hider-hidden", "olx-hider-card-slot-dim");
      return;
    }

    if (hiddenAds[details.id]) {
      pageRoot.classList.add("olx-hider-hidden");
    } else {
      pageRoot.classList.remove("olx-hider-hidden");
    }
  }

  function tryStartCardDrag(card, e) {
    if (!settings.enabled || !controlsVisible || !isSiteActive()) return;
    if (activeDrag || e.button !== 0 || e.ctrlKey) return;
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl) {
      if (targetEl.closest("button, input, select, textarea")) return;
      const roleBtn = targetEl.closest('[role="button"]');
      if (
        roleBtn &&
        !roleBtn.contains(card) &&
        !roleBtn.querySelector(`${FB_ITEM_LINK_SELECTOR}, a[href*="/item/"]`)
      ) {
        const br = roleBtn.getBoundingClientRect();
        if (br.width < 120 && br.height < 80) return;
      }
    }
    if (card.classList.contains("olx-hider-hidden") || card.classList.contains("olx-hider-collapsing")) return;

    const cardRect = card.getBoundingClientRect();
    if (cardRect.width <= 0 || cardRect.height <= 0) return;

    const latestDetails = cardDetailsMap.get(card) || extractAdDetails(card);
    if (!latestDetails) return;

    const dragState = {
      card,
      details: latestDetails,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      currentX: e.clientX,
      currentY: e.clientY,
      lastX: e.clientX,
      lastTime: performance.now(),
      vx: 0,
      rect: cardRect,
      ghost: null,
      shell: null,
      binEl: null,
      engaged: false,
      overBin: false,
      rafId: null,
      holdTimer: setTimeout(() => {
        if (activeDrag === dragState && !dragState.engaged) {
          engageDragCrush(dragState);
        }
      }, HOLD_DELAY_MS)
    };

    activeDrag = dragState;
  }

  // 7. Wire a listing card for Drag-Hold-Crush (revision-stamped O(1) skip for already-processed cards)
  // Returns true if the card transitioned from visible -> hidden in this call
  function processCard(card) {
    if (!card || card.dataset.olxItemPage === "true") return false;
    if (activeDrag && activeDrag.engaged && activeDrag.card === card) {
      return false;
    }

    const revStr = String(filterRevision);
    if (card.dataset.olxWired === "true" && card.dataset.olxRev === revStr) {
      return false;
    }

    if (!settings.enabled || !isSiteActive()) {
      card.classList.remove("olx-hider-hidden", "olx-hider-card-slot-dim");
      card.dataset.olxRev = revStr;
      return false;
    }

    const adId = extractAdIdFromCard(card);
    if (!adId) return false;

    const shouldHideById = Boolean(hiddenAds[adId]);
    let shouldHideByKw = false;
    if (!shouldHideById && blockedKeywords.length > 0) {
      const lowerText = (card.textContent || "").toLowerCase();
      shouldHideByKw = blockedKeywords.some((kw) => lowerText.includes(kw));
    }

    if (shouldHideById || shouldHideByKw) {
      // Safety guard: NEVER hide a multi-card container or feed wrapper!
      if (IS_FACEBOOK && card.dataset.olxWired !== "true" && countDistinctFbItemIds(card, 2) > 1) {
        return false;
      }
      card.dataset.olxAdId = adId;
      card.dataset.olxRev = revStr;
      const wasHidden = card.classList.contains("olx-hider-hidden");
      card.classList.add("olx-hider-hidden");
      return !wasHidden;
    }

    card.dataset.olxAdId = adId;
    card.dataset.olxRev = revStr;
    card.classList.remove("olx-hider-hidden");

    if (card.dataset.olxWired === "true") return false;
    card.dataset.olxWired = "true";
    card.classList.add("olx-hider-card-parent");

    // Prevent browser native link/image ghost drag from hijacking pointer drag
    card.addEventListener(
      "dragstart",
      (e) => {
        if (settings.enabled && controlsVisible && isSiteActive()) {
          e.preventDefault();
        }
      },
      true
    );

    card.addEventListener(
      "pointerdown",
      (e) => {
        tryStartCardDrag(card, e);
      },
      true
    );
    return false;
  }

  // 8. Time-sliced (<6ms/frame) batched read-then-write card scanner
  const CARD_CANDIDATE_SELECTOR = IS_FACEBOOK
    ? FB_ITEM_LINK_SELECTOR
    : 'li[data-aut-id*="itemBox"], [data-aut-id*="itemBox"], a[href*="/item/"]';
  const pendingMutationRoots = new Set();
  let pendingFullBodyScan = false;
  let fbScrollNudgeCount = 0;
  let lastFbNudgeAt = -99999;
  let fbNudgeTimer = null;

  function scheduleFbEmptyFeedNudge() {
    if (!IS_FACEBOOK || isItemPage() || !isSiteActive() || fbScrollNudgeCount >= 5) return;
    const now = performance.now();
    if (fbNudgeTimer || now - lastFbNudgeAt < 900) return;
    fbNudgeTimer = setTimeout(() => {
      fbNudgeTimer = null;
      if (!IS_FACEBOOK || isItemPage() || !isSiteActive()) return;
      const scanRoot = document.querySelector('[role="main"], main') || document.body;
      if (!scanRoot) return;
      const visibleWired = scanRoot.querySelectorAll('[data-olx-wired="true"]:not(.olx-hider-hidden)').length;
      if (visibleWired < 8) {
        fbScrollNudgeCount += 1;
        lastFbNudgeAt = performance.now();
        window.dispatchEvent(new Event("scroll"));
        window.dispatchEvent(new Event("resize"));
      }
    }, 450);
  }

  function getDefaultScanRoot() {
    if (IS_FACEBOOK) {
      return document.querySelector('[role="main"], main') || document.body || document.documentElement;
    }
    return document.body || document.documentElement;
  }

  function collectUnprocessedCandidatesFromRoots(roots, outCandidates, forceAll = false) {
    const revStr = String(filterRevision);
    const seenCandidates = new Set();
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      if (!(root instanceof Element) || !root.isConnected || isExtensionElement(root)) continue;
      if (root.matches(CARD_CANDIDATE_SELECTOR) && !seenCandidates.has(root)) {
        if (forceAll || root.dataset.olxLinkRev !== revStr) {
          seenCandidates.add(root);
          outCandidates.push(root);
        }
      }
      const nested = root.querySelectorAll(CARD_CANDIDATE_SELECTOR);
      for (let i = 0; i < nested.length; i++) {
        const el = nested[i];
        if (seenCandidates.has(el)) continue;
        if (!forceAll && el.dataset.olxLinkRev === revStr) continue;
        seenCandidates.add(el);
        outCandidates.push(el);
      }
    }
  }

  async function scanListings(specificRoots = null, forceAll = false) {
    if (!isSiteActive()) {
      processItemPage();
      updateUndoButton(0, false);
      updateBadgeCount();
      return;
    }

    if (isScanning) {
      if (specificRoots && !pendingFullBodyScan && pendingMutationRoots.size < 16) {
        for (let i = 0; i < specificRoots.length; i++) {
          pendingMutationRoots.add(specificRoots[i]);
          if (pendingMutationRoots.size >= 16) {
            pendingFullBodyScan = true;
            pendingMutationRoots.clear();
            break;
          }
        }
      } else {
        pendingFullBodyScan = true;
        pendingMutationRoots.clear();
      }
      scanPending = true;
      return;
    }
    isScanning = true;

    let newlyHiddenCount = 0;
    try {
      processItemPage();

      const roots = specificRoots || [getDefaultScanRoot()];
      const rawCandidates = [];
      collectUnprocessedCandidatesFromRoots(roots, rawCandidates, forceAll);

      const seenCards = new Set();
      let idx = 0;
      const FRAME_BUDGET_MS = 6;
      const SUB_BATCH_LIMIT = 24;
      const revStr = String(filterRevision);

      while (idx < rawCandidates.length) {
        const frameStart = performance.now();
        while (idx < rawCandidates.length && performance.now() - frameStart < FRAME_BUDGET_MS) {
          // Phase 1 (PURE READS): resolve up to 24 card containers without mutating any DOM attributes/classes
          const resolvedBatch = [];
          while (
            idx < rawCandidates.length &&
            resolvedBatch.length < SUB_BATCH_LIMIT &&
            performance.now() - frameStart < FRAME_BUDGET_MS
          ) {
            const candidate = rawCandidates[idx++];
            if (!candidate.isConnected) continue;
            const container = resolveCardContainer(candidate);
            resolvedBatch.push({ candidate, container });
          }

          // Phase 2 (PURE WRITES): apply dataset revisions, classes & event wiring in one tight write pass
          for (let b = 0; b < resolvedBatch.length; b++) {
            const { candidate, container } = resolvedBatch[b];
            candidate.dataset.olxLinkRev = revStr;
            if (container && !seenCards.has(container)) {
              seenCards.add(container);
              if (processCard(container)) {
                newlyHiddenCount += 1;
              }
            }
          }
        }

        if (idx < rawCandidates.length) {
          await new Promise((resolve) => setTimeout(resolve, 4));
        }
      }

      if (newlyHiddenCount > 0 || rawCandidates.length > 0) {
        updateBadgeCount();
      }
      if (newlyHiddenCount > 0 && IS_FACEBOOK) {
        scheduleFbEmptyFeedNudge();
      }
    } finally {
      isScanning = false;
    }

    if (scanPending) {
      scanPending = false;
      if (pendingFullBodyScan || pendingMutationRoots.size === 0) {
        pendingFullBodyScan = false;
        pendingMutationRoots.clear();
        setTimeout(() => scanListings(null, false), 160);
      } else {
        const nextRoots = Array.from(pendingMutationRoots);
        pendingMutationRoots.clear();
        setTimeout(() => scanListings(nextRoots, false), 160);
      }
    }
  }

  // 9. Zero-query MutationObserver (strictly <= 16 root cap -> O(1) microtask; disconnected off-Marketplace)
  let observerTimeout = null;
  let idleHandle = null;
  let observerActive = false;
  const IGNORED_IDS = new Set([
    "olx-hider-bin-zone",
    "olx-hider-drag-ghost",
    "olx-hider-undo-btn",
    "olx-hider-trashed-badge",
    "olx-hider-vacuum-head"
  ]);

  function isExtensionElement(node) {
    if (!(node instanceof Element)) return false;
    return IGNORED_IDS.has(node.id) || node.classList.contains("olx-vacuum-sucked-ghost");
  }

  let lastUrlHref = window.location.href;
  let queueFullRescan = false;
  let spaRescanTimers = [];

  function clearSpaRescanTimers() {
    while (spaRescanTimers.length > 0) {
      clearTimeout(spaRescanTimers.pop());
    }
  }

  function startObserver() {
    if (observerActive || !document.body) return;
    observerActive = true;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href"]
    });
  }

  function stopObserver() {
    if (!observerActive) return;
    observerActive = false;
    observer.disconnect();
    if (observerTimeout) {
      clearTimeout(observerTimeout);
      observerTimeout = null;
    }
    if (idleHandle && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    pendingMutationRoots.clear();
    pendingFullBodyScan = false;
    queueFullRescan = false;
  }

  function handlePossibleRouteChange() {
    if (window.location.href === lastUrlHref) return false;
    lastUrlHref = window.location.href;
    clearSpaRescanTimers();
    fbScrollNudgeCount = 0;

    if (isSiteActive()) {
      if (!extensionBooted) {
        bootExtensionIfActive();
        return true;
      }
      startObserver();
      applyActiveState();
      processItemPage();
      positionTrashedAndUndo();
      queueFullRescan = true;
      scanListings();
      for (const delay of [550, 1500]) {
        spaRescanTimers.push(
          setTimeout(() => {
            if (isSiteActive()) {
              processItemPage();
              positionTrashedAndUndo();
              scanListings();
            }
          }, delay)
        );
      }
    } else {
      stopObserver();
      if (extensionBooted) {
        applyActiveState();
        processItemPage();
        positionTrashedAndUndo();
      }
    }
    return true;
  }

  const observer = new MutationObserver((mutations) => {
    const routeChanged = handlePossibleRouteChange();
    if (!isSiteActive()) return;

    let addedAny = false;
    for (let mIdx = 0; mIdx < mutations.length; mIdx++) {
      const m = mutations[mIdx];
      if (m.type === "attributes") {
        const t = m.target;
        if (t instanceof Element && t.tagName === "A" && !isExtensionElement(t)) {
          delete t.dataset.olxLinkRev;
          const wiredCard = t.closest('[data-olx-wired="true"]');
          if (wiredCard) {
            delete wiredCard.dataset.olxRev;
            delete wiredCard.dataset.olxAdId;
            cardDetailsMap.delete(wiredCard);
          }
          if (!pendingFullBodyScan) {
            pendingMutationRoots.add(t);
          }
          addedAny = true;
        }
        continue;
      }
      if (pendingFullBodyScan) continue;

      const added = m.addedNodes;
      for (let nIdx = 0; nIdx < added.length; nIdx++) {
        const node = added[nIdx];
        if (!(node instanceof Element) || isExtensionElement(node)) continue;
        if (node.childElementCount === 0 && node.tagName !== "A") continue;
        if (pendingMutationRoots.size < 16) {
          pendingMutationRoots.add(node);
        } else {
          pendingFullBodyScan = true;
          pendingMutationRoots.clear();
          break;
        }
        addedAny = true;
      }
    }

    if (!addedAny && !routeChanged && !queueFullRescan) return;

    if (observerTimeout) return;

    observerTimeout = setTimeout(() => {
      observerTimeout = null;
      const flush = () => {
        idleHandle = null;
        if (!isSiteActive()) {
          pendingMutationRoots.clear();
          pendingFullBodyScan = false;
          queueFullRescan = false;
          return;
        }
        if (isItemPage()) {
          processItemPage();
        }
        if (IS_OLX && !isSearchPage() && !isItemPage() && (!cachedDownloadAnchor || !cachedDownloadAnchor.isConnected)) {
          positionTrashedAndUndo();
        }
        if (queueFullRescan || pendingFullBodyScan) {
          queueFullRescan = false;
          pendingFullBodyScan = false;
          pendingMutationRoots.clear();
          scanListings(null, false);
          return;
        }
        if (pendingMutationRoots.size === 0) return;
        const batchRoots = Array.from(pendingMutationRoots);
        pendingMutationRoots.clear();
        scanListings(batchRoots, false);
      };
      if (typeof requestIdleCallback === "function") {
        idleHandle = requestIdleCallback(flush, { timeout: 600 });
      } else {
        flush();
      }
    }, 240);
  });

  function applyExternalHiddenDiff(oldMap, newMap) {
    const prev = oldMap || {};
    const next = newMap || {};
    const changedIds = [];

    for (const k of Object.keys(prev)) {
      if (!Object.prototype.hasOwnProperty.call(next, k)) {
        changedIds.push({ id: k, hide: false });
        if (changedIds.length > 50) return false;
      }
    }
    for (const k of Object.keys(next)) {
      if (!Object.prototype.hasOwnProperty.call(prev, k)) {
        changedIds.push({ id: k, hide: true });
        if (changedIds.length > 50) return false;
      }
    }

    for (let i = 0; i < changedIds.length; i++) {
      const { id, hide } = changedIds[i];
      const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(String(id)) : String(id);
      const cards = document.querySelectorAll(`[data-olx-ad-id="${escaped}"]`);
      cards.forEach((c) => {
        c.classList.toggle("olx-hider-hidden", hide);
        if (!hide && c.dataset.olxWired !== "true") {
          delete c.dataset.olxRev;
          processCard(c);
        }
      });
    }
    processItemPage();
    updateUndoButton();
    updateBadgeCount();
    return true;
  }

  // 10. Listen for messages from popup or background
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "TOGGLE_CONTROLS") {
      toggleControlsVisibility();
      sendResponse({ controlsVisible });
      return true;
    } else if (message.type === "GET_CONTROLS_STATE") {
      sendResponse({ controlsVisible });
      return true;
    } else if (message.type === "PING_STATUS") {
      sendResponse({
        ok: true,
        isFacebook: IS_FACEBOOK,
        siteActive: isSiteActive(),
        enabled: settings.enabled,
        controlsVisible,
        wiredCards: document.querySelectorAll('[data-olx-wired="true"]').length,
        candidateLinks: document.querySelectorAll(CARD_CANDIDATE_SELECTOR).length,
        trashedCount: sessionTrashedIds.size
      });
      return true;
    } else if (message.type === "REFRESH_FILTER") {
      if (!extensionBooted || !isSiteActive()) return;
      (async () => {
        const prevHidden = hiddenAds;
        const prevKw = blockedKeywords.join("\n");
        const prevEnabled = settings.enabled;
        await loadStorageData();
        if (blockedKeywords.join("\n") !== prevKw || settings.enabled !== prevEnabled) {
          filterRevision += 1;
          scanListings(null, true);
        } else if (!applyExternalHiddenDiff(prevHidden, hiddenAds)) {
          filterRevision += 1;
          scanListings(null, true);
        }
      })();
    } else if (message.type === "SESSION_TRASHED_UPDATED") {
      if (!extensionBooted || !isSiteActive()) return;
      if (Array.isArray(message.sessionTrashedIds)) {
        const preservePending = Boolean(persistHiddenTimer || pendingLocalHiddenWrites > 0);
        const pendingLocal = preservePending ? Array.from(sessionTrashedIds).filter((id) => Boolean(hiddenAds[id])) : [];
        sessionTrashedIds.clear();
        for (const id of message.sessionTrashedIds) {
          sessionTrashedIds.add(String(id));
        }
        for (const id of pendingLocal) {
          sessionTrashedIds.add(String(id));
        }
        positionTrashedAndUndo();
      }
    }
  });

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local" || !extensionBooted || !isSiteActive()) return;
    const kwOrSettingsChanged = Boolean(changes.blockedKeywords || changes.settings);
    if (!kwOrSettingsChanged && changes.hiddenAds && (pendingLocalHiddenWrites > 0 || persistHiddenTimer)) {
      return;
    }
    const prevHidden = hiddenAds;
    await loadStorageData(false);
    if (kwOrSettingsChanged) {
      filterRevision += 1;
      scanListings(null, true);
    } else if (changes.hiddenAds) {
      if (!applyExternalHiddenDiff(prevHidden, hiddenAds)) {
        filterRevision += 1;
        scanListings(null, true);
      }
    }
  });

  // 11. Keyboard shortcuts: Ctrl to hold vacuum, Alt + H to pause/resume, Escape to cancel active drag/vacuum
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        if (activeVacuum) {
          e.preventDefault();
          stopVacuumMode(true);
          return;
        }
        if (activeDrag) {
          e.preventDefault();
          cancelActiveDrag(false);
          return;
        }
      }

      if (
        e.key === "Control" &&
        !e.repeat &&
        !e.altKey &&
        !e.metaKey &&
        !e.shiftKey &&
        settings.enabled &&
        controlsVisible &&
        isSiteActive() &&
        !isItemPage() &&
        !(activeDrag && activeDrag.engaged) &&
        !activeVacuum &&
        !(e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        startVacuumMode(lastPointerX, lastPointerY);
        return;
      }

      if (activeVacuum && e.ctrlKey && e.key !== "Control" && activeVacuum.targets.size === 0 && !activeVacuum.isPressing) {
        stopVacuumMode(true);
      }

      const isH = (e.key && (e.key.toLowerCase() === "h" || e.key === "H")) ||
                  e.code === "KeyH" ||
                  e.keyCode === 72 ||
                  e.which === 72;

      const isMatchingHotkey = isH && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;

      if (isMatchingHotkey) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        toggleControlsVisibility();
      }
    },
    true
  );

  // 12. Zero-blocking lazy initialization (zero overhead on non-Marketplace Facebook pages)
  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    window.navigation.addEventListener("currententrychange", handlePossibleRouteChange);
  }

  let bootInFlight = false;
  async function bootExtensionIfActive() {
    if (extensionBooted || bootInFlight || !isSiteActive()) return;
    bootInFlight = true;
    try {
      await loadStorageData(true);
      if (!isSiteActive()) return;
      extensionBooted = true;
      applyActiveState();

      const runInitialHide = () => {
        if (!isSiteActive()) return;
        ensureTrashedBadge();
        positionTrashedAndUndo();
        scanListings();
        startObserver();
        scheduleIdleAssetPreload();
      };

      const scheduleInitialRun = () => {
        if (typeof requestIdleCallback === "function") {
          requestIdleCallback(runInitialHide, { timeout: 900 });
        } else {
          setTimeout(runInitialHide, 150);
        }
      };

      if (document.readyState === "complete") {
        scheduleInitialRun();
      } else if (IS_FACEBOOK) {
        // Yield briefly so Facebook finishes critical React mount before first scan
        setTimeout(scheduleInitialRun, 120);
      } else {
        window.addEventListener("load", scheduleInitialRun, { once: true });
      }
    } finally {
      bootInFlight = false;
    }
  }

  if (isSiteActive()) {
    bootExtensionIfActive();
  }
})();
