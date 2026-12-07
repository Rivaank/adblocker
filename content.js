// Shield Block content script. Runs in every frame at document_start.
// Loaded after shared.js, which provides coversHost().

(() => {
  const COSMETIC_RULES = [
    {
      id: "adsense",
      label: "Google AdSense / GPT",
      category: "Ads",
      selector:
        "ins.adsbygoogle, .adsbygoogle, [data-ad-slot], [data-ad-client], div[id^='google_ads_iframe'], div[id^='div-gpt-ad'], div[data-google-query-id], iframe[src*='googlesyndication.com'], iframe[src*='doubleclick.net']",
    },
    {
      id: "ad-frames",
      label: "Ad Network Frame",
      category: "Ads",
      selector:
        "iframe[src*='adnxs.com'], iframe[src*='criteo.com'], iframe[src*='amazon-adsystem.com'], iframe[src*='rubiconproject.com'], iframe[src*='pubmatic.com'], iframe[src*='openx.net'], iframe[src*='acscdn.com'], iframe[src*='llvpn.com']",
    },
    {
      id: "native-rec",
      label: "Native / Recommendation Ads",
      category: "Ads",
      selector:
        ".trc_rbox_container, [id^='taboola-'], .OUTBRAIN, .dianomi_advert, .mgid-widget, .zergnet-widget",
    },
    {
      id: "yt-slot",
      label: "YouTube Ad Container",
      category: "Video",
      selector:
        "ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-banner-promo-renderer, ytd-statement-banner-renderer, ytd-display-ad-renderer, ytd-promoted-sparkles-web-renderer, ytd-promoted-video-renderer, ytd-companion-slot-renderer, ytd-action-companion-ad-renderer, #masthead-ad, #player-ads, .ytp-ad-survey, ytd-enforcement-message-view-model",
    },
    {
      id: "search-ad",
      label: "Sponsored Search Result",
      category: "Ads",
      selector:
        "#tvcap, #bottomads, div[data-text-ad], div[aria-label='Ads'], .b_ad, #b_results .b_ad, [data-cel-widget*='sponsored'], .s-sponsored-label-info-icon",
    },
    {
      id: "social-ad",
      label: "Promoted Social Post",
      category: "Ads",
      selector:
        "shreddit-ad-post, shreddit-comments-page-ad, #ad-frame, .promotedlink, reddit-sidebar-ad, [data-testid='post-container'][data-promoted='true'], [data-testid='placementTracking'], .tw-interstitial-ad, div[data-ad-banner]",
    },
    {
      id: "outstream",
      label: "Floating Video Ad",
      category: "Video",
      selector:
        ".connatix-player, div[id^='aniview'], .primis-player-container, div[class*='outstream-player'], div[class*='sticky-player'], div[class*='floating-video'], #outstream-player, div[id^='vidx_']",
    },
    {
      id: "cookie-cmp",
      label: "Cookie Consent Banner",
      category: "Annoyances",
      selector:
        "#onetrust-banner-sdk, #onetrust-consent-sdk, #cookie-banner, .cookie-notice, .consent-modal, .qc-cmp2-container, #usercentrics-root, div[id*='consent-banner'], div[class*='cookie-banner']",
    },
    {
      id: "anti-adblock",
      label: "Anti-Adblock Overlay",
      category: "Annoyances",
      selector:
        ".adblock-overlay, #adblock-modal, [class*='adblock-overlay'], [id*='adblock-notice'], .sp_veil, div[id^='sp_message'], div[class*='adblock-modal']",
    },
    {
      id: "sticky-bar",
      label: "Sticky Banner / Click Trap",
      category: "Ads",
      selector:
        ".sticky-ad-bar, .floating-ad-banner, .bottom-sticky-ad, .aclib-overlay, div[id^='aclib'], div[class*='popunder'], div[class*='click-trap']",
    },
  ];

  const host = location.hostname;
  const root = document.documentElement;

  let active = true;
  let lastCosmeticSignature = "";
  let pickerActive = false;
  let highlightBox = null;
  let pickerBanner = null;
  let currentTargetEl = null;

  function safeSend(message) {
    try {
      if (chrome.runtime && chrome.runtime.id) {
        chrome.runtime.sendMessage(message, () => {
          void chrome.runtime.lastError;
        });
      }
    } catch (_) {
      // Extension context invalidated or worker sleeping
    }
  }

  function applyState(enabled, allowlist) {
    const allowed = (allowlist || []).some((entry) => coversHost(entry, host));
    active = enabled !== false && !allowed;
    if (active) {
      root.removeAttribute("data-sb-off");
    } else {
      root.setAttribute("data-sb-off", "");
    }
  }

  // --- Listen for YouTube Ad Skips and Popups from Main World Bridges ---
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || !active) return;

    if (event.data.type === "SB_YT_AD_SKIPPED") {
      safeSend({
        type: "recordVideoSkip",
        host,
        adId: event.data.adId || "",
        method: event.data.method || "Skipped",
        duration: Number(event.data.duration) || 0,
      });
    } else if (event.data.type === "SB_YT_AD_DURATION") {
      safeSend({
        type: "updateVideoSkipDuration",
        adId: event.data.adId || "",
        duration: Number(event.data.duration) || 0,
      });
    } else if (event.data.type === "SB_POPUP_INTERCEPTED") {
      safeSend({
        type: "recordPopupBlocked",
        url: event.data.url || "",
        trigger: event.data.trigger || "popup",
        zoneId: event.data.zoneId || "",
        host,
      });
    }
  });

  // --- Interactive Element Picker (Zapper) ---

  const GENERIC_CLASS_RE = /^(sb-|style-scope$|ytd-|yt-|html5-|flex$|grid$|hidden$|active$|open$|show$)/;
  const PROTECTED_SELECTOR =
    "html, body, ytd-app, ytd-masthead, ytd-topbar-logo-renderer, ytd-player, #masthead, #logo, #logo-icon, #movie_player, #player, #content, video";

  function isProtectedNode(el) {
    if (!el || el === document.body || el === root) return true;
    return typeof el.matches === "function" && el.matches(PROTECTED_SELECTOR);
  }

  function selectorHitsProtected(selector) {
    try {
      const matched = document.querySelectorAll(selector);
      if (matched.length > 20) return true;
      for (const node of matched) {
        if (isProtectedNode(node) || node.querySelector(PROTECTED_SELECTOR)) {
          return true;
        }
      }
      return false;
    } catch (_) {
      return true;
    }
  }

  function stepForElement(el) {
    if (el.id && !/^\d/.test(el.id)) {
      return `#${CSS.escape(el.id)}`;
    }
    const tag = el.tagName.toLowerCase();
    const rawClass = typeof el.getAttribute === "function" ? el.getAttribute("class") || "" : "";
    const specificClasses = rawClass
      .trim()
      .split(/\s+/)
      .filter((c) => c && !c.includes(":") && !GENERIC_CLASS_RE.test(c));
    if (specificClasses.length > 0) {
      return `${tag}.${specificClasses.slice(0, 2).map((c) => CSS.escape(c)).join(".")}`;
    }
    if (el.parentElement) {
      const siblings = Array.from(el.parentElement.children).filter((c) => c.tagName === el.tagName);
      if (siblings.length > 1) {
        return `${tag}:nth-of-type(${siblings.indexOf(el) + 1})`;
      }
    }
    return tag;
  }

  function generateSelector(el) {
    if (!el || isProtectedNode(el)) return null;

    // Avoid targeting raw inline SVG primitives directly; step up to their nearest safe host if small.
    let target = el;
    if (target instanceof SVGElement && target.parentElement && !isProtectedNode(target.parentElement)) {
      target = target.closest("button, a, div, span, [id]") || target.parentElement;
      if (isProtectedNode(target)) return null;
    }

    const parts = [];
    let cur = target;
    for (let depth = 0; depth < 4 && cur && cur !== document.body && cur !== root; depth++) {
      const part = stepForElement(cur);
      parts.unshift(part);
      const candidate = parts.join(" > ");
      if (cur.id && !/^\d/.test(cur.id)) {
        return selectorHitsProtected(candidate) ? null : candidate;
      }
      try {
        if (document.querySelectorAll(candidate).length === 1 && !selectorHitsProtected(candidate)) {
          return candidate;
        }
      } catch (_) {}
      cur = cur.parentElement;
    }

    const finalSelector = parts.join(" > ");
    if (!finalSelector || selectorHitsProtected(finalSelector)) return null;
    return finalSelector;
  }

  function cleanupPicker() {
    pickerActive = false;
    if (highlightBox && highlightBox.parentNode) highlightBox.remove();
    if (pickerBanner && pickerBanner.parentNode) pickerBanner.remove();
    highlightBox = null;
    pickerBanner = null;
    currentTargetEl = null;
    document.removeEventListener("mousemove", onPickerMove, true);
    document.removeEventListener("click", onPickerClick, true);
    document.removeEventListener("keydown", onPickerKeyDown, true);
  }

  function onPickerMove(e) {
    if (!pickerActive) return;
    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (!target || target === highlightBox || target === pickerBanner || target === root || target === document.body) {
      return;
    }
    currentTargetEl = target;
    const rect = target.getBoundingClientRect();
    if (highlightBox) {
      highlightBox.style.top = `${rect.top + window.scrollY}px`;
      highlightBox.style.left = `${rect.left + window.scrollX}px`;
      highlightBox.style.width = `${rect.width}px`;
      highlightBox.style.height = `${rect.height}px`;
    }
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    e.preventDefault();
    e.stopPropagation();

    const target = currentTargetEl;
    if (target) {
      const selector = generateSelector(target);
      if (selector) {
        target.style.setProperty("display", "none", "important");
        safeSend({
          type: "addCustomSelector",
          host,
          selector,
        });
      }
    }
    cleanupPicker();
  }

  function onPickerKeyDown(e) {
    if (e.key === "Escape" || e.keyCode === 27) {
      cleanupPicker();
    }
  }

  function startElementPicker() {
    if (pickerActive) cleanupPicker();
    pickerActive = true;

    highlightBox = document.createElement("div");
    highlightBox.className = "sb-picker-overlay";
    highlightBox.style.cssText = `
      position: absolute;
      z-index: 2147483646;
      border: 2px solid #ef4444;
      background: rgba(239, 68, 68, 0.25);
      pointer-events: none;
      transition: all 0.05s ease;
      border-radius: 4px;
    `;
    document.body.appendChild(highlightBox);

    pickerBanner = document.createElement("div");
    pickerBanner.className = "sb-picker-banner";
    pickerBanner.style.cssText = `
      position: fixed;
      top: 16px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483647;
      background: #0f172a;
      color: #ffffff;
      padding: 10px 18px;
      border-radius: 30px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 4px 16px rgba(0,0,0,0.3);
      border: 1px solid #334155;
      display: flex;
      align-items: center;
      gap: 8px;
      cursor: default;
    `;
    pickerBanner.innerHTML = `
      <span>🎯 <strong>Click an element</strong> to block it</span>
      <span style="color: #94a3b8; font-weight: normal;">| Press [Esc] to cancel</span>
    `;
    document.body.appendChild(pickerBanner);

    document.addEventListener("mousemove", onPickerMove, true);
    document.addEventListener("click", onPickerClick, true);
    document.addEventListener("keydown", onPickerKeyDown, true);
  }

  // --- Cosmetic Ad Scanner & Reporter ---

  function scanCosmeticAds() {
    if (!active || !document.body) return;

    const counted = new WeakSet();
    const matchedRules = [];
    let totalFound = 0;

    for (const rule of COSMETIC_RULES) {
      try {
        const nodes = document.querySelectorAll(rule.selector);
        let ruleCount = 0;
        nodes.forEach((el) => {
          if (!counted.has(el)) {
            counted.add(el);
            ruleCount++;
          }
        });
        if (ruleCount > 0) {
          totalFound += ruleCount;
          matchedRules.push({
            id: rule.id,
            label: rule.label,
            category: rule.category,
            selector: rule.selector,
            count: ruleCount,
          });
        }
      } catch (_) {}
    }

    // Unlock body scroll if anti-adblock modal locked overflow
    if (document.body.style.overflow === "hidden" || getComputedStyle(document.body).overflow === "hidden") {
      const hasAdblockNotice = document.querySelector(".adblock-overlay, #adblock-modal, [class*='adblock']");
      if (hasAdblockNotice) {
        document.body.classList.add("sb-unlocked");
      }
    }

    const signature = matchedRules.map((r) => `${r.id}:${r.count}`).join("|");
    if (totalFound > 0 && signature !== lastCosmeticSignature) {
      lastCosmeticSignature = signature;
      safeSend({
        type: "recordCosmetic",
        count: totalFound,
        rules: matchedRules,
        host,
      });
    }
  }

  // --- Pop-under & Unprompted Redirect Protection (Isolated Fallback) ---

  function setupPopupProtection() {
    try {
      const origOpen = window.open;
      window.open = function (...args) {
        if (!active) return origOpen.apply(this, args);
        const targetUrl = args[0] ? String(args[0]) : "";
        if (
          targetUrl &&
          /(popads|popcash|admaven|onclick|richpush|trafficstars|yllix|propellerads|acscdn|llvpn)/i.test(targetUrl)
        ) {
          safeSend({
            type: "recordPopupBlocked",
            url: targetUrl,
            trigger: "ad-url",
            host,
          });
          return null;
        }
        return origOpen.apply(this, args);
      };
    } catch (_) {}
  }

  // --- Dynamic Style Injection ---

  function injectSiteStyle(selectors) {
    if (!selectors || selectors.length === 0) return;
    const style = document.createElement("style");
    style.textContent = selectors
      .map((selector) => `html:not([data-sb-off]) ${selector}{display:none!important}`)
      .join("\n");
    root.appendChild(style);
  }

  // --- Initialization ---

  setupPopupProtection();

  try {
    chrome.storage.local.get(["enabled", "allowlist"], (stored) => {
      applyState(stored.enabled, stored.allowlist);
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !("enabled" in changes || "allowlist" in changes)) return;
      chrome.storage.local.get(["enabled", "allowlist"], (stored) => {
        applyState(stored.enabled, stored.allowlist);
      });
    });
  } catch (_) {}

  try {
    chrome.runtime.sendMessage({ type: "siteSelectors", host }, (response) => {
      void chrome.runtime.lastError;
      if (response && response.selectors) injectSiteStyle(response.selectors);
    });
    chrome.runtime.sendMessage({ type: "getCustomSelectors", host }, (response) => {
      void chrome.runtime.lastError;
      if (response && response.selectors) injectSiteStyle(response.selectors);
    });
  } catch (_) {}

  chrome.runtime.onMessage.addListener((msg, _sender, sendResp) => {
    if (msg.type === "startElementPicker") {
      startElementPicker();
      sendResp({ ok: true });
    }
    return true;
  });

  scanCosmeticAds();
  setInterval(scanCosmeticAds, 2000);
})();
