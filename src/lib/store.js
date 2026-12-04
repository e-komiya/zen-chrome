// 永続化レイヤ。設定と旧パネルデータ (pins / essentials) を chrome.storage.local に保存する。
// 旧パネルのデータは移行方針の決定まで保持する (この拡張からは読み書きしない)。

export const STATE_KEY = 'zen.state.v1';

export const DEFAULT_SETTINGS = {
  // ピン留めタブをタブバーで閉じたら、固定時 URL を裏 (アンロード) で開き直す
  reopenOnTabClose: true,
  // ブラウザ起動時にピン留めタブを再追跡する (再起動で tab id が変わるため)
  rebindPinsOnStartup: true,
  // ブラウザ起動時に前回のウィンドウ構成 (複数窓・位置・タブ列) を復元する
  restoreSessionOnStartup: false,
  // タブグループの展開 (保存グループを開く・折りたたみ解除) で、非アクティブタブをアンロードする
  // 既定オン: 依頼自体が「まとめて開くときはアンロード」のため。ユーザーの展開操作への反応で
  // 自動発動ではなく、クリックで即再読み込みできる。セッション復元 (勝手に窓が開く) とは性質が違う。
  unloadGroupTabsOnExpand: true,
  // 同じ URL のタブを二度開かない: 新規タブの URL が確定した時点で既存タブへフォーカスし、
  // 新しく開いた方を閉じる。クエリまで完全一致・#以降は同一視。ピン留めタブは閉じない。
  // 既定オン (依頼が「重複をやめたい」のため)。意図的に 2 枚開きたいときはオフにする。
  dedupeFocusExistingTab: true,
};

export function newId() {
  return crypto.randomUUID();
}

function normalizePin(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    url: raw.url,
    title: typeof raw.title === 'string' && raw.title ? raw.title : raw.url,
    favIconUrl: typeof raw.favIconUrl === 'string' ? raw.favIconUrl : '',
    addedAt: Number(raw.addedAt) || Date.now(),
  };
}

function normalizeItem(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url) return null;
  return {
    url: raw.url,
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
  return {
    version: 1,
    pins,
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
