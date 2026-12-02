// 起動時のピン復元。onStartup から呼ばれる。
// 既に開いているタブは触らず、足りないピンだけ裏で開く（前面を奪わない）。

import { loadState, normalizeUrl } from './store.js';
import { setMappedTab } from './tabmap.js';

export async function restorePinnedTabs() {
  const state = await loadState();
  if (!state.settings.restorePinsOnStartup || state.pins.length === 0) return [];

  const openTabs = await chrome.tabs.query({});
  const alreadyOpen = new Set(openTabs.map((tab) => (tab.url ? normalizeUrl(tab.url) : '')));

  const opened = [];
  for (const pin of state.pins) {
    if (alreadyOpen.has(pin.url)) continue;
    const tab = await chrome.tabs.create({ url: pin.url, active: false });
    await setMappedTab(pin.url, tab.id);
    alreadyOpen.add(pin.url);
    opened.push(tab.id);
  }
  return opened;
}
