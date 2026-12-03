// 純正タブグループの展開 (保存グループを開く・折りたたみ解除) を検知し、
// グループ内の非アクティブタブをロード完了後にアンロードする。
// Item 42 のセッション復元と同じ unload.js の安全則 (URL commit 待ち・surrogate 差し替え) を使う。
// 破棄に失敗しても例外にしない (拡張の他の機能に影響させない)。

import { unloadAfterLoad } from './unload.js';

/**
 * 展開したグループ内の非アクティブタブを、ロード完了後にアンロードする。
 * 戻り値はアンロードが成功したタブ (surrogate) の配列。1 枚だけのグループは
 * そのタブがアクティブなので何もしない (通常読み込みのまま)。
 */
export async function unloadExpandedGroup(groupId) {
  if (typeof groupId !== 'number') return [];
  const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
  const targets = tabs.filter((tab) => !tab.active && !tab.discarded);
  const unloaded = [];
  for (const tab of targets) {
    // ユーザーが手に取ったタブは unloadAfterLoad 内部で除外される
    const result = await unloadAfterLoad(tab.id);
    if (result) unloaded.push(result);
  }
  return unloaded;
}

/**
 * onUpdated の前後状態から「展開への遷移」かどうかを判定する。
 *  - onCreated (保存グループを開く): prevCollapsed = undefined で展開済みなら展開イベント
 *  - onUpdated: 折りたたみ (true → false) のときのみ展開イベント
 *  - 展開済みグループの名前変更・移動 (false → false) は対象外 (再アンロードで驚かせない)
 */
export function isExpansionTransition(prevCollapsed, group) {
  if (!group || typeof group.id !== 'number') return false;
  if (group.collapsed) return false; // 折りたたみ方向は対象外
  return prevCollapsed === undefined || prevCollapsed === true;
}
