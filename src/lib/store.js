// 永続化レイヤ。サイドパネルと service worker の両方から使う。
// 保存先は chrome.storage.local のみ（外部通信なし）。

export const STATE_KEY = 'zen.state.v1';

export const DEFAULT_SETTINGS = {
  restorePinsOnStartup: false,
  // タブバー側でピン/Essentials のタブが閉じられたら、固定 URL を裏で開き直す
  reopenOnTabClose: true,
};

export function newId() {
  return crypto.randomUUID();
}

/** URL を比較可能な形に正規化する（フラグメント除去・末尾スラッシュ除去）。 */
export function normalizeUrl(raw) {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    url.hash = '';
    let href = url.href;
    if (href.endsWith('/') && url.pathname === '/' && !url.search) {
      href = href.slice(0, -1);
    }
    return href;
  } catch {
    return String(raw);
  }
}

/** ホスト名（表示用）。chrome:// などはそのまま返す。 */
export function hostOf(raw) {
  try {
    return new URL(raw).hostname || raw;
  } catch {
    return raw ?? '';
  }
}

/** ピンして意味のある URL か（chrome:// や拡張ページは除外）。 */
export function isPinnableUrl(raw) {
  if (!raw) return false;
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'file:' || protocol === 'ftp:';
  } catch {
    return false;
  }
}

function normalizePin(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    url: normalizeUrl(raw.url),
    title: typeof raw.title === 'string' && raw.title ? raw.title : raw.url,
    favIconUrl: typeof raw.favIconUrl === 'string' ? raw.favIconUrl : '',
    addedAt: Number(raw.addedAt) || Date.now(),
  };
}

function normalizeItem(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url) return null;
  return {
    url: normalizeUrl(raw.url),
    title: typeof raw.title === 'string' && raw.title ? raw.title : raw.url,
    favIconUrl: typeof raw.favIconUrl === 'string' ? raw.favIconUrl : '',
  };
}

function normalizeSet(raw) {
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

/** 保存値を現在のスキーマに寄せる。壊れた値でも例外を投げない。 */
export function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const pins = Array.isArray(source.pins) ? source.pins.map(normalizePin).filter(Boolean) : [];
  const essentials = Array.isArray(source.essentials) ? source.essentials.map(normalizeSet).filter(Boolean) : [];

  // URL の重複を落とす（先勝ち）。並び順は配列順 = UI の表示順。
  const seen = new Set();
  const uniquePins = pins.filter((pin) => {
    if (seen.has(pin.url)) return false;
    seen.add(pin.url);
    return true;
  });

  return {
    version: 1,
    pins: uniquePins,
    essentials,
    settings: { ...DEFAULT_SETTINGS, ...(source.settings ?? {}) },
  };
}

export async function loadState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  return normalizeState(stored?.[STATE_KEY]);
}

export async function saveState(state) {
  const payload = normalizeState(state);
  await chrome.storage.local.set({ [STATE_KEY]: payload });
  return payload;
}

/** 他のコンテキストが書いた変更を購読する。 */
export function watchState(onChange) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STATE_KEY]) return;
    onChange(normalizeState(changes[STATE_KEY].newValue));
  });
}
