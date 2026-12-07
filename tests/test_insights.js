const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  coversHost,
  hostAndParents,
  identifyDomain,
  classifyDomain,
  computeThreatLevel
} = require("../shared.js");

describe("coversHost", () => {
  it("matches exact hostnames and subdomains only", () => {
    assert.equal(coversHost("example.com", "example.com"), true);
    assert.equal(coversHost("example.com", "sub.example.com"), true);
    assert.equal(coversHost("example.com", "deep.sub.example.com"), true);
    assert.equal(coversHost("example.com", "badexample.com"), false);
    assert.equal(coversHost("sub.example.com", "example.com"), false);
  });
});

describe("hostAndParents", () => {
  it("returns host and parent domains excluding bare TLD", () => {
    assert.deepEqual(hostAndParents("a.b.example.com"), [
      "a.b.example.com",
      "b.example.com",
      "example.com"
    ]);
    assert.deepEqual(hostAndParents("example.com"), ["example.com"]);
    assert.deepEqual(hostAndParents("localhost"), []);
    assert.deepEqual(hostAndParents(""), []);
  });
});

describe("identifyDomain and classifyDomain", () => {
  it("identifies known ad networks, trackers, video, popups, and annoyances", () => {
    assert.deepEqual(identifyDomain("pagead2.googlesyndication.com"), {
      vendor: "Google AdSense",
      category: "Ads"
    });
    assert.deepEqual(identifyDomain("www.googletagmanager.com"), {
      vendor: "Google Analytics / GTM",
      category: "Trackers"
    });
    assert.deepEqual(identifyDomain("pixel.facebook.com"), {
      vendor: "Meta Pixel",
      category: "Trackers"
    });
    assert.deepEqual(identifyDomain("acscdn.com"), {
      vendor: "Adcash Popunder",
      category: "Popups"
    });
    assert.deepEqual(identifyDomain("cdn.cookielaw.org"), {
      vendor: "OneTrust CMP",
      category: "Annoyances"
    });
    assert.deepEqual(identifyDomain("vjs.zencdn.teads.tv"), {
      vendor: "Teads Outstream",
      category: "Video"
    });
  });

  it("handles unknown and empty hostnames with heuristic fallbacks", () => {
    assert.deepEqual(identifyDomain(""), {
      vendor: "Unknown Network",
      category: "Ads"
    });
    assert.deepEqual(identifyDomain("unknown"), {
      vendor: "Unknown Network",
      category: "Ads"
    });
    assert.equal(classifyDomain("metrics.custom-example.io"), "Trackers");
    assert.equal(classifyDomain("popunder.custom-example.io"), "Popups");
    assert.equal(classifyDomain("vast.custom-example.io"), "Video");
    assert.equal(classifyDomain("cmp.custom-example.io"), "Annoyances");
    assert.equal(classifyDomain("ads.custom-example.io"), "Ads");
  });

  it("is case-insensitive and trims whitespace", () => {
    assert.deepEqual(identifyDomain("  PIXEL.CLARITY.MS  "), {
      vendor: "Microsoft Clarity",
      category: "Trackers"
    });
  });
});

describe("computeThreatLevel", () => {
  it("computes the right level and label across thresholds", () => {
    assert.deepEqual(computeThreatLevel(0), { level: "clean", label: "Clean" });
    assert.deepEqual(computeThreatLevel(1), { level: "low", label: "Light Ads" });
    assert.deepEqual(computeThreatLevel(4), { level: "low", label: "Light Ads" });
    assert.deepEqual(computeThreatLevel(5), { level: "moderate", label: "Moderate Ads" });
    assert.deepEqual(computeThreatLevel(15), { level: "moderate", label: "Moderate Ads" });
    assert.deepEqual(computeThreatLevel(16), { level: "heavy", label: "Heavy Tracking" });
  });
});
