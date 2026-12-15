// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock background service worker.
// - Enables/disables the compiled static DNR rulesets (regional lists by browser locale)
// - Adds regex filters as dynamic rules (Chrome caps regex rules, so they can't all be static)
// - Registers scriptlet + cosmetic content scripts, honouring the per-site allowlist
// - Answers cosmetic requests from content scripts with scripting.insertCSS
// - Closes popup/popunder ad tabs matched by $popup filters

const ALLOWLIST_RULE_ID = 1;
const REGEX_RULE_BASE = 1000;
const STATIC_SCRIPTS = [
  { id: 'cosmetic', js: ['content/cosmetic.js'], matches: ['<all_urls>'], runAt: 'document_start', allFrames: true, matchOriginAsFallback: true },
  // YouTube extras are opt-in (setting ytExtra): by default YouTube gets the filter lists
  // only, like uBO Lite, because YouTube flags extra tampering (error 282054944).
  // music.youtube.com: same yt-main layer but always on. YouTube Music's audio ads come
  // through /youtubei/v1/player just like video ads; yt-main's fetch/XHR proxy strips them.
  // 282054944 detection appears specific to the video player (www.youtube.com), not music.
  { id: 'ytm-main', js: ['content/yt-main.js'], matches: ['*://music.youtube.com/*'], runAt: 'document_start', world: 'MAIN', allFrames: true },
  { id: 'ytm-skip', js: ['content/yt-skip.js'], matches: ['*://music.youtube.com/*'], runAt: 'document_idle' },
  { id: 'yt-main', ytExtra: true, js: ['content/yt-main.js'], matches: ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'], runAt: 'document_start', world: 'MAIN', allFrames: true },
  { id: 'yt-skip', ytExtra: true, js: ['content/yt-skip.js'], matches: ['*://*.youtube.com/*'], runAt: 'document_idle' },
  { id: 'spotify-main', js: ['content/spotify-main.js'], matches: ['*://open.spotify.com/*'], runAt: 'document_start', world: 'MAIN' },
  { id: 'spotify', js: ['content/spotify.js'], matches: ['*://open.spotify.com/*'], runAt: 'document_idle' },
];

const getJSON = async p => (await fetch(chrome.runtime.getURL(p))).json();
const hostOf = url => { try { return new URL(url).hostname; } catch { return ''; } };

// ---------------------------------------------------------------------------- settings

// lists: { [listId]: true | false } explicit user choices; missing = default
// (core lists on, regional lists on when they match the browser's languages/countries).
async function getSettings() {
  const s = await chrome.storage.local.get(['enabled', 'allowlist', 'lists', 'disabledLists', 'ytExtra']);
  const lists = s.lists || {};
  if (s.disabledLists) { // migrate pre-1.1 setting
    for (const id of s.disabledLists) lists[id] = false;
    chrome.storage.local.set({ lists }).then(() => chrome.storage.local.remove('disabledLists'));
  }
  return { enabled: s.enabled !== false, allowlist: s.allowlist || [], lists, ytExtra: s.ytExtra === true };
}

let metaPromise = null;
const listMeta = () => (metaPromise ||= getJSON('stats.json').then(s => s.lists));

async function localeCodes() {
  const tags = new Set([chrome.i18n.getUILanguage(), ...(navigator.languages || [])]);
  try { for (const l of await chrome.i18n.getAcceptLanguages()) tags.add(l); } catch { /* */ }
  const langs = new Set(), countries = new Set();
  for (const t of tags) {
    const [lang, country] = String(t).toLowerCase().replace('_', '-').split('-');
    if (lang) langs.add(lang);
    if (country && country.length === 2) countries.add(country);
  }
  return { langs, countries };
}

function defaultOn(meta, locale) {
  if (!meta.region) return true;
  return meta.region.some(l => locale.langs.has(l)) || (meta.countries || []).some(c => locale.countries.has(c));
}

async function enabledLists(settings) {
  const meta = await listMeta();
  const locale = await localeCodes();
  return Object.keys(meta).filter(id => settings.lists[id] ?? defaultOn(meta[id], locale));
}

// ---------------------------------------------------------------------------- cosmetic data

let dataPromise = null, dataKey = '';

function mergeCosmetic(into, part) {
  for (const [k, sels] of Object.entries(part.generic.keyed)) (into.keyed[k] ||= []).push(...sels);
  into.highCSS.push(...part.generic.high);
  for (const [h, e] of Object.entries(part.specific)) {
    const t = (into.specific[h] ||= {});
    for (const f of ['h', 'u', 's', 'p']) if (e[f]) (t[f] ||= []).push(...e[f]);
  }
}

function loadData(regionalIds = []) {
  const key = regionalIds.slice().sort().join(',');
  if (dataPromise && key === dataKey) return dataPromise;
  dataKey = key;
  dataPromise = (async () => {
    const [generic, specific, off, regionalIndex] = await Promise.all([
      getJSON('cosmetic/generic.json'), getJSON('cosmetic/specific.json'), getJSON('cosmetic/off.json'),
      getJSON('cosmetic/regional/index.json'),
    ]);
    const data = { keyed: generic.keyed, highCSS: generic.high, specific };
    for (const id of regionalIds) {
      if (regionalIndex[id]) mergeCosmetic(data, await getJSON(regionalIndex[id]));
    }
    data.off = { generic: new Set(off.generic), specific: new Set(off.specific), all: new Set(off.all) };
    return data;
  })();
  return dataPromise;
}

async function currentData() {
  const settings = await getSettings();
  const meta = await listMeta();
  const ids = (await enabledLists(settings)).filter(id => meta[id].region);
  return loadData(ids);
}

function hostCandidates(hostname) {
  const out = [];
  const labels = hostname.toLowerCase().split('.');
  for (let i = 0; i < labels.length; i++) {
    out.push(labels.slice(i).join('.'));
    for (let j = Math.max(i + 1, labels.length - 2); j < labels.length; j++) out.push(labels.slice(i, j).join('.') + '.*');
  }
  return out;
}

const anyIn = (set, cands) => cands.some(c => set.has(c));
const toCSS = sels => sels.map(s => `${s}{display:none!important}`).join('\n');

function frameHost(sender) {
  const h = hostOf(sender.url || '');
  if (h) return h;
  return sender.origin ? hostOf(sender.origin) : ''; // about:blank etc. inherit their origin
}

// Per-frame unhide sets, keyed "tabId:frameId", so lazy generic CSS honours exceptions.
const frameUnhide = new Map();

async function cosmeticInit(sender) {
  const settings = await getSettings();
  const host = frameHost(sender);
  if (!settings.enabled || !host) return null;
  const cands = hostCandidates(host);
  const tabCands = hostCandidates(hostOf(sender.tab.url || ''));
  if (settings.allowlist.some(a => cands.includes(a) || tabCands.includes(a))) return null;

  const d = await currentData();
  if (anyIn(d.off.all, cands)) return null;

  const unhide = new Set();
  const hide = [], style = [], procedural = [];
  for (const c of cands) {
    const e = d.specific[c];
    if (!e) continue;
    (e.u || []).forEach(s => unhide.add(s));
    if (e.h) hide.push(...e.h);
    if (e.s) style.push(...e.s);
    if (e.p) procedural.push(...e.p);
  }
  const specificOff = anyIn(d.off.specific, cands);
  const genericOff = anyIn(d.off.generic, cands);
  let css = '';
  if (!specificOff) css += toCSS(hide.filter(s => !unhide.has(s))) + '\n' + style.join('\n');
  if (!genericOff) css += '\n' + toCSS(d.highCSS.filter(s => !unhide.has(s)));
  if (css.trim()) await insertCSS(sender, css);

  frameUnhide.set(`${sender.tab.id}:${sender.frameId}`, unhide);
  return {
    generic: !genericOff,
    procedural: specificOff ? [] : procedural.filter(s => !unhide.has(s)),
  };
}

async function cosmeticGeneric(sender, keys) {
  const d = await currentData();
  const unhide = frameUnhide.get(`${sender.tab.id}:${sender.frameId}`) || new Set();
  const sels = [];
  for (const k of keys) {
    const list = d.keyed[k];
    if (list) for (const s of list) if (!unhide.has(s)) sels.push(s);
  }
  if (sels.length) await insertCSS(sender, toCSS(sels));
}

function insertCSS(sender, css) {
  return chrome.scripting.insertCSS({
    target: { tabId: sender.tab.id, frameIds: [sender.frameId] }, css, origin: 'USER',
  }).catch(() => {});
}

// ---------------------------------------------------------------------------- popup blocking

// Approximate registrable domain, good enough for first/third-party checks.
const SLD = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'nic', 'mil']);
function siteOf(host) {
  const p = host.split('.');
  if (p.length > 2 && p[p.length - 1].length === 2 && SLD.has(p[p.length - 2])) return p.slice(-3).join('.');
  return p.slice(-2).join('.');
}
const hostIn = (host, d) => host === d || host.endsWith('.' + d);

let popupPromise = null, popupKey = '';
async function popupEntries(settings) {
  const ids = await enabledLists(settings);
  const key = ids.join(',');
  if (popupPromise && key === popupKey) return popupPromise;
  popupKey = key;
  const on = new Set(ids);
  popupPromise = getJSON('rulesets/popup.json').then(all => all.filter(e => on.has(e.l)).map(e => {
    if (e.r) { try { e.re = new RegExp(e.r, e.c ? '' : 'i'); } catch { e.re = /(?!)/; } }
    return e;
  }));
  return popupPromise;
}

// true = close the tab. Precedence: $important block > allow (@@) > block.
function popupVerdict(url, openerUrl, entries) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname, ohost = hostOf(openerUrl);
  const third = siteOf(host) !== siteOf(ohost);
  let block = false, allow = false;
  for (const e of entries) {
    if (e.d && !e.d.some(d => hostIn(ohost, d))) continue;
    if (e.x && e.x.some(d => hostIn(ohost, d))) continue;
    if (e.t === 3 && !third) continue;
    if (e.t === 1 && third) continue;
    if (e.h) { if (!hostIn(host, e.h)) continue; }
    else if (e.re && !e.re.test(url)) continue;
    if (e.a) allow = true;
    else if (e.i) return true;
    else block = true;
  }
  return block && !allow;
}

const newTabs = new Map(); // tabId -> { opener, openerTab, until }

async function checkPopup(tabId, url) {
  const t = newTabs.get(tabId);
  if (!t) return;
  if (Date.now() > t.until) { newTabs.delete(tabId); return; }
  if (!url || url.startsWith('about:')) return;
  const settings = await getSettings();
  if (!settings.enabled) return;
  const ocands = hostCandidates(hostOf(t.opener));
  if (settings.allowlist.some(a => ocands.includes(a))) return;
  if (!popupVerdict(url, t.opener, await popupEntries(settings))) return;
  newTabs.delete(tabId);
  await chrome.tabs.remove(tabId).catch(() => {});
  const { popupCounts = {} } = await chrome.storage.session.get('popupCounts');
  popupCounts[t.openerTab] = (popupCounts[t.openerTab] || 0) + 1;
  chrome.storage.session.set({ popupCounts });
}

chrome.webNavigation.onCreatedNavigationTarget.addListener(async d => {
  const opener = await chrome.tabs.get(d.sourceTabId).catch(() => null);
  if (!opener || !opener.url) return;
  newTabs.set(d.tabId, { opener: opener.url, openerTab: d.sourceTabId, until: Date.now() + 10000 });
  checkPopup(d.tabId, d.url);
});
chrome.webNavigation.onBeforeNavigate.addListener(d => { if (d.frameId === 0) checkPopup(d.tabId, d.url); });
chrome.webNavigation.onCommitted.addListener(d => { if (d.frameId === 0) checkPopup(d.tabId, d.url); });

// ---------------------------------------------------------------------------- sync

let syncing = Promise.resolve();
function sync() { syncing = syncing.then(doSync, doSync); return syncing; }

async function doSync() {
  const settings = await getSettings();
  const manifest = chrome.runtime.getManifest();
  const allIds = manifest.declarative_net_request.rule_resources.map(r => r.id);
  const on = new Set(settings.enabled ? await enabledLists(settings) : []);
  dataPromise = null; popupPromise = null;

  // 1. Static rulesets
  const want = allIds.filter(id => on.has(id));
  const current = await chrome.declarativeNetRequest.getEnabledRulesets();
  const toEnable = want.filter(id => !current.includes(id));
  await chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: current.filter(id => !want.includes(id)) });
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: toEnable });
  } catch (e) {
    // Over the static rule budget: enable lists one by one (core lists come first) and keep
    // as many as fit.
    for (const id of toEnable) {
      try { await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: [id] }); }
      catch { console.warn(`Hushblock: no rule budget left for list ${id}`); }
    }
  }

  // 2. Dynamic rules: allowlist + validated regex filters from enabled lists
  const dynamic = [];
  if (settings.allowlist.length) {
    dynamic.push({ id: ALLOWLIST_RULE_ID, priority: 1000000, action: { type: 'allowAllRequests' },
      condition: { requestDomains: settings.allowlist, resourceTypes: ['main_frame', 'sub_frame'] } });
  }
  if (settings.enabled) {
    const regexRules = await getJSON('rulesets/regex.json');
    const cap = Math.floor((chrome.declarativeNetRequest.MAX_NUMBER_OF_REGEX_RULES || 1000) * 0.9);
    let id = REGEX_RULE_BASE;
    for (const { list, rule } of regexRules) {
      if (id - REGEX_RULE_BASE >= cap) break;
      if (!on.has(list)) continue;
      const ok = await chrome.declarativeNetRequest.isRegexSupported({
        regex: rule.condition.regexFilter, isCaseSensitive: !!rule.condition.isUrlFilterCaseSensitive,
      });
      if (ok.isSupported) dynamic.push({ ...rule, id: id++ });
    }
  }
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existing.map(r => r.id), addRules: dynamic });
  } catch (e) {
    console.warn('Hushblock: dynamic rules rejected, keeping allowlist only', e);
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: existing.map(r => r.id), addRules: dynamic.filter(r => r.id === ALLOWLIST_RULE_ID),
    });
  }

  // 3. Content scripts
  const registered = await chrome.scripting.getRegisteredContentScripts();
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map(s => s.id) });
  if (settings.enabled) {
    const excludeMatches = settings.allowlist.flatMap(h => [`*://${h}/*`, `*://*.${h}/*`]);
    const scriptlets = await getJSON('scriptlets/index.json');
    const scripts = [
      ...STATIC_SCRIPTS.filter(s => !s.ytExtra || settings.ytExtra).map(({ ytExtra, ...s }) => s),
      ...scriptlets.filter(s => s.matches.length).map(s => ({
        id: s.id, js: [s.file], matches: s.matches, runAt: 'document_start',
        world: 'MAIN', allFrames: true, matchOriginAsFallback: true,
      })),
    ];
    if (excludeMatches.length) for (const s of scripts) s.excludeMatches = excludeMatches;
    await chrome.scripting.registerContentScripts(scripts);
  }

  chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: settings.enabled });
  chrome.action.setBadgeText({ text: settings.enabled ? '' : 'off' });
}

// ---------------------------------------------------------------------------- auto-update
// A rebuild rewrites dist/ on disk. An unpacked extension serves its files straight from
// disk, so stats.json shows the new build; reload to apply it.

const UPDATE_ALARM = 'check-build';
const builtAt = getJSON('stats.json').then(s => s.builtAt, () => null);

async function checkForNewBuild() {
  try {
    const res = await fetch(chrome.runtime.getURL('stats.json'), { cache: 'no-store' });
    const now = (await res.json()).builtAt;
    const loaded = await builtAt;
    if (loaded && now && now !== loaded) chrome.runtime.reload();
  } catch { /* mid-swap or missing: try again next time */ }
}

chrome.alarms.get(UPDATE_ALARM).then(a => { if (!a) chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 60 }); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === UPDATE_ALARM) checkForNewBuild(); });

chrome.runtime.onInstalled.addListener(() => sync());
chrome.runtime.onStartup.addListener(() => sync());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('enabled' in changes || 'allowlist' in changes || 'lists' in changes || 'ytExtra' in changes)) sync();
});

// ---------------------------------------------------------------------------- messages

const mutedByUs = new Set();

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg) return;
  if (msg.type === 'list-state' && !sender.tab) { // from the popup
    getSettings().then(async s => {
      const meta = await listMeta();
      const on = new Set(await enabledLists(s));
      reply(Object.fromEntries(Object.keys(meta).map(id => [id, on.has(id)])));
    });
    return true;
  }
  if (!sender.tab) return;
  switch (msg.type) {
    case 'cosmetic-init':
      cosmeticInit(sender).then(reply, () => reply(null));
      return true;
    case 'cosmetic-generic':
      cosmeticGeneric(sender, msg.keys || []);
      return;
    case 'ad-state': {
      const tabId = sender.tab.id;
      if (msg.ad && !mutedByUs.has(tabId)) { mutedByUs.add(tabId); chrome.tabs.update(tabId, { muted: true }); }
      else if (!msg.ad && mutedByUs.has(tabId)) { mutedByUs.delete(tabId); chrome.tabs.update(tabId, { muted: false }); }
      return;
    }
  }
});

chrome.tabs.onRemoved.addListener(async id => {
  mutedByUs.delete(id);
  newTabs.delete(id);
  for (const k of frameUnhide.keys()) if (k.startsWith(`${id}:`)) frameUnhide.delete(k);
  const { popupCounts } = await chrome.storage.session.get('popupCounts');
  if (popupCounts && popupCounts[id]) { delete popupCounts[id]; chrome.storage.session.set({ popupCounts }); }
});

// Exposed for tests (no effect in the extension).
globalThis.__hushblockTest = { popupVerdict, siteOf, defaultOn, mergeCosmetic };
