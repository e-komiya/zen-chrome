// Essentials v2: 名前付きタブグループとして管理するセット (Item 45)。
// 設計: B 主軸 (セット = 拡張管理の名前付きタブグループ) + A 退路 (純正ピン一本化
// への変換を内蔵)。旧パネルデータ (zen.state.v1 の essentials) は一切書き換えず、
// options の一回限りの移行パネルで「引き継ぐ / ピンへ変換 / 破棄」を選んでもらう。
//
// v2 の保存先は zen.state.v1 とは別のキー (zen.essentials.v2)。v1 からは読み取りのみ。

import { newId } from './store.js';
import { setPinUrl, movePinTab } from './pinmap.js';
import { waitForLoadComplete, unloadAfterLoad } from './unload.js';
import { markExtensionManaged } from './dedupe.js';

export const ESSENTIALS_V2_KEY = 'zen.essentials.v2';
// 移行パネルの判定記録: { decisions: { <v1 セット id>: 'imported' | 'pins' | 'discarded' } }
export const MIGRATION_KEY = 'zen.essentials.migration.v1';

// ---- 正規化 (store.js は設計上不採触のため、ここに v2 用の最小実装を置く) ----

function normalizeItem(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url) return null;
  return {
    url: raw.url,
    title: typeof raw.title === 'string' && raw.title ? raw.title : raw.url,
    favIconUrl: typeof raw.favIconUrl === 'string' ? raw.favIconUrl : '',
  };
}

/** v1 の essentials 配列 (normalizeSet 相当) を v2 セットへ変換する。 */
export function toV2Set(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const items = Array.isArray(raw.items) ? raw.items.map(normalizeItem).filter(Boolean) : [];
  if (items.length === 0) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Essentials',
    items,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
  };
}

function normalizeV2(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const sets = Array.isArray(source.sets) ? source.sets.map(toV2Set).filter(Boolean) : [];
  return { version: 2, sets };
}

// ---- v2 の読み書き ----

export async function loadEssentials() {
  const stored = await chrome.storage.local.get(ESSENTIALS_V2_KEY);
  return normalizeV2(stored?.[ESSENTIALS_V2_KEY]);
}

export async function saveEssentials(payload) {
  const normalized = normalizeV2(payload);
  await chrome.storage.local.set({ [ESSENTIALS_V2_KEY]: normalized });
  return normalized;
}

export async function addSet(name, items) {
  const set = toV2Set({ name, items });
  if (!set) throw new Error('Essentials セットには 1 つ以上の URL が必要です');
  const payload = await loadEssentials();
  payload.sets.push(set);
  await saveEssentials(payload);
  return set;
}

export async function deleteSet(id) {
  const payload = await loadEssentials();
  const before = payload.sets.length;
  payload.sets = payload.sets.filter((set) => set.id !== id);
  await saveEssentials(payload);
  return payload.sets.length < before;
}

// ---- セットの開封 (B 主軸: 純正タブグループ化) ----
// 先頭 1 枚を前面 (active) で開き、全員を「セット名」の純正タブグループにまとめ、
// 先頭以外はロード完了後にアンロードする (unload.js の安全則: URL commit 待ち・
// ユーザーが手に取ったタブは除外)。閉じたグループタブの裏復活は行わない
// (定義は v2 に残るため、再オープンは 1 クリック)。

/** ボイド判定: windowId が無効なときは最後のフォーカスウィンドウに届ける。 */
async function resolveWindowId(windowId) {
  if (Number.isInteger(windowId)) return windowId;
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  return Number.isInteger(win?.id) ? win.id : undefined;
}

export async function openSet(set, windowId) {
  if (!set || !Array.isArray(set.items) || set.items.length === 0) {
    throw new Error('Essentials セットが空です');
  }
  const targetWindow = await resolveWindowId(windowId);

  const tabIds = [];
  for (const [index, item] of set.items.entries()) {
    const created = await chrome.tabs.create({
      url: item.url,
      active: index === 0, // 先頭 1 枚だけ前面
      windowId: targetWindow,
    });
    markExtensionManaged(created.id); // 重複検出 (dedupe) に干渉させない
    tabIds.push(created.id);
  }

  const groupId = await chrome.tabs.group({ tabIds });
  await chrome.tabGroups.update(groupId, { title: set.name }).catch(() => {});

  const unloaded = [];
  for (const id of tabIds.slice(1)) {
    const discardedId = await unloadAfterLoad(id);
    if (discardedId != null) unloaded.push(discardedId);
  }
  return { tabIds, groupId, unloaded };
}

export async function openSetById(id, windowId) {
  const payload = await loadEssentials();
  const set = payload.sets.find((entry) => entry.id === id);
  if (!set) return null;
  return openSet(set, windowId);
}

// ---- A 退路: セットを純正ピン留めタブへ変換 ----
// 全アイテムをピン留め・非アクティブで開き、既存のピン機能と同じく
// 「閉じたら固定時 URL で裏開き直し」の追跡対象に加える (pinmap)。
// 開いたピンはロード完了後にアンロードする (reopenAsPinned と同じ安全則)。

export async function convertSetToPins(set, windowId) {
  if (!set || !Array.isArray(set.items) || set.items.length === 0) {
    throw new Error('Essentials セットが空です');
  }
  const targetWindow = await resolveWindowId(windowId);

  const pinnedIds = [];
  for (const item of set.items) {
    const created = await chrome.tabs.create({
      url: item.url,
      active: false,
      pinned: true,
      windowId: targetWindow,
    });
    markExtensionManaged(created.id);
    await setPinUrl(created.id, item.url); // ピン閉じ時の裏復活を有効化
    pinnedIds.push(created.id);
  }

  const result = [];
  for (const id of pinnedIds) {
    const loadedId = await waitForLoadComplete(id);
    if (loadedId == null) { // commit しなければ discard は諦める (タブは残す)
      result.push(id);
      continue;
    }
    const tab = await chrome.tabs.get(loadedId).catch(() => null);
    if (!tab || tab.active) { // ユーザーが手に取ったタブはアンロードしない
      result.push(loadedId);
      continue;
    }
    const discarded = await chrome.tabs.discard(loadedId).catch(() => null);
    // discard は surrogate に ID を差し替える → 対応表を 1 回の書き込みで付け替える
    if (discarded && Number.isInteger(discarded.id) && discarded.id !== loadedId) {
      await movePinTab(loadedId, discarded.id);
      result.push(discarded.id);
    } else {
      result.push(loadedId);
    }
  }
  return result;
}

// ---- 現在のウィンドウからセットを作る ----
// ピン留めタブ・拡張自身のページ (chrome-extension://)・内部ページを除いた
// http(s)/file のタブをアイテムとして採る。

export function isCapturableUrl(url) {
  return typeof url === 'string' && /^(https?|file):/.test(url);
}

export async function captureWindowTabs(windowId) {
  const targetWindow = await resolveWindowId(windowId);
  const tabs = await chrome.tabs.query(Number.isInteger(targetWindow) ? { windowId: targetWindow } : {});
  return tabs
    .filter((tab) => !tab.pinned && isCapturableUrl(tab.url))
    .map((tab) => ({
      url: tab.url,
      title: tab.title || tab.url,
      favIconUrl: tab.favIconUrl || '',
    }));
}

// ---- v1 からの移行 (一回限りのパネル用) ----

export async function loadMigration() {
  const stored = await chrome.storage.local.get(MIGRATION_KEY);
  const raw = stored?.[MIGRATION_KEY];
  return raw && typeof raw === 'object' && typeof raw.decisions === 'object'
    ? { decisions: { ...raw.decisions } }
    : { decisions: {} };
}

export async function recordDecision(setId, decision) {
  if (!['imported', 'pins', 'discarded'].includes(decision)) {
    throw new Error(`未対応の移行判定です: ${decision}`);
  }
  const state = await loadMigration();
  state.decisions[setId] = decision;
  await chrome.storage.local.set({ [MIGRATION_KEY]: state });
  return state;
}

/**
 * 移行パネルに載せるべき v1 セット (判定がまだないもの) を返す。
 * v1 (zen.state.v1) は読み取りのみで、この拡張から書き換えない。
 */
export async function pendingV1Sets() {
  const v1 = await chrome.storage.local.get('zen.state.v1');
  const sets = v1?.['zen.state.v1']?.essentials;
  const list = Array.isArray(sets) ? sets.map(toV2Set).filter(Boolean) : [];
  const { decisions } = await loadMigration();
  return list.filter((set) => !(set.id in decisions));
}
