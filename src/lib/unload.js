// タブのアンロード (discard) を安全に行う共有ヘルパ。
// chrome.tabs.discard には Chrome 156 で実測した落とし穴がある:
//   1. URL commit 前に discard すると surrogate が about:blank を担ぎ、URL を失う
//      (再アクティブ化で白タブになる) → 必ずロード完了を待ってから行う
//   2. discard はタブを別 ID の surrogate に差し替える → 呼び出し側で ID の付け替えが必要
// 待ってもロードが完了しないときは discard を諦めてタブは残す (例外にはしない)。

export const LOAD_POLL_MS = 250;

/**
 * タブのロード完了 (URL commit + status complete) を待つ。
 * タブが閉じられたら null、制限回数内に完了しなければ null (discard は諦める)。
 */
export async function waitForLoadComplete(tabId, attempts = 60, pollMs = LOAD_POLL_MS) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return null; // 既に閉じられた
    if (tab.discarded) return tab.id; // 既にアンロード済み
    if (tab.status === 'complete' && tab.url && tab.url !== 'about:blank') return tab.id;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return null;
}

/** ロード完了を待ってから、非アクティブなタブを discard する。
 *  戻り値は discard 済みタブ (surrogate)。アクティブになったタブはアンロードしない。 */
export async function unloadAfterLoad(tabId, attempts = 60, pollMs = LOAD_POLL_MS) {
  const loadedId = await waitForLoadComplete(tabId, attempts, pollMs);
  if (loadedId == null) return null;
  const tab = await chrome.tabs.get(loadedId).catch(() => null);
  if (!tab || tab.active) return null; // ユーザーが手に取ったタブはアンロードしない
  return chrome.tabs.discard(loadedId).catch(() => null);
}
