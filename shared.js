// Shield Block shared helpers.
// Loaded by the service worker (importScripts), content scripts, popup, and Node tests.

// True when an allowlist or site entry applies to a host: the entry itself or any subdomain of it.
function coversHost(entry, host) {
  return host === entry || host.endsWith("." + entry);
}

// The host followed by each parent domain, without the bare top-level domain:
// "a.b.example.com" -> ["a.b.example.com", "b.example.com", "example.com"].
function hostAndParents(host) {
  const labels = String(host || "").split(".");
  const names = [];
  for (let start = 0; start < labels.length - 1; start++) {
    names.push(labels.slice(start).join("."));
  }
  return names;
}

// Ordered vendor/category rules matched against hostnames (exact or subdomain).
const VENDOR_RULES = [
  // Pop-unders, clickjacking & push spam
  { domains: ["acscdn.com", "adcash.com", "adcash.net", "acsbiz.com"], vendor: "Adcash Popunder", category: "Popups" },
  { domains: ["llvpn.com"], vendor: "LLVPN Ad Tag", category: "Popups" },
  { domains: ["popads.net"], vendor: "PopAds", category: "Popups" },
  { domains: ["popcash.net"], vendor: "PopCash", category: "Popups" },
  { domains: ["popmyads.com"], vendor: "PopMyAds", category: "Popups" },
  { domains: ["propellerads.com", "propush.me"], vendor: "PropellerAds", category: "Popups" },
  { domains: ["admaven.com", "ad-maven.com"], vendor: "AdMaven", category: "Popups" },
  { domains: ["clickadu.com"], vendor: "Clickadu", category: "Popups" },
  { domains: ["hilltopads.net"], vendor: "HilltopAds", category: "Popups" },
  { domains: ["monetag.com"], vendor: "Monetag", category: "Popups" },
  { domains: ["exoclick.com", "exdynsrv.com", "syndication.exoclick.com", "realsrv.com"], vendor: "ExoClick", category: "Popups" },
  { domains: ["trafficstars.com", "tsyndicate.com"], vendor: "TrafficStars", category: "Popups" },
  { domains: ["trafficjunky.net", "trafficfactory.biz"], vendor: "TrafficJunky / Factory", category: "Popups" },
  { domains: ["juicyads.com"], vendor: "JuicyAds", category: "Popups" },
  { domains: ["richpush.com", "evadav.com", "rollerads.com", "galaksion.com", "yllix.com", "onclickalgo.com", "onclickperformance.com", "onclickbright.com"], vendor: "Push / Pop Network", category: "Popups" },

  // Annoyances: Cookie consent CMPs & Anti-adblock
  { domains: ["fundingchoicesmessages.google.com"], vendor: "Google Funding Choices", category: "Annoyances" },
  { domains: ["admiral.com", "getadmiral.com"], vendor: "Admiral Anti-Adblock", category: "Annoyances" },
  { domains: ["blockadblock.com", "antiadblock.com", "antiblock.org", "fairad.net"], vendor: "Anti-Adblock Script", category: "Annoyances" },
  { domains: ["onetrust.com", "cookielaw.org"], vendor: "OneTrust CMP", category: "Annoyances" },
  { domains: ["cookiebot.com"], vendor: "Cookiebot CMP", category: "Annoyances" },
  { domains: ["didomi.io"], vendor: "Didomi CMP", category: "Annoyances" },
  { domains: ["usercentrics.eu"], vendor: "Usercentrics CMP", category: "Annoyances" },
  { domains: ["iubenda.com"], vendor: "Iubenda CMP", category: "Annoyances" },
  { domains: ["trustarc.com"], vendor: "TrustArc CMP", category: "Annoyances" },
  { domains: ["consentmanager.net", "quantcast.mgr.consensu.org"], vendor: "Consent Banner", category: "Annoyances" },

  // Outstream & Video Ads
  { domains: ["connatix.com"], vendor: "Connatix Video", category: "Video" },
  { domains: ["aniview.com"], vendor: "Aniview Video", category: "Video" },
  { domains: ["primis.tech"], vendor: "Primis Video", category: "Video" },
  { domains: ["playwire.com", "intergi.com"], vendor: "Playwire Video", category: "Video" },
  { domains: ["teads.tv", "teads.com"], vendor: "Teads Outstream", category: "Video" },
  { domains: ["smartclip.net"], vendor: "Smartclip Video", category: "Video" },
  { domains: ["vi-serve.com", "brid.tv", "ex.co", "anyclip.com", "vidazoo.com", "vidoomy.com", "lkqd.net", "tremorhub.com", "innovid.com", "unruly.co"], vendor: "Video Ad Player", category: "Video" },

  // Google Ads & Analytics (specific subdomains first)
  { domains: ["google-analytics.com", "googletagmanager.com"], vendor: "Google Analytics / GTM", category: "Trackers" },
  { domains: ["doubleclick.net", "2mdn.net"], vendor: "Google DoubleClick", category: "Ads" },
  { domains: ["googlesyndication.com", "adservice.google.com"], vendor: "Google AdSense", category: "Ads" },
  { domains: ["googleadservices.com", "googletagservices.com"], vendor: "Google Ads", category: "Ads" },

  // Social Trackers & Ads
  { domains: ["pixel.facebook.com", "connect.facebook.net"], vendor: "Meta Pixel", category: "Trackers" },
  { domains: ["ads-twitter.com", "analytics.twitter.com"], vendor: "X / Twitter Ads", category: "Trackers" },
  { domains: ["ads.reddit.com", "events.reddit.com"], vendor: "Reddit Ads / Pixel", category: "Trackers" },
  { domains: ["ads.tiktok.com", "analytics.tiktok.com", "business-api.tiktok.com"], vendor: "TikTok Pixel", category: "Trackers" },
  { domains: ["ads.linkedin.com"], vendor: "LinkedIn Ads", category: "Trackers" },
  { domains: ["ads.pinterest.com"], vendor: "Pinterest Ads", category: "Trackers" },
  { domains: ["tr.snapchat.com", "adserver.snapads.com"], vendor: "Snapchat Ads", category: "Trackers" },

  // Analytics, Telemetry & Session Replay
  { domains: ["clarity.ms"], vendor: "Microsoft Clarity", category: "Trackers" },
  { domains: ["bat.bing.com"], vendor: "Bing Ads Tracking", category: "Trackers" },
  { domains: ["hotjar.com"], vendor: "Hotjar Replay", category: "Trackers" },
  { domains: ["fullstory.com"], vendor: "FullStory Replay", category: "Trackers" },
  { domains: ["mouseflow.com"], vendor: "Mouseflow Replay", category: "Trackers" },
  { domains: ["crazyegg.com"], vendor: "CrazyEgg Heatmap", category: "Trackers" },
  { domains: ["luckyorange.com"], vendor: "Lucky Orange", category: "Trackers" },
  { domains: ["smartlook.com"], vendor: "Smartlook Replay", category: "Trackers" },
  { domains: ["logrocket.com"], vendor: "LogRocket", category: "Trackers" },
  { domains: ["inspectlet.com"], vendor: "Inspectlet", category: "Trackers" },
  { domains: ["mixpanel.com"], vendor: "Mixpanel", category: "Trackers" },
  { domains: ["amplitude.com"], vendor: "Amplitude", category: "Trackers" },
  { domains: ["segment.io", "segment.com"], vendor: "Twilio Segment", category: "Trackers" },
  { domains: ["heapanalytics.com"], vendor: "Heap Analytics", category: "Trackers" },
  { domains: ["optimizely.com"], vendor: "Optimizely", category: "Trackers" },
  { domains: ["chartbeat.com", "chartbeat.net"], vendor: "Chartbeat", category: "Trackers" },
  { domains: ["parsely.com"], vendor: "Parse.ly", category: "Trackers" },
  { domains: ["scorecardresearch.com", "quantcount.com", "quantserve.com", "imrworldwide.com"], vendor: "Audience Measurement", category: "Trackers" },
  { domains: ["bluekai.com", "krxd.net", "demdex.net", "exelator.com", "eyeota.net", "crwdcntrl.net", "permutive.com", "branch.io", "appsflyer.com", "adjust.com", "kochava.com"], vendor: "Data Broker / Attribution", category: "Trackers" },
  { domains: ["mc.yandex.ru"], vendor: "Yandex Metrica", category: "Trackers" },
  { domains: ["statcounter.com", "nr-data.net", "newrelic.com"], vendor: "Telemetry / Analytics", category: "Trackers" },

  // Ad Networks & Native Recommenders
  { domains: ["amazon-adsystem.com"], vendor: "Amazon Ads", category: "Ads" },
  { domains: ["taboola.com"], vendor: "Taboola", category: "Ads" },
  { domains: ["outbrain.com", "outbrainimg.com"], vendor: "Outbrain", category: "Ads" },
  { domains: ["criteo.com", "criteo.net"], vendor: "Criteo", category: "Ads" },
  { domains: ["adnxs.com", "adnxs-simple.com", "appnexus.com"], vendor: "Xandr / AppNexus", category: "Ads" },
  { domains: ["rubiconproject.com"], vendor: "Magnite / Rubicon", category: "Ads" },
  { domains: ["pubmatic.com"], vendor: "PubMatic", category: "Ads" },
  { domains: ["openx.net"], vendor: "OpenX", category: "Ads" },
  { domains: ["casalemedia.com", "indexww.com"], vendor: "Index Exchange", category: "Ads" },
  { domains: ["adsrvr.org"], vendor: "The Trade Desk", category: "Ads" },
  { domains: ["adform.net"], vendor: "Adform", category: "Ads" },
  { domains: ["adroll.com"], vendor: "AdRoll", category: "Ads" },
  { domains: ["mgid.com"], vendor: "MGID Native", category: "Ads" },
  { domains: ["revcontent.com"], vendor: "Revcontent", category: "Ads" },
  { domains: ["zergnet.com", "dianomi.com", "nativo.com", "nativo.net", "plista.com", "content.ad", "contentad.net"], vendor: "Native Ad Network", category: "Ads" },
  { domains: ["media.net", "ads.yahoo.com", "adtech.yahooinc.com", "analytics.yahoo.com"], vendor: "Yahoo / Media.net", category: "Ads" },
  { domains: ["adsafeprotected.com", "moatads.com"], vendor: "Ad Verification", category: "Trackers" },
  { domains: ["sharethrough.com", "triplelift.com", "33across.com", "bidswitch.net", "kargo.com", "seedtag.com", "yieldmo.com", "gumgum.com", "undertone.com", "lijit.com", "contextweb.com", "districtm.io"], vendor: "Programmatic Ad Exchange", category: "Ads" },
];

// Identifies human-friendly vendor name and insight category for a blocked hostname.
function identifyDomain(hostname) {
  const host = String(hostname || "").toLowerCase().trim();
  if (!host || host === "unknown") {
    return { vendor: "Unknown Network", category: "Ads" };
  }

  for (const rule of VENDOR_RULES) {
    if (rule.domains.some((d) => coversHost(d, host))) {
      return { vendor: rule.vendor, category: rule.category };
    }
  }

  if (/(analytics|telemetry|metric|pixel|beacon|track|stat|tag)/i.test(host)) {
    return { vendor: "Third-Party Tracker", category: "Trackers" };
  }
  if (/(pop|push|click|redirect)/i.test(host)) {
    return { vendor: "Popup / Redirect", category: "Popups" };
  }
  if (/(video|stream|vast|ima)/i.test(host)) {
    return { vendor: "Video Ad Server", category: "Video" };
  }
  if (/(consent|cookie|cmp|adblock)/i.test(host)) {
    return { vendor: "Consent / Anti-Adblock", category: "Annoyances" };
  }
  return { vendor: "Ad Network", category: "Ads" };
}

function classifyDomain(hostname) {
  return identifyDomain(hostname).category;
}

// Computes a human-friendly page threat level badge from total blocks on the page.
function computeThreatLevel(count) {
  const n = Number(count) || 0;
  if (n === 0) return { level: "clean", label: "Clean" };
  if (n <= 4) return { level: "low", label: "Light Ads" };
  if (n <= 15) return { level: "moderate", label: "Moderate Ads" };
  return { level: "heavy", label: "Heavy Tracking" };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    coversHost,
    hostAndParents,
    identifyDomain,
    classifyDomain,
    computeThreatLevel,
    VENDOR_RULES,
  };
}
