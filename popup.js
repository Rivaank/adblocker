const CATEGORIES = [
  { key: "Ads", label: "Ads", color: "var(--cat-ads)" },
  { key: "Trackers", label: "Trackers", color: "var(--cat-trackers)" },
  { key: "Video", label: "Video", color: "var(--cat-video)" },
  { key: "Popups", label: "Popups", color: "var(--cat-popups)" },
  { key: "Annoyances", label: "Annoyances", color: "var(--cat-annoyances)" },
  { key: "Cosmetic", label: "Cosmetic", color: "var(--cat-cosmetic)" }
];

const CATEGORY_COLOR_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.color]));

const POPUP_TRIGGER_LABELS = {
  "ad-url": "Ad-network URL blocked",
  "clickjack-blank": "Clickjack overlay blocked",
  "aclib-defused": "Popup script defused"
};

let activeTabId = null;
let currentHost = null;
let activeTabName = "page";
let activeCategoryFilter = "All";
let searchQuery = "";
let pageReport = null;
let globalInsights = null;
let resetArmed = false;
let resetTimer = null;
let refreshDebounce = null;
const expandedKeys = new Set();

function $(id) {
  return document.getElementById(id);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString();
}

function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function formatTime(ts) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

async function copyText(text, buttonEl) {
  if (!text) return;
  const original = buttonEl.textContent;
  try {
    await navigator.clipboard.writeText(text);
    buttonEl.textContent = "Copied!";
    setTimeout(() => {
      buttonEl.textContent = original;
    }, 1200);
  } catch {
    buttonEl.textContent = "Copy failed";
    setTimeout(() => {
      buttonEl.textContent = original;
    }, 1200);
  }
}

function renderStatusHeader(report) {
  const enabled = Boolean(report?.enabled);
  const siteAllowed = Boolean(report?.siteAllowed);

  const globalSwitch = $("global");
  globalSwitch.setAttribute("aria-checked", enabled ? "true" : "false");

  const brandIcon = $("brandIcon");
  const statusBadge = $("statusBadge");
  const statusText = $("statusText");

  brandIcon.classList.remove("is-off", "is-paused");
  statusBadge.classList.remove("is-off", "is-paused");

  if (!enabled) {
    brandIcon.classList.add("is-off");
    statusBadge.classList.add("is-off");
    statusText.textContent = "Disabled";
  } else if (siteAllowed) {
    brandIcon.classList.add("is-paused");
    statusBadge.classList.add("is-paused");
    statusText.textContent = "Paused";
  } else {
    statusText.textContent = "Active";
  }

  $("host").textContent = currentHost || "No active webpage";

  const siteBtn = $("site");
  const pickerBtn = $("pickerBtn");
  const reloadBtn = $("reloadBtn");

  if (!currentHost) {
    siteBtn.disabled = true;
    siteBtn.classList.remove("is-paused");
    siteBtn.textContent = "Unavailable";
    pickerBtn.disabled = true;
    reloadBtn.disabled = !activeTabId;
  } else {
    siteBtn.disabled = false;
    pickerBtn.disabled = !enabled || siteAllowed;
    reloadBtn.disabled = false;
    if (siteAllowed) {
      siteBtn.classList.add("is-paused");
      siteBtn.textContent = "Resume on this site";
    } else {
      siteBtn.classList.remove("is-paused");
      siteBtn.textContent = "Pause on this site";
    }
  }
}

function renderCategoryBar(report) {
  const counts = report?.categoryCounts || {};
  const bar = $("categoryBar");
  const summary = $("categorySummary");
  bar.replaceChildren();

  const nonZero = CATEGORIES.map((cat) => ({
    ...cat,
    count: Number(counts[cat.key] || 0)
  })).filter((c) => c.count > 0);

  const total = nonZero.reduce((sum, c) => sum + c.count, 0);
  if (total === 0) {
    summary.textContent = "No activity yet";
    return;
  }

  summary.textContent = nonZero
    .slice()
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((c) => `${formatNumber(c.count)} ${c.label}`)
    .join(" · ");

  for (const cat of nonZero) {
    const pct = (cat.count / total) * 100;
    const seg = el("div", "stacked-seg");
    seg.style.width = `${pct}%`;
    seg.style.background = cat.color;
    seg.title = `${cat.label}: ${formatNumber(cat.count)} (${Math.round(pct)}%)`;
    bar.appendChild(seg);
  }
}

function buildFeedItems(report) {
  const items = [];
  const exceptionSet = new Set(report?.domainExceptions || []);

  // 1. Popups grouped by domain + trigger + url to avoid burst spam
  const popupGroups = new Map();
  for (const p of report?.popups || []) {
    const triggerLabel = POPUP_TRIGGER_LABELS[p.trigger] || p.trigger || "Popup intercepted";
    const key = `popup:${p.domain || "page"}|${p.trigger || ""}|${p.url || ""}`;
    const existing = popupGroups.get(key);
    if (existing) {
      existing.count += 1;
      existing.timestamp = Math.max(existing.timestamp, Number(p.timestamp || 0));
    } else {
      popupGroups.set(key, {
        key,
        kind: "popup",
        category: "Popups",
        title: p.vendor && p.vendor !== "Page Script" ? `${p.vendor} Popup` : triggerLabel,
        subtitle: p.domain ? `${p.domain} · ${triggerLabel}` : triggerLabel,
        count: 1,
        timestamp: Number(p.timestamp || 0),
        domain: p.domain || "",
        urls: p.url ? [p.url] : [],
        triggerLabel,
        zoneId: p.zoneId || null,
        searchBlob: `${p.vendor || ""} ${p.domain || ""} ${p.url || ""} ${triggerLabel}`.toLowerCase()
      });
    }
  }
  items.push(...popupGroups.values());

  // 2. Video skips / YouTube anti-adblock dismissals
  for (const v of report?.videoSkips || []) {
    const isEnforcement = v.method === "Anti-Adblock Dismissed";
    const durationText = v.duration ? `${Number(v.duration).toFixed(1)}s saved` : "Zero-delay skip";
    items.push({
      key: `video:${v.adId || v.timestamp}`,
      kind: "video",
      category: "Video",
      title: isEnforcement ? "YouTube Anti-Adblock Prompt" : "YouTube Video Ad Skipped",
      subtitle: `${v.method || "Skipped"} · ${durationText}`,
      count: 1,
      timestamp: Number(v.timestamp || 0),
      method: v.method || "Skipped",
      duration: v.duration || 0,
      adId: v.adId || "",
      searchBlob: `youtube video ${v.method || ""} ${v.adId || ""}`.toLowerCase()
    });
  }

  // 3. Network blocked domains
  for (const d of report?.blockedDomains || []) {
    const typeList = (d.types || []).join(", ");
    const subParts = [];
    if (d.vendor && d.vendor !== d.domain) subParts.push(d.domain);
    if (typeList) subParts.push(typeList);
    items.push({
      key: `net:${d.domain}`,
      kind: "network",
      category: d.category || "Ads",
      title: d.vendor || d.domain,
      subtitle: subParts.join(" · ") || "Network request blocked",
      count: Number(d.count || 0),
      timestamp: Number(d.lastBlockedAt || 0),
      domain: d.domain,
      types: d.types || [],
      urls: d.urls || [],
      ruleIds: d.ruleIds || [],
      isAllowedException: exceptionSet.has(d.domain),
      searchBlob: `${d.vendor || ""} ${d.domain} ${typeList} ${(d.urls || []).join(" ")}`.toLowerCase()
    });
  }

  // 4. Cosmetic rules applied
  for (const c of report?.cosmeticRules || []) {
    items.push({
      key: `cosmetic:${c.id}`,
      kind: "cosmetic",
      category: "Cosmetic",
      title: c.label || "Hidden Page Element",
      subtitle: c.selector || "",
      count: Number(c.count || 0),
      timestamp: 0,
      selector: c.selector || "",
      searchBlob: `cosmetic ${c.label || ""} ${c.selector || ""}`.toLowerCase()
    });
  }

  return items;
}

function renderFilterPills(report, allItems) {
  const wrap = $("filterPills");
  wrap.replaceChildren();

  const counts = new Map();
  for (const item of allItems) {
    counts.set(item.category, (counts.get(item.category) || 0) + item.count);
  }

  const totalCount = allItems.reduce((sum, item) => sum + item.count, 0);
  if (activeCategoryFilter !== "All" && !counts.get(activeCategoryFilter)) {
    activeCategoryFilter = "All";
  }

  const makePill = (key, label, count, color) => {
    const btn = el("button", `pill${activeCategoryFilter === key ? " is-active" : ""}`);
    btn.type = "button";
    if (color) {
      const dot = el("span", "pill-dot");
      dot.style.background = color;
      btn.appendChild(dot);
    }
    btn.appendChild(document.createTextNode(`${label} (${formatNumber(count)})`));
    btn.addEventListener("click", () => {
      activeCategoryFilter = key;
      renderPageTab(pageReport);
    });
    return btn;
  };

  wrap.appendChild(makePill("All", "All", totalCount, null));
  for (const cat of CATEGORIES) {
    const c = counts.get(cat.key) || 0;
    if (c > 0) {
      wrap.appendChild(makePill(cat.key, cat.label, c, cat.color));
    }
  }
}

function renderFeedItem(item) {
  const isOpen = expandedKeys.has(item.key);
  const card = el("div", `feed-item${isOpen ? " is-open" : ""}`);
  const rowBtn = el("button", "feed-row");
  rowBtn.type = "button";

  const main = el("div", "feed-main");
  const stripe = el("span", "cat-stripe");
  stripe.style.background = CATEGORY_COLOR_MAP[item.category] || "var(--accent)";
  main.appendChild(stripe);

  const textCol = el("div", "feed-text");
  textCol.appendChild(el("div", "feed-title", item.title));
  textCol.appendChild(el("div", "feed-sub", item.subtitle));
  main.appendChild(textCol);
  rowBtn.appendChild(main);

  const meta = el("div", "feed-meta");
  meta.appendChild(el("span", "cat-tag", item.category));
  meta.appendChild(el("span", "count-pill", `${formatNumber(item.count)}`));
  meta.appendChild(el("span", "chevron", "▼"));
  rowBtn.appendChild(meta);

  rowBtn.addEventListener("click", () => {
    if (expandedKeys.has(item.key)) {
      expandedKeys.delete(item.key);
      card.classList.remove("is-open");
    } else {
      expandedKeys.add(item.key);
      card.classList.add("is-open");
    }
  });
  card.appendChild(rowBtn);

  const details = el("div", "feed-details");
  if (item.kind === "network") {
    const metaParts = [];
    if (item.types.length) metaParts.push(`Types: ${item.types.join(", ")}`);
    if (item.ruleIds.length) metaParts.push(`Rules: #${item.ruleIds.join(", #")}`);
    if (item.timestamp) metaParts.push(`Last: ${formatTime(item.timestamp)}`);
    if (metaParts.length) {
      details.appendChild(el("div", "detail-line", metaParts.join(" · ")));
    }
    if (item.urls.length) {
      details.appendChild(el("div", "detail-box", item.urls.join("\n")));
    }

    const actions = el("div", "detail-actions");
    if (item.urls.length) {
      const copyBtn = el("button", "mini-btn", "Copy URLs");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => copyText(item.urls.join("\n"), copyBtn));
      actions.appendChild(copyBtn);
    }

    if (item.isAllowedException) {
      const removeBtn = el("button", "mini-btn", "Remove Exception");
      removeBtn.type = "button";
      removeBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "removeDomainException", domain: item.domain });
        await refreshAll();
      });
      actions.appendChild(removeBtn);
    } else {
      const allowBtn = el("button", "mini-btn is-warn", "Allow Domain");
      allowBtn.type = "button";
      allowBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "allowBlockedDomain", domain: item.domain });
        await refreshAll();
      });
      actions.appendChild(allowBtn);
    }
    details.appendChild(actions);
  } else if (item.kind === "cosmetic") {
    details.appendChild(el("div", "detail-line", "Matched CSS selector on this page:"));
    details.appendChild(el("div", "detail-box", item.selector));
    const actions = el("div", "detail-actions");
    const copyBtn = el("button", "mini-btn", "Copy Selector");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => copyText(item.selector, copyBtn));
    actions.appendChild(copyBtn);
    details.appendChild(actions);
  } else if (item.kind === "popup") {
    const infoParts = [item.triggerLabel];
    if (item.zoneId) infoParts.push(`Zone: ${item.zoneId}`);
    if (item.timestamp) infoParts.push(`At ${formatTime(item.timestamp)}`);
    details.appendChild(el("div", "detail-line", infoParts.join(" · ")));
    if (item.urls.length) {
      details.appendChild(el("div", "detail-box", item.urls.join("\n")));
      const actions = el("div", "detail-actions");
      const copyBtn = el("button", "mini-btn", "Copy URL");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => copyText(item.urls.join("\n"), copyBtn));
      actions.appendChild(copyBtn);
      details.appendChild(actions);
    }
  } else if (item.kind === "video") {
    const lines = [`Method: ${item.method}`];
    if (item.duration) lines.push(`Duration saved: ${Number(item.duration).toFixed(1)}s`);
    if (item.timestamp) lines.push(`At ${formatTime(item.timestamp)}`);
    details.appendChild(el("div", "detail-line", lines.join(" · ")));
  }

  card.appendChild(details);
  return card;
}

function renderPageTab(report) {
  if (!report) return;

  $("pageBlockedCount").textContent = formatNumber(report.pageBlockedCount);
  $("pageSubBreakdown").textContent = `${formatNumber(report.networkBlockedCount)} network · ${formatNumber(report.cosmeticCount)} cosmetic`;
  $("lifetimeBlockedCount").textContent = formatNumber(report.lifetimeBlocked);
  $("videoPopupsSub").textContent = `${formatNumber(report.videoSkipCount)} video · ${formatNumber(report.popupsBlocked)} popups`;
  $("tabPageBadge").textContent = formatNumber(report.pageBlockedCount);

  const threat = report.threat || { level: "clean", label: "Clean" };
  const threatBadge = $("threatBadge");
  threatBadge.className = `threat-badge threat-${threat.level}`;
  threatBadge.textContent = threat.label;

  renderCategoryBar(report);

  const allItems = buildFeedItems(report);
  renderFilterPills(report, allItems);

  const needle = searchQuery.trim().toLowerCase();
  const filtered = allItems.filter((item) => {
    if (activeCategoryFilter !== "All" && item.category !== activeCategoryFilter) return false;
    if (needle && !item.searchBlob.includes(needle)) return false;
    return true;
  });

  const feedList = $("feedList");
  feedList.replaceChildren();

  if (filtered.length === 0) {
    const empty = el("div", "empty-state");
    if (!report.enabled) {
      empty.textContent = "Shield Block is turned off globally.";
      empty.appendChild(el("div", "empty-sub", "Toggle the switch above to resume ad & tracker protection."));
    } else if (report.siteAllowed) {
      empty.textContent = `Protection is paused on ${currentHost || "this site"}.`;
      empty.appendChild(el("div", "empty-sub", "Click Resume on this site to start blocking again."));
    } else if (needle || activeCategoryFilter !== "All") {
      empty.textContent = "No matching blocked items.";
      empty.appendChild(el("div", "empty-sub", "Clear your filter or search query to see all items."));
    } else {
      empty.textContent = "Nothing blocked on this page yet.";
      empty.appendChild(el("div", "empty-sub", "Ads, trackers, popups, and cosmetic rules will appear here live."));
    }
    feedList.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    feedList.appendChild(renderFeedItem(item));
  }
}

function renderGlobalTab(insights) {
  if (!insights) return;

  $("globalTotalBlocked").textContent = formatNumber(insights.totalBlocked);
  $("globalVideoSaved").textContent = formatDuration(insights.videoSecondsSaved);

  const barsWrap = $("globalCategoryBars");
  barsWrap.replaceChildren();
  const counts = insights.byCategory || {};
  const maxVal = Math.max(1, ...CATEGORIES.map((c) => Number(counts[c.key] || 0)));
  const totalCat = CATEGORIES.reduce((sum, c) => sum + Number(counts[c.key] || 0), 0);

  for (const cat of CATEGORIES) {
    const val = Number(counts[cat.key] || 0);
    const row = el("div", "hbar-row");
    const top = el("div", "hbar-top");
    top.appendChild(el("span", null, cat.label));
    const pct = totalCat > 0 ? Math.round((val / totalCat) * 100) : 0;
    top.appendChild(el("span", null, `${formatNumber(val)} (${pct}%)`));
    row.appendChild(top);

    const track = el("div", "hbar-track");
    const fill = el("div", "hbar-fill");
    fill.style.width = `${(val / maxVal) * 100}%`;
    fill.style.background = cat.color;
    track.appendChild(fill);
    row.appendChild(track);
    barsWrap.appendChild(row);
  }

  const topDomainsWrap = $("topDomainsList");
  topDomainsWrap.replaceChildren();
  const topDomains = insights.topDomains || [];
  if (topDomains.length === 0) {
    topDomainsWrap.appendChild(el("div", "detail-line", "No blocked tracker/ad domains recorded yet."));
  } else {
    const exceptionSet = new Set(pageReport?.domainExceptions || []);
    for (const d of topDomains) {
      const row = el("div", "rank-row");
      const left = el("div", "rank-left");
      left.appendChild(el("div", "rank-name", d.vendor && d.vendor !== d.domain ? `${d.vendor} (${d.domain})` : d.domain));
      left.appendChild(el("div", "rank-sub", d.category || "Ads"));
      row.appendChild(left);

      const right = el("div", "feed-meta");
      right.appendChild(el("span", "count-pill", formatNumber(d.count)));
      if (!exceptionSet.has(d.domain)) {
        const allowBtn = el("button", "mini-btn is-warn", "Allow");
        allowBtn.type = "button";
        allowBtn.title = `Allow ${d.domain} if a site breaks`;
        allowBtn.addEventListener("click", async () => {
          await chrome.runtime.sendMessage({ type: "allowBlockedDomain", domain: d.domain });
          await refreshAll();
        });
        right.appendChild(allowBtn);
      }
      row.appendChild(right);
      topDomainsWrap.appendChild(row);
    }
  }

  const topSitesWrap = $("topSitesList");
  topSitesWrap.replaceChildren();
  const topSites = insights.topSites || [];
  if (topSites.length === 0) {
    topSitesWrap.appendChild(el("div", "detail-line", "Browse a few sites to rank the noisiest pages."));
  } else {
    for (const s of topSites) {
      const row = el("div", "rank-row");
      const left = el("div", "rank-left");
      left.appendChild(el("div", "rank-name", s.site));
      row.appendChild(left);
      row.appendChild(el("span", "count-pill", formatNumber(s.count)));
      topSitesWrap.appendChild(row);
    }
  }
}

function renderRulesTab(report) {
  if (!report) return;

  const exceptions = report.domainExceptions || [];
  const customRules = report.customRules || [];
  const allowlist = report.allowlist || [];
  $("tabRulesBadge").textContent = formatNumber(exceptions.length + customRules.length + allowlist.length);

  const exWrap = $("domainExceptionsList");
  exWrap.replaceChildren();
  if (exceptions.length === 0) {
    exWrap.appendChild(el("div", "detail-line", "No domain exceptions added."));
  } else {
    for (const domain of exceptions) {
      const row = el("div", "rule-row");
      const label = el("span", "rule-label", domain);
      label.title = domain;
      row.appendChild(label);
      const btn = el("button", "mini-btn is-danger", "Remove");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "removeDomainException", domain });
        await refreshAll();
      });
      row.appendChild(btn);
      exWrap.appendChild(row);
    }
  }

  const customWrap = $("customSelectorsList");
  customWrap.replaceChildren();
  if (!currentHost || customRules.length === 0) {
    customWrap.appendChild(el("div", "detail-line", "No custom blocked elements for this site."));
  } else {
    for (const selector of customRules) {
      const row = el("div", "rule-row");
      const label = el("span", "rule-label", selector);
      label.title = selector;
      row.appendChild(label);
      const btn = el("button", "mini-btn is-danger", "Remove");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "removeCustomSelector", host: currentHost, selector });
        await refreshAll();
      });
      row.appendChild(btn);
      customWrap.appendChild(row);
    }
  }

  const allowWrap = $("allowlistSitesList");
  allowWrap.replaceChildren();
  if (allowlist.length === 0) {
    allowWrap.appendChild(el("div", "detail-line", "No websites paused."));
  } else {
    for (const hostEntry of allowlist) {
      const row = el("div", "rule-row");
      const label = el("span", "rule-label", hostEntry);
      label.title = hostEntry;
      row.appendChild(label);
      const btn = el("button", "mini-btn", "Resume");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "setSiteAllowed", host: hostEntry, allowed: false });
        await refreshAll();
      });
      row.appendChild(btn);
      allowWrap.appendChild(row);
    }
  }
}

async function resolveActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs?.[0] || null;
  activeTabId = tab?.id ?? null;
  currentHost = null;
  if (tab?.url) {
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        currentHost = parsed.hostname;
      }
    } catch {
      currentHost = null;
    }
  }
}

async function refreshAll() {
  const [report, insights] = await Promise.all([
    chrome.runtime.sendMessage({ type: "getPageReport", tabId: activeTabId, host: currentHost }),
    chrome.runtime.sendMessage({ type: "getGlobalInsights" })
  ]);
  pageReport = report;
  globalInsights = insights;

  renderStatusHeader(report);
  renderPageTab(report);
  renderGlobalTab(insights);
  renderRulesTab(report);
}

function setActiveTab(name) {
  activeTabName = name;
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const isTarget = btn.dataset.tab === name;
    btn.classList.toggle("is-active", isTarget);
    btn.setAttribute("aria-selected", isTarget ? "true" : "false");
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("is-active", panel.id === `panel-${name}`);
  });
}

function wireEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
  });

  $("global").addEventListener("click", async () => {
    const current = $("global").getAttribute("aria-checked") === "true";
    const next = !current;
    $("global").setAttribute("aria-checked", next ? "true" : "false");
    await chrome.runtime.sendMessage({ type: "setEnabled", value: next });
    await refreshAll();
  });

  $("site").addEventListener("click", async () => {
    if (!currentHost || !pageReport) return;
    await chrome.runtime.sendMessage({
      type: "setSiteAllowed",
      host: currentHost,
      allowed: !pageReport.siteAllowed
    });
    await refreshAll();
  });

  $("pickerBtn").addEventListener("click", async () => {
    if (!activeTabId) return;
    try {
      await chrome.tabs.sendMessage(activeTabId, { type: "startElementPicker" });
    } catch {
      // Tab may not accept content messages (e.g. chrome:// or unloaded frame).
    }
    window.close();
  });

  $("reloadBtn").addEventListener("click", async () => {
    if (!activeTabId) return;
    await chrome.tabs.reload(activeTabId);
  });

  const searchInput = $("feedSearch");
  const clearBtn = $("searchClear");
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    clearBtn.classList.toggle("is-visible", searchQuery.length > 0);
    renderPageTab(pageReport);
  });
  clearBtn.addEventListener("click", () => {
    searchQuery = "";
    searchInput.value = "";
    clearBtn.classList.remove("is-visible");
    renderPageTab(pageReport);
  });

  $("exportBtn").addEventListener("click", async () => {
    const payload = await chrome.runtime.sendMessage({
      type: "exportInsights",
      tabId: activeTabId,
      host: currentHost
    });
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `shield-block-insights-${stamp}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $("resetStatsBtn").addEventListener("click", async () => {
    const btn = $("resetStatsBtn");
    if (!resetArmed) {
      resetArmed = true;
      btn.textContent = "Click again to reset";
      resetTimer = setTimeout(() => {
        resetArmed = false;
        btn.textContent = "Reset Stats";
      }, 3000);
      return;
    }

    clearTimeout(resetTimer);
    resetArmed = false;
    btn.textContent = "Resetting...";
    await chrome.runtime.sendMessage({ type: "resetStats" });
    btn.textContent = "Reset Stats";
    await refreshAll();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    const isRelevantSession = areaName === "session" && "sb_tab_telemetry" in changes;
    const isRelevantLocal =
      areaName === "local" &&
      ("insightsStats" in changes ||
        "allowlist" in changes ||
        "domainExceptions" in changes ||
        "customSelectors" in changes ||
        "enabled" in changes);
    if (!isRelevantSession && !isRelevantLocal) return;

    clearTimeout(refreshDebounce);
    refreshDebounce = setTimeout(() => {
      refreshAll();
    }, 80);
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  wireEvents();
  await resolveActiveTab();
  await refreshAll();
});
