// Shield Block service worker.
// Owns static/dynamic blocking rulesets, session tab telemetry, and local all-time insights.

importScripts("shared.js");

const STATIC_RULESET_IDS = ["easylist"];
const ALLOW_RULE_ID_BASE = 1000;
const DOMAIN_ALLOW_RULE_ID_BASE = 5000;
const ALLOW_RULE_PRIORITY = 100;
const SITE_MAP_PATH = "cosmetic/site.json";

const SESSION_TELEMETRY_KEY = "sb_tab_telemetry";
const MAX_URLS_PER_DOMAIN = 12;
const MAX_EVENTS_PER_TAB = 30;
const MAX_TOP_DOMAINS = 150;
const MAX_TOP_SITES = 100;

const EMPTY_CATEGORIES = () => ({
  Ads: 0,
  Trackers: 0,
  Video: 0,
  Popups: 0,
  Cosmetic: 0,
  Annoyances: 0,
});

// Read-modify-write sequences for rules and storage run one at a time.
let queue = Promise.resolve();
function serialize(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

// --- Telemetry State & Persistence ---

let telemetryLoadedPromise = null;
let tabCache = {};
let insightsCache = null;
let dirtySession = false;
let dirtyLocal = false;
let flushTimer = null;

function createEmptyInsights(initialTotal = 0) {
  return {
    totalBlocked: initialTotal,
    videoSecondsSaved: 0,
    byCategory: EMPTY_CATEGORIES(),
    topDomains: {},
    topSites: {},
  };
}

function createEmptyTabEntry(host = "") {
  return {
    host: host || "",
    startedAt: Date.now(),
    network: {},
    cosmeticByFrame: {},
    videoSkips: [],
    popups: [],
  };
}

async function ensureTelemetryLoaded() {
  if (!telemetryLoadedPromise) {
    telemetryLoadedPromise = (async () => {
      try {
        const [sessionRes, localRes] = await Promise.all([
          chrome.storage.session.get(SESSION_TELEMETRY_KEY),
          chrome.storage.local.get(["insightsStats", "lifetimeBlocked"]),
        ]);
        tabCache = sessionRes[SESSION_TELEMETRY_KEY] || {};
        const legacyLifetime = Number(localRes.lifetimeBlocked) || 0;
        if (localRes.insightsStats && typeof localRes.insightsStats === "object") {
          insightsCache = {
            ...createEmptyInsights(legacyLifetime),
            ...localRes.insightsStats,
            byCategory: {
              ...EMPTY_CATEGORIES(),
              ...(localRes.insightsStats.byCategory || {}),
            },
            topDomains: localRes.insightsStats.topDomains || {},
            topSites: localRes.insightsStats.topSites || {},
          };
        } else {
          insightsCache = createEmptyInsights(legacyLifetime);
        }
      } catch (error) {
        console.error("Shield Block: failed to load telemetry", error);
        tabCache = {};
        insightsCache = createEmptyInsights(0);
      }
    })();
  }
  return telemetryLoadedPromise;
}

function pruneTopMap(mapObj, maxEntries, scoreFn) {
  const entries = Object.entries(mapObj);
  if (entries.length <= maxEntries) return mapObj;
  entries.sort((a, b) => scoreFn(b[1]) - scoreFn(a[1]));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

async function flushTelemetry() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await ensureTelemetryLoaded();

  const writes = [];
  if (dirtySession) {
    dirtySession = false;
    writes.push(
      chrome.storage.session.set({ [SESSION_TELEMETRY_KEY]: tabCache }).catch(() => {})
    );
  }
  if (dirtyLocal && insightsCache) {
    dirtyLocal = false;
    insightsCache.topDomains = pruneTopMap(
      insightsCache.topDomains,
      MAX_TOP_DOMAINS,
      (v) => v.count || 0
    );
    insightsCache.topSites = pruneTopMap(
      insightsCache.topSites,
      MAX_TOP_SITES,
      (v) => v || 0
    );
    writes.push(
      chrome.storage.local
        .set({
          insightsStats: insightsCache,
          lifetimeBlocked: insightsCache.totalBlocked,
        })
        .catch(() => {})
    );
  }
  await Promise.all(writes);
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushTelemetry();
  }, 150);
}

function getOrCreateTabEntry(tabId, host = "") {
  const key = String(tabId);
  if (!tabCache[key]) {
    tabCache[key] = createEmptyTabEntry(host);
  } else if (host && !tabCache[key].host) {
    tabCache[key].host = host;
  }
  return tabCache[key];
}

function domainFromUrl(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.hostname : "";
  } catch (_) {
    return "";
  }
}

function recordInsightDelta(category, delta, domainInfo = null, siteHost = "") {
  if (!insightsCache || delta <= 0) return;
  insightsCache.totalBlocked = (insightsCache.totalBlocked || 0) + delta;

  const catKey = Object.prototype.hasOwnProperty.call(insightsCache.byCategory, category)
    ? category
    : "Ads";
  insightsCache.byCategory[catKey] = (insightsCache.byCategory[catKey] || 0) + delta;

  if (domainInfo && domainInfo.domain && domainInfo.domain !== "unknown") {
    const prev = insightsCache.topDomains[domainInfo.domain] || {
      count: 0,
      vendor: domainInfo.vendor,
      category: catKey,
    };
    insightsCache.topDomains[domainInfo.domain] = {
      count: prev.count + delta,
      vendor: domainInfo.vendor || prev.vendor,
      category: catKey,
    };
  }

  if (siteHost) {
    insightsCache.topSites[siteHost] = (insightsCache.topSites[siteHost] || 0) + delta;
  }
  dirtyLocal = true;
}

async function handleNetworkRuleMatched(info) {
  const { request, rule } = info || {};
  if (!request) return;

  await ensureTelemetryLoaded();

  const tabId = request.tabId;
  const targetDomain = domainFromUrl(request.url) || "unknown";
  const initiatorHost = domainFromUrl(request.initiator) || "";
  const resourceType = request.resourceType || "other";
  const { vendor, category } = identifyDomain(targetDomain);
  const now = Date.now();

  let pageHost = initiatorHost;

  if (tabId && tabId !== -1) {
    const entry = getOrCreateTabEntry(tabId, initiatorHost);
    if (!pageHost) pageHost = entry.host;

    if (!entry.network[targetDomain]) {
      entry.network[targetDomain] = {
        domain: targetDomain,
        vendor,
        category,
        count: 0,
        types: [],
        urls: [],
        ruleIds: [],
        lastBlockedAt: now,
      };
    }

    const domRec = entry.network[targetDomain];
    domRec.count++;
    domRec.lastBlockedAt = now;
    if (!domRec.types.includes(resourceType)) {
      domRec.types.push(resourceType);
    }
    if (request.url && domRec.urls.length < MAX_URLS_PER_DOMAIN && !domRec.urls.includes(request.url)) {
      domRec.urls.push(request.url);
    }
    if (rule && Number.isFinite(rule.ruleId) && domRec.ruleIds.length < 5 && !domRec.ruleIds.includes(rule.ruleId)) {
      domRec.ruleIds.push(rule.ruleId);
    }
    dirtySession = true;
  }

  recordInsightDelta(category, 1, { domain: targetDomain, vendor }, pageHost);
  scheduleFlush();
}

// Attach DNR debug listener if available (unpacked developer mode)
if (
  chrome.declarativeNetRequest &&
  chrome.declarativeNetRequest.onRuleMatchedDebug &&
  typeof chrome.declarativeNetRequest.onRuleMatchedDebug.addListener === "function"
) {
  chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
    handleNetworkRuleMatched(info);
  });
}

// Clean up tab data on closure / navigation
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureTelemetryLoaded();
  const key = String(tabId);
  if (tabCache[key]) {
    delete tabCache[key];
    dirtySession = true;
    scheduleFlush();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "loading") return;
  await ensureTelemetryLoaded();
  const host = domainFromUrl(changeInfo.url || (tab && tab.url));
  tabCache[String(tabId)] = createEmptyTabEntry(host);
  dirtySession = true;
  scheduleFlush();
});

// --- Rules & Settings State ---

async function getState() {
  const {
    enabled = true,
    allowlist = [],
    domainExceptions = [],
    lifetimeBlocked = 0,
  } = await chrome.storage.local.get([
    "enabled",
    "allowlist",
    "domainExceptions",
    "lifetimeBlocked",
  ]);
  return { enabled, allowlist, domainExceptions, lifetimeBlocked };
}

async function syncEnabled() {
  const { enabled } = await getState();
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    enabled
      ? { enableRulesetIds: STATIC_RULESET_IDS }
      : { disableRulesetIds: STATIC_RULESET_IDS }
  );
}

// Rebuilds dynamic site allowlist rules and per-domain exception rules.
async function syncAllowRules() {
  const { allowlist, domainExceptions } = await getState();
  const existing = await chrome.declarativeNetRequest.getDynamicRules();

  const siteRules = allowlist.map((host, index) => ({
    id: ALLOW_RULE_ID_BASE + index,
    priority: ALLOW_RULE_PRIORITY,
    action: { type: "allowAllRequests" },
    condition: {
      requestDomains: [host],
      resourceTypes: ["main_frame", "sub_frame"],
    },
  }));

  const domainRules = domainExceptions.map((domain, index) => ({
    id: DOMAIN_ALLOW_RULE_ID_BASE + index,
    priority: ALLOW_RULE_PRIORITY,
    action: { type: "allow" },
    condition: {
      requestDomains: [domain],
    },
  }));

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.map((rule) => rule.id),
    addRules: [...siteRules, ...domainRules],
  });
}

function loadSiteMap() {
  return fetch(chrome.runtime.getURL(SITE_MAP_PATH)).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });
}

let siteMapPromise = null;
function getSiteMap() {
  if (!siteMapPromise) {
    siteMapPromise = loadSiteMap().catch((error) => {
      console.error("Shield Block: could not load site rules", error);
      siteMapPromise = null;
      return {};
    });
  }
  return siteMapPromise;
}

async function getSelectorsForHost(host) {
  const siteMap = await getSiteMap();
  const selectors = new Set();
  for (const name of hostAndParents(host)) {
    if (Object.prototype.hasOwnProperty.call(siteMap, name)) {
      siteMap[name].forEach((selector) => selectors.add(selector));
    }
  }
  return [...selectors];
}

function setEnabled(enabled) {
  return serialize(async () => {
    await chrome.storage.local.set({ enabled });
    await syncEnabled();
    return { ok: true };
  });
}

function setSiteAllowed(host, allowed) {
  return serialize(async () => {
    const { allowlist } = await getState();
    const alreadyCovered = allowlist.some((entry) => coversHost(entry, host));
    const next = allowed
      ? alreadyCovered
        ? allowlist
        : [...allowlist, host]
      : allowlist.filter((entry) => !coversHost(entry, host));
    await chrome.storage.local.set({ allowlist: next });
    await syncAllowRules();
    return { allowed: next.some((entry) => coversHost(entry, host)) };
  });
}

function setDomainException(domain, allow) {
  return serialize(async () => {
    const clean = String(domain || "").toLowerCase().trim();
    if (!clean || clean === "unknown") return { ok: false };
    const { domainExceptions } = await getState();
    const next = allow
      ? domainExceptions.includes(clean)
        ? domainExceptions
        : [...domainExceptions, clean]
      : domainExceptions.filter((d) => d !== clean);
    await chrome.storage.local.set({ domainExceptions: next });
    await syncAllowRules();
    return { ok: true, domainExceptions: next };
  });
}

async function getCustomSelectors(host) {
  const { customSelectors = {} } = await chrome.storage.local.get("customSelectors");
  const selectors = new Set();
  for (const name of hostAndParents(host)) {
    if (Array.isArray(customSelectors[name])) {
      customSelectors[name].forEach((s) => selectors.add(s));
    }
  }
  return [...selectors];
}

function addCustomSelector(host, selector) {
  return serialize(async () => {
    const { customSelectors = {} } = await chrome.storage.local.get("customSelectors");
    const current = customSelectors[host] || [];
    if (!current.includes(selector)) {
      customSelectors[host] = [...current, selector];
      await chrome.storage.local.set({ customSelectors });
    }
    return { ok: true, customSelectors: customSelectors[host] };
  });
}

function removeCustomSelector(host, selector) {
  return serialize(async () => {
    const { customSelectors = {} } = await chrome.storage.local.get("customSelectors");
    if (customSelectors[host]) {
      customSelectors[host] = customSelectors[host].filter((s) => s !== selector);
      if (customSelectors[host].length === 0) delete customSelectors[host];
      await chrome.storage.local.set({ customSelectors });
    }
    return { ok: true };
  });
}

// --- Report Builders ---

function aggregateCosmeticFrames(cosmeticByFrame) {
  const merged = new Map();
  let cosmeticTotal = 0;

  Object.values(cosmeticByFrame || {}).forEach((frameData) => {
    cosmeticTotal += frameData.total || 0;
    (frameData.rules || []).forEach((rule) => {
      const existing = merged.get(rule.id);
      if (existing) {
        existing.count += rule.count;
      } else {
        merged.set(rule.id, { ...rule });
      }
    });
  });

  return {
    cosmeticCount: cosmeticTotal,
    cosmeticRules: Array.from(merged.values()),
  };
}

async function getPageReport(tabId, host) {
  await ensureTelemetryLoaded();
  await flushTelemetry();

  const { enabled, allowlist, domainExceptions } = await getState();
  const siteAllowed = host ? allowlist.some((entry) => coversHost(entry, host)) : false;
  const customRules = host ? await getCustomSelectors(host) : [];

  const tabEntry = (tabId && tabCache[String(tabId)]) || createEmptyTabEntry(host);
  const blockedDomains = Object.values(tabEntry.network || {}).sort(
    (a, b) => b.count - a.count || (b.lastBlockedAt || 0) - (a.lastBlockedAt || 0)
  );

  const { cosmeticCount, cosmeticRules } = aggregateCosmeticFrames(tabEntry.cosmeticByFrame);
  const videoSkips = tabEntry.videoSkips || [];
  const popups = tabEntry.popups || [];

  const categoryCounts = EMPTY_CATEGORIES();
  let networkBlockedCount = 0;

  blockedDomains.forEach((item) => {
    networkBlockedCount += item.count;
    const cat = Object.prototype.hasOwnProperty.call(categoryCounts, item.category)
      ? item.category
      : "Ads";
    categoryCounts[cat] += item.count;
  });

  categoryCounts.Cosmetic += cosmeticCount + customRules.length;
  categoryCounts.Video += videoSkips.length;
  categoryCounts.Popups += popups.length;

  const pageBlockedCount =
    networkBlockedCount + cosmeticCount + videoSkips.length + popups.length + customRules.length;

  return {
    enabled,
    siteAllowed,
    currentHost: host,
    pageBlockedCount,
    lifetimeBlocked: insightsCache ? insightsCache.totalBlocked : 0,
    networkBlockedCount,
    cosmeticCount,
    cosmeticRules,
    videoSkipCount: videoSkips.length,
    videoSkips,
    popupsBlocked: popups.length,
    popups,
    blockedDomains,
    categoryCounts,
    threat: computeThreatLevel(pageBlockedCount),
    allowlist,
    domainExceptions,
    customRules,
  };
}

async function getGlobalInsights() {
  await ensureTelemetryLoaded();
  await flushTelemetry();

  const stats = insightsCache || createEmptyInsights(0);
  const topDomains = Object.entries(stats.topDomains || {})
    .map(([domain, info]) => ({
      domain,
      count: info.count || 0,
      vendor: info.vendor || identifyDomain(domain).vendor,
      category: info.category || identifyDomain(domain).category,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const topSites = Object.entries(stats.topSites || {})
    .map(([site, count]) => ({ site, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  return {
    totalBlocked: stats.totalBlocked || 0,
    videoSecondsSaved: stats.videoSecondsSaved || 0,
    byCategory: stats.byCategory || EMPTY_CATEGORIES(),
    topDomains,
    topSites,
  };
}

async function resetStats() {
  await ensureTelemetryLoaded();
  insightsCache = createEmptyInsights(0);
  tabCache = {};
  dirtySession = true;
  dirtyLocal = true;
  await flushTelemetry();
  return { ok: true };
}

function initialize() {
  return serialize(async () => {
    await chrome.declarativeNetRequest.setExtensionActionOptions({
      displayActionCountAsBadgeText: true,
    });
    if (chrome.action && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
    }
    await syncEnabled();
    await syncAllowRules();
  });
}

async function handleMessage(message, sender) {
  const senderTabId = sender && sender.tab && sender.tab.id;
  const senderFrameId = sender && Number.isInteger(sender.frameId) ? sender.frameId : 0;

  switch (message.type) {
    case "getState":
      return getState();
    case "getPageReport":
      return getPageReport(message.tabId, String(message.host || ""));
    case "getGlobalInsights":
      return getGlobalInsights();
    case "exportInsights": {
      const global = await getGlobalInsights();
      const page = message.tabId ? await getPageReport(message.tabId, String(message.host || "")) : null;
      return { exportedAt: new Date().toISOString(), global, currentPage: page };
    }
    case "setEnabled":
      return setEnabled(Boolean(message.value));
    case "setSiteAllowed":
      return setSiteAllowed(String(message.host), Boolean(message.allowed));
    case "allowBlockedDomain":
      return setDomainException(message.domain, true);
    case "removeDomainException":
      return setDomainException(message.domain, false);
    case "siteSelectors":
      return { selectors: await getSelectorsForHost(String(message.host || "")) };
    case "getCustomSelectors":
      return { selectors: await getCustomSelectors(String(message.host || "")) };
    case "addCustomSelector":
      return addCustomSelector(String(message.host), String(message.selector));
    case "removeCustomSelector":
      return removeCustomSelector(String(message.host), String(message.selector));
    case "recordCosmetic": {
      if (senderTabId) {
        await ensureTelemetryLoaded();
        const entry = getOrCreateTabEntry(senderTabId, message.host);
        const frameKey = String(senderFrameId);
        const prevTotal = entry.cosmeticByFrame[frameKey] ? entry.cosmeticByFrame[frameKey].total : 0;
        const nextTotal = Math.max(prevTotal, Number(message.count) || 0);
        entry.cosmeticByFrame[frameKey] = {
          total: nextTotal,
          rules: Array.isArray(message.rules) ? message.rules : [],
        };
        dirtySession = true;

        const delta = Math.max(0, nextTotal - prevTotal);
        if (delta > 0) {
          recordInsightDelta("Cosmetic", delta, null, entry.host || message.host || "");
        }
        scheduleFlush();
      }
      return { ok: true };
    }
    case "recordVideoSkip": {
      if (senderTabId) {
        await ensureTelemetryLoaded();
        const entry = getOrCreateTabEntry(senderTabId, message.host);
        const adId = String(message.adId || `yt_${Date.now()}`);
        const duration = Number(message.duration) || 0;
        const method = String(message.method || "Skipped");

        // Deduplicate by adId if already present
        if (!entry.videoSkips.some((s) => s.adId === adId)) {
          entry.videoSkips.push({
            adId,
            method,
            duration,
            timestamp: Date.now(),
          });
          if (entry.videoSkips.length > MAX_EVENTS_PER_TAB) {
            entry.videoSkips.shift();
          }
          dirtySession = true;

          recordInsightDelta(
            "Video",
            1,
            { domain: "youtube.com", vendor: "YouTube Video Ads" },
            entry.host || message.host || "www.youtube.com"
          );
          if (duration > 0 && insightsCache) {
            insightsCache.videoSecondsSaved = (insightsCache.videoSecondsSaved || 0) + duration;
            dirtyLocal = true;
          }
          scheduleFlush();
        }
      }
      return { ok: true };
    }
    case "updateVideoSkipDuration": {
      if (senderTabId && message.adId && Number(message.duration) > 0) {
        await ensureTelemetryLoaded();
        const entry = tabCache[String(senderTabId)];
        const skipItem = entry && entry.videoSkips.find((s) => s.adId === message.adId);
        if (skipItem && skipItem.duration === 0) {
          const dur = Number(message.duration);
          skipItem.duration = dur;
          dirtySession = true;
          if (insightsCache) {
            insightsCache.videoSecondsSaved = (insightsCache.videoSecondsSaved || 0) + dur;
            dirtyLocal = true;
          }
          scheduleFlush();
        }
      }
      return { ok: true };
    }
    case "recordPopupBlocked": {
      if (senderTabId) {
        await ensureTelemetryLoaded();
        const entry = getOrCreateTabEntry(senderTabId, message.host);
        const rawUrl = String(message.url || "");
        const trigger = String(message.trigger || "popup");
        const parsedHost = domainFromUrl(rawUrl);
        const domain = parsedHost || (trigger === "aclib-defused" ? "acscdn.com" : "popup-redirect");
        const { vendor } = identifyDomain(domain);

        entry.popups.push({
          url: rawUrl,
          domain,
          vendor: trigger === "aclib-defused" ? "Adcash Popunder Engine" : vendor,
          trigger,
          zoneId: String(message.zoneId || ""),
          timestamp: Date.now(),
        });
        if (entry.popups.length > MAX_EVENTS_PER_TAB) {
          entry.popups.shift();
        }
        dirtySession = true;

        recordInsightDelta("Popups", 1, { domain, vendor }, entry.host || message.host || "");
        scheduleFlush();
      }
      return { ok: true };
    }
    case "resetStats":
      return resetStats();
    default:
      throw new Error(`Unknown message type: ${message.type}`);
  }
}

chrome.runtime.onInstalled.addListener(initialize);
chrome.runtime.onStartup.addListener(initialize);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse, (error) => {
    console.error("Shield Block: request failed", message && message.type, error);
    sendResponse({ error: error.message || String(error) });
  });
  return true;
});
