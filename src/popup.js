// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
const $ = id => document.getElementById(id);

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = '';
  try { host = new URL(tab.url).hostname.replace(/^www\./, ''); } catch { /* chrome:// pages */ }
  const s = await chrome.storage.local.get(['enabled', 'allowlist', 'disabledLists']);
  const enabled = s.enabled !== false, allowlist = s.allowlist || [], disabled = s.disabledLists || [];

  $('enabled').checked = enabled;
  $('enabled').onchange = e => chrome.storage.local.set({ enabled: e.target.checked });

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

  const stats = await (await fetch(chrome.runtime.getURL('stats.json'))).json();
  const total = Object.values(stats.lists).reduce((a, l) => a + (l.dnrRules || 0), 0);
  $('build').textContent = `${total.toLocaleString()} network rules · lists built ${new Date(stats.builtAt).toLocaleDateString()}`;
  for (const [id, l] of Object.entries(stats.lists)) {
    const row = document.createElement('label');
    row.className = 'list';
    const name = document.createElement('span');
    name.textContent = `${l.name} (${(l.dnrRules || 0).toLocaleString()})`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !disabled.includes(id);
    box.onchange = () => {
      const cur = new Set(disabled);
      box.checked ? cur.delete(id) : cur.add(id);
      disabled.length = 0; disabled.push(...cur);
      chrome.storage.local.set({ disabledLists: [...cur] });
    };
    row.append(name, box);
    $('lists').append(row);
  }

  $('reload').onclick = () => { chrome.tabs.reload(tab.id); window.close(); };
})();
