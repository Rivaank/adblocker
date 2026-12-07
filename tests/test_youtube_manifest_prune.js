const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BRIDGE_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "youtube-player-bridge.js"),
  "utf8"
);

function createManifestHarness(opts = {}) {
  const docListeners = new Map();
  const postedMessages = [];
  const observedTargets = [];
  let intervalCallback = null;
  let sbOff = Boolean(opts.sbOff);
  let playerConnected = true;

  const playerClasses = new Set(["html5-video-player"]);
  const video = {
    readyState: 4,
    duration: 15,
    currentTime: 0,
    playbackRate: 1,
    muted: false,
    paused: true,
    playCalls: 0,
    play() {
      this.playCalls++;
      this.paused = false;
      return Promise.resolve();
    },
    addEventListener() {},
  };

  let player = {
    isConnected: true,
    classList: {
      contains: (cls) => playerClasses.has(cls),
      add: (cls) => playerClasses.add(cls),
      remove: (cls) => playerClasses.delete(cls),
    },
    querySelector: (sel) => (sel.includes("video") ? video : null),
    querySelectorAll: () => [],
    getVideoData: () => ({ video_id: "vid_123" }),
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
    }
    observe(target) {
      observedTargets.push({ observer: this, target });
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  class FakeXHR {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.responseType = "";
      this._rawText = "";
      this._rawResp = null;
    }
    open(_method, _url) {}
    get responseText() {
      return this._rawText;
    }
    get response() {
      return this.responseType === "json" ? this._rawResp : this._rawText;
    }
  }

  const fetchImpl =
    opts.fetchImpl ||
    (async (input) => {
      const url = typeof input === "string" ? input : input.url;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", "content-length": "11" },
      });
    });

  const windowObj = {
    MutationObserver: FakeMutationObserver,
    fetch: fetchImpl,
    postMessage: (msg) => postedMessages.push(msg),
  };

  let enforcementDialog = opts.enforcementDialog || null;

  const document = {
    readyState: "complete",
    documentElement: {
      isConnected: true,
      hasAttribute: (attr) => attr === "data-sb-off" && sbOff,
    },
    body: { isConnected: true },
    getElementById: (id) => (id === "movie_player" ? player : null),
    querySelector: (sel) => {
      if (sel.includes("ytd-enforcement-message-view-model")) return enforcementDialog;
      if (sel.includes("html5-video-player")) return player;
      if (sel.includes("video")) return video;
      return null;
    },
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
  };

  const sandboxJson = { parse: JSON.parse, stringify: JSON.stringify };
  const context = vm.createContext({
    window: windowObj,
    MutationObserver: FakeMutationObserver,
    document,
    location: { href: "https://www.youtube.com/watch?v=vid_123" },
    URL,
    Headers,
    Response,
    Request,
    XMLHttpRequest: FakeXHR,
    Date,
    Number,
    Math,
    Boolean,
    String,
    Object,
    Array,
    JSON: sandboxJson,
    Set,
    setInterval: (fn) => {
      intervalCallback = fn;
      return 1;
    },
    clearInterval: () => {},
  });

  vm.runInContext(BRIDGE_SOURCE, context);

  return {
    window: windowObj,
    JSON: sandboxJson,
    XMLHttpRequest: FakeXHR,
    player,
    video,
    postedMessages,
    observedTargets,
    setSbOff(val) {
      sbOff = val;
    },
    setEnforcementDialog(dialog) {
      enforcementDialog = dialog;
    },
    replacePlayer() {
      player.isConnected = false;
      player = { ...player, isConnected: true };
      return player;
    },
    emitDoc(name) {
      (docListeners.get(name) || []).forEach((fn) => fn());
    },
    tick() {
      if (intervalCallback) intervalCallback();
    },
  };
}

describe("YouTube proactive ad-manifest pruning", () => {
  it("strips ad fields from window.ytInitialPlayerResponse while preserving video playback data", () => {
    const h = createManifestHarness();
    h.window.ytInitialPlayerResponse = {
      videoDetails: { videoId: "abc123", title: "Test Video" },
      streamingData: { formats: [{ itag: 18 }] },
      playabilityStatus: { status: "OK" },
      adPlacements: [{ adPlacementRenderer: {} }],
      playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
      adSlots: [{ adSlotRenderer: {} }],
      adBreakParams: "xyz",
      adBreakHeartbeatParams: "hb",
    };

    const res = h.window.ytInitialPlayerResponse;
    assert.deepEqual(res.videoDetails, { videoId: "abc123", title: "Test Video" });
    assert.deepEqual(res.streamingData, { formats: [{ itag: 18 }] });
    assert.deepEqual(res.playabilityStatus, { status: "OK" });
    assert.equal("adPlacements" in res, false);
    assert.equal("playerAds" in res, false);
    assert.equal("adSlots" in res, false);
    assert.equal("adBreakParams" in res, false);
    assert.equal("adBreakHeartbeatParams" in res, false);

    assert.equal(h.postedMessages.length, 1);
    assert.equal(h.postedMessages[0].type, "SB_YT_AD_SKIPPED");
    assert.equal(h.postedMessages[0].method, "Pre-Blocked (0ms)");
  });

  it("prunes window.fetch responses for /youtubei/v1/player via string URL and Request object", async () => {
    const payload = {
      videoDetails: { videoId: "spa_vid_1" },
      streamingData: { hlsManifestUrl: "https://example.test/stream.m3u8" },
      adPlacements: [{ id: 1 }],
      adSlots: [{ id: 2 }],
      playerAds: [{ id: 3 }],
    };

    const h = createManifestHarness({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.url;
        const resp = new Response(JSON.stringify(payload), {
          status: 200,
          statusText: "OK",
          headers: {
            "content-type": "application/json; charset=UTF-8",
            "content-length": "999",
            "content-encoding": "gzip",
          },
        });
        Object.defineProperty(resp, "url", { value: url });
        return resp;
      },
    });

    // 1. String URL + .json()
    const r1 = await h.window.fetch("https://www.youtube.com/youtubei/v1/player?key=test");
    assert.equal(r1.url, "https://www.youtube.com/youtubei/v1/player?key=test");
    assert.equal(r1.headers.has("content-length"), false);
    assert.equal(r1.headers.has("content-encoding"), false);
    const j1 = await r1.json();
    assert.equal(j1.videoDetails.videoId, "spa_vid_1");
    assert.equal("adPlacements" in j1, false);
    assert.equal("adSlots" in j1, false);
    assert.equal("playerAds" in j1, false);

    // 2. Request object + .text() -> JSON.parse() (also verifies telemetry dedupe per videoId)
    const req = new Request("https://www.youtube.com/youtubei/v1/player?key=test2", { method: "POST" });
    const r2 = await h.window.fetch(req);
    const j2 = JSON.parse(await r2.text());
    assert.equal(j2.videoDetails.videoId, "spa_vid_1");
    assert.equal("adSlots" in j2, false);

    // Deduplicated telemetry for the same videoId
    assert.equal(h.postedMessages.length, 1);
  });

  it("prunes /youtubei/v1/ad_break while preserving responseContext and ignores non-player endpoints", async () => {
    const browseResponse = new Response(JSON.stringify({ adSlots: [{ keep: true }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const h = createManifestHarness({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.url;
        if (url.includes("/ad_break")) {
          return new Response(
            JSON.stringify({
              responseContext: { serviceTrackingParams: [] },
              playerAds: [{ midroll: true }],
              adPlacements: [{ midroll: true }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return browseResponse;
      },
    });

    const adBreakRes = await h.window.fetch("https://www.youtube.com/youtubei/v1/ad_break?key=k");
    const adBreakJson = await adBreakRes.json();
    assert.deepEqual(adBreakJson.responseContext, { serviceTrackingParams: [] });
    assert.equal("playerAds" in adBreakJson, false);
    assert.equal("adPlacements" in adBreakJson, false);

    const otherRes = await h.window.fetch("https://www.youtube.com/youtubei/v1/browse?key=k");
    assert.equal(otherRes, browseResponse);
  });

  it("prunes XMLHttpRequest responseText and json response for /youtubei/v1/player", () => {
    const h = createManifestHarness();
    const xhr = new h.XMLHttpRequest();
    xhr.open("POST", "https://www.youtube.com/youtubei/v1/player?key=xhr");
    xhr.readyState = 4;
    xhr.status = 200;
    xhr._rawText = JSON.stringify({
      videoDetails: { videoId: "xhr_vid_1" },
      adPlacements: [{ a: 1 }],
      adSlots: [{ b: 2 }],
    });

    const parsedText = JSON.parse(xhr.responseText);
    assert.equal(parsedText.videoDetails.videoId, "xhr_vid_1");
    assert.equal("adPlacements" in parsedText, false);
    assert.equal("adSlots" in parsedText, false);

    const xhrJson = new h.XMLHttpRequest();
    xhrJson.open("POST", "https://www.youtube.com/youtubei/v1/player?key=xhr2");
    xhrJson.readyState = 4;
    xhrJson.status = 200;
    xhrJson.responseType = "json";
    xhrJson._rawResp = {
      playerResponse: {
        videoDetails: { videoId: "xhr_vid_2" },
        playerAds: [{ c: 3 }],
      },
    };
    assert.equal("playerAds" in xhrJson.response.playerResponse, false);
    assert.equal(xhrJson.response.playerResponse.videoDetails.videoId, "xhr_vid_2");
  });

  it("passes responses through unmodified when Shield Block is disabled (data-sb-off)", async () => {
    const rawPayload = {
      videoDetails: { videoId: "off_vid" },
      adPlacements: [{ id: 1 }],
      adSlots: [{ id: 2 }],
    };
    const originalResp = new Response(JSON.stringify(rawPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const h = createManifestHarness({
      sbOff: true,
      fetchImpl: async () => originalResp,
    });

    h.window.ytInitialPlayerResponse = { ...rawPayload };
    assert.equal(h.window.ytInitialPlayerResponse.adPlacements.length, 1);

    const res = await h.window.fetch("https://www.youtube.com/youtubei/v1/player?key=off");
    assert.equal(res, originalResp);

    const xhr = new h.XMLHttpRequest();
    xhr.open("POST", "https://www.youtube.com/youtubei/v1/player?key=off");
    xhr.readyState = 4;
    xhr.status = 200;
    xhr._rawText = JSON.stringify(rawPayload);
    assert.equal(JSON.parse(xhr.responseText).adSlots.length, 1);
  });

  it("passes non-OK and malformed JSON fetch responses through safely", async () => {
    const errResp = new Response("Internal Server Error", { status: 500 });
    const badJsonResp = new Response("not valid json {{{", {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    let call = 0;
    const h = createManifestHarness({
      fetchImpl: async () => (call++ === 0 ? errResp : badJsonResp),
    });

    assert.equal(
      await h.window.fetch("https://www.youtube.com/youtubei/v1/player?key=1"),
      errResp
    );
    assert.equal(
      await h.window.fetch("https://www.youtube.com/youtubei/v1/player?key=2"),
      badJsonResp
    );
  });

  it("re-attaches detached MutationObserver on SPA navigation and never overrides user pause", () => {
    const h = createManifestHarness();
    assert.equal(h.observedTargets.length, 1);
    const firstObserver = h.observedTargets[0].observer;

    // Detach old player node and emit yt-navigate-finish
    const newPlayer = h.replacePlayer();
    h.emitDoc("yt-navigate-finish");
    assert.equal(firstObserver.disconnected, true);
    assert.equal(h.observedTargets.length, 2);
    assert.equal(h.observedTargets[1].target, newPlayer);

    // Pausing during an ad state must NOT force video.play()
    newPlayer.classList.add("ad-showing");
    h.video.paused = true;
    h.tick();
    assert.equal(h.video.playCalls, 0);
    assert.equal(h.video.paused, true);
    assert.equal(h.video.playbackRate, 16);
  });

  it("dismisses an enforcement dialog once without preventing subsequent user pauses", () => {
    let clicks = 0;
    const dialog = {
      hidden: false,
      style: {},
      getAttribute: () => null,
      closest: () => null,
      querySelector: () => ({
        click() {
          clicks++;
        },
      }),
    };

    const h = createManifestHarness();
    h.video.paused = true;
    h.setEnforcementDialog(dialog);

    // First detection dismisses once and resumes playback
    h.tick();
    assert.equal(clicks, 1);
    assert.equal(h.video.playCalls, 1);
    assert.equal(h.video.paused, false);

    // User pauses video while dismissed dialog element still lingers in DOM
    h.video.paused = true;
    h.tick();
    h.tick();
    assert.equal(clicks, 1);
    assert.equal(h.video.playCalls, 1);
    assert.equal(h.video.paused, true);
  });

  it("prunes streaming /youtubei/v1/get_watch chunks via JSON.parse and respects data-sb-off", () => {
    const h = createManifestHarness();

    // Streaming chunk 1 object: { responseContext, playerResponse }
    const chunkObj = h.JSON.parse(
      JSON.stringify({
        responseContext: { responseId: "gw_1" },
        playerResponse: {
          videoDetails: { videoId: "gw_vid_1" },
          streamingData: { formats: [] },
          adPlacements: [{ id: 1 }],
          adSlots: [{ id: 2 }],
          playerAds: [{ id: 3 }],
          adBreakParams: "bp",
        },
      })
    );
    assert.equal(chunkObj.playerResponse.videoDetails.videoId, "gw_vid_1");
    assert.equal("adPlacements" in chunkObj.playerResponse, false);
    assert.equal("adSlots" in chunkObj.playerResponse, false);
    assert.equal("playerAds" in chunkObj.playerResponse, false);
    assert.equal("adBreakParams" in chunkObj.playerResponse, false);

    // Batched array shape: [{ playerResponse }]
    const arrPayload = h.JSON.parse(
      JSON.stringify([
        {
          playerResponse: {
            videoDetails: { videoId: "gw_vid_2" },
            adPlacements: [{ id: 1 }],
            playerAds: [{ id: 2 }],
          },
        },
      ])
    );
    assert.equal("adPlacements" in arrPayload[0].playerResponse, false);
    assert.equal("playerAds" in arrPayload[0].playerResponse, false);

    // Unrelated JSON passes through untouched
    const normal = h.JSON.parse('{"hello":"world","items":[1,2,3]}');
    assert.deepEqual(normal, { hello: "world", items: [1, 2, 3] });

    // Disabled state (data-sb-off) bypasses JSON.parse pruning
    h.setSbOff(true);
    const untouched = h.JSON.parse(
      JSON.stringify({ playerResponse: { adPlacements: [{ keep: true }] } })
    );
    assert.equal(untouched.playerResponse.adPlacements.length, 1);
  });

  it("spoofs window.google_ad_status = 1 while active and restores original when disabled", () => {
    const h = createManifestHarness();
    assert.equal(h.window.google_ad_status, 1);

    h.setSbOff(true);
    assert.equal(h.window.google_ad_status, undefined);

    h.window.google_ad_status = 0;
    assert.equal(h.window.google_ad_status, 0);

    h.setSbOff(false);
    assert.equal(h.window.google_ad_status, 1);
  });
});
