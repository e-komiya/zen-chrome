// Service worker: ツールバーのボタンでサイドパネルを開く、URL を開く、
// 起動時にピンを復元する。状態はサイドパネル側が chrome.storage.local に持つ。

import { normalizeUrl } from './lib/store.js';
import { restorePinnedTabs } from './lib/restore.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// SW が起きるたびに設定しておく（再起動後もアイコンクリックでパネルが開くように）
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

/** 既に開いているタブを優先し、無ければ作る。 */
async function openUrl(url, { activate = true } = {}) {
  const target = normalizeUrl(url);
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => tab.url && normalizeUrl(tab.url) === target);

  if (existing) {
    if (activate) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true });
    }
    return existing.id;
  }

  const created = await chrome.tabs.create({ url, active: activate });
  return created.id;
}

async function openUrls(urls, options = {}) {
  const list = [...new Set(urls.filter(Boolean))];
  if (list.length === 0) return [];

  // まとめて開くときは最後の 1 枚だけアクティブにする（タブを奪わない）
  const activate = options.activate ?? list.length === 1;
  const ids = [];
  for (const [index, url] of list.entries()) {
    const isLast = index === list.length - 1;
    ids.push(await openUrl(url, { activate: activate && isLast }));
  }
  return ids;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'open-urls') {
    openUrls(message.urls ?? [], message)
      .then((ids) => sendResponse({ ok: true, ids }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === 'open-panel') {
    chrome.sidePanel
      .open({ windowId: sender?.tab?.windowId })
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  return false;
});

chrome.runtime.onStartup.addListener(() => {
  restorePinnedTabs().catch((error) => console.error('restore failed', error));
});
