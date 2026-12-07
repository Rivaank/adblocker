const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BRIDGE_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "youtube-player-bridge.js"),
  "utf8"
);

function createYouTubeHarness(opts = {}) {
  const docListeners = new Map();
  const videoListeners = new Map();
  const postedMessages = [];
  const seekToCalls = [];
  const skipAdCalls = [];
  let intervalCallback = null;
  let currentNow = 1_000_000;
  let sbOff = false;

  let videoId = opts.videoId || "vid_main_1";
  const playerClasses = new Set(opts.playerClasses || ["html5-video-player"]);

  const video = {
    readyState: 4,
    duration: opts.duration ?? 1800,
    currentTime: opts.currentTime ?? 0,
    playbackRate: 1,
    muted: false,
    paused: false,
    playCalls: 0,
    play() {
      this.playCalls++;
      this.paused = false;
      return Promise.resolve();
    },
    addEventListener(name, fn) {
      if (!videoListeners.has(name)) videoListeners.set(name, []);
      videoListeners.get(name).push(fn);
    },
    dispatch(name) {
      (videoListeners.get(name) || []).forEach((fn) => fn());
    },
  };

  const player = {
    classList: {
      contains: (cls) => playerClasses.has(cls),
      add: (cls) => playerClasses.add(cls),
      remove: (cls) => playerClasses.delete(cls),
    },
    querySelector: (sel) => (sel.includes("video") ? video : null),
    querySelectorAll: () => [],
    getVideoData: () => ({ video_id: videoId }),
    skipAd: opts.hasSkipAd
      ? () => {
          skipAdCalls.push({ at: currentNow, wasAd: playerClasses.has("ad-showing") });
          if (opts.skipAdClearsImmediately) {
            playerClasses.delete("ad-showing");
          }
        }
      : undefined,
    seekTo: (time, allowSeekAhead) => {
      seekToCalls.push({
        time,
        allowSeekAhead,
        duringAd: playerClasses.has("ad-showing") || playerClasses.has("ad-interrupting"),
      });
      video.currentTime = time;
    },
  };

  const document = {
    readyState: "complete",
    documentElement: {
      hasAttribute: (attr) => attr === "data-sb-off" && sbOff,
    },
    body: {},
    getElementById: (id) => (id === "movie_player" ? player : null),
    querySelector: (sel) => {
      if (sel.includes("html5-video-player")) return player;
      if (sel.includes("video")) return video;
      return null;
    },
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
  };

  const windowObj = {
    MutationObserver: null,
    postMessage: (msg) => postedMessages.push(msg),
  };

  const FakeDate = class extends Date {
    static now() {
      return currentNow;
    }
  };

  const context = vm.createContext({
    window: windowObj,
    document,
    location: { href: `https://www.youtube.com/watch?v=${videoId}` },
    URL,
    Date: FakeDate,
    Number,
    Math,
    Boolean,
    String,
    setInterval: (fn) => {
      intervalCallback = fn;
      return 1;
    },
    clearInterval: () => {},
  });

  vm.runInContext(BRIDGE_SOURCE, context);

  return {
    player,
    video,
    postedMessages,
    seekToCalls,
    skipAdCalls,
    tick(ms = 100) {
      currentNow += ms;
      if (intervalCallback) intervalCallback();
    },
    setVideoId(nextId) {
      videoId = nextId;
      context.location.href = `https://www.youtube.com/watch?v=${nextId}`;
    },
    setSbOff(off) {
      sbOff = off;
    },
    emitDoc(name, event = {}) {
      (docListeners.get(name) || []).forEach((fn) => fn(event));
    },
  };
}

describe("YouTube mid-roll ad resume behavior", () => {
  it("never calls player.seekTo during an ad and restores position if YouTube resets to 0:00", () => {
    const h = createYouTubeHarness({ duration: 1800, currentTime: 754 });
    // Normal playback tick records 754s
    h.tick();

    // Mid-roll ad starts with its own 15s stream
    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.2;
    h.tick();

    // Must never invoke player.seekTo while an ad is showing
    assert.equal(h.seekToCalls.length, 0);
    // Must advance the ad <video> directly near its end and speed up to 16x
    assert.equal(h.video.muted, true);
    assert.equal(h.video.playbackRate, 16);
    assert.equal(h.video.currentTime, 14.9);

    // Ad ends, YouTube swaps back to main video but bugs out and restarts at 0:00
    h.player.classList.remove("ad-showing");
    h.video.duration = 1800;
    h.video.currentTime = 0;
    h.video.paused = true;
    h.tick();

    // Must restore rate, mute, and seek once back to 754s
    assert.equal(h.video.muted, false);
    assert.equal(h.video.playbackRate, 1);
    assert.equal(h.seekToCalls.length, 1);
    assert.equal(h.seekToCalls[0].time, 754);
    assert.equal(h.seekToCalls[0].duringAd, false);
    assert.equal(h.video.currentTime, 754);
    assert.equal(h.video.playCalls, 1);

    // Subsequent manual seek back to 0:00 must NOT be overridden
    h.video.currentTime = 0;
    h.tick();
    assert.equal(h.seekToCalls.length, 1);
    assert.equal(h.video.currentTime, 0);
  });

  it("does not seek if YouTube natively resumes near the pre-ad timestamp", () => {
    const h = createYouTubeHarness({ duration: 1800, currentTime: 754 });
    h.tick();

    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.2;
    h.tick();

    // Ad ends and YouTube resumes naturally at 753s
    h.player.classList.remove("ad-showing");
    h.video.duration = 1800;
    h.video.currentTime = 753;
    h.tick();

    assert.equal(h.seekToCalls.length, 0);
    assert.equal(h.video.currentTime, 753);
  });

  it("preserves the original main video timestamp across back-to-back mid-roll ads", () => {
    const h = createYouTubeHarness({ duration: 1800, currentTime: 620 });
    h.tick();

    // Ad 1
    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.1;
    h.tick();

    // Brief gap between Ad 1 and Ad 2 where main video hasn't loaded yet
    h.player.classList.remove("ad-showing");
    h.video.readyState = 0;
    h.video.duration = NaN;
    h.video.currentTime = 0;
    h.tick();

    // Ad 2 begins
    h.player.classList.add("ad-showing");
    h.video.readyState = 4;
    h.video.duration = 20;
    h.video.currentTime = 0.2;
    h.tick();

    assert.equal(h.seekToCalls.length, 0);

    // Ad 2 ends and YouTube reloads main video at 0:00
    h.player.classList.remove("ad-showing");
    h.video.duration = 1800;
    h.video.currentTime = 0.4;
    h.tick();

    assert.equal(h.seekToCalls.length, 1);
    assert.equal(h.seekToCalls[0].time, 620);
    assert.equal(h.video.currentTime, 620);
  });

  it("guards against the duration-swap race before the ad stream replaces the main video", () => {
    const h = createYouTubeHarness({ duration: 1800, currentTime: 754 });
    h.tick();

    // YouTube adds .ad-showing BEFORE swapping video.src away from the 1800s main video
    h.player.classList.add("ad-showing");
    h.tick();

    // Must still mute and set 16x, but MUST NOT seek main video to 1799.9s!
    assert.equal(h.video.muted, true);
    assert.equal(h.video.playbackRate, 16);
    assert.equal(h.video.currentTime, 754);
    assert.equal(h.seekToCalls.length, 0);

    // Next tick: YouTube swaps to the actual 15s ad stream
    h.video.duration = 15;
    h.video.currentTime = 0.1;
    h.tick();
    assert.equal(h.video.currentTime, 14.9);
  });

  it("handles pre-roll ads at 0:00 without issuing a post-ad seek", () => {
    const h = createYouTubeHarness({ duration: 15, currentTime: 0 });
    h.player.classList.add("ad-showing");
    h.tick();

    assert.equal(h.video.currentTime, 14.9);
    assert.equal(h.seekToCalls.length, 0);

    h.player.classList.remove("ad-showing");
    h.video.duration = 600;
    h.video.currentTime = 0;
    h.tick();

    assert.equal(h.seekToCalls.length, 0);
    assert.equal(h.video.muted, false);
    assert.equal(h.video.playbackRate, 1);
  });

  it("never seeks on live streams", () => {
    const h = createYouTubeHarness({
      duration: Infinity,
      currentTime: 500,
      playerClasses: ["html5-video-player", "ytp-live"],
    });
    h.tick();

    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.2;
    h.tick();

    h.player.classList.remove("ad-showing");
    h.video.duration = Infinity;
    h.video.currentTime = 0;
    h.tick();

    assert.equal(h.seekToCalls.length, 0);
  });

  it("clears pending resume target on yt-navigate-start and progress bar scrub", () => {
    const h = createYouTubeHarness({ duration: 1800, currentTime: 500 });
    h.tick();

    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.2;
    h.tick();

    // User navigates to a different video
    h.setVideoId("vid_main_2");
    h.emitDoc("yt-navigate-start");
    h.player.classList.remove("ad-showing");
    h.video.duration = 900;
    h.video.currentTime = 0;
    h.tick();
    assert.equal(h.seekToCalls.length, 0);

    // Also test manual progress bar click cancelling recovery
    h.video.currentTime = 400;
    h.tick();
    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.2;
    h.tick();
    h.player.classList.remove("ad-showing");
    h.emitDoc("pointerdown", {
      target: { closest: (sel) => (sel.includes(".ytp-progress-bar") ? {} : null) },
    });
    h.video.duration = 900;
    h.video.currentTime = 0;
    h.tick();
    assert.equal(h.seekToCalls.length, 0);
  });

  it("restores player immediately if Shield Block is disabled mid-ad", () => {
    const h = createYouTubeHarness({ duration: 1800, currentTime: 300 });
    h.tick();

    h.player.classList.add("ad-showing");
    h.video.duration = 15;
    h.video.currentTime = 0.2;
    h.tick();
    assert.equal(h.video.muted, true);
    assert.equal(h.video.playbackRate, 16);

    h.setSbOff(true);
    h.tick();
    assert.equal(h.video.muted, false);
    assert.equal(h.video.playbackRate, 1);
  });
});
