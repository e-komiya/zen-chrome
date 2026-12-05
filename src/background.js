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
import { TITLES_KEY, loadTitleMap } from './lib/titles.js';
import { applyTitleToTab, shouldApplyTitle, applyTitlesToPinnedTabs } from './lib/title-apply.js';
import {
  maybeDedupeNewTab,
  noteTabCreatedById,
  isPendingNewTab,
  stopTrackingNewTab,
  noteTabRemoved,
  markExtensionManaged,
  suppressDedupe,
} from './lib/dedupe.js';
import {
  ESSENTIALS_V2_KEY,
  MIGRATION_KEY,
  loadEssentials,
  openSetById,
  openSet,
  convertSetToPins,
} from './lib/essentials.js';

// ツールバーアイコン → ポップアップ (manifest の default_popup)。
// 設定ページはポップアップ内の「設定」リンクから開く。

// ---- ピンの表示名 (カスタムタイトル) の維持 ----
// ポップアップで付けた表示名 (zen.titles.v1・URL → 名前) を document.title に反映し、
// 読み込み完了やページ側のタイトル変更のたびに書き戻す。付け替えのためのマップは
// storage.onChanged で抜けがないようにキャッシュを無効化する。

let titlesCache = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[TITLES_KEY]) titlesCache = null;
  // Essentials セットの増減では action 右クリックメニューを作り直す
  if (area === 'local' && (changes[ESSENTIALS_V2_KEY] || changes[MIGRATION_KEY])) {
    rebuildEssentialsMenus().catch((error) => console.error('menus rebuild failed', error));
  }
});

async function titles() {
  if (!titlesCache) titlesCache = await loadTitleMap();
  return titlesCache;
}

async function maintainTitle(tabId, changeInfo, tab) {
  // 名前未登録・適用済みなら shouldApplyTitle が false を返す。
  // 書き換え後は Chrome が再び onUpdated(title) を吐くため、その次の比較で
  // tab.title === 表示名 となり、以降のイベントでは何もしない。
  const map = await titles();
  if (!shouldApplyTitle(tab, map)) return;
  await applyTitleToTab(tab.id, map[tab.url]).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // ロード完了とタイトル変化の両方で書き戻しを試みる (頻度は低い・ピンのみ)
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    maintainTitle(tabId, changeInfo, tab).catch(() => {});
  }
});

// ---- 同じ URL の重複オープン防止 (既存タブへフォーカス) ----
// 新しいタブの onCreated (pendingUrl) と URL commit (onUpdated) の両方で判定する
// (リダイレクト後の最終 URL でも寄せる)。検出したら既存タブを前面に出して新規タブを
// 閉じる。閉じるのは新しく開いた方だけ (ピン留めタブは絶対に閉じない)。

chrome.tabs.onCreated.addListener((tab) => {
  if (!Number.isInteger(tab?.id)) return;
  noteTabCreatedById(tab.id); // 「開いた直後」の追跡開始 (リダイレクト追いは complete まで)
  const url = tab.pendingUrl || tab.url || '';
  if (url) {
    maybeDedupeNewTab(tab.id, url).catch((error) => console.error('dedupe(onCreated) failed', error));
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete') {
    stopTrackingNewTab(tabId); // ここで追跡終了 → 以後の遷移は「既存タブの操作」として寄せない
    return;
  }
  if (!isPendingNewTab(tabId)) return; // 既存タブの遷移には干渉しない
  if (changeInfo.url) {
    maybeDedupeNewTab(tabId, changeInfo.url).catch((error) => console.error('dedupe(onUpdated) failed', error));
  }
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
  markExtensionManaged(created.id); // 重複検出に干渉させない (ピン留め条件でも弾くが二重の保安)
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
  noteTabRemoved(tabId);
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

// ---- Essentials v2: ツールバーアイコン右クリックの「Essentials を開く」 ----
// Item 45 (B 主軸)。セットの実体は zen.essentials.v2 (lib/essentials.js)。
// クリックで純正タブグループ化 + 先頭 1 枚前面 + 残りアンロード (openSet)。
// メニューはブラウザ側に登録が残るため SW のサスペンドで消えない。
// 再構築トリガー: インストール/起動時と v2 ストレージ変更時。

const ESSENTIALS_MENU_ROOT = 'zen-essentials-root';
const ESSENTIALS_MENU_MANAGE = 'zen-essentials-manage';
const ESSENTIALS_MENU_PREFIX = 'zen-essentials-set:';

let rebuildingEssentialsMenus = false;
async function rebuildEssentialsMenus() {
  // SW 起動直後の top-level 実行と storage 変更トリガーの競合を防ぐ。
  // 後続の呼び出しはスキップしてよい (次の storage 変化で再度作り直る)。
  if (rebuildingEssentialsMenus) return;
  rebuildingEssentialsMenus = true;
  try {
    await chrome.contextMenus.removeAll().catch(() => {});
    chrome.contextMenus.create({
      id: ESSENTIALS_MENU_ROOT,
      title: 'Essentials を開く',
      contexts: ['action'],
    });
    const { sets } = await loadEssentials();
    if (sets.length === 0) {
      chrome.contextMenus.create({
        id: 'zen-essentials-empty',
        parentId: ESSENTIALS_MENU_ROOT,
        title: 'セットがありません (管理画面で作成)',
        contexts: ['action'],
      });
    } else {
      for (const set of sets) {
        chrome.contextMenus.create({
          id: `${ESSENTIALS_MENU_PREFIX}${set.id}`,
          parentId: ESSENTIALS_MENU_ROOT,
          title: set.name,
          contexts: ['action'],
        });
      }
    }
    chrome.contextMenus.create({
      id: ESSENTIALS_MENU_MANAGE,
      parentId: ESSENTIALS_MENU_ROOT,
      title: '管理…',
      contexts: ['action'],
    });
  } finally {
    rebuildingEssentialsMenus = false;
  }
}

chrome.contextMenus.onClicked.addListener((info) => {
  const id = info?.menuItemId;
  if (id === ESSENTIALS_MENU_MANAGE || id === 'zen-essentials-empty') {
    chrome.runtime.openOptionsPage().catch(() => {});
    return;
  }
  if (typeof id === 'string' && id.startsWith(ESSENTIALS_MENU_PREFIX)) {
    const setId = id.slice(ESSENTIALS_MENU_PREFIX.length);
    openSetById(setId).catch((error) => console.error('essentials openSet failed', error));
  }
});

// options ページからの副作用依頼は SW コンテキストで実行する。
// openSet / convertSetToPins が開くタブは markExtensionManaged で dedupe
// (重複検出) の対象外にするが、この印はモジュールのインメモリ Set。options 側で
// 直接呼ぶと印が options の別インスタンスに付き、SW の dedupe が拡張が開いた
// タブを「ユーザーが開いた重複」と誤認して閉じてしまう (v0.8.2 以前のバグ)。
// そのためタブを開く操作はすべて SW で実行し、印を SW 側の Set に付ける。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'zen-essentials-open') {
    openSet(msg.set)
      .then(() => sendResponse({ ok: true }), (error) => sendResponse({ ok: false, error: String(error?.message || error) }))
      .catch(() => {});
    return true; // sendResponse を非同期で使う
  }
  if (msg?.type === 'zen-essentials-convert') {
    convertSetToPins(msg.set)
      .then(() => sendResponse({ ok: true }), (error) => sendResponse({ ok: false, error: String(error?.message || error) }))
      .catch(() => {});
    return true;
  }
  return false; // 他のメッセージは無視 (応答しない)
});

// SW が起動するたびに必ず作り直す (removeAll してから登録するので重複しない)。
// メニューはブラウザ側に残るが、拡張の再読込 (同一バージョンの loadUnpacked 等)
// で消えることがある。起動時にも登録して、どの再読込経路でも自己治癒させる。
// (SW 起動は必ずこの行を実行するので、onInstalled/onStartup での呼び出しは不要)
rebuildEssentialsMenus().catch((error) => console.error('menus rebuild failed', error));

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
      suppressDedupe(30_000); // 復元で一括生成するタブを重複検出から守る
      const result = await restoreSession();
      if (result.restored) {
        console.info('session restored:', JSON.stringify(result));
      }
    } catch (error) {
      console.error('session restore failed', error);
    }
  }
  await rebindIfEnabled();
  // 再起動後も表示名を維持する (ロード済みのピンに限る。未ロードのピンは
  // ユーザーが手に取ったときの onUpdated で書き換わる)
  try {
    const applied = await applyTitlesToPinnedTabs();
    if (applied > 0) console.info('titles applied:', applied);
  } catch (error) {
    console.error('title apply failed', error);
  }
}

chrome.runtime.onStartup.addListener(() => {
  onStartupFlow().catch((error) => console.error('startup failed', error));
});
chrome.runtime.onInstalled.addListener(() => {
  rebindIfEnabled();
});
