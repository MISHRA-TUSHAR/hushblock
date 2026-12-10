// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock background service worker.
// - Enables/disables the compiled static DNR rulesets
// - Adds regex filters as dynamic rules (Chrome caps regex rules, so they can't all be static)
// - Registers scriptlet + cosmetic content scripts, honouring the per-site allowlist
// - Answers cosmetic requests from content scripts with scripting.insertCSS

const ALLOWLIST_RULE_ID = 1;
const REGEX_RULE_BASE = 1000;
const STATIC_SCRIPTS = [
  { id: 'cosmetic', js: ['content/cosmetic.js'], matches: ['<all_urls>'], runAt: 'document_start', allFrames: true, matchOriginAsFallback: true },
  { id: 'yt-main', js: ['content/yt-main.js'], matches: ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'], runAt: 'document_start', world: 'MAIN', allFrames: true },
  { id: 'yt-skip', js: ['content/yt-skip.js'], matches: ['*://*.youtube.com/*'], runAt: 'document_idle' },
  { id: 'spotify-main', js: ['content/spotify-main.js'], matches: ['*://open.spotify.com/*'], runAt: 'document_start', world: 'MAIN' },
  { id: 'spotify', js: ['content/spotify.js'], matches: ['*://open.spotify.com/*'], runAt: 'document_idle' },
];

// ---------------------------------------------------------------------------- settings

async function getSettings() {
  const s = await chrome.storage.local.get(['enabled', 'allowlist', 'disabledLists']);
  return { enabled: s.enabled !== false, allowlist: s.allowlist || [], disabledLists: s.disabledLists || [] };
}

const getJSON = async p => (await fetch(chrome.runtime.getURL(p))).json();

// ---------------------------------------------------------------------------- cosmetic data

let dataPromise = null;
function loadData() {
  dataPromise ||= (async () => {
    const [generic, specific, off] = await Promise.all([
      getJSON('cosmetic/generic.json'), getJSON('cosmetic/specific.json'), getJSON('cosmetic/off.json'),
    ]);
    return {
      keyed: generic.keyed,
      highCSS: generic.high,
      specific,
      off: { generic: new Set(off.generic), specific: new Set(off.specific), all: new Set(off.all) },
    };
  })();
  return dataPromise;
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
const hostOf = url => { try { return new URL(url).hostname; } catch { return ''; } };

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

  const d = await loadData();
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
  const d = await loadData();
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

// ---------------------------------------------------------------------------- sync

let syncing = Promise.resolve();
function sync() { syncing = syncing.then(doSync, doSync); return syncing; }

async function doSync() {
  const settings = await getSettings();
  const manifest = chrome.runtime.getManifest();
  const allIds = manifest.declarative_net_request.rule_resources.map(r => r.id);

  // 1. Static rulesets
  const want = settings.enabled ? allIds.filter(id => !settings.disabledLists.includes(id)) : [];
  const current = await chrome.declarativeNetRequest.getEnabledRulesets();
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: want.filter(id => !current.includes(id)),
      disableRulesetIds: current.filter(id => !want.includes(id)),
    });
  } catch (e) {
    console.warn('Hushblock: could not enable every ruleset (static rule budget?)', e);
  }

  // 2. Dynamic rules: allowlist + validated regex filters
  const dynamic = [];
  if (settings.allowlist.length) {
    dynamic.push({ id: ALLOWLIST_RULE_ID, priority: 1000000, action: { type: 'allowAllRequests' },
      condition: { requestDomains: settings.allowlist, resourceTypes: ['main_frame', 'sub_frame'] } });
  }
  if (settings.enabled) {
    const regexRules = await getJSON('rulesets/regex.json');
    const cap = Math.floor((chrome.declarativeNetRequest.MAX_NUMBER_OF_REGEX_RULES || 1000) * 0.9);
    let id = REGEX_RULE_BASE;
    for (const r of regexRules) {
      if (id - REGEX_RULE_BASE >= cap) break;
      const ok = await chrome.declarativeNetRequest.isRegexSupported({
        regex: r.condition.regexFilter, isCaseSensitive: !!r.condition.isUrlFilterCaseSensitive,
      });
      if (ok.isSupported) dynamic.push({ ...r, id: id++ });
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
      ...STATIC_SCRIPTS.map(s => ({ ...s })),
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
// The weekly build (LaunchAgent) rewrites dist/ on disk. An unpacked extension serves its
// files straight from disk, so stats.json shows the new build; reload to apply it.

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
  if (area === 'local' && ('enabled' in changes || 'allowlist' in changes || 'disabledLists' in changes)) sync();
});

// ---------------------------------------------------------------------------- messages

const mutedByUs = new Set();

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !sender.tab) return;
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

chrome.tabs.onRemoved.addListener(id => {
  mutedByUs.delete(id);
  for (const k of frameUnhide.keys()) if (k.startsWith(`${id}:`)) frameUnhide.delete(k);
});
