// Service worker: Chrome 純正のピン留めタブを追跡し、閉じられたら固定時の URL で
// ピン留めの裏タブとして開き直す (アンロード化)。
// UI は Chrome 純正の垂直タブ + その上部のピン留めセクション。この拡張は挙動だけを担う。

import { loadState } from './lib/store.js';
import { getPinUrl, setPinUrl, removePinTab, movePinTab } from './lib/pinmap.js';
import { rebindPinnedTabs } from './lib/restore.js';

// ツールバーのアイコン → 設定ページ
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage().catch(() => {});
});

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

/** 開き直し: 同じウィンドウのピン留め・非アクティブ・URL commit 後にアンロード。 */
async function reopenAsPinned(url, windowId) {
  const created = await chrome.tabs.create({ url, active: false, pinned: true, windowId }).catch(() => {
    // windowId が既に無効な場合は最後のフォーカスウィンドウに届ける (窓ごと消えたとき)
    return chrome.tabs.create({ url, active: false, pinned: true });
  });
  await setPinUrl(created.id, url);

  const loadedId = await waitForUrlCommit(created.id, url);
  if (loadedId == null) return created.id; // commit しなければ discard は諦める (タブは残す)

  const discarded = await chrome.tabs.discard(loadedId).catch(() => null);
  // chrome.tabs.discard はタブを別 ID の surrogate に差し替える (実測)。
  // 表の付け替えは 1 回の書き込みで行う (remove→set の間に onRemoved が入ると
  // 新 ID が一瞬未追跡になり、そのタイミングの close を見逃すため)。
  if (discarded && Number.isInteger(discarded.id) && discarded.id !== loadedId) {
    await movePinTab(loadedId, discarded.id);
  }
  return created.id;
}

// ---- ピン留めの追跡 ----
// 固定された瞬間の URL を記録する。固定後の遷移では書き換えない (= 中クリックで
// 閉じたら「固定したときのページ」に戻る)。ロード中で URL が掴めないときは空文字を
// マーカーとして置き、URL が判明した最初の onUpdated で埋める。

async function trackPinnedChange(tabId, changeInfo, tab) {
  if (changeInfo.pinned === true) {
    const url = tab?.url || tab?.pendingUrl || '';
    await setPinUrl(tabId, url && url !== 'about:blank' ? url : '');
    return;
  }
  if (changeInfo.pinned === false) {
    await removePinTab(tabId);
    return;
  }
  if (tab?.pinned) {
    // 固定済みタブのイベント: URL 未確定マーカーを埋める機会
    const recorded = await getPinUrl(tabId);
    if (recorded === '') {
      const url = tab.url || tab.pendingUrl || '';
      if (url && url !== 'about:blank') await setPinUrl(tabId, url);
    }
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  trackPinnedChange(tabId, changeInfo, tab).catch((error) => console.error('track failed', error));
});

// ---- 閉じられたら固定時 URL で開き直す ----

async function onTabRemoved(tabId, removeInfo) {
  const url = await getPinUrl(tabId);
  await removePinTab(tabId);
  if (!url) return; // 未追跡 / 固定解除済み / URL 未確定 → 触らない
  if (removeInfo?.isWindowClosing) return; // ウィンドウごと終了するときは開き直さない

  const state = await loadState();
  if (!state.settings.reopenOnTabClose) return;

  try {
    await reopenAsPinned(url, removeInfo?.windowId);
  } catch (error) {
    console.error('reopen failed', error);
  }
}

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  onTabRemoved(tabId, removeInfo).catch((error) => console.error('onRemoved failed', error));
});

// ---- 起動 / インストール時の再バインド ----
// ブラウザ再起動や拡張の更新で tab id が変わった直後に、現在のピン留めタブから
// 対応表を作り直す。表中の URL は「その時点の URL」= Chrome が復元した実 URL。

async function rebindIfEnabled() {
  const state = await loadState();
  if (!state.settings.rebindPinsOnStartup) return;
  try {
    await rebindPinnedTabs();
  } catch (error) {
    console.error('rebind failed', error);
  }
}

chrome.runtime.onStartup.addListener(() => {
  rebindIfEnabled();
});
chrome.runtime.onInstalled.addListener(() => {
  rebindIfEnabled();
});
