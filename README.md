<div align="center">
  <img src="icons/icon128.png" alt="Shield Block Logo" width="88" height="88" />

  # Shield Block

  **Fast, privacy-first Manifest V3 ad & tracker blocker for Chromium browsers**

  Proactive zero-delay YouTube ad stripping · Pop-under & clickjacking defense · Interactive Element Zapper · Real-time Blocked Insights

  [![Manifest V3](https://img.shields.io/badge/Manifest-V3-10b981?style=flat-square&logo=googlechrome&logoColor=white)](#architecture)
  [![Version](https://img.shields.io/badge/Version-1.1.0-3b82f6?style=flat-square)](#quick-start)
  [![Telemetry](https://img.shields.io/badge/Telemetry-100%25_Local-8b5cf6?style=flat-square)](#permissions)
  [![Node Tests](https://img.shields.io/badge/Node_Tests-24_Passing-10b981?style=flat-square&logo=nodedotjs&logoColor=white)](#testing)
  [![Python Tests](https://img.shields.io/badge/Python_Tests-20_Passing-10b981?style=flat-square&logo=python&logoColor=white)](#testing)

  [Features](#features) · [Quick Start](#quick-start) · [Insights Dashboard](#insights-dashboard) · [Architecture](#architecture) · [Customizing Rules](#customizing-filter-rules) · [Testing](#testing) · [Troubleshooting](#troubleshooting)
</div>

---

## Overview

**Shield Block** blocks ads, trackers, pop-unders, cookie banners, and video interruptions across the web without sending a single byte of browsing data outside your device. All telemetry, vendor attribution, and historical statistics live exclusively in `chrome.storage.session` and `chrome.storage.local`.

---

## Features

| Protection Layer | What It Stops | How It Works | Key Files |
| :--- | :--- | :--- | :--- |
| **Network Blocker** | Ad exchanges, analytics, session replay, tracking pixels, pop-under CDNs | 492 built-in `declarativeNetRequest` rules (expandable to **29,700** with EasyList + EasyPrivacy) | [`rules/easylist.json`](rules/easylist.json), [`tools/extra-rules.txt`](tools/extra-rules.txt) |
| **Zero-Delay YouTube Shield** | Pre-roll ads, mid-roll resets, black-screen loading waits, anti-adblock modals | Prunes ad manifests at `document_start`, spoofs `google_ad_status`, and preserves mid-roll timestamps | [`youtube-player-bridge.js`](youtube-player-bridge.js) |
| **Pop-Under & Clickjack Guard** | Streaming "Watch Now" tab hijacks, `aclib` pop-unders, `about:blank` redirects | Stubs `aclib` / `_pop` / `popns` / `popcash` and wraps `window.open` in the `MAIN` world | [`page-shield-bridge.js`](page-shield-bridge.js) |
| **Cosmetic Filter & Unlocker** | Leftover ad boxes, sponsored posts, outstream players, cookie CMP banners | `html:not([data-sb-off])` stylesheets for instant toggle + automatic `overflow: hidden` scroll unlock | [`content.css`](content.css), [`content.js`](content.js) |
| **Element Zapper** | Any stubborn page distraction or custom promo box | Visual point-and-click picker (`[Esc]` to cancel) with selector safety guards for core UI landmarks | [`content.js`](content.js), [`popup.js`](popup.js) |
| **Blocked Insights UI** | Opaque "black-box" blocking & broken third-party widgets | 3-tab live inspector with vendor attribution, threat scoring, JSON export, and 1-click **Allow Domain** | [`popup.html`](popup.html), [`popup.js`](popup.js), [`background.js`](background.js) |

<details>
<summary><strong>Deep Dive: How Zero-Delay YouTube Ad Blocking Works</strong></summary>
<br />

Unlike reactive blockers that wait for an ad to start playing and then mute/fast-forward through a 5–15 second black screen, [`youtube-player-bridge.js`](youtube-player-bridge.js) runs synchronously in YouTube's `MAIN` execution world at `document_start`:

1. **Proactive Manifest Pruning**: Intercepts `window.ytInitialPlayerResponse`, `JSON.parse` (for streamed `POST /youtubei/v1/get_watch` SPA video switches), `window.fetch`, and `XMLHttpRequest` (`/youtubei/v1/player`, `/youtubei/v1/ad_break`, `/youtubei/v1/reel/reel_item_watch`) to strip `adPlacements`, `playerAds`, `adSlots`, `adBreakParams`, and `adBreakHeartbeatParams` before the player schedules an ad.
2. **Anti-Adblock Delay Shim**: Spoofs `window.google_ad_status = 1` while active so blocking `doubleclick.net` (`instream/ad_status.js`) does not trigger YouTube's 3–5 second throttling penalty.
3. **One-Shot Enforcement Dismissal**: Automatically dismisses `ytd-enforcement-message-view-model` dialogs once using a `WeakSet` guard so user pause controls (`Space` / click) are never overridden.
4. **Mid-Roll Timestamp Recovery**: If a fallback ad enters `.ad-showing`, advances the ad `<video>` directly at `16x` without calling `player.seekTo()` (which would mutate the main video's timeline). Tracks your playback position and restores it automatically if a mid-roll ad break resets the video to `0:00`—even across back-to-back ads—while ignoring live streams and manual progress-bar scrubs.

</details>

---

## Quick Start

> [!TIP]
> Loading Shield Block unpacked in **Developer mode** enables Chrome's `declarativeNetRequest.onRuleMatchedDebug` API, unlocking live per-URL and per-domain network block reporting in the popup.

1. Clone or download this repository to your computer.
2. Open `chrome://extensions` in **Chrome**, **Edge**, **Brave**, or any Chromium browser.
3. Toggle **Developer mode** on in the top-right corner.
4. Click **Load unpacked** and select the `adblocker` directory.
5. Pin **Shield Block** to your toolbar for instant access to live page insights and controls.

---

## Insights Dashboard

Clicking the toolbar icon opens a `360px` popup that adapts automatically to your system **Dark** or **Light** theme and updates live via `chrome.storage.onChanged`:

### 1. `This Page` Tab
- **Threat Level Badge**: Rates page tracking intensity from `Clean` (`0`) and `Light Ads` (`1–4`) to `Moderate Ads` (`5–15`) and `Heavy Tracking` (`16+`).
- **Vendor & Category Attribution**: Groups blocks into **Ads**, **Trackers**, **Video**, **Popups**, **Annoyances**, and **Cosmetic**, attributing raw domains to recognizable vendors (*Google AdSense*, *DoubleClick*, *Google Analytics / GTM*, *Meta Pixel*, *Microsoft Clarity*, *Hotjar*, *Adcash Popunder*, *OneTrust CMP*, *Teads*, etc.).
- **Expandable Inspector**: Filter by category pill or search by domain/URL/selector. Expand any row to inspect exact blocked URLs, resource types, rule IDs, or matched CSS selectors, copy them to your clipboard, or click **Allow Domain** to create a surgical exception.

### 2. `All-Time` Tab
- **Lifetime Metrics**: Tracks total items prevented and cumulative **Video Time Saved**.
- **Leaderboards**: Ranks your **Top Blocked Trackers & Ad Networks** and **Noisiest Websites**.
- **Portability**: Export a full JSON snapshot (**Export JSON**) or clear counters with a two-step **Reset Stats** confirmation.

### 3. `Rules` Tab
- Manage **Allowed Tracker / Ad Domains** (`domainExceptions`), **Custom Blocked Elements** (`customSelectors`) created with the Element Zapper, and **Paused Websites** (`allowlist`).

---

## Architecture

```mermaid
flowchart TB
    subgraph Tab ["Browser Tab"]
        MW1["page-shield-bridge.js (MAIN)"]
        MW2["youtube-player-bridge.js (MAIN)"]
        ISO["content.js + shared.js (ISOLATED)"]
        CSS["content.css + cosmetic-generic.css"]
        MW1 -- "postMessage" --> ISO
        MW2 -- "postMessage" --> ISO
    end

    subgraph Core ["Manifest V3 Extension"]
        DNR["declarativeNetRequest Engine"]
        SW["background.js + shared.js (Service Worker)"]
        SES[("chrome.storage.session")]
        LOC[("chrome.storage.local")]
        POP["popup.html + popup.js (3-Tab Dashboard)"]
    end

    DNR -- "onRuleMatchedDebug" --> SW
    ISO -- "runtime.sendMessage" --> SW
    SW <--> SES
    SW <--> LOC
    POP <-->|"Live RPC + storage.onChanged"| SW
```

> [!NOTE]
> Manifest V3 service workers terminate after ~30 seconds of inactivity. Shield Block persists per-tab telemetry in `chrome.storage.session` (`sb_tab_telemetry`), ensuring active tab insights survive service-worker restarts and clear automatically when the browser closes.

### `declarativeNetRequest` Priority Model

| Priority | Scope | Rule IDs | Action | Purpose |
| :---: | :--- | :---: | :--- | :--- |
| **`100`** | Dynamic | `1000+` | `allowAllRequests` | Websites paused via **Pause on this site** (`allowlist`) |
| **`100`** | Dynamic | `5000+` | `allow` | Third-party domains allowed via **Allow Domain** (`domainExceptions`) |
| **`2`** | Static | `1..N` | `allow` | Filter-list `@@` exception rules in [`rules/easylist.json`](rules/easylist.json) |
| **`1`** | Static | `N+1..29700` | `block` | Filter-list network and `$popup` blocking rules in [`rules/easylist.json`](rules/easylist.json) |

---

## Project Structure

```text
adblocker/
├── manifest.json                      # MV3 manifest (permissions, rulesets, content scripts)
├── shared.js                          # Host matching, vendor attribution & threat scoring
├── background.js                      # Service worker: DNR sync, telemetry & popup RPCs
├── content.js                         # Isolated script: cosmetic scanner, Element Zapper & relay
├── content.css                        # Built-in cosmetic element-hiding rules
├── cosmetic-generic.css               # Generated generic cosmetic stylesheet (EasyList)
├── cosmetic/
│   └── site.json                      # Generated per-domain cosmetic selector map
├── page-shield-bridge.js              # MAIN-world pop-under & window.open clickjacking guard
├── youtube-player-bridge.js           # MAIN-world YouTube manifest pruner & mid-roll recovery
├── popup.html                         # 360px 3-tab dashboard layout & theme tokens
├── popup.js                           # Safe DOM rendering, filters, search & JSON export
├── icons/                             # Extension icons (16px, 48px, 128px)
├── rules/
│   └── easylist.json                  # Compiled declarativeNetRequest static ruleset
├── tools/
│   ├── extra-rules.txt                # Curated ABP-syntax blocklist (always prioritized)
│   ├── convert_easylist.py            # ABP/EasyList -> MV3 DNR + cosmetic compiler
│   └── download_lists.py              # Fetches EasyList + EasyPrivacy and compiles rules
└── tests/
    ├── test_convert_easylist.py       # Python unit tests (20 tests)
    ├── test_insights.js               # Node unit tests for vendor attribution (6 tests)
    ├── test_youtube_manifest_prune.js # Node unit tests for YouTube pruning & pause safety (10 tests)
    ├── test_youtube_midroll.js        # Node unit tests for mid-roll timestamp recovery (8 tests)
    ├── browser-test.js                # End-to-end Playwright Chromium integration suite
    └── fixtures/
        └── sample-lists.txt           # ABP filter fixtures for automated tests
```

---

## Customizing Filter Rules

### Edit Built-In Rules
Add standard Adblock Plus (ABP) filters to [`tools/extra-rules.txt`](tools/extra-rules.txt):

```adblock
! Block an ad domain and popup tabs
||ads.example.net^
||ads.example.net^$popup

! Block third-party tracker scripts
||tracker.example.org^$script,third-party

! Block URL path patterns across resource types
/sponsored-banner/*$image,script,subdocument,xmlhttprequest
```

Recompile [`rules/easylist.json`](rules/easylist.json):

```bash
python tools/convert_easylist.py
```

### Import Full EasyList & EasyPrivacy (Optional)
Download the latest public **EasyList** and **EasyPrivacy** lists from `easylist.to` and compile them alongside [`tools/extra-rules.txt`](tools/extra-rules.txt):

```bash
python tools/download_lists.py
```

Or pass local filter files with custom rule-budget flags:

```bash
python tools/convert_easylist.py easylist.txt easyprivacy.txt --max-rules 29700 --out .
```

> [!IMPORTANT]
> [`tools/extra-rules.txt`](tools/extra-rules.txt) is always compiled **first** so Shield Block's curated rules are never dropped if public lists exceed Chrome's 30,000 static-rule cap (default budget: `29,700`). Remember to click **Reload** (`↻`) on `chrome://extensions` after recompiling.

---

## Testing

Requires **Node.js `18+`** (uses the built-in `node:test` runner—zero npm packages needed for unit tests) and **Python `3.9+`**.

### Run Unit Tests

```bash
node --test tests/test_youtube_manifest_prune.js tests/test_youtube_midroll.js tests/test_insights.js
```

```bash
python -m unittest discover -s tests -p "test_*.py" -v
```

### Validate JavaScript Syntax

```bash
node --check shared.js && node --check background.js && node --check content.js && node --check page-shield-bridge.js && node --check youtube-player-bridge.js && node --check popup.js
```

### End-to-End Browser Suite (Optional)
Requires `playwright` installed in Node and `python3` on `PATH`:

```bash
node tests/browser-test.js
```

---

## Troubleshooting

<details>
<summary><strong>A login widget, embedded player, or checkout button is broken on a site</strong></summary>
<br />

1. Click the **Shield Block** icon and check the **This Page** tab to see which third-party domains were blocked.
2. Click the suspected domain row and press **Allow Domain** to create a targeted exception (or click **Pause on this site** to allow all requests on that host).
3. Reload the tab.

</details>

<details>
<summary><strong>I accidentally hid part of a page using "Block Element"</strong></summary>
<br />

1. Open the **Shield Block** popup while on that website and switch to the **Rules** tab.
2. Under **Custom Blocked Elements (This Site)**, click **Remove** next to the saved selector.
3. Reload the page.

</details>

<details>
<summary><strong>Blocked network domains aren't showing individually under "This Page"</strong></summary>
<br />

Chrome restricts `chrome.declarativeNetRequest.onRuleMatchedDebug` to unpacked extensions running with **Developer mode** enabled on `chrome://extensions`. Cosmetic blocks, YouTube pre-blocks/skips, and intercepted pop-ups are always reported in all modes.

</details>

---

## Permissions

| Permission | Reason Required |
| :--- | :--- |
| `declarativeNetRequest` | Blocks ad/tracker requests and manages dynamic allowlist/exception rules directly in Chrome's network stack. |
| `declarativeNetRequestFeedback` | Subscribes to `onRuleMatchedDebug` (in Developer mode) so blocked domains, URLs, and rule IDs can be inspected per tab. |
| `storage` | Saves ephemeral tab telemetry in `chrome.storage.session` and user rules/all-time stats in `chrome.storage.local`. |
| `<all_urls>` | Applies cosmetic ad-hiding stylesheets, pop-under defenses, and custom element rules across websites. |
