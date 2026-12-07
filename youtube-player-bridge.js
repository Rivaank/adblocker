// Shield Block - YouTube Main World Player Bridge
// Executes directly in YouTube's main JavaScript context at document_start.
// Proactively strips ad manifests from player/ad_break payloads and provides 0ms fallback skipping.

(() => {
  "use strict";

  const RESUME_MAX_AGE_MS = 15000;
  const POST_AD_WATCH_MS = 3000;
  const MAX_REPORTED_MANIFESTS = 50;

  const AD_MANIFEST_KEYS = [
    "adPlacements",
    "playerAds",
    "adSlots",
    "adBreakParams",
    "adBreakHeartbeatParams",
  ];
  const PLAYER_API_RE = /\/youtubei\/v1\/(?:player|ad_break|reel\/reel_item_watch)(?:[/?#]|$)/;

  let isSkipping = false;
  let savedRate = 1;
  let savedMuted = false;
  let savedPaused = false;
  let observer = null;
  let observedTarget = null;
  let hookAttachedToVideo = null;
  let currentAdId = null;
  let reportedDuration = 0;
  let lastEnforcementReportAt = 0;

  let lastMainVideoId = "";
  let lastMainTime = 0;
  let lastMainDuration = 0;
  let resumeTarget = null;
  let adEndedAt = 0;
  const reportedManifestIds = new Set();
  const handledEnforcementDialogs = new WeakSet();

  function isShieldBlockDisabled() {
    return document.documentElement.hasAttribute("data-sb-off");
  }

  function getPlayer() {
    return (
      document.getElementById("movie_player") ||
      document.querySelector(".html5-video-player")
    );
  }

  function getVideo() {
    const player = getPlayer();
    return player
      ? player.querySelector("video.html5-main-video, video")
      : document.querySelector("video.html5-main-video, video");
  }

  function getCurrentVideoId(player) {
    try {
      if (player && typeof player.getVideoData === "function") {
        const data = player.getVideoData();
        if (data && data.video_id) return String(data.video_id);
      }
    } catch (_) {}

    try {
      const url = new URL(location.href);
      const v = url.searchParams.get("v");
      if (v) return v;
      const match = url.pathname.match(/^\/(?:shorts|embed|live)\/([^/?#]+)/);
      if (match && match[1]) return match[1];
    } catch (_) {}

    return "";
  }

  function isLivePlayback(player, video) {
    if (player && player.classList && player.classList.contains("ytp-live")) return true;
    if (video && video.duration === Infinity) return true;
    return false;
  }

  function resetMainVideoState() {
    lastMainVideoId = "";
    lastMainTime = 0;
    lastMainDuration = 0;
    resumeTarget = null;
    adEndedAt = 0;
  }

  function clearResumeTarget() {
    resumeTarget = null;
    adEndedAt = 0;
  }

  function emitSkipTelemetry(payload) {
    try {
      window.postMessage(payload, "*");
    } catch (_) {}
  }

  // --- Proactive Ad-Manifest Pruning (Zero-Delay SPA & Initial Load) ---

  function pruneObject(obj) {
    if (!obj || typeof obj !== "object") return 0;
    let removed = 0;
    for (const key of AD_MANIFEST_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const val = obj[key];
        const hasContent = Array.isArray(val) ? val.length > 0 : Boolean(val);
        delete obj[key];
        if (hasContent) removed++;
      }
    }
    return removed;
  }

  function extractPayloadVideoId(data) {
    if (!data || typeof data !== "object") return "";
    if (data.videoDetails && data.videoDetails.videoId) {
      return String(data.videoDetails.videoId);
    }
    if (
      data.playerResponse &&
      data.playerResponse.videoDetails &&
      data.playerResponse.videoDetails.videoId
    ) {
      return String(data.playerResponse.videoDetails.videoId);
    }
    if (Array.isArray(data)) {
      for (const item of data) {
        const id = extractPayloadVideoId(item);
        if (id) return id;
      }
    }
    return "";
  }

  function reportManifestPruned(videoId, sourceTag) {
    const key = videoId ? `${sourceTag}:${videoId}` : `${sourceTag}:${Date.now()}`;
    if (videoId && reportedManifestIds.has(key)) return;
    if (reportedManifestIds.size >= MAX_REPORTED_MANIFESTS) {
      reportedManifestIds.clear();
    }
    if (videoId) reportedManifestIds.add(key);

    emitSkipTelemetry({
      type: "SB_YT_AD_SKIPPED",
      adId: `manifest_${key}`,
      method: "Pre-Blocked (0ms)",
      duration: 0,
    });
  }

  function pruneAdManifest(data, sourceTag = "player") {
    if (!data || typeof data !== "object") return 0;

    let removed = 0;
    if (Array.isArray(data)) {
      for (const item of data) {
        if (item && typeof item === "object") {
          removed += pruneObject(item);
          if (item.playerResponse && typeof item.playerResponse === "object") {
            removed += pruneObject(item.playerResponse);
          }
        }
      }
    } else {
      removed += pruneObject(data);
      if (data.playerResponse && typeof data.playerResponse === "object") {
        removed += pruneObject(data.playerResponse);
      }
    }

    if (removed > 0) {
      const vid = extractPayloadVideoId(data) || getCurrentVideoId(getPlayer());
      reportManifestPruned(vid, sourceTag);
    }
    return removed;
  }

  const nativeJsonParse = JSON.parse;

  function installAdStatusShim() {
    try {
      let realStatus = window.google_ad_status;
      Object.defineProperty(window, "google_ad_status", {
        configurable: true,
        enumerable: true,
        get() {
          return isShieldBlockDisabled() ? realStatus : 1;
        },
        set(val) {
          realStatus = val;
        },
      });
    } catch (_) {
      try {
        window.google_ad_status = 1;
      } catch (_) {}
    }
  }

  function hasAdManifestCandidate(obj) {
    if (!obj || typeof obj !== "object") return false;
    if (Array.isArray(obj)) {
      if (obj.length === 0 || obj.length > 10) return false;
      const first = obj[0];
      return Boolean(
        first &&
          typeof first === "object" &&
          ("playerResponse" in first ||
            "adPlacements" in first ||
            "playerAds" in first ||
            "adSlots" in first ||
            "adBreakParams" in first)
      );
    }
    return (
      "playerResponse" in obj ||
      "adPlacements" in obj ||
      "playerAds" in obj ||
      "adSlots" in obj ||
      "adBreakParams" in obj ||
      "adBreakHeartbeatParams" in obj
    );
  }

  function installJsonParseInterceptor() {
    if (typeof nativeJsonParse !== "function") return;
    try {
      JSON.parse = function () {
        const parsed = nativeJsonParse.apply(this, arguments);
        if (!isShieldBlockDisabled() && hasAdManifestCandidate(parsed)) {
          pruneAdManifest(parsed, "stream");
        }
        return parsed;
      };
    } catch (_) {}
  }

  function installInitialPlayerResponseTrap() {
    try {
      let currentVal = window.ytInitialPlayerResponse;
      if (currentVal && typeof currentVal === "object" && !isShieldBlockDisabled()) {
        pruneAdManifest(currentVal, "initial");
      }

      Object.defineProperty(window, "ytInitialPlayerResponse", {
        configurable: true,
        enumerable: true,
        get() {
          return currentVal;
        },
        set(nextVal) {
          if (nextVal && typeof nextVal === "object" && !isShieldBlockDisabled()) {
            pruneAdManifest(nextVal, "initial");
          }
          currentVal = nextVal;
        },
      });
    } catch (_) {}
  }

  function extractRequestUrl(input) {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    try {
      return String(input || "");
    } catch (_) {
      return "";
    }
  }

  function installFetchInterceptor() {
    if (typeof window.fetch !== "function") return;
    const nativeFetch = window.fetch;

    try {
      window.fetch = function (input) {
        const reqUrl = extractRequestUrl(input);
        if (!PLAYER_API_RE.test(reqUrl) || isShieldBlockDisabled()) {
          return nativeFetch.apply(this, arguments);
        }

        const sourceTag = reqUrl.includes("/ad_break") ? "ad_break" : "player";
        return nativeFetch.apply(this, arguments).then(async (response) => {
          if (!response || !response.ok || isShieldBlockDisabled()) {
            return response;
          }

          try {
            const contentType =
              response.headers && typeof response.headers.get === "function"
                ? response.headers.get("content-type") || ""
                : "";
            if (contentType && !contentType.includes("json")) {
              return response;
            }

            const cloned = response.clone();
            const data = await cloned.json();
            const removed = pruneAdManifest(data, sourceTag);
            if (removed === 0) {
              return response;
            }

            const headers = new Headers(response.headers);
            headers.delete("content-length");
            headers.delete("content-encoding");
            if (!headers.has("content-type")) {
              headers.set("content-type", "application/json");
            }

            const prunedResponse = new Response(JSON.stringify(data), {
              status: response.status,
              statusText: response.statusText,
              headers,
            });
            try {
              Object.defineProperty(prunedResponse, "url", { value: response.url || reqUrl });
            } catch (_) {}
            return prunedResponse;
          } catch (_) {
            return response;
          }
        });
      };
    } catch (_) {}
  }

  function installXhrInterceptor() {
    if (typeof XMLHttpRequest === "undefined" || !XMLHttpRequest.prototype) return;

    try {
      const proto = XMLHttpRequest.prototype;
      const nativeOpen = proto.open;
      const textDesc = Object.getOwnPropertyDescriptor(proto, "responseText");
      const respDesc = Object.getOwnPropertyDescriptor(proto, "response");

      proto.open = function (_method, url) {
        const urlStr = extractRequestUrl(url);
        this._sbInterceptUrl = PLAYER_API_RE.test(urlStr) ? urlStr : "";
        this._sbPrunedCache = null;
        return nativeOpen.apply(this, arguments);
      };

      function getPrunedXhrPayload(xhr, rawValue, isJsonObject) {
        if (xhr._sbPrunedCache) return xhr._sbPrunedCache;
        try {
          const parsed = isJsonObject
            ? nativeJsonParse(JSON.stringify(rawValue))
            : nativeJsonParse(rawValue);
          const sourceTag = xhr._sbInterceptUrl.includes("/ad_break") ? "ad_break" : "player";
          const removed = pruneAdManifest(parsed, sourceTag);
          xhr._sbPrunedCache = {
            pruned: removed > 0,
            obj: parsed,
            text: removed > 0 ? JSON.stringify(parsed) : rawValue,
          };
        } catch (_) {
          xhr._sbPrunedCache = { pruned: false, obj: rawValue, text: rawValue };
        }
        return xhr._sbPrunedCache;
      }

      if (textDesc && typeof textDesc.get === "function") {
        Object.defineProperty(proto, "responseText", {
          configurable: true,
          enumerable: textDesc.enumerable,
          get() {
            const raw = textDesc.get.call(this);
            if (
              !this._sbInterceptUrl ||
              isShieldBlockDisabled() ||
              this.readyState !== 4 ||
              this.status < 200 ||
              this.status >= 300 ||
              typeof raw !== "string" ||
              !raw
            ) {
              return raw;
            }
            const cached = getPrunedXhrPayload(this, raw, false);
            return cached.pruned ? cached.text : raw;
          },
        });
      }

      if (respDesc && typeof respDesc.get === "function") {
        Object.defineProperty(proto, "response", {
          configurable: true,
          enumerable: respDesc.enumerable,
          get() {
            const raw = respDesc.get.call(this);
            if (
              !this._sbInterceptUrl ||
              isShieldBlockDisabled() ||
              this.readyState !== 4 ||
              this.status < 200 ||
              this.status >= 300
            ) {
              return raw;
            }
            if (typeof raw === "string" && raw) {
              const cached = getPrunedXhrPayload(this, raw, false);
              return cached.pruned ? cached.text : raw;
            }
            if (this.responseType === "json" && raw && typeof raw === "object") {
              const cached = getPrunedXhrPayload(this, raw, true);
              return cached.pruned ? cached.obj : raw;
            }
            return raw;
          },
        });
      }
    } catch (_) {}
  }

  // Install manifest & bait interceptors synchronously at document_start before YouTube scripts execute.
  installAdStatusShim();
  installJsonParseInterceptor();
  installInitialPlayerResponseTrap();
  installFetchInterceptor();
  installXhrInterceptor();

  // --- Reactive Player Safeguards & Mid-Roll Position Recovery ---

  function isDialogHidden(el) {
    if (!el) return true;
    if (el.hidden || (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true")) {
      return true;
    }
    if (el.style && el.style.display === "none") return true;
    const paperDialog = typeof el.closest === "function" ? el.closest("tp-yt-paper-dialog") : null;
    if (paperDialog) {
      if (
        paperDialog.hidden ||
        (typeof paperDialog.getAttribute === "function" &&
          paperDialog.getAttribute("aria-hidden") === "true") ||
        (paperDialog.style && paperDialog.style.display === "none")
      ) {
        return true;
      }
    }
    return false;
  }

  function checkAndDismissEnforcement() {
    const dialog = document.querySelector("ytd-enforcement-message-view-model");
    if (!dialog || handledEnforcementDialogs.has(dialog) || isDialogHidden(dialog)) {
      return;
    }

    handledEnforcementDialogs.add(dialog);
    const dismissBtn = dialog.querySelector(
      "#dismiss-button button, button#dismiss-button"
    );
    if (dismissBtn) {
      try {
        dismissBtn.click();
      } catch (_) {}
    } else if (typeof dialog.remove === "function") {
      dialog.remove();
    }

    const now = Date.now();
    if (now - lastEnforcementReportAt > 2000) {
      lastEnforcementReportAt = now;
      emitSkipTelemetry({
        type: "SB_YT_AD_SKIPPED",
        adId: `enf_${now}`,
        method: "Anti-Adblock Dismissed",
        duration: 0,
      });
    }

    const video = getVideo();
    if (video && video.paused && typeof video.play === "function") {
      video.play().catch(() => {});
    }
  }

  function isPlayerShowingAd(player) {
    return (
      Boolean(player) &&
      (player.classList.contains("ad-showing") ||
        player.classList.contains("ad-interrupting"))
    );
  }

  function recordNormalPlayback(player, video) {
    const videoId = getCurrentVideoId(player);
    if (videoId && lastMainVideoId && videoId !== lastMainVideoId) {
      resetMainVideoState();
    }

    if (resumeTarget) return;
    if (isLivePlayback(player, video)) {
      lastMainTime = 0;
      lastMainDuration = 0;
      if (videoId) lastMainVideoId = videoId;
      return;
    }

    if (
      video.readyState >= 2 &&
      Number.isFinite(video.duration) &&
      video.duration > 0 &&
      Number.isFinite(video.currentTime) &&
      video.currentTime > 0
    ) {
      if (videoId) lastMainVideoId = videoId;
      lastMainTime = video.currentTime;
      lastMainDuration = video.duration;
    }
  }

  function maybeRestoreMainPosition(player, video) {
    if (!resumeTarget) return;

    const now = Date.now();
    const videoId = getCurrentVideoId(player);

    if (
      now > resumeTarget.expiresAt ||
      (adEndedAt > 0 && now - adEndedAt > POST_AD_WATCH_MS) ||
      (videoId && resumeTarget.videoId && videoId !== resumeTarget.videoId)
    ) {
      clearResumeTarget();
      return;
    }

    if (isLivePlayback(player, video)) {
      clearResumeTarget();
      return;
    }

    if (
      video.readyState < 1 ||
      !Number.isFinite(video.duration) ||
      video.duration <= resumeTarget.time + 1
    ) {
      return;
    }

    const curTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;

    // If YouTube already resumed near the saved position, do not interfere.
    if (curTime >= resumeTarget.time - 5) {
      lastMainTime = curTime;
      lastMainDuration = video.duration;
      clearResumeTarget();
      return;
    }

    // If YouTube reset playback back near 0:00 (or far behind the pre-ad timestamp), restore once.
    if (curTime < 3 || curTime < resumeTarget.time - 10) {
      const targetTime = resumeTarget.time;
      clearResumeTarget();
      try {
        if (typeof player.seekTo === "function") {
          player.seekTo(targetTime, true);
        } else {
          video.currentTime = targetTime;
        }
      } catch (_) {
        try {
          video.currentTime = targetTime;
        } catch (_) {}
      }

      lastMainTime = targetTime;
      lastMainDuration = video.duration;

      if (!savedPaused && video.paused && typeof video.play === "function") {
        video.play().catch(() => {});
      }
    }
  }

  function handleAd(player, video) {
    adEndedAt = 0;
    const isNewAd = !isSkipping;
    if (isNewAd) {
      isSkipping = true;
      currentAdId = `ad_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      reportedDuration = 0;

      // Capture the pre-ad main video timestamp once per ad break so back-to-back ads preserve it.
      const videoId = getCurrentVideoId(player);
      const sameVideo = !videoId || !lastMainVideoId || videoId === lastMainVideoId;
      if (
        !resumeTarget &&
        sameVideo &&
        !isLivePlayback(player, video) &&
        lastMainTime > 3 &&
        lastMainDuration > 0 &&
        lastMainTime < lastMainDuration - 2
      ) {
        resumeTarget = {
          videoId: lastMainVideoId || videoId,
          time: lastMainTime,
          duration: lastMainDuration,
          expiresAt: Date.now() + RESUME_MAX_AGE_MS,
        };
      } else if (resumeTarget) {
        // Extend expiry across back-to-back ads in the same ad break.
        resumeTarget.expiresAt = Date.now() + RESUME_MAX_AGE_MS;
      }

      if (video.playbackRate <= 2) {
        savedRate = video.playbackRate;
      }
      savedMuted = video.muted;
      savedPaused = Boolean(video.paused);
      video.muted = true;
    }

    let usedNativeSkip = false;
    // 1. Direct native YouTube player skip API (0ms instant skip)
    if (typeof player.skipAd === "function") {
      try {
        player.skipAd();
        usedNativeSkip = true;
      } catch (_) {}
    }

    // 2. Click any UI skip buttons inside the player immediately
    const skipSelectors = [
      ".ytp-skip-ad-button",
      ".ytp-ad-skip-button",
      ".ytp-ad-skip-button-modern",
      ".ytp-ad-skip-button-container button",
      ".ytp-ad-overlay-close-button",
      ".ytp-ad-image-overlay button",
    ];
    player.querySelectorAll(skipSelectors.join(", ")).forEach((btn) => {
      try {
        btn.click();
        usedNativeSkip = true;
      } catch (_) {}
    });

    // If skipAd() already ended the ad and restored the main video, never seek/speed up the main video.
    if (!isPlayerShowingAd(player)) {
      if (isNewAd) {
        emitSkipTelemetry({
          type: "SB_YT_AD_SKIPPED",
          adId: currentAdId,
          method: usedNativeSkip ? "Native Skip" : "Ad Cleared",
          duration: 0,
        });
      }
      restoreNormalPlayback(player, video);
      return;
    }

    // 3. For unskippable ads still playing, accelerate to 16x and advance the ad <video> directly.
    // Never call player.seekTo() or force video.play() during an ad so user pause controls still work.
    video.playbackRate = 16;

    const hasValidDur = Number.isFinite(video.duration) && video.duration > 0;
    const looksLikeMainStream =
      hasValidDur &&
      lastMainDuration > 0 &&
      Math.abs(video.duration - lastMainDuration) < 0.5 &&
      lastMainTime > 3 &&
      Math.abs(video.currentTime - lastMainTime) < 3;

    const dur = hasValidDur && !looksLikeMainStream ? Math.round(video.duration) : 0;
    if (hasValidDur && !looksLikeMainStream && video.duration > 0.25) {
      const targetAdTime = Math.max(0, video.duration - 0.1);
      if (video.currentTime < targetAdTime - 0.1) {
        try {
          video.currentTime = targetAdTime;
        } catch (_) {}
      }
    }

    // Emit once per ad, and backfill duration if metadata loaded a frame later
    if (isNewAd) {
      reportedDuration = dur;
      emitSkipTelemetry({
        type: "SB_YT_AD_SKIPPED",
        adId: currentAdId,
        method: usedNativeSkip ? "Native Skip" : "16x Fast-Forward",
        duration: dur,
      });
    } else if (dur > 0 && reportedDuration === 0 && currentAdId) {
      reportedDuration = dur;
      emitSkipTelemetry({
        type: "SB_YT_AD_DURATION",
        adId: currentAdId,
        duration: dur,
      });
    }
  }

  function restoreNormalPlayback(player, video) {
    if (!isSkipping) return;
    isSkipping = false;
    currentAdId = null;
    reportedDuration = 0;

    if (resumeTarget) {
      adEndedAt = Date.now();
    }

    if (video) {
      try {
        video.playbackRate = savedRate || 1;
        video.muted = savedMuted || false;
      } catch (_) {}
    }

    if (player && video) {
      maybeRestoreMainPosition(player, video);
    }
  }

  function processAdState() {
    if (isShieldBlockDisabled()) {
      if (isSkipping) {
        clearResumeTarget();
        restoreNormalPlayback(getPlayer(), getVideo());
      }
      return;
    }

    checkAndDismissEnforcement();

    const player = getPlayer();
    const video = getVideo();
    if (!player || !video) return;

    // Attach native event listeners to video element if not already hooked
    if (hookAttachedToVideo !== video) {
      hookAttachedToVideo = video;
      video.addEventListener("timeupdate", processAdState);
      video.addEventListener("playing", processAdState);
      video.addEventListener("loadedmetadata", processAdState);
    }

    if (isPlayerShowingAd(player)) {
      handleAd(player, video);
    } else {
      restoreNormalPlayback(player, video);
      maybeRestoreMainPosition(player, video);
      recordNormalPlayback(player, video);
    }
  }

  function setupObserver() {
    const target = getPlayer() || document.body || document.documentElement;
    if (!target || !window.MutationObserver) return;

    if (observer) {
      if (observedTarget === target && observedTarget.isConnected !== false) {
        return;
      }
      try {
        observer.disconnect();
      } catch (_) {}
      observer = null;
      observedTarget = null;
    }

    observedTarget = target;
    observer = new window.MutationObserver(() => {
      processAdState();
    });
    observer.observe(target, {
      attributes: true,
      attributeFilter: ["class"],
      childList: true,
      subtree: true,
    });
  }

  // Cancel any pending mid-roll recovery if the user manually scrubs the progress bar.
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!resumeTarget) return;
      const target = event && event.target;
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest(".ytp-progress-bar, .ytp-progress-bar-container")
      ) {
        clearResumeTarget();
      }
    },
    true
  );

  // Active safety loop (every 100ms)
  setInterval(processAdState, 100);

  // Hook YouTube SPA navigation events
  document.addEventListener("yt-navigate-start", () => {
    isSkipping = false;
    resetMainVideoState();
    processAdState();
  });

  document.addEventListener("yt-navigate-finish", () => {
    setupObserver();
    processAdState();
  });

  document.addEventListener("yt-page-data-updated", () => {
    processAdState();
  });

  // Start immediately at document_start
  processAdState();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      setupObserver();
      processAdState();
    });
  } else {
    setupObserver();
    processAdState();
  }
})();
