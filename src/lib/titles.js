// ピン留めタブの表示名 (カスタムタイトル) の永続化。URL → 表示名。
// 保存先は chrome.storage.local: ピン対応表 (pinmap) が session 領域 (再起動で消える)
// なのと対照的に、表示名はブラウザ再起動後も残る。鍵は「名前を付けたときの URL」で、
// ピンを閉じても固定 URL で開き直す挙動と噛み合う (同じ URL に戻れば同じ表示名)。

export const TITLES_KEY = 'zen.titles.v1';

/** 保存値を { url: name } の形に寄せる。壊れた値でも例外を投げない。 */
export function normalizeTitleMap(raw) {
  const map = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [url, name] of Object.entries(raw)) {
      if (typeof url === 'string' && url && typeof name === 'string' && name.trim()) {
        map[url] = name.trim().slice(0, 120); // 表示枠があるので長さ上限
      }
    }
  }
  return map;
}

export async function loadTitleMap() {
  const stored = await chrome.storage.local.get(TITLES_KEY);
  return normalizeTitleMap(stored?.[TITLES_KEY]);
}

async function writeTitleMap(map) {
  await chrome.storage.local.set({ [TITLES_KEY]: map });
}

/** 表示名を保存する。name が空なら削除と同じ (「既定に戻す」)。 */
export async function setTitle(url, name) {
  if (!url) return;
  const map = await loadTitleMap();
  const trimmed = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  if (trimmed) map[url] = trimmed;
  else delete map[url];
  await writeTitleMap(map);
  return trimmed;
}

export async function getTitle(url) {
  const map = await loadTitleMap();
  return map[url] ?? null;
}

export async function removeTitle(url) {
  const map = await loadTitleMap();
  if (!(url in map)) return;
  delete map[url];
  await writeTitleMap(map);
}
