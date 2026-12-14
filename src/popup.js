// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
const $ = id => document.getElementById(id);

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = '';
  try { host = new URL(tab.url).hostname.replace(/^www\./, ''); } catch { /* chrome:// pages */ }
  const s = await chrome.storage.local.get(['enabled', 'allowlist', 'lists', 'ytExtra']);
  const enabled = s.enabled !== false, allowlist = s.allowlist || [];
  const overrides = s.lists || {};

  $('enabled').checked = enabled;
  $('enabled').onchange = e => chrome.storage.local.set({ enabled: e.target.checked });

  $('ytextra').checked = s.ytExtra === true;
  $('ytextra').onchange = e => chrome.storage.local.set({ ytExtra: e.target.checked });

  $('host').textContent = host || 'this page';
  $('site').disabled = !host;
  $('site').checked = host && !allowlist.includes(host);
  $('site').onchange = e => {
    const next = e.target.checked ? allowlist.filter(h => h !== host) : [...new Set([...allowlist, host])];
    chrome.storage.local.set({ allowlist: next });
  };

  try {
    const { rulesMatchedInfo } = await chrome.declarativeNetRequest.getMatchedRules({ tabId: tab.id });
    $('count').textContent = rulesMatchedInfo.filter(r => r.rule.rulesetId !== '_dynamic' || r.rule.ruleId !== 1).length;
  } catch { $('count').textContent = '–'; }

  const { popupCounts = {} } = await chrome.storage.session.get('popupCounts');
  $('popups').textContent = popupCounts[tab.id] || 0;

  const stats = await (await fetch(chrome.runtime.getURL('stats.json'))).json();
  const state = await chrome.runtime.sendMessage({ type: 'list-state' }) || {};
  const ids = Object.keys(stats.lists);
  const active = ids.filter(id => state[id]);
  const total = active.reduce((a, id) => a + (stats.lists[id].dnrRules || 0), 0);
  $('build').textContent = `${total.toLocaleString()} network rules · ${active.length} lists · built ${new Date(stats.builtAt).toLocaleDateString()}`;

  const row = id => {
    const l = stats.lists[id];
    const label = document.createElement('label');
    label.className = 'list';
    const name = document.createElement('span');
    name.textContent = `${l.name} (${(l.dnrRules || 0).toLocaleString()})`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!state[id];
    box.onchange = () => {
      overrides[id] = box.checked;
      chrome.storage.local.set({ lists: { ...overrides } });
    };
    label.append(name, box);
    return label;
  };
  const regional = ids.filter(id => stats.lists[id].region);
  // Active regional lists first, then the rest alphabetically.
  regional.sort((a, b) => (state[b] - state[a]) || stats.lists[a].name.localeCompare(stats.lists[b].name));
  for (const id of ids.filter(id => !stats.lists[id].region)) $('lists').append(row(id));
  for (const id of regional) $('regional').append(row(id));
  const regOn = regional.filter(id => state[id]).length;
  $('regional-on').textContent = regOn ? `(${regOn} on)` : '';

  $('reload').onclick = () => { chrome.tabs.reload(tab.id); window.close(); };
})();
