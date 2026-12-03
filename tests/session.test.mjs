// セッション復元・アンロード化の単体テスト (node:test)。
// chrome.* は最小のモックで置き換える。実行: npm test (node --test tests/)

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_KEY,
  isRestorableUrl,
  isBlankStartUrl,
  captureWindow,
  planWindowRestore,
  captureSession,
  restoreSession,
} from '../src/lib/session.js';
import { waitForLoadComplete, unloadAfterLoad } from '../src/lib/unload.js';

// ---- chrome モック ----

function installChrome() {
  const state = {
    storageData: {},
    windows: [],
    tabs: new Map(),
    log: { createWindow: [], createTab: [], updateTab: [], updateWindow: [], discard: [], removeTab: [], moveTab: [] },
    nextTabId: 100,
    nextWindowId: 10,
  };

  function addTab(windowId, url, opts = {}) {
    const id = state.nextTabId++;
    state.tabs.set(id, {
      id,
      windowId,
      url,
      pinned: !!opts.pinned,
      active: !!opts.active,
      status: 'complete',
      discarded: false,
    });
    return state.tabs.get(id);
  }

  function addWindow(win) {
    const id = state.nextWindowId++;
    const w = { id, type: 'normal', incognito: false, focused: false, state: 'normal', ...win };
    state.windows.push(w);
    for (const t of w.tabs ?? []) addTab(id, t.url, t);
    delete w.tabs;
    return w;
  }

  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => {
          const out = {};
          if (key === SESSION_KEY && SESSION_KEY in state.storageData) out[SESSION_KEY] = state.storageData[SESSION_KEY];
          return out;
        },
        set: async (obj) => {
          Object.assign(state.storageData, obj);
        },
      },
    },
    windows: {
      getAll: async () =>
        state.windows.map((w) => ({
          ...w,
          tabs: [...state.tabs.values()].filter((t) => t.windowId === w.id),
        })),
      create: async (opts) => {
        const id = state.nextWindowId++;
        state.windows.push({
          id,
          type: 'normal',
          incognito: false,
          focused: false,
          state: 'normal',
          left: opts?.left,
          top: opts?.top,
          width: opts?.width,
          height: opts?.height,
        });
        state.log.createWindow.push({ ...opts });
        const blank = addTab(id, 'about:blank');
        blank.active = true;
        return state.windows.find((w) => w.id === id);
      },
      update: async (id, opts) => {
        const w = state.windows.find((entry) => entry.id === id);
        if (opts && Object.keys(opts).length > 0) {
          Object.assign(w, opts);
          state.log.updateWindow.push({ id, ...opts });
        }
        return w;
      },
    },
    tabs: {
      create: async (opts) => {
        state.log.createTab.push({ ...opts });
        return addTab(opts.windowId, opts.url, opts);
      },
      get: async (id) => {
        const tab = state.tabs.get(id);
        if (!tab) throw new Error('no tab');
        return tab;
      },
      update: async (id, opts) => {
        const tab = state.tabs.get(id);
        if (!tab) throw new Error('no tab');
        if (opts?.active) {
          for (const other of state.tabs.values()) {
            if (other.windowId === tab.windowId) other.active = false;
          }
        }
        Object.assign(tab, opts);
        state.log.updateTab.push({ id, ...opts });
        return tab;
      },
      query: async (q) =>
        [...state.tabs.values()].filter((t) => q?.windowId == null || t.windowId === q.windowId),
      remove: async (id) => {
        state.tabs.delete(id);
        state.log.removeTab.push(id);
      },
      discard: async (id) => {
        const tab = state.tabs.get(id);
        state.tabs.delete(id);
        const surrogate = { ...tab, id: state.nextTabId++, discarded: true };
        state.tabs.set(surrogate.id, surrogate);
        state.log.discard.push({ from: id, to: surrogate.id });
        return surrogate;
      },
      move: async (id, opts) => {
        const tab = state.tabs.get(id);
        if (!tab) throw new Error('no tab');
        if (opts?.windowId != null) tab.windowId = opts.windowId;
        state.log.moveTab.push({ id, ...opts });
        return tab;
      },
    },
  };
  return { state, addWindow, addTab };
}

// ---- 純粋関数 ----

test('isRestorableUrl: http/https/file/ftp のみ復元対象', () => {
  assert.equal(isRestorableUrl('http://a/'), true);
  assert.equal(isRestorableUrl('https://a/'), true);
  assert.equal(isRestorableUrl('file:///home/a.html'), true);
  assert.equal(isRestorableUrl('ftp://a/'), true);
  assert.equal(isRestorableUrl('chrome://newtab/'), false);
  assert.equal(isRestorableUrl('chrome://new-tab-page/'), false);
  assert.equal(isRestorableUrl('chrome-extension://a/'), false);
  assert.equal(isRestorableUrl('about:blank'), false);
  assert.equal(isRestorableUrl(''), false);
  assert.equal(isRestorableUrl(null), false);
  assert.equal(isRestorableUrl('not a url'), false);
});

test('isBlankStartUrl: 起動直後の空タブを判定', () => {
  assert.equal(isBlankStartUrl('chrome://newtab/'), true);
  assert.equal(isBlankStartUrl('chrome://new-tab-page/'), true);
  assert.equal(isBlankStartUrl('chrome://new-tab-page-third-party'), true);
  assert.equal(isBlankStartUrl('about:blank'), true);
  assert.equal(isBlankStartUrl(''), true);
  assert.equal(isBlankStartUrl(undefined), true);
  assert.equal(isBlankStartUrl('https://a/'), false);
});

test('captureWindow: 通常窓のみ記録し、復元不能 URL は除外する', () => {
  const captured = captureWindow({
    type: 'normal',
    incognito: false,
    focused: true,
    state: 'normal',
    left: 10,
    top: 20,
    width: 800,
    height: 600,
    tabs: [
      { url: 'https://pin.example/', pinned: true, active: false },
      { url: 'chrome://new-tab-page/', pinned: false, active: false },
      { url: 'https://a.example/', pinned: false, active: true },
      { url: 'about:blank', pinned: false, active: false },
    ],
  });
  assert.deepEqual(captured, {
    focused: true,
    state: 'normal',
    left: 10,
    top: 20,
    width: 800,
    height: 600,
    tabs: [
      { url: 'https://pin.example/', pinned: true, active: false },
      { url: 'https://a.example/', pinned: false, active: true },
    ],
  });
});

test('captureWindow: シークレット・非通常窓・空窓は null', () => {
  assert.equal(captureWindow({ type: 'normal', incognito: true, tabs: [] }), null);
  assert.equal(captureWindow({ type: 'popup', tabs: [] }), null);
  assert.equal(captureWindow(null), null);
  assert.equal(
    captureWindow({
      type: 'normal',
      incognito: false,
      state: 'normal',
      tabs: [{ url: 'chrome://newtab/', active: true }],
    }),
    null,
  );
});

test('captureWindow: 最大化は state として記録し、最小化は通常窓扱い', () => {
  assert.equal(captureWindow({ type: 'normal', state: 'maximized', tabs: [{ url: 'https://a/' }] }).state, 'maximized');
  assert.equal(captureWindow({ type: 'normal', state: 'minimized', tabs: [{ url: 'https://a/' }] }).state, 'normal');
});

test('planWindowRestore: 既存タブは引き継ぎ、窓内の重複 URL は 1 度だけ復元する', () => {
  const record = {
    tabs: [
      { url: 'https://a/', pinned: false, active: false },
      { url: 'https://a/', pinned: false, active: false },
      { url: 'https://b/', pinned: true, active: true },
    ],
  };
  const existing = new Map([['https://a/', [55, 56]]]);
  const plan = planWindowRestore(record, existing);
  assert.deepEqual(plan.reuse, [{ id: 55, url: 'https://a/', pinned: false }]);
  assert.deepEqual(
    plan.create.map((t) => t.url),
    ['https://b/'],
  );
  assert.equal(plan.create[0].pinned, true);
  assert.equal(plan.activate, 'https://b/');
  // 引き継ぎは URL につき 1 個だけ (残りは次の窓の計画に残す)
  assert.deepEqual(existing.get('https://a/'), [56]);
});

test('planWindowRestore: アクティブタブが既存でも activate は記録どおり', () => {
  const record = { tabs: [{ url: 'https://a/', active: true }, { url: 'https://b/', active: false }] };
  const plan = planWindowRestore(record, new Map([['https://a/', [11]]]));
  assert.equal(plan.activate, 'https://a/');
  assert.deepEqual(
    plan.reuse.map((t) => t.id),
    [11],
  );
  assert.deepEqual(
    plan.create.map((t) => t.url),
    ['https://b/'],
  );
});

test('planWindowRestore: 引き継ぎ済みの URL は次の窓では新規に開く', () => {
  const existing = new Map([['https://a/', [11]]]);
  const first = planWindowRestore({ tabs: [{ url: 'https://a/', active: true }] }, existing);
  const second = planWindowRestore({ tabs: [{ url: 'https://a/', active: false }] }, existing);
  assert.deepEqual(
    first.reuse.map((t) => t.id),
    [11],
  );
  assert.equal(first.create.length, 0);
  assert.deepEqual(
    second.create.map((t) => t.url),
    ['https://a/'],
  ); // 記録のタブ列を優先し、2 窓目の同じ URL は失わない
  assert.equal(second.reuse.length, 0);
});

// ---- captureSession ----

test('captureSession: 通常窓だけを保存する', async () => {
  const { state, addWindow } = installChrome();
  addWindow({
    focused: true,
    left: 10,
    top: 20,
    width: 800,
    height: 600,
    tabs: [{ url: 'https://a.example/', active: true }],
  });
  addWindow({ type: 'popup', tabs: [{ url: 'https://p.example/' }] });
  addWindow({ incognito: true, tabs: [{ url: 'https://secret.example/' }] });

  const snapshot = await captureSession();
  assert.equal(snapshot.windows.length, 1);
  assert.equal(snapshot.windows[0].tabs[0].url, 'https://a.example/');
  assert.equal(typeof snapshot.savedAt, 'number');
  assert.equal(state.storageData[SESSION_KEY], snapshot);
});

test('captureSession: 記録できる窓がなければ既存の記録を残す', async () => {
  const { state } = installChrome();
  state.storageData[SESSION_KEY] = { version: 1, savedAt: 1, windows: [{ tabs: [] }] };
  const snapshot = await captureSession();
  assert.equal(snapshot, null);
  assert.equal(state.storageData[SESSION_KEY].savedAt, 1); // 上書きされていない
});

// ---- restoreSession ----

function snapshotOf(...windows) {
  return { version: 1, savedAt: Date.now(), windows };
}

test('restoreSession: 記録がなければ何もしない', async () => {
  installChrome();
  const result = await restoreSession();
  assert.deepEqual(result, { restored: false, reason: 'no-snapshot' });
});

test('restoreSession: 全部既に開いていたら二重に開かず、非アクティブだけアンロード', async () => {
  const { state, addWindow } = installChrome();
  const startup = addWindow({ tabs: [{ url: 'https://a/', active: true }, { url: 'https://b/', active: false }] });
  const bTab = [...state.tabs.values()].find((t) => t.url === 'https://b/');
  state.storageData[SESSION_KEY] = snapshotOf({
    focused: true,
    state: 'normal',
    left: 1,
    top: 2,
    width: 3,
    height: 4,
    tabs: [
      { url: 'https://a/', pinned: false, active: true },
      { url: 'https://b/', pinned: false, active: false },
    ],
  });
  const result = await restoreSession();
  assert.deepEqual(result, { restored: false, reason: 'already-open', unloaded: 1 });
  assert.equal(state.log.createTab.length, 0);
  assert.equal(state.log.createWindow.length, 0);
  assert.equal(state.log.updateWindow.length, 0); // 窓の形は Chrome (純正復元) に任せる
  // 記録上非アクティブな b だけアンロードする (a はアクティブなのでそのまま)
  assert.deepEqual(
    state.log.discard.map((entry) => entry.from),
    [bTab.id],
  );
  assert.equal(startup.id, state.windows[0].id);
});

test('restoreSession: Chrome がピンを自動復元していたら引き継いでアンロードする', async () => {
  const { state, addWindow, addTab } = installChrome();
  const startup = addWindow({ tabs: [] }); // 起動直後: Chrome がピンだけ復元済みの窓
  const blank = addTab(startup.id, 'about:blank');
  blank.active = true;
  const autoPin = addTab(startup.id, 'https://pin.example/', { pinned: true });

  state.storageData[SESSION_KEY] = snapshotOf({
    focused: false,
    state: 'normal',
    left: 10,
    top: 20,
    width: 800,
    height: 600,
    tabs: [
      { url: 'https://pin.example/', pinned: true, active: false },
      { url: 'https://a.example/', pinned: false, active: true },
      { url: 'https://b.example/', pinned: false, active: false },
    ],
  });

  const result = await restoreSession();
  assert.equal(result.restored, true);
  // ピンは開き直さず、残りだけ作る
  assert.deepEqual(
    state.log.createTab.map((c) => c.url),
    ['https://a.example/', 'https://b.example/'],
  );
  assert.equal(state.log.moveTab.length, 0); // 同じ窓に居るので移動しない
  // 記録されたアクティブタブ (a) を前面に
  const activated = state.log.updateTab.filter((c) => c.active === true);
  assert.deepEqual(
    activated.map((c) => state.tabs.get(c.id)?.url),
    ['https://a.example/'],
  );
  // 引き継いだピンも作り直した非アクティブタブと同じくアンロードする
  const discardedFrom = state.log.discard.map((entry) => entry.from);
  assert.equal(discardedFrom.length, 2); // 自動復元ピン + b
  assert.ok(discardedFrom.includes(autoPin.id));
  for (const from of discardedFrom) {
    const to = state.log.discard.find((e) => e.from === from).to;
    assert.ok(['https://pin.example/', 'https://b.example/'].includes(state.tabs.get(to)?.url));
  }
  // ピンは閉じられずに残る (discard で surrogate に差し替わるだけ)
  const pinAfter = [...state.tabs.values()].filter((t) => t.url === 'https://pin.example/');
  assert.equal(pinAfter.length, 1);
  assert.equal(pinAfter[0].pinned, true);
  assert.equal(pinAfter[0].discarded, true);
  // 空の初期タブ (about:blank) は閉じる
  assert.equal([...state.tabs.values()].filter((t) => isBlankStartUrl(t.url)).length, 0);
});

test('restoreSession: 引き継ぎタブが別の窓に居たら記録の窓へ移す', async () => {
  const { state, addWindow, addTab } = installChrome();
  const startup = addWindow({ tabs: [] }); // 起動直後: Chrome がピンだけ復元済みの窓
  const blank = addTab(startup.id, 'about:blank');
  blank.active = true;
  const autoPin = addTab(startup.id, 'https://pin.example/', { pinned: true });

  state.storageData[SESSION_KEY] = snapshotOf(
    {
      // 1 窓目の記録: b を新規作成する (起動窓を流用)
      focused: false,
      state: 'normal',
      left: 1,
      top: 2,
      width: 3,
      height: 4,
      tabs: [{ url: 'https://b.example/', pinned: false, active: true }],
    },
    {
      // 2 窓目の記録: ピンは起動窓から引き継いで移動 + c を新規作成
      focused: true,
      state: 'normal',
      left: 5,
      top: 6,
      width: 7,
      height: 8,
      tabs: [
        { url: 'https://pin.example/', pinned: true, active: false },
        { url: 'https://c.example/', pinned: false, active: true },
      ],
    },
  );

  const result = await restoreSession();
  assert.equal(result.restored, true);
  assert.equal(result.windows.length, 2);
  assert.deepEqual(
    state.log.createTab.map((c) => c.url),
    ['https://b.example/', 'https://c.example/'],
  );
  // 引き継いだピンは 2 窓目の記録の窓へ移動する (ピン領域の先頭へ)
  const w2Id = result.windows[1].windowId;
  assert.deepEqual(state.log.moveTab, [{ id: autoPin.id, windowId: w2Id, index: 0 }]);
  // 移したピン (記録上非アクティブ) はアンロードする (discard で surrogate に差し替わる)
  const pinDiscard = state.log.discard.find((e) => e.from === autoPin.id);
  assert.ok(pinDiscard);
  const pinSurrogate = state.tabs.get(pinDiscard.to);
  assert.equal(pinSurrogate.windowId, w2Id); // 移動先の窓でアンロードされている
  // 各窓の記録アクティブタブ (b, c) はアンロードしない
  const bTab = [...state.tabs.values()].find((t) => t.url === 'https://b.example/');
  const cTab = [...state.tabs.values()].find((t) => t.url === 'https://c.example/');
  assert.equal(bTab.discarded, false);
  assert.equal(cTab.discarded, false);
});

test('restoreSession: 記録されたアクティブタブが既存なら前面化は引き継ぎタブを優先', async () => {
  const { state, addWindow, addTab } = installChrome();
  const startup = addWindow({ tabs: [] });
  const blank = addTab(startup.id, 'about:blank');
  blank.active = true;
  const existingActive = addTab(startup.id, 'https://a.example/'); // 純正復元が前面で開いた状態

  state.storageData[SESSION_KEY] = snapshotOf({
    focused: true,
    state: 'normal',
    left: 1,
    top: 2,
    width: 3,
    height: 4,
    tabs: [
      { url: 'https://a.example/', pinned: false, active: true },
      { url: 'https://b.example/', pinned: false, active: false },
    ],
  });

  const result = await restoreSession();
  assert.equal(result.restored, true);
  assert.equal(result.windows[0].activatedId, existingActive.id); // 開き直した b でなく既存の a
  assert.deepEqual(
    state.log.updateTab.filter((c) => c.active === true).map((c) => c.id),
    [existingActive.id],
  );
  // b は作り直してアンロード
  assert.equal(state.log.discard.length, 1);
  const bTo = state.log.discard[0].to;
  assert.equal(state.tabs.get(bTo)?.url, 'https://b.example/');
});

test('restoreSession: 複数窓を位置・ピン・アクティブ付きで復元し、非アクティブをアンロード', async () => {
  const { state, addWindow, addTab } = installChrome();
  const startup = addWindow({ tabs: [] }); // 起動直後の窓 (新しいタブ 1 枚)
  const ntp = addTab(startup.id, 'chrome://new-tab-page/');
  ntp.active = true;

  state.storageData[SESSION_KEY] = snapshotOf(
    {
      focused: false,
      state: 'normal',
      left: 10,
      top: 20,
      width: 800,
      height: 600,
      tabs: [
        { url: 'https://pin.example/', pinned: true, active: false },
        { url: 'https://a.example/', pinned: false, active: true },
        { url: 'https://b.example/', pinned: false, active: false },
      ],
    },
    {
      focused: true,
      state: 'maximized',
      left: null,
      top: null,
      width: null,
      height: null,
      tabs: [
        { url: 'https://c.example/', pinned: false, active: true },
        { url: 'https://d.example/', pinned: false, active: false },
      ],
    },
  );

  const result = await restoreSession();
  assert.equal(result.restored, true);
  assert.equal(result.windows.length, 2);

  // 1 窓目は起動済みの窓を流用し、位置を合わせる
  assert.deepEqual(
    state.log.updateWindow.find((c) => c.id === startup.id && c.left === 10),
    { id: startup.id, left: 10, top: 20, width: 800, height: 600 },
  );
  // 2 窓目は作り直して最大化
  const createdWindow = state.log.createWindow[0];
  assert.equal(createdWindow.focused, false);
  const newWindowId = state.windows.find((w) => w.id !== startup.id).id;
  assert.deepEqual(state.log.updateWindow.find((c) => c.id === newWindowId && c.state), {
    id: newWindowId,
    state: 'maximized',
  });

  // タブは記録順・ピン付きで作る
  const urls = state.log.createTab.map((c) => c.url);
  assert.deepEqual(urls, [
    'https://pin.example/',
    'https://a.example/',
    'https://b.example/',
    'https://c.example/',
    'https://d.example/',
  ]);
  assert.equal(state.log.createTab[0].pinned, true);
  assert.ok(state.log.createTab.every((c) => c.active === false)); // 全部非アクティブで作る

  // アクティブ化は窓ごとに記録された 1 枚だけ
  const activated = state.log.updateTab.filter((c) => c.active === true);
  assert.deepEqual(
    activated.map((c) => state.tabs.get(c.id)?.url),
    ['https://a.example/', 'https://c.example/'],
  );

  // 非アクティブタブ (ピン含む) はロード完了後に discard、アクティブタブは discard しない
  const discardedUrls = state.log.discard.map((entry) => {
    const tab = [...state.tabs.values()].find((t) => t.id === entry.to);
    return tab?.url;
  });
  assert.deepEqual([...discardedUrls].sort(), ['https://b.example/', 'https://d.example/', 'https://pin.example/']);

  // 空のタブ (起動窓の新しいタブ・新規窓の about:blank) は閉じる
  const remainingBlank = [...state.tabs.values()].filter((t) => isBlankStartUrl(t.url));
  assert.equal(remainingBlank.length, 0);

  // フォーカスは記録されたアクティブウィンドウへ
  const focusCall = state.log.updateWindow.find((c) => c.focused === true);
  assert.equal(focusCall.id, newWindowId);
  assert.equal(result.focusedWindowId, newWindowId);
});

test('restoreSession: 一部だけ既存なら残りだけ作り直す', async () => {
  const { state, addWindow } = installChrome();
  const startup = addWindow({ tabs: [{ url: 'https://a/', active: true }] });

  state.storageData[SESSION_KEY] = snapshotOf(
    {
      focused: false,
      state: 'normal',
      left: 1,
      top: 2,
      width: 3,
      height: 4,
      tabs: [{ url: 'https://a/', pinned: false, active: true }], // 全部既存
    },
    {
      focused: true,
      state: 'normal',
      left: 5,
      top: 6,
      width: 7,
      height: 8,
      tabs: [{ url: 'https://b/', pinned: false, active: true }],
    },
  );

  const result = await restoreSession();
  assert.equal(result.restored, true);
  assert.equal(state.log.createWindow.length, 0); // 全部既存の窓は作らない
  assert.deepEqual(state.log.createTab.map((c) => c.url), ['https://b/']);
  // 流用窓では記録されたアクティブタブ (b) だけを前面にする
  const activated = state.log.updateTab
    .filter((c) => c.active === true)
    .map((c) => state.tabs.get(c.id)?.url);
  assert.deepEqual(activated, ['https://b/']);
  assert.equal(state.windows.length, 1);
  assert.equal(startup.id, result.windows[0].windowId);
});

test('restoreSession: 作れない窓 (windows.create 失敗) は飛ばして続ける', async () => {
  const { state, addWindow } = installChrome();
  addWindow({ tabs: [] });
  const originalCreate = chrome.windows.create;
  chrome.windows.create = async () => {
    state.log.createWindow.push({ failed: true });
    return null;
  };

  state.storageData[SESSION_KEY] = snapshotOf(
    {
      focused: false,
      state: 'normal',
      left: 1,
      top: 2,
      width: 3,
      height: 4,
      tabs: [{ url: 'https://first/', active: true }], // 1 窓目 → 流用
    },
    {
      focused: false,
      state: 'normal',
      left: null,
      top: null,
      width: null,
      height: null,
      tabs: [{ url: 'https://second/', active: true }], // 2 窓目 → create 失敗
    },
  );

  const result = await restoreSession();
  assert.equal(result.restored, true);
  assert.deepEqual(state.log.createTab.map((c) => c.url), ['https://first/']);
  assert.equal(result.windows.length, 1);
  chrome.windows.create = originalCreate;
});

// ---- unload ヘルパ ----

test('waitForLoadComplete: 完了済みなら待たずに返す', async () => {
  const { addWindow, addTab } = installChrome();
  const win = addWindow({ tabs: [] });
  const tab = addTab(win.id, 'https://a/');
  tab.status = 'complete';
  assert.equal(await waitForLoadComplete(tab.id, 5, 1), tab.id);
});

test('waitForLoadComplete: about:blank のままなら諦めて null', async () => {
  const { addWindow, addTab } = installChrome();
  const win = addWindow({ tabs: [] });
  const tab = addTab(win.id, 'about:blank');
  tab.status = 'complete';
  assert.equal(await waitForLoadComplete(tab.id, 3, 1), null);
});

test('waitForLoadComplete: 閉じられたタブは null', async () => {
  const { state, addWindow, addTab } = installChrome();
  const win = addWindow({ tabs: [] });
  const tab = addTab(win.id, 'https://a/');
  state.tabs.delete(tab.id);
  assert.equal(await waitForLoadComplete(tab.id, 3, 1), null);
});

test('unloadAfterLoad: アクティブなタブはアンロードしない', async () => {
  const { state, addWindow, addTab } = installChrome();
  const win = addWindow({ tabs: [] });
  const tab = addTab(win.id, 'https://a/');
  tab.active = true;
  assert.equal(await unloadAfterLoad(tab.id, 5, 1), null);
  assert.equal(state.log.discard.length, 0);
});

test('unloadAfterLoad: 完了した非アクティブタブを discard する', async () => {
  const { state, addWindow, addTab } = installChrome();
  const win = addWindow({ tabs: [] });
  const tab = addTab(win.id, 'https://a/');
  const discarded = await unloadAfterLoad(tab.id, 5, 1);
  assert.ok(discarded);
  assert.notEqual(discarded.id, tab.id); // surrogate に差し替わる
  assert.equal(state.log.discard.length, 1);
});

test('unloadAfterLoad: ロードが完了しなければ discard しない', async () => {
  const { state, addWindow, addTab } = installChrome();
  const win = addWindow({ tabs: [] });
  const tab = addTab(win.id, 'https://a/');
  tab.status = 'loading';
  assert.equal(await unloadAfterLoad(tab.id, 3, 1), null);
  assert.equal(state.log.discard.length, 0);
});
