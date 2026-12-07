// Shield Block - Main World Page Shield Bridge
// Runs directly in the page's execution context at document_start across all pages.
// Defuses pop-under libraries (aclib, popns, _pop) and guards window.open against clickjacking.

(() => {
  "use strict";

  function isShieldBlockDisabled() {
    return document.documentElement.hasAttribute("data-sb-off");
  }

  function notifyPopupIntercepted(payload) {
    try {
      window.postMessage({ type: "SB_POPUP_INTERCEPTED", ...payload }, "*");
    } catch (_) {}
  }

  // --- 1. Defuse aclib and Pop-under Engines ---
  const defusedMethods = new Set();
  function defuseAclibCall(methodName) {
    return (opts) => {
      if (isShieldBlockDisabled()) return;
      const zoneId = opts && opts.zoneId ? String(opts.zoneId) : "";
      const key = `${methodName}:${zoneId}`;
      if (!defusedMethods.has(key)) {
        defusedMethods.add(key);
        notifyPopupIntercepted({
          url: zoneId ? `aclib.${methodName} (zone ${zoneId})` : `aclib.${methodName}`,
          trigger: "aclib-defused",
          zoneId,
        });
      }
    };
  }

  const aclibStub = {
    runPop: defuseAclibCall("runPop"),
    runBanner: defuseAclibCall("runBanner"),
    runAutoTag: defuseAclibCall("runAutoTag"),
    runPush: defuseAclibCall("runPush"),
    runInPage: defuseAclibCall("runInPage"),
    runInterstitial: defuseAclibCall("runInterstitial"),
  };

  try {
    Object.defineProperty(window, "aclib", {
      get: () => aclibStub,
      set: () => {},
      configurable: true,
    });
  } catch (_) {
    window.aclib = aclibStub;
  }

  try {
    window._pop = [];
    window.popns = {};
    window.popcash = {};
  } catch (_) {}

  // --- 2. Guard window.open against Ad Pop-ups & Clickjacking ---
  try {
    const nativeOpen = window.open;
    const AD_POPUP_PATTERN = /(acscdn|acsbiz|adcash|llvpn|popads|popcash|admaven|onclick|richpush|trafficstars|yllix|propellerads|clickadu|exdynsrv|tsyndicate|wtmstats|realsrv|deliveryengine|ad-delivery|bet|casino)/i;

    window.open = function (url) {
      if (isShieldBlockDisabled()) {
        return nativeOpen.apply(this, arguments);
      }

      const urlStr = url ? String(url) : "";

      // Check if URL directly matches known ad or popunder networks
      if (urlStr && AD_POPUP_PATTERN.test(urlStr)) {
        notifyPopupIntercepted({ url: urlStr, trigger: "ad-url" });
        return null;
      }

      // Check for blank tab / about:blank popups spawned during link clicks (classic clickjacking)
      if (!urlStr || urlStr === "about:blank" || urlStr === "") {
        const activeEl = document.activeElement;
        if (activeEl && (activeEl.tagName === "A" || activeEl.closest("a"))) {
          const anchor = activeEl.tagName === "A" ? activeEl : activeEl.closest("a");
          const href = anchor.getAttribute("href") || "";
          if (href && !href.startsWith("javascript:") && href !== "#") {
            notifyPopupIntercepted({ url: href, trigger: "clickjack-blank" });
            return null;
          }
        }
      }

      return nativeOpen.apply(this, arguments);
    };
  } catch (_) {}
})();
