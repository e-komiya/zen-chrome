// document.title の書き換え (scripting 経由) と再適用の判断。
// 純正タブバーの表示名はページの document.title そのものであり、拡張から直接は
// 変えられない。そこで chrome.scripting.executeScript で該当ピンの document.title
// を書き換える。ページ側が後からタイトルを変えても onUpdated で拾って書き戻す。
//
// 制約 (README にも明記):
// - chrome:// ページや Chrome ウェブストアなど scripting が届かないページでは失敗する
//   (握りつぶして、そのピンは単に名前が付かない)
// - 「本物の」ページタイトルを上書きするため、書き換え後のタイトルはページ本来の
//   ものと異なる。名前を付けているあいだは拡張が書き戻し続ける (意図された挙動)。

import { loadTitleMap } from './titles.js';

/**
 * タブに表示名を適用する。成功すれば true。scripting が届かないページや
 * タブが既に無いときは false (例外にしない)。
 */
export async function applyTitleToTab(tabId, name) {
  if (!Number.isInteger(tabId) || !name) return false;
  const results = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: (custom) => {
        document.title = custom;
      },
      args: [name],
    })
    .catch(() => null);
  return Array.isArray(results) && results.length > 0;
}

/**
 * onUpdated で再適用すべきか。次をすべて満たすとき:
 * - ピン留めされているタブ
 * - ロード済みで URL が確定している (commit 前の discard surrogate は触らない)
 * - その URL に表示名が登録されている
 * - 現在のタイトルが表示名と違う (同じなら書き換え不要で、イベントの無限ループも防ぐ)
 */
export function shouldApplyTitle(tab, titles) {
  if (!tab?.pinned || !tab.url) return false;
  if (tab.status !== 'complete' || tab.discarded) return false;
  const custom = titles[tab.url];
  if (!custom) return false;
  return tab.title !== custom;
}

/** 表示名のマップを渡して、該当するピン全てに一括適用する (起動時の再バインド用)。 */
export async function applyTitlesToPinnedTabs() {
  const titles = await loadTitleMap();
  if (Object.keys(titles).length === 0) return 0;
  const tabs = await chrome.tabs.query({ pinned: true }).catch(() => []);
  let applied = 0;
  for (const tab of tabs) {
    if (shouldApplyTitle(tab, titles)) {
      if (await applyTitleToTab(tab.id, titles[tab.url])) applied += 1;
    }
  }
  return applied;
}
