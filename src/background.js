// Service worker: Chrome 純正のピン留めタブを追跡し、閉じられたら固定時の URL で
// ピン留めの裏タブとして開き直す (アンロード化)。あわせてウィンドウ構成を
// chrome.storage.local に記録し (セッション復元用)、設定がオンなら起動時に復元する。
// UI は Chrome 純正の垂直タブ + その上部のピン留めセクション。この拡張は挙動だけを担う。

import { loadState } from './lib/store.js';
import { getPinUrl, setPinUrl, removePinTab, movePinTab } from './lib/pinmap.js';
import { rebindPinnedTabs } from './lib/restore.js';
import { captureSession, restoreSession } from './lib/session.js';
import { waitForLoadComplete } from './lib/unload.js';
import { unloadExpandedGroup, isExpansionTransition } from './lib/group-unload.js';

// ツールバーのアイコン → 設定ページ
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage().catch(() => {});
});

// ---- セッションの記録 ----
// タブ・ウィンドウの構成が変わったら、debounce を挟んで zen.session.v1 に保存する
// (頻発するイベントで storage への書き込みが連打されないようにする)。
// 記録は設定に関係なく常時行う (options のトグルは復元の ON/OFF のみ)。

const SNAPSHOT_DEBOUNCE_MS = 1500;
let snapshotTimer = null;

function scheduleSnapshot() {
  if (snapshotTimer) clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    captureSession().catch((error) => console.error('session capture failed', error));
  }, SNAPSHOT_DEBOUNCE_MS);
}

chrome.tabs.onCreated.addListener(scheduleSnapshot);
chrome.tabs.onRemoved.addListener(scheduleSnapshot);
chrome.tabs.onMoved.addListener(scheduleSnapshot);
chrome.tabs.onAttached.addListener(scheduleSnapshot);
chrome.tabs.onDetached.addListener(scheduleSnapshot);
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // 頻繁に飛ぶ title / favicon などは無視する (タイトルは記録しないため)
  if (changeInfo.url || changeInfo.pinned || changeInfo.active || changeInfo.status === 'complete') {
    scheduleSnapshot();
  }
});
chrome.windows.onCreated.addListener(scheduleSnapshot);
chrome.windows.onRemoved.addListener(scheduleSnapshot);
chrome.windows.onFocusChanged.addListener(scheduleSnapshot);
chrome.windows.onBoundsChanged.addListener(scheduleSnapshot);

// ---- ピン留めタブの開き直し ----

/** 開き直し: 同じウィンドウのピン留め・非アクティブ・URL commit 後にアンロード。 */
async function reopenAsPinned(url, windowId) {
  const created = await chrome.tabs.create({ url, active: false, pinned: true, windowId }).catch(() => {
    // windowId が既に無効な場合は最後のフォーカスウィンドウに届ける (窓ごと消えたとき)
    return chrome.tabs.create({ url, active: false, pinned: true });
  });
  await setPinUrl(created.id, url);

  // ピン 1 本は短め (3 秒) で諦める。commit 前の discard は surrogate が
  // about:blank を担い URL を失うため、必ずロード完了を待つ (lib/unload.js)。
  const loadedId = await waitForLoadComplete(created.id, 12);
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

// ---- タブグループ展開時に非アクティブタブをアンロード ----
// 保存したタブグループを開く (onCreated・展開済み) と折りたたみ解除 (onUpdated
// collapsed: true→false) を検知し、グループ内の非アクティブタブをロード完了後に
// アンロードする (Item 42 のセッション復元と同じ unload.js の安全則)。
// 展開済みグループの名前変更・移動で再アンロードしないよう、直前の折りたたみ
// 状態を保持して遷移だけを拾う。SW のメモリは失われるが、その場合は次の
// 折りたたみ→展開の遷移だけが拾える (拡張再起動直後の展開も onCreated で拾える)。

const groupCollapsed = new Map();

async function onGroupExpanded(groupId) {
  const state = await loadState();
  if (!state.settings.unloadGroupTabsOnExpand) return;
  try {
    const unloaded = await unloadExpandedGroup(groupId);
    if (unloaded.length > 0) console.info('group tabs unloaded:', unloaded.length);
  } catch (error) {
    console.error('group unload failed', error);
  }
}

chrome.tabGroups.onCreated.addListener((group) => {
  groupCollapsed.set(group.id, group.collapsed);
  if (!isExpansionTransition(undefined, group)) return;
  onGroupExpanded(group.id).catch((error) => console.error('tabGroups.onCreated failed', error));
});

chrome.tabGroups.onUpdated.addListener((group) => {
  const was = groupCollapsed.get(group.id);
  groupCollapsed.set(group.id, group.collapsed);
  if (!isExpansionTransition(was, group)) return;
  onGroupExpanded(group.id).catch((error) => console.error('tabGroups.onUpdated failed', error));
});

chrome.tabGroups.onRemoved.addListener((group) => {
  groupCollapsed.delete(group.id);
});

// ---- 起動 / インストール時 ----
// onStartup: 設定がオンならセッション復元 → その後でピン留めタブを再追跡
// (復元したピンも含め、discard 差し替え後の surrogate ID で対応表を作る)。
// onInstalled (拡張の更新・再読込) ではセッション復元は行わない。

async function rebindIfEnabled() {
  const state = await loadState();
  if (!state.settings.rebindPinsOnStartup) return;
  try {
    await rebindPinnedTabs();
  } catch (error) {
    console.error('rebind failed', error);
  }
}

async function onStartupFlow() {
  const state = await loadState();
  if (state.settings.restoreSessionOnStartup) {
    try {
      const result = await restoreSession();
      if (result.restored) {
        console.info('session restored:', JSON.stringify(result));
      }
    } catch (error) {
      console.error('session restore failed', error);
    }
  }
  await rebindIfEnabled();
}

chrome.runtime.onStartup.addListener(() => {
  onStartupFlow().catch((error) => console.error('startup failed', error));
});
chrome.runtime.onInstalled.addListener(() => {
  rebindIfEnabled();
});
