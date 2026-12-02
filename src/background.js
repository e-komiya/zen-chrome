// Service worker: ツールバーのボタンでサイドパネルを開く、URL を開く、
// 起動時にピンを復元する。状態はサイドパネル側が chrome.storage.local に持つ。
// ピン/Essentials から開いたタブは lib/tabmap.js の対応表 (storage.session) で追跡する。

import { loadState, normalizeUrl } from './lib/store.js';
import { getAliveMappedTab, removeMappedTabByTabId, setMappedTab, loadTabMap } from './lib/tabmap.js';
import { restorePinnedTabs } from './lib/restore.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// SW が起きるたびに設定しておく（再起動後もアイコンクリックでパネルが開くように）
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// パネルの開閉トグルで閉じたタブ（開き直さない対象）。tab id は再利用されるので
// onRemoved で必ず消す。
const closedViaPanel = new Set();

/**
 * タブの実 URL が commit するまで待つ。discard は commit 前に行うと
 * surrogate が about:blank を担いで URL を失う (実測) ので、それの防止用。
 * 指定秒数以内に commit しなければ null を返す (その場合 discard は諦める)。
 */
async function waitForUrlCommit(tabId, target, attempts = 12) {
  const pattern = `${target}*`;
  for (let attempt = 0; attempt < attempts; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const hit = (await chrome.tabs.query({ url: pattern }).catch(() => [])).find(
      (t) => t.id === tabId && t.status === 'complete',
    );
    if (hit) return hit.id;
    const current = await chrome.tabs.get(tabId).catch(() => null);
    if (current && current.status === 'complete' && current.url && current.url !== 'about:blank') return current.id;
  }
  return null;
}

/** 既に URL が一致するタブがあればそれを前面に。無ければ新しく開いて対応表に登録。 */
async function openUrl(url, { activate = true } = {}) {
  const target = normalizeUrl(url);
  const mapped = await getAliveMappedTab(target);
  if (mapped) {
    // 対応表にいる = この拡張が開いたタブ。前面に出すだけ（URL は書き換えない）
    if (activate) {
      await chrome.tabs.update(mapped.id, { active: true });
      if (mapped.windowId != null) await chrome.windows.update(mapped.windowId, { focused: true });
    }
    return mapped.id;
  }

  // 手で開かれた同名 URL のタブがあれば使う（対応表には登録しない = 誤紐付け防止）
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
  await setMappedTab(target, created.id);
  return created.id;
}

async function openUrls(urls, options = {}) {
  const list = [...new Set(urls.filter(Boolean))];
  if (list.length === 0) return [];

  // 対応表にいる（=既に開いている）URL は作らない。二重作成防止。
  const remaining = [];
  for (const url of list) {
    const mapped = await getAliveMappedTab(url);
    if (mapped) continue;
    remaining.push(url);
  }
  if (remaining.length === 0) return [];

  // まとめて開くときは最後の 1 枚だけアクティブにする（タブを奪わない）
  const activate = options.activate ?? remaining.length === 1;
  const ids = [];
  for (const [index, url] of remaining.entries()) {
    const isLast = index === remaining.length - 1;
    ids.push(await openUrl(url, { activate: activate && isLast }));
  }
  return ids;
}

/** パネル行の左クリック: 開いていれば閉じる、閉じていれば開く。 */
async function toggleUrl(url) {
  const target = normalizeUrl(url);
  const mapped = await getAliveMappedTab(target);
  if (mapped) {
    // パネル経由の close は開き直さない
    closedViaPanel.add(mapped.id);
    try {
      await chrome.tabs.remove(mapped.id);
    } catch {
      closedViaPanel.delete(mapped.id);
    }
    return { ok: true, closed: true, tabId: mapped.id };
  }
  const id = await openUrl(url);
  return { ok: true, closed: false, tabId: id };
}

/** パネル行の中クリック: 対応タブを固定 URL へ戻す。閉じていれば固定 URL で開く。 */
async function resetUrl(url) {
  const target = normalizeUrl(url);
  const mapped = await getAliveMappedTab(target);
  if (mapped) {
    // セッション履歴を消す相当は Chrome 拡張から不可能なので、固定 URL へ遷移で代用
    await chrome.tabs.update(mapped.id, { url: target, active: true });
    if (mapped.windowId != null) await chrome.windows.update(mapped.windowId, { focused: true });
    return { ok: true, reset: true, tabId: mapped.id };
  }
  const id = await openUrl(url);
  return { ok: true, reset: false, tabId: id };
}

/** タブが閉じられたら: 対応を外し、タブバー側で閉じられた場合のみ裏で開き直す。 */
async function onTabRemoved(tabId, removeInfo) {
  const viaPanel = closedViaPanel.delete(tabId);
  const map = await loadTabMap();
  const url = Object.keys(map).find((key) => map[key] === tabId);
  await removeMappedTabByTabId(tabId);
  if (!url || viaPanel || removeInfo?.isWindowClosing) return;

  const state = await loadState();
  if (!state.settings.reopenOnTabClose) return;

  // 固定 URL を裏で開き直して、新しいタブ ID で対応付け直す
  try {
    const created = await chrome.tabs.create({ url, active: false });
    await setMappedTab(url, created.id);
    // 実 URL が commit してから discard する (commit 前 discard は URL を失う実測)。
    const loadedId = await waitForUrlCommit(created.id, url);
    if (loadedId == null) return; // 時間内に commit しなければ discard 諦め (タブは残す)
    const discarded = await chrome.tabs.discard(loadedId).catch(() => null);
    // chrome.tabs.discard はタブを別 ID の surrogate に差し替える (実測)。
    // 対応表を差し替え後の ID に更新する。
    if (discarded && Number.isInteger(discarded.id) && discarded.id !== loadedId) {
      await setMappedTab(url, discarded.id);
    }
  } catch (error) {
    console.error('reopen failed', error);
  }
}

chrome.tabs.onRemoved.addListener(onTabRemoved);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'open-urls') {
    openUrls(message.urls ?? [], message)
      .then((ids) => sendResponse({ ok: true, ids }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === 'toggle-url') {
    toggleUrl(message.url ?? '')
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === 'reset-url') {
    resetUrl(message.url ?? '')
      .then((result) => sendResponse(result))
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
