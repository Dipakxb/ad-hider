# 🏷️ OLX Ad Hider - Chrome Extension

A lightweight, high-performance Chrome extension (Manifest V3) that lets you hide any listing on OLX with one click, keeping unwanted ads hidden across reloads, searches, and future visits.

---

## ✨ Features

- **Hotkey-Activated Mode (`Alt + H`)**:
  - The page remains completely clean with no buttons or checkboxes cluttering your view.
  - Press **`Alt + H`** on any OLX page to instantly reveal all **"✕ Hide"** buttons, card tick boxes, and the floating **"Select All"** bar.
  - Press **`Alt + H`** again whenever you are done to hide the controls and browse cleanly.
- **Bulk Selection & "Select All"**:
  - Floating action bar with a **"Select All"** tick box and a **"Confirm Hide (N)"** button.
  - Tick boxes on every ad card so you can select multiple listings or select all and uncheck what you want to keep.
  - One-click confirmation hides all selected items together.
- **One-Click In-Page Hiding**: Individual **"✕ Hide"** button on every ad card for quick single-item hiding.
- **Persistent Across Searches & Reloads**: Hidden ads are saved in `chrome.storage.local` and automatically disappear whenever you visit or refresh OLX.
- **Dynamic Infinite-Scroll Support**: Uses an optimized `MutationObserver` to hide unwanted listings even as new items load dynamically when scrolling down.
- **In-Page Undo Toast**: Shows a quick bottom-right notification with an **"Undo"** button whenever you hide single or multiple listings.
- **Bulk Unhide in Popup**: Select All checkbox and **"Confirm Unhide"** button inside the extension popup dashboard.
- **Keyword-Based Auto-Hiding**: Set custom keyword rules (e.g., `"box only"`, `"broken"`, `"rtx 2060"`) to automatically hide matching ads without manually clicking each one.
- **Interactive Extension Popup**:
  - View all hidden ads with their thumbnail image, title, price, and location.
  - Search / filter through your hidden ads list.
  - One-click **"Unhide"** to restore individual listings or **"Clear All"** to restore everything.
  - Export hidden listings as a JSON backup.
- **Privacy-Friendly**: 100% local, runs completely inside your browser with zero analytics or external tracking.

---

## 🚀 How to Install in Chrome, Brave, or Edge

Loading this unpacked extension takes under 30 seconds:

1. Open your browser and navigate to:
   ```
   chrome://extensions
   ```
   *(For Brave: `brave://extensions` | For Edge: `edge://extensions`)*

2. In the top-right corner, toggle **Developer mode** to **ON**.

3. Click the **"Load unpacked"** button in the top-left menu.

4. In the folder picker dialog, select this folder:
   ```
   D:\Code\scrapper\extension
   ```

5. **Done!** The **OLX Ad Hider** extension is now active.
   - *Tip*: Click the puzzle piece icon (Extensions) in your browser toolbar and pin **OLX Ad Hider** for quick access.

---

## 🎯 How to Use on OLX

1. Go to [olx.in](https://www.olx.in) (or search for `rtx`).
2. Press **`Alt + H`** on your keyboard to reveal the **"✕ Hide"** buttons and **Select All** tick boxes.
3. Choose how to hide ads:
   - **Single ad**: Click **"Hide"** on any ad card to remove it immediately.
   - **Bulk hide**: Check the tick boxes (or click **"Select All"** in the floating bar), uncheck what you want to keep, and click **"Confirm Hide"**.
4. Press **`Alt + H`** again when you're done to hide the buttons and enjoy a clean page!
5. Click the **OLX Ad Hider** icon in your browser toolbar anytime to:
   - Review your hidden ads list.
   - Restore / Unhide any ad.
   - Add keyword auto-hide rules.
