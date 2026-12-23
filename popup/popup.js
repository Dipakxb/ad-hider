// Ad Hider — Minimal Popup Controller (Manifest V3)

document.addEventListener("DOMContentLoaded", async () => {
  "use strict";

  const headerStatus = document.getElementById("headerStatus");
  const masterToggle = document.getElementById("masterToggle");
  const tabButtons = document.querySelectorAll(".tab-btn");
  const tabContents = document.querySelectorAll(".tab-content");

  const adsList = document.getElementById("adsList");
  const adsEmptyState = document.getElementById("adsEmptyState");
  const hiddenCountBadge = document.getElementById("hiddenCountBadge");
  const searchHiddenInput = document.getElementById("searchHiddenInput");
  const unhideAllBtn = document.getElementById("unhideAllBtn");
  const popupBulkRow = document.getElementById("popupBulkRow");
  const popupSelectAll = document.getElementById("popupSelectAll");
  const popupConfirmUnhideBtn = document.getElementById("popupConfirmUnhideBtn");

  const keywordForm = document.getElementById("keywordForm");
  const keywordInput = document.getElementById("keywordInput");
  const keywordsWrap = document.getElementById("keywordsWrap");
  const keywordsEmptyState = document.getElementById("keywordsEmptyState");
  const keywordCountBadge = document.getElementById("keywordCountBadge");

  const showToastToggle = document.getElementById("showToastToggle");
  const animationToggle = document.getElementById("animationToggle");
  const toggleCurrentTabBtn = document.getElementById("toggleCurrentTabBtn");
  const exportBtn = document.getElementById("exportBtn");
  const resetAllBtn = document.getElementById("resetAllBtn");

  const fbPermissionBanner = document.getElementById("fbPermissionBanner");
  const grantFbPermBtn = document.getElementById("grantFbPermBtn");
  const tabStatusBanner = document.getElementById("tabStatusBanner");
  const tabStatusDot = document.getElementById("tabStatusDot");
  const tabStatusText = document.getElementById("tabStatusText");
  const reloadTabBtn = document.getElementById("reloadTabBtn");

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

  const PLACEHOLDER_ICON_SVG = `
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.5"></rect>
      <circle cx="8.5" cy="9.5" r="1.5"></circle>
      <path d="M21 15l-4.5-4.5L7 20"></path>
    </svg>
  `;

  let hiddenAds = {};
  let blockedKeywords = [];
  let settings = { enabled: true, showToast: true, hideAnimation: true, shortcutOnly: false };
  const selectedPopupIds = new Set();
  let searchRafId = null;

  async function loadState() {
    const data = await chrome.storage.local.get(["hiddenAds", "blockedKeywords", "settings"]);
    hiddenAds = data.hiddenAds || {};
    blockedKeywords = data.blockedKeywords || [];
    settings = Object.assign({ enabled: true, showToast: true, hideAnimation: true, shortcutOnly: false }, data.settings || {});
  }

  async function saveState() {
    await chrome.storage.local.set({ hiddenAds, blockedKeywords, settings });
  }

  async function refreshTabDiagnosticStatus() {
    if (!tabStatusBanner || !tabStatusText || !reloadTabBtn || !tabStatusDot) return;
    try {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeTab = activeTabs && activeTabs[0];
      if (!activeTab?.id || !activeTab.url) return;
      const isSupported = activeTab.url.includes("olx.") || activeTab.url.includes("facebook.com");
      if (!isSupported) return;

      tabStatusBanner.hidden = false;
      reloadTabBtn.onclick = async () => {
        await chrome.tabs.reload(activeTab.id);
        window.close();
      };

      try {
        const res = await chrome.tabs.sendMessage(activeTab.id, { type: "PING_STATUS" });
        if (res && res.ok) {
          reloadTabBtn.hidden = true;
          tabStatusDot.className = "status-dot";
          if (res.isFacebook && !res.siteActive) {
            tabStatusText.textContent = "Open facebook.com/marketplace to filter";
          } else if (!res.enabled) {
            tabStatusText.textContent = "Paused globally";
          } else if (!res.controlsVisible) {
            tabStatusDot.classList.add("is-warn");
            tabStatusText.textContent = "HUD hidden on tab (Alt + H)";
          } else {
            tabStatusDot.classList.add("is-ready");
            const siteName = res.isFacebook ? "FB Marketplace" : "OLX";
            tabStatusText.textContent = `${siteName} · ${res.wiredCards} listings active`;
          }
          return;
        }
      } catch {
        // Content script not attached yet
      }

      tabStatusDot.className = "status-dot is-warn";
      tabStatusText.textContent = "Tab needs refresh to connect";
      reloadTabBtn.hidden = false;
    } catch {
      // Ignore
    }
  }

  async function ensureActiveTabReady() {
    try {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeTab = activeTabs && activeTabs[0];
      if (activeTab?.id) {
        await new Promise((resolve) => {
          chrome.runtime.sendMessage({ type: "ENSURE_INJECTED", tabId: activeTab.id }, () => {
            void chrome.runtime.lastError;
            resolve();
          });
        });
      }
    } catch {
      // Ignore
    }
    await refreshTabDiagnosticStatus();
  }

  try {
    if (chrome.permissions && fbPermissionBanner && grantFbPermBtn) {
      const hasFbPerm = await chrome.permissions.contains({ origins: ["*://*.facebook.com/*"] });
      if (!hasFbPerm) {
        fbPermissionBanner.hidden = false;
        grantFbPermBtn.addEventListener("click", async () => {
          try {
            const granted = await chrome.permissions.request({ origins: ["*://*.facebook.com/*"] });
            if (granted) {
              fbPermissionBanner.hidden = true;
              await ensureActiveTabReady();
            }
          } catch {
            // Ignore
          }
        });
      }
    }
  } catch {
    // Ignore
  }

  // 1. Tab Switching
  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      tabButtons.forEach((b) => b.classList.remove("active"));
      tabContents.forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      const targetContent = document.getElementById(btn.getAttribute("data-tab"));
      if (targetContent) targetContent.classList.add("active");
    });
  });

  // 2. Settings
  function renderSettings() {
    masterToggle.checked = settings.enabled;
    headerStatus.textContent = settings.enabled ? "Active" : "Paused";
    headerStatus.classList.toggle("is-paused", !settings.enabled);
    showToastToggle.checked = settings.showToast;
    animationToggle.checked = settings.hideAnimation;
  }

  masterToggle.addEventListener("change", async () => {
    settings.enabled = masterToggle.checked;
    renderSettings();
    await saveState();
    refreshTabDiagnosticStatus();
  });

  showToastToggle.addEventListener("change", async () => {
    settings.showToast = showToastToggle.checked;
    await saveState();
  });

  animationToggle.addEventListener("change", async () => {
    settings.hideAnimation = animationToggle.checked;
    await saveState();
  });

  if (toggleCurrentTabBtn) {
    toggleCurrentTabBtn.addEventListener("click", async () => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tabs && tabs[0]?.id) {
          await chrome.tabs.sendMessage(tabs[0].id, { type: "TOGGLE_CONTROLS" });
          refreshTabDiagnosticStatus();
        }
      } catch {
        // Ignore unsupported tab
      }
    });
  }

  // 3. Hidden Listings
  function getCurrentFilteredIds() {
    const filterTerm = (searchHiddenInput.value || "").toLowerCase().trim();
    const adIds = Object.keys(hiddenAds);
    if (!filterTerm) return adIds;

    return adIds.filter((id) => {
      const ad = hiddenAds[id];
      const platform = String(id).startsWith("fb_") ? "fb facebook marketplace" : "olx";
      return (
        (ad.title || "").toLowerCase().includes(filterTerm) ||
        (ad.location || "").toLowerCase().includes(filterTerm) ||
        (ad.price || "").toLowerCase().includes(filterTerm) ||
        platform.includes(filterTerm)
      );
    });
  }

  function updatePopupBulkState(filteredIds) {
    const count = selectedPopupIds.size;
    if (popupConfirmUnhideBtn) {
      popupConfirmUnhideBtn.disabled = count === 0;
      popupConfirmUnhideBtn.textContent = count > 0 ? `Restore (${count})` : "Restore";
    }
    if (popupSelectAll) {
      if (count === 0) {
        popupSelectAll.checked = false;
        popupSelectAll.indeterminate = false;
      } else if (count >= filteredIds.length && filteredIds.length > 0) {
        popupSelectAll.checked = true;
        popupSelectAll.indeterminate = false;
      } else {
        popupSelectAll.checked = false;
        popupSelectAll.indeterminate = true;
      }
    }
  }

  function createPlaceholder() {
    const p = document.createElement("div");
    p.className = "ad-thumb-placeholder";
    p.innerHTML = PLACEHOLDER_ICON_SVG;
    return p;
  }

  const POPUP_PAGE_SIZE = 100;
  let renderedAdsCount = 0;
  let currentSortedFilteredIds = [];

  function buildPopupAdRow(id, filteredIdsRef) {
    const ad = hiddenAds[id];
    const isFb = String(id).startsWith("fb_");

    const cardEl = document.createElement("div");
    cardEl.className = "ad-card-item";

    const itemChk = document.createElement("input");
    itemChk.type = "checkbox";
    itemChk.className = "popup-ad-item-chk";
    itemChk.title = "Select to restore";
    itemChk.checked = selectedPopupIds.has(id);
    itemChk.addEventListener("change", (e) => {
      e.stopPropagation();
      if (itemChk.checked) selectedPopupIds.add(id);
      else selectedPopupIds.delete(id);
      updatePopupBulkState(filteredIdsRef);
    });

    let thumbEl;
    if (ad.image) {
      thumbEl = document.createElement("img");
      thumbEl.className = "ad-thumb";
      thumbEl.loading = "lazy";
      thumbEl.decoding = "async";
      thumbEl.src = ad.image;
      thumbEl.alt = "";
      thumbEl.onerror = () => {
        thumbEl.replaceWith(createPlaceholder());
      };
    } else {
      thumbEl = createPlaceholder();
    }

    const infoEl = document.createElement("div");
    infoEl.className = "ad-info";

    const titleRow = document.createElement("div");
    titleRow.className = "ad-title-row";

    const siteTag = document.createElement("span");
    siteTag.className = "ad-site-tag";
    siteTag.textContent = isFb ? "FB" : "OLX";

    const titleLink = document.createElement("a");
    titleLink.className = "ad-title";
    titleLink.textContent = ad.title || (isFb ? "Marketplace Listing" : "OLX Listing");
    titleLink.href = ad.url || "#";
    titleLink.target = "_blank";
    titleLink.rel = "noopener noreferrer";
    titleLink.title = ad.title || "";

    titleRow.appendChild(siteTag);
    titleRow.appendChild(titleLink);

    const metaEl = document.createElement("div");
    metaEl.className = "ad-meta";

    const priceSpan = document.createElement("span");
    priceSpan.className = "ad-price";
    priceSpan.textContent = ad.price || "";

    const locSpan = document.createElement("span");
    locSpan.className = "ad-location";
    locSpan.textContent = ad.location ? `· ${ad.location}` : "";

    metaEl.appendChild(priceSpan);
    metaEl.appendChild(locSpan);

    infoEl.appendChild(titleRow);
    infoEl.appendChild(metaEl);

    const unhideBtn = document.createElement("button");
    unhideBtn.type = "button";
    unhideBtn.className = "unhide-btn";
    unhideBtn.textContent = "Restore";
    unhideBtn.title = "Restore this listing";
    unhideBtn.addEventListener("click", async () => {
      delete hiddenAds[id];
      selectedPopupIds.delete(id);
      await saveState();
      renderHiddenAds();
    });

    cardEl.appendChild(itemChk);
    cardEl.appendChild(thumbEl);
    cardEl.appendChild(infoEl);
    cardEl.appendChild(unhideBtn);
    return cardEl;
  }

  function appendNextPopupAdsChunk() {
    if (renderedAdsCount >= currentSortedFilteredIds.length) return;
    const end = Math.min(currentSortedFilteredIds.length, renderedAdsCount + POPUP_PAGE_SIZE);
    const frag = document.createDocumentFragment();
    for (let i = renderedAdsCount; i < end; i++) {
      const id = currentSortedFilteredIds[i];
      if (!hiddenAds[id]) continue;
      frag.appendChild(buildPopupAdRow(id, currentSortedFilteredIds));
    }
    renderedAdsCount = end;
    adsList.appendChild(frag);
  }

  adsList.addEventListener(
    "scroll",
    () => {
      if (adsList.scrollTop + adsList.clientHeight >= adsList.scrollHeight - 140) {
        appendNextPopupAdsChunk();
      }
    },
    { passive: true }
  );

  function renderHiddenAds() {
    const adIds = Object.keys(hiddenAds);
    hiddenCountBadge.textContent = String(adIds.length);
    adsList.textContent = "";
    renderedAdsCount = 0;

    const filteredIds = getCurrentFilteredIds();
    if (filteredIds.length === 0) {
      currentSortedFilteredIds = [];
      adsEmptyState.style.display = "flex";
      unhideAllBtn.style.display = "none";
      if (popupBulkRow) popupBulkRow.style.display = "none";
      selectedPopupIds.clear();
      updatePopupBulkState(filteredIds);
      return;
    }

    adsEmptyState.style.display = "none";
    unhideAllBtn.style.display = "inline-block";
    if (popupBulkRow) popupBulkRow.style.display = "flex";

    for (const selId of selectedPopupIds) {
      if (!hiddenAds[selId]) selectedPopupIds.delete(selId);
    }

    filteredIds.sort((a, b) => (hiddenAds[b].timestamp || 0) - (hiddenAds[a].timestamp || 0));
    currentSortedFilteredIds = filteredIds;

    appendNextPopupAdsChunk();
    updatePopupBulkState(filteredIds);
  }

  if (popupSelectAll) {
    popupSelectAll.addEventListener("change", (e) => {
      const currentFilteredIds = getCurrentFilteredIds();
      if (e.target.checked) {
        currentFilteredIds.forEach((id) => selectedPopupIds.add(id));
      } else {
        selectedPopupIds.clear();
      }
      renderHiddenAds();
    });
  }

  if (popupConfirmUnhideBtn) {
    popupConfirmUnhideBtn.addEventListener("click", async () => {
      if (selectedPopupIds.size === 0) return;
      selectedPopupIds.forEach((id) => {
        delete hiddenAds[id];
      });
      selectedPopupIds.clear();
      await saveState();
      renderHiddenAds();
    });
  }

  searchHiddenInput.addEventListener("input", () => {
    if (searchRafId) cancelAnimationFrame(searchRafId);
    searchRafId = requestAnimationFrame(() => {
      searchRafId = null;
      renderHiddenAds();
    });
  });

  unhideAllBtn.addEventListener("click", async () => {
    const count = Object.keys(hiddenAds).length;
    if (count === 0) return;
    if (confirm(`Restore all ${count} hidden listings?`)) {
      hiddenAds = {};
      selectedPopupIds.clear();
      await saveState();
      renderHiddenAds();
    }
  });

  // 4. Keyword Rules
  function renderKeywords() {
    keywordCountBadge.textContent = String(blockedKeywords.length);
    keywordsWrap.textContent = "";

    if (blockedKeywords.length === 0) {
      keywordsEmptyState.style.display = "flex";
      return;
    }

    keywordsEmptyState.style.display = "none";
    const frag = document.createDocumentFragment();

    blockedKeywords.forEach((kw, index) => {
      const chip = document.createElement("div");
      chip.className = "keyword-chip";

      const text = document.createElement("span");
      text.textContent = kw;

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "remove-kw";
      removeBtn.setAttribute("aria-label", `Remove ${kw}`);
      removeBtn.innerHTML = "&times;";
      removeBtn.addEventListener("click", async () => {
        blockedKeywords.splice(index, 1);
        await saveState();
        renderKeywords();
      });

      chip.appendChild(text);
      chip.appendChild(removeBtn);
      frag.appendChild(chip);
    });

    keywordsWrap.appendChild(frag);
  }

  keywordForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = keywordInput.value.toLowerCase().trim();
    if (val && !blockedKeywords.includes(val)) {
      blockedKeywords.push(val);
      keywordInput.value = "";
      await saveState();
      renderKeywords();
    }
  });

  // 5. Export & Reset
  exportBtn.addEventListener("click", () => {
    const exportData = {
      exportedAt: new Date().toISOString(),
      hiddenAds,
      blockedKeywords
    };
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ad-hider-hidden-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  resetAllBtn.addEventListener("click", async () => {
    if (confirm("Reset all hidden listings and keyword filters?")) {
      hiddenAds = {};
      blockedKeywords = [];
      settings = { enabled: true, showToast: true, hideAnimation: true, shortcutOnly: false };
      selectedPopupIds.clear();
      await saveState();
      renderSettings();
      renderHiddenAds();
      renderKeywords();
    }
  });

  await loadState();
  renderSettings();
  renderHiddenAds();
  renderKeywords();
  await ensureActiveTabReady();
});
