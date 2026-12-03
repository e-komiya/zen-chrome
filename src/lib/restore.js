// 起動時の再バインド。ブラウザ再起動で tab id は全て変わるため、
// onStartup / onInstalled のタイミングで「現在ピン留めされているタブ」から
// 対応表を作り直す。ブラウザセッション中の記録 (固定時 URL) はここでは触らない
// — 表は session 領域なので再起動後は必ず空であり、衝突しない。

import { replacePinMap } from './pinmap.js';

export async function rebindPinnedTabs() {
  const tabs = await chrome.tabs.query({ pinned: true });
  const entries = {};
  for (const tab of tabs) {
    const url = tab.url || tab.pendingUrl || '';
    if (url && url !== 'about:blank') entries[tab.id] = url;
  }
  await replacePinMap(entries);
  return Object.keys(entries).length;
}
