// セッション復元: 開いているウィンドウ構成 (順序・位置/サイズ・タブ列・アクティブタブ) を
// chrome.storage.local (zen.session.v1) に記録し、次回のブラウザ起動時に設定がオンの
// ときだけ復元する。記録自体は常時行う (options のトグルは復元の ON/OFF のみ)。
// 除外: シークレットウィンドウ、復元不能 URL (chrome:// など)、復元対象タブが
// 1 つも残らないウィンドウ。

import { unloadAfterLoad } from './unload.js';
import { markExtensionManaged } from './dedupe.js';

export const SESSION_KEY = 'zen.session.v1';

/** 復元できる URL か (旧パネルの isPinnableUrl と同じ基準: http/https/file/ftp)。 */
export function isRestorableUrl(raw) {
  if (!raw) return false;
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'file:' || protocol === 'ftp:';
  } catch {
    return false;
  }
}

/** 起動直後のウィンドウに残っている「空の初期タブ」(復元後に閉じる対象) か。
 *  新しいタブページはクエリや版ごとに URL が少し違うため先頭一致で判定する。 */
export function isBlankStartUrl(raw) {
  if (!raw) return true;
  if (raw === 'about:blank') return true;
  return raw.startsWith('chrome://newtab') || raw.startsWith('chrome://new-tab-page');
}

// ---- 記録 ----

/** ウィンドウ 1 つ分の記録。復元対象のタブが 1 つもない窓は null。 */
export function captureWindow(win) {
  if (!win || win.type !== 'normal' || win.incognito) return null;
  const tabs = [];
  for (const tab of win.tabs ?? []) {
    const url = tab.url || tab.pendingUrl || '';
    if (!isRestorableUrl(url)) continue;
    tabs.push({ url, pinned: !!tab.pinned, active: !!tab.active });
  }
  if (tabs.length === 0) return null;
  return {
    focused: !!win.focused,
    // 最小化された窓は通常窓として復元する (最小化の復元は意図せず驚かせるため)
    state: win.state === 'maximized' ? 'maximized' : 'normal',
    left: Number.isFinite(win.left) ? win.left : null,
    top: Number.isFinite(win.top) ? win.top : null,
    width: Number.isFinite(win.width) ? win.width : null,
    height: Number.isFinite(win.height) ? win.height : null,
    tabs,
  };
}

/** 現在の全ウィンドウ構成を zen.session.v1 に保存する。記録できる窓がなければ既存の記録を残す。 */
export async function captureSession() {
  const windows = await chrome.windows.getAll({ populate: true });
  const recorded = windows.map(captureWindow).filter(Boolean);
  if (recorded.length === 0) return null;
  const snapshot = { version: 1, savedAt: Date.now(), windows: recorded };
  await chrome.storage.local.set({ [SESSION_KEY]: snapshot });
  return snapshot;
}

// ---- 復元 ----

/** 窓 1 つ分の復元計画。existing は URL → 既存タブ ID 列の Map で、計画はこれを
 *  破壊的に消費する (URL 1 つにつき最大 1 個だけ引き継ぐ)。
 *  純正の「前回のページを開く」やピン留めの自動復元 (Chrome は起動設定に関係なくピンを
 *  復元する) が既に開いた URL は開き直さず、そのタブを「引き継ぐ」(reuse)。
 *  記録に同じ URL が 2 窓にあって既存が 1 個のときは、残り 1 個は新規に開いて
 *  記録のタブ列を優先する。窓内の重複 URL は 1 回だけ復元する。 */
export function planWindowRestore(record, existing) {
  const create = [];
  const reuse = [];
  const seen = new Set();
  for (const tab of record.tabs) {
    if (seen.has(tab.url)) continue;
    seen.add(tab.url);
    const candidates = existing.get(tab.url);
    if (candidates && candidates.length > 0) {
      reuse.push({ id: candidates.shift(), url: tab.url, pinned: !!tab.pinned });
    } else {
      create.push({ url: tab.url, pinned: !!tab.pinned, active: !!tab.active });
    }
  }
  return {
    record,
    create,
    reuse,
    // 記録されたアクティブタブ (引き継ぎタブなら、それを前面にする対象にする)
    activate: record.tabs.find((tab) => tab.active)?.url ?? null,
  };
}

/** windows.create / windows.update に渡す位置・サイズ。最大化の記録は state で表す。 */
function windowBoundsOptions(record) {
  if (record.state === 'maximized') return { state: 'maximized' };
  const options = {};
  if (Number.isFinite(record.left)) options.left = record.left;
  if (Number.isFinite(record.top)) options.top = record.top;
  if (Number.isFinite(record.width)) options.width = record.width;
  if (Number.isFinite(record.height)) options.height = record.height;
  return options;
}

/** 窓にタブ列を作る。全部非アクティブで作り、最後に記録されたアクティブタブを 1 回だけ
 *  前面へ (引き継ぎタブが該当すればそれを、窓を作り直す場面は先頭タブを前面にする)。
 *  戻り値は { made, activatedId }。 */
async function fillWindow(windowId, plan, preferFirstWhenNoTarget) {
  const made = [];
  for (const tab of plan.create) {
    const created = await chrome.tabs
      .create({ windowId, url: tab.url, active: false, pinned: tab.pinned })
      .catch(() => null);
    if (created) {
      markExtensionManaged(created.id); // 復元で作ったタブは重複検出に干渉させない
      made.push({ id: created.id, url: tab.url });
    }
  }
  const target =
    plan.reuse.find((tab) => tab.url === plan.activate) ??
    made.find((tab) => tab.url === plan.activate) ??
    (preferFirstWhenNoTarget ? made[0] : undefined);
  if (target) await chrome.tabs.update(target.id, { active: true }).catch(() => {});
  return { made, activatedId: target ? target.id : null };
}

/** 空の初期タブ (新しいタブ / about:blank) を閉じる。前面タブとピン留めは閉じない。 */
async function closeBlankTabs(windowId) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  for (const tab of tabs) {
    if (!tab.active && !tab.pinned && isBlankStartUrl(tab.url || tab.pendingUrl)) {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}

/**
 * 記録されたセッションを現在のウィンドウ構成の上に復元する (onStartup 専用)。
 * - 最初の 1 窓は起動済みのウィンドウをそのまま使う (2 窓目以降は windows.create)
 * - 純正復元やピン自動復元が既に開いた同一 URL のタブは開き直さず引き継ぐ
 *   (引き継ぎタブは記録の窓へ移し、記録上非アクティブならアンロードする)
 * - 作り直した非アクティブタブはロード完了後にアンロードする (commit 前の discard は白タブになるため)
 * - 復元が全部済んでからフォーカスを記録されたアクティブウィンドウへ戻す
 */
export async function restoreSession() {
  const stored = await chrome.storage.local.get(SESSION_KEY);
  const snapshot = stored?.[SESSION_KEY];
  if (!snapshot || !Array.isArray(snapshot.windows) || snapshot.windows.length === 0) {
    return { restored: false, reason: 'no-snapshot' };
  }

  const current = await chrome.windows.getAll({ populate: true });
  // 純正の「前回のページを開く」やピン留めタブの自動復元 (Chrome は起動設定に関係なく
  // ピンを復元する) が既に開いたタブは、URL を鍵に最大 1 個ずつ「引き継ぐ」。
  // シークレット窓のタブは通常窓の記録と重ならせないため対象外。
  const existing = new Map();
  for (const win of current) {
    if (win.type !== 'normal' || win.incognito) continue;
    for (const tab of win.tabs ?? []) {
      if (isRestorableUrl(tab.url) && !isBlankStartUrl(tab.url)) {
        const ids = existing.get(tab.url);
        if (ids) ids.push(tab.id);
        else existing.set(tab.url, [tab.id]);
      }
    }
  }

  const plans = snapshot.windows.map((record) => planWindowRestore(record, existing));
  const createPlans = plans.filter((plan) => plan.create.length > 0);
  const reuseOnlyPlans = plans.filter((plan) => plan.create.length === 0 && plan.reuse.length > 0);

  const unloadIds = [];
  // 窓として既に完全に開いているもの (純正復元が作った窓): 形は Chrome に任せて、
  // 記録上のタブだけこの機能の趣旨 (メモリ軽量化) に合わせてアンロードする。
  for (const plan of reuseOnlyPlans) {
    for (const tab of plan.reuse) unloadIds.push(tab.id);
  }
  if (createPlans.length === 0) {
    if (unloadIds.length === 0) return { restored: false, reason: 'already-open' };
    const unloaded = (await Promise.all(unloadIds.map((id) => unloadAfterLoad(id, 60)))).filter(Boolean).length;
    return { restored: false, reason: 'already-open', unloaded };
  }

  const result = { restored: true, windows: [], focusedWindowId: null };

  // 起動済みの通常ウィンドウ (Chrome の初期窓)。以降の窓はすべて作り直す。
  const normal = current.filter((w) => w.type === 'normal' && !w.incognito);
  let reuseWindow = normal.length > 0 ? normal[normal.length - 1] : null;

  for (const plan of createPlans) {
    const record = plan.record;
    let windowId;
    let isNewWindow = false;

    if (reuseWindow) {
      windowId = reuseWindow.id;
      reuseWindow = null; // 流用するのは最初の 1 窓だけ
    } else {
      // 窓は空で作り (about:blank 1 枚)、タブは fillWindow で統一して作る
      const created = await chrome.windows.create({ focused: false }).catch(() => null);
      if (!created) continue; // 窓が作れない記録は飛ばす (その窓のタブだけが失われる)
      windowId = created.id;
      isNewWindow = true;
    }

    // 記録された位置・サイズ (最大化) を合わせる
    const bounds = windowBoundsOptions(record);
    if (Object.keys(bounds).length > 0) {
      await chrome.windows.update(windowId, bounds).catch(() => {});
    }

    // 引き継いだ既存タブ (ピンの自動復元など) を、別の窓に居たら記録の窓へ移す
    for (const tab of plan.reuse) {
      const info = await chrome.tabs.get(tab.id).catch(() => null);
      if (!info) continue;
      if (info.windowId !== windowId) {
        await chrome.tabs.move(tab.id, { windowId, index: tab.pinned ? 0 : -1 }).catch(() => {});
      }
    }

    const { made, activatedId } = await fillWindow(windowId, plan, isNewWindow);

    // 流用窓の「新しいタブ」も、新規窓の空タブ (about:blank) もここで掃除する
    // (前面タブとピン留めは閉じない)
    await closeBlankTabs(windowId);
    for (const tab of made) {
      if (tab.id !== activatedId) unloadIds.push(tab.id);
    }
    // 引き継ぎタブも作り直したタブと同じ扱いにする (非アクティブならアンロード)
    for (const tab of plan.reuse) {
      if (tab.id !== activatedId) unloadIds.push(tab.id);
    }
    if (record.focused) result.focusedWindowId = windowId;
    result.windows.push({ windowId, created: made.length, activatedId });
  }

  if (result.focusedWindowId != null) {
    await chrome.windows.update(result.focusedWindowId, { focused: true }).catch(() => {});
  }

  // 白タブ防止: アンロードはここで統一して行い、全てのロード完了を待つ。
  // この後の再バインド (restore.js) が discard 差し替え後の surrogate ID を見るようにするため。
  await Promise.all(unloadIds.map((id) => unloadAfterLoad(id, 60)));

  return result;
}
