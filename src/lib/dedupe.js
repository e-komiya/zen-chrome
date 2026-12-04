// 同じ URL のタブを二度開かない (重複検出 → 既存タブへフォーカス)。
// リンクの中クリックや window.open を事前に横取りすることは拡張 API ではできない
// ため、「新しいタブが開いた直後 (pendingUrl または URL commit 時) に検出して寄せる」
// 方式。一瞬タブが開いてすぐ閉じる見え方になる (README に明記)。
//
// 判定: URL はクエリまで含めた完全一致。フラグメント (#以降) の差は同一とみなす。
// 除外: chrome:// や about: などの内部ページ・ピン留めタブ (拡張自身の裏再オープンを
// 含む・閉じるのは新しく開いた方だけという原則)・pinmap 管理のタブ・セッション復元中
// (suppressDedupe) に拡張が作ったタブ。
//
// 純粋関数 (normalizeUrlForCompare / findExistingTab) と、実 chrome を叩く駆動部
// (noteTabCreated / maybeDedupeNewTab) に分けてある。駆動部は tests/ でモック検証。

import { loadState } from './store.js';
import { getPinUrl } from './pinmap.js';

const INTERNAL_PREFIXES = [
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'about:',
  'devtools:',
  'edge:',
  'data:',
  'view-source:',
  'javascript:',
  'blob:', // 中身が掴めないため一致判定不能
];

/** 比較用 URL を返す。内部ページ・非対応スキーム・不正値は null (判定対象外)。 */
export function normalizeUrlForCompare(url) {
  if (typeof url !== 'string' || !url) return null;
  for (const prefix of INTERNAL_PREFIXES) {
    if (url.startsWith(prefix)) return null;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') return null;
  parsed.hash = ''; // フラグメントの差は同一とみなす (クエリは完全一致)
  return parsed.href;
}

/**
 * 既存タブ候補を 1 つ選ぶ。allTabs は chrome.tabs.query({}) 相当の全タブ。
 * 候補の順序: 同一ウィンドウを優先、その中/それ以外は Chrome の列挙順 (ウィンドウ・
 * タブindex順) の先頭。ピン留めタブも候補になる (フォーカスは許す・閉じるのは新規のみ)。
 */
export function findExistingTab(allTabs, newTabId, normalizedUrl) {
  if (!normalizedUrl || !Array.isArray(allTabs)) return null;
  const matches = allTabs.filter((t) => {
    if (!t || t.id === newTabId) return false;
    return normalizeUrlForCompare(t.url) === normalizedUrl;
  });
  if (matches.length === 0) return null;
  const newTab = allTabs.find((t) => t.id === newTabId);
  const sameWindow = newTab ? matches.filter((t) => t.windowId === newTab.windowId) : [];
  const pool = sameWindow.length > 0 ? sameWindow : matches;
  return pool[0] ?? null;
}

// ---- 駆動部 ----

// 「開いた直後」のタブ (URL commit 前後・リダイレクトを追うため complete まで監視)。
const pendingNewTabs = new Map(); // tabId -> true
const inFlight = new Set(); // 同一タブの並行処理防止
const extensionManaged = new Set(); // 拡張自身が作ったタブ (復元・裏再オープン)
let suppressUntil = 0; // セッション復元など一括生成中は検出を止める

function clearPending(tabId) {
  pendingNewTabs.delete(tabId);
}

/** 「開いた直後」の追跡を終える (URL commit 完了 = status complete 時に呼ぶ)。 */
export function stopTrackingNewTab(tabId) {
  clearPending(tabId);
}

/** タブが閉じた (または追跡を確定させた) ときの後片付け。 */
export function noteTabRemoved(tabId) {
  clearPending(tabId);
  extensionManaged.delete(tabId);
}

export function noteTabCreatedById(tabId) {
  if (!Number.isInteger(tabId)) return;
  pendingNewTabs.set(tabId, true);
}

/** 拡張自身が chrome.tabs.create したタブを検出対象から外す (session 復元・裏再オープン)。 */
export function markExtensionManaged(tabId) {
  if (Number.isInteger(tabId)) extensionManaged.add(tabId);
}

/** 一括生成 (セッション復元) の間、重複検出を止める。ms 既定 30 秒。 */
export function suppressDedupe(ms = 30_000) {
  suppressUntil = Math.max(suppressUntil, Date.now() + ms);
}

export function isPendingNewTab(tabId) {
  return pendingNewTabs.has(tabId);
}

/**
 * 重複検出の本体。url は pendingUrl または commit 済み URL。
 * 既存タブへフォーカス (タブ activate + ウィンドウ前面化) → 新規タブを閉じる。
 * 戻り値: 寄せた (閉じた) なら true、何もしなかったら false。例外は投げない。
 */
export async function maybeDedupeNewTab(tabId, url) {
  if (!Number.isInteger(tabId)) return false;
  if (Date.now() < suppressUntil) return false;
  if (inFlight.has(tabId)) return false;
  inFlight.add(tabId);
  try {
    const normalized = normalizeUrlForCompare(url);
    if (!normalized) return false;

    const state = await loadState();
    if (!state.settings.dedupeFocusExistingTab) return false;

    const newTab = await chrome.tabs.get(tabId).catch(() => null);
    if (!newTab) return false; // 既に閉じられている
    if (newTab.pinned) return false; // ピン留めタブは閉じない (裏再オープン含む)
    if (extensionManaged.has(tabId)) return false; // 拡張自身が作ったタブ
    if ((await getPinUrl(tabId)) !== null) return false; // pinmap 管理のタブ

    const allTabs = await chrome.tabs.query({}).catch(() => []);
    const existing = findExistingTab(allTabs, tabId, normalized);
    if (!existing) return false;

    // 既存タブを前面へ (タブ activate → ウィンドウ前面化の順で、閉じる前に必ず実行)
    await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
    if (existing.windowId !== newTab.windowId) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    await chrome.tabs.remove(tabId).catch(() => {});
    clearPending(tabId);
    return true;
  } catch (error) {
    console.error('dedupe failed', error);
    return false;
  } finally {
    inFlight.delete(tabId);
  }
}
