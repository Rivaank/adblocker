// Browser test for Shield Block.
//
// Copies the extension, converts the sample filter lists into the copy, loads it into
// Chromium, and checks what the browser actually fetches on a test page. The page has ad
// scripts, a banner, a click-triggered pop-up, and elements the hiding rules should hide.
//
// Needs Playwright with Chromium installed, plus Python 3:
//     node tests/browser-test.js
// Exits with status 1 if any check fails.

const { execFileSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright");

const PROJECT_DIR = path.resolve(__dirname, "..");
const CONVERTER = path.join(PROJECT_DIR, "tools", "convert_easylist.py");
const FIXTURE_LISTS = path.join(__dirname, "fixtures", "sample-lists.txt");
const PORT = 8080;
const FAKE_HOSTS = [
  "pubsite.test",
  "adserver-sample.test",
  "popads-sample.test",
  "doubleclick.net",
  "www.youtube.com",
];
const TINY_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

const TEST_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<script src="http://adserver-sample.test/a.js"></script>
<script src="http://pubsite.test/allowed.js"></script>
<img src="http://pubsite.test/banner-ad-1.gif" alt="">
<script src="http://doubleclick.net/ad.js"></script>
<div class="overlay-ad" id="t1">overlay</div>
<div class="site-banner" id="t2">site banner</div>
<div class="generic-hidden" id="t3">negated rule, stays visible</div>
<div class="multi-site" id="t4">listed for two domains</div>
<button id="b">open pop-up</button>
<script>
  document.getElementById("b").onclick = () =>
    window.open("http://popads-sample.test/pop", "_blank");
</script>
</body></html>`;

// Two seconds of silent 8-bit mono WAV, so the video element has a real duration. (A duration
// faked with defineProperty would not be visible to the content script, which runs in its own
// JavaScript world.)
function silentWavDataUri(seconds) {
  const sampleRate = 8000;
  const dataLength = sampleRate * seconds;
  const wav = Buffer.alloc(44 + dataLength, 128);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataLength, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate, 28); // byte rate
  wav.writeUInt16LE(1, 32); // block align
  wav.writeUInt16LE(8, 34); // bits per sample
  wav.write("data", 36);
  wav.writeUInt32LE(dataLength, 40);
  return `data:audio/wav;base64,${wav.toString("base64")}`;
}

// A stand-in for a YouTube watch page: a player with one video element that plays an ad-length clip.
const YOUTUBE_PAGE = `<!doctype html>
<html><body>
<div class="html5-video-player">
  <video class="html5-main-video" preload="auto" src="${silentWavDataUri(2)}"></video>
</div>
</body></html>`;

const EXPECT_BLOCKED = {
  adScript: false,
  allowedScript: true,
  banner: false,
  doubleclick: false,
  popup: false,
  display: ["none", "none", "block", "none"],
};
const EXPECT_BLOCKING_OFF = {
  adScript: true,
  allowedScript: true,
  banner: true,
  doubleclick: true,
  popup: true,
  display: ["block", "block", "block", "block"],
};
const EXPECT_SITE_ALLOWED = {
  adScript: true,
  allowedScript: true,
  banner: true,
  doubleclick: true,
  popup: null, // not asserted: pop-up handling for an allowlisted page is still under review
  display: ["block", "block", "block", "block"],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  (${detail})`}`);
  return ok ? 0 : 1;
}

function compare(label, observed, expected) {
  let failures = 0;
  for (const key of Object.keys(expected)) {
    if (expected[key] === null) continue;
    const ok = JSON.stringify(observed[key]) === JSON.stringify(expected[key]);
    failures += check(
      `${label}: ${key}`,
      ok,
      `expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(observed[key])}`
    );
  }
  return failures;
}

function startFakeServer(requested) {
  const server = http.createServer((req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    const pathname = req.url.split("?")[0];
    requested.push(`${host}${pathname}`);
    if (host === "pubsite.test" && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(TEST_PAGE);
    }
    if (host === "www.youtube.com" && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(YOUTUBE_PAGE);
    }
    if (pathname.endsWith(".js")) {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end("window.__loaded = true;");
    }
    if (pathname.endsWith(".gif")) {
      res.writeHead(200, { "content-type": "image/gif" });
      return res.end(TINY_GIF);
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>pop-up</title>");
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

async function main() {
  // Work on a copy so the project folder is never changed by the test.
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "shield-block-ext-"));
  fs.cpSync(PROJECT_DIR, copyDir, {
    recursive: true,
    filter: (source) =>
      !/[\\/](tests|_metadata|__pycache__)([\\/]|$)/.test(source) && !source.endsWith("README.md"),
  });
  execFileSync("python3", [CONVERTER, FIXTURE_LISTS, "--out", copyDir], { stdio: "ignore" });

  const requested = [];
  const server = await startFakeServer(requested);
  const hostRules = FAKE_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${PORT}`).join(",");
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "shield-block-profile-"));
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${copyDir}`,
      `--load-extension=${copyDir}`,
      `--host-resolver-rules=${hostRules}`,
    ],
  });

  let failures = 0;
  try {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent("serviceworker");
    const extensionId = worker.url().split("/")[2];
    await sleep(1000);

    const enabledRulesets = await worker.evaluate(() =>
      chrome.declarativeNetRequest.getEnabledRulesets()
    );
    failures += check(
      "easylist ruleset is enabled",
      enabledRulesets.includes("easylist"),
      `enabled: ${enabledRulesets.join(", ") || "none"}`
    );

    // Drives the popup the way a user would, then closes it.
    async function withPopup(action) {
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      await sleep(500);
      try {
        return await action(popup);
      } finally {
        await popup.close();
      }
    }

    const setGlobal = (on) =>
      withPopup(async (popup) => {
        const current = (await popup.getAttribute("#global", "aria-checked")) === "true";
        if (current !== on) {
          await popup.click("#global");
          await sleep(800);
        }
      });

    // The site switch needs a real http page as the active tab, so the test sends the same
    // message the switch sends.
    const setSiteAllowed = (allowed) =>
      withPopup((popup) =>
        popup.evaluate(
          (value) =>
            chrome.runtime.sendMessage({ type: "setSiteAllowed", host: "pubsite.test", allowed: value }),
          allowed
        )
      ).then(() => sleep(300));

    async function loadTestPage() {
      requested.length = 0;
      const page = await context.newPage();
      await page.goto(`http://pubsite.test:${PORT}/`, { waitUntil: "load" });
      await sleep(1000);
      const display = await page.evaluate(() =>
        ["#t1", "#t2", "#t3", "#t4"].map((selector) => getComputedStyle(document.querySelector(selector)).display)
      );
      await page.click("#b");
      await sleep(1500);
      const observed = {
        adScript: requested.some((entry) => entry.startsWith("adserver-sample.test")),
        allowedScript: requested.includes("pubsite.test/allowed.js"),
        banner: requested.includes("pubsite.test/banner-ad-1.gif"),
        doubleclick: requested.some((entry) => entry.startsWith("doubleclick.net")),
        popup: requested.some((entry) => entry.startsWith("popads-sample.test")),
        display,
      };
      await page.close();
      return observed;
    }

    const steps = [
      ["blocking on", () => setGlobal(true), EXPECT_BLOCKED],
      ["blocking off", () => setGlobal(false), EXPECT_BLOCKING_OFF],
      ["blocking on again", () => setGlobal(true), EXPECT_BLOCKED],
      ["pubsite.test allowed", () => setSiteAllowed(true), EXPECT_SITE_ALLOWED],
      ["pubsite.test blocked again", () => setSiteAllowed(false), EXPECT_BLOCKED],
    ];
    for (const [label, setup, expected] of steps) {
      await setup();
      failures += compare(label, await loadTestPage(), expected);
    }

    // YouTube ad handling. Blocking is on at this point.
    async function playerState(page) {
      return page.evaluate(() => {
        const video = document.querySelector("video");
        return { muted: video.muted, rate: video.playbackRate };
      });
    }
    const setAdShowing = (page, showing) =>
      page.evaluate((on) => {
        const player = document.querySelector(".html5-video-player");
        player.classList.toggle("ad-showing", on);
      }, showing);

    {
      const page = await context.newPage();
      await page.goto(`http://www.youtube.com:${PORT}/`, { waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
      await sleep(700); // let the content script read storage and start polling
      await setAdShowing(page, true);
      await sleep(1200);
      const during = await playerState(page);
      failures += check(
        "youtube ad: muted and sped up while the ad plays",
        during.muted === true && during.rate === 16,
        JSON.stringify(during)
      );
      await setAdShowing(page, false);
      await sleep(1200);
      const after = await playerState(page);
      failures += check(
        "youtube: player restored after the ad",
        after.muted === false && after.rate === 1,
        JSON.stringify(after)
      );
      await page.close();
    }
    {
      const page = await context.newPage();
      await page.goto(`http://www.youtube.com:${PORT}/`, { waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
      await sleep(700);
      await setAdShowing(page, true);
      await sleep(1200);
      await setGlobal(false); // switching blocking off mid-ad must give the player back
      await sleep(800);
      const afterSwitchOff = await playerState(page);
      failures += check(
        "youtube: blocking switched off mid-ad restores the player",
        afterSwitchOff.muted === false && afterSwitchOff.rate === 1,
        JSON.stringify(afterSwitchOff)
      );
      await page.close();
      await setGlobal(true);
    }
  } finally {
    await context.close();
    server.close();
    fs.rmSync(copyDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? "\nAll browser checks passed." : `\n${failures} check(s) failed.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error("Browser test crashed:", error);
  process.exitCode = 1;
});
