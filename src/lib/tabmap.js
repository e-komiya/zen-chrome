// ピン / Essentials 項目と「そこから開いたタブ」の対応表。
// キーは正規化した URL、値はタブ ID。保存先は chrome.storage.session
// （ブラウザを終了すると消える = タブの生存期間と一致する）。
// 対応表に書くのは「この拡張が開いたタブ」だけ。ユーザーが手で開いた
// URL が一致するだけのタブは登録しない（誤紐付け防止）。

import { normalizeUrl } from './store.js';

export const TABMAP_KEY = 'zen.tabmap.v1';

/** 対応表を読む（壊れていても例外を投げない）。 */
export async function loadTabMap() {
  const stored = await chrome.storage.session.get(TABMAP_KEY);
  const raw = stored?.[TABMAP_KEY];
  if (!raw || typeof raw !== 'object') return {};
  const map = {};
  for (const [url, tabId] of Object.entries(raw)) {
    if (typeof url !== 'string' || !Number.isInteger(tabId)) continue;
    map[url] = tabId;
  }
  return map;
}

export async function saveTabMap(map) {
  await chrome.storage.session.set({ [TABMAP_KEY]: map });
  return map;
}

// 同一コンテキスト内の read-modify-write を直列化する (onRemoved の同時多発対策)。
let writeChain = Promise.resolve();
function serialize(job) {
  const next = writeChain.then(job, job);
  writeChain = next.catch(() => {});
  return next;
}

/** url に対応付けられたタブ ID（生死確認なし）。 */
export async function getMappedTabId(url) {
  const map = await loadTabMap();
  const key = normalizeUrl(url);
  const id = map[key];
  return Number.isInteger(id) ? id : null;
}

/** url に対応付けられ、かつ今も生きているタブを返す。死んでいたら対応表から消す。 */
export async function getAliveMappedTab(url) {
  const key = normalizeUrl(url);
  const map = await loadTabMap();
  const id = map[key];
  if (!Number.isInteger(id)) return null;
  try {
    const tab = await chrome.tabs.get(id);
    return tab;
  } catch {
    // 閉じられたタブ: 対応だけ消す（ピン自体は触らない）
    delete map[key];
    await serialize(() => saveTabMap(map));
    return null;
  }
}

/** この拡張が開いたタブを対応付けに登録する。 */
export async function setMappedTab(url, tabId) {
  if (!Number.isInteger(tabId)) return;
  const key = normalizeUrl(url);
  if (!key) return;
  await serialize(async () => {
    const map = await loadTabMap();
    map[key] = tabId;
    await saveTabMap(map);
  });
}

/** タブが閉じられたとき: そのタブ ID を指す対応をすべて消す。 */
export async function removeMappedTabByTabId(tabId) {
  return serialize(async () => {
    const map = await loadTabMap();
    let changed = false;
    for (const [url, id] of Object.entries(map)) {
      if (id === tabId) {
        delete map[url];
        changed = true;
      }
    }
    if (changed) await saveTabMap(map);
    return changed;
  });
}

/**
 * 全エントリの生存確認。死んだタブを指す対応は「戻り値から除外」するだけ。
 * 保存はしない (= 読み取り専用)。パネルと SW の両方から呼ばれるが、
 * full-map の read-modify-write は SW (tabmap 内で直列化済み) だけが行う。
 * パネルが古いスナップショットで保存すると SW の書き込みを上書きする競合が
 * 発生するため、掃除の保存は getAliveMappedTab / removeMappedTabByTabId に任せる。
 */
export async function aliveTabMap(openTabs) {
  const alive = new Set(openTabs.map((tab) => tab.id));
  const map = await loadTabMap();
  const next = {};
  for (const [url, id] of Object.entries(map)) {
    if (alive.has(id)) next[url] = id;
  }
  return next;
}

/** 対応表の変更を購読する（service worker が書いた後にパネルで再描画する用）。 */
export function watchTabMap(onChange) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes[TABMAP_KEY]) return;
    onChange(changes[TABMAP_KEY].newValue ?? {});
  });
}
