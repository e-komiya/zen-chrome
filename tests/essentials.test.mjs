// Essentials v2 (lib/essentials.js) の単体テスト (node:test)。
// chrome.* は最小モックで置き換える。実行: npm test (node --test tests/)
// 対象: v2 読み書き / openSet (グループ化+先頭前面+残りアンロード) /
// convertSetToPins (A 退路・pinmap 追跡) / 移行パネルの判定絞り込み。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ESSENTIALS_V2_KEY,
  MIGRATION_KEY,
  loadEssentials,
  addSet,
  deleteSet,
  openSet,
  openSetById,
  convertSetToPins,
  captureWindowTabs,
  isCapturableUrl,
  toV2Set,
  loadMigration,
  recordDecision,
  pendingV1Sets,
} from '../src/lib/essentials.js';

// ---- chrome モック ----

let nextTabId = 100;
let nextGroupId = 500;

function makeTab(over = {}) {
  return {
    id: nextTabId++,
    status: 'complete',
    url: 'https://example.com/',
    pinned: false,
    active: false,
    ...over,
  };
}

function installChrome({
  v2 = null,
  v1 = null,
  migration = null,
  sessionPinMap = null,
  tabs = [],
  windowId = 7,
} = {}) {
  const localStore = new Map();
  if (v2 != null) localStore.set(ESSENTIALS_V2_KEY, v2);
  if (v1 != null) localStore.set('zen.state.v1', v1);
  if (migration != null) localStore.set(MIGRATION_KEY, migration);

  const sessionStore = new Map();
  if (sessionPinMap != null) sessionStore.set('zen.pinned.v1', sessionPinMap);

  const tabById = new Map(tabs.map((t) => [t.id, { ...t }]));
  const log = { created: [], grouped: [], groupUpdates: [], discarded: [], focused: [] };

  globalThis.chrome = {
    runtime: { id: 'test' },
    tabs: {
      get: async (id) => tabById.get(id) ?? null,
      query: async (q = {}) => [...tabById.values()].filter((t) => q.windowId == null || t.windowId === q.windowId),
      create: async (props) => {
        const tab = makeTab({ windowId, ...props });
        tabById.set(tab.id, tab);
        log.created.push({ id: tab.id, ...props });
        return { ...tab };
      },
      group: async ({ tabIds }) => {
        const groupId = nextGroupId++;
        for (const id of tabIds) {
          const tab = tabById.get(id);
          if (tab) tab.groupId = groupId;
        }
        log.grouped.push({ groupId, tabIds: [...tabIds] });
        return groupId;
      },
      discard: async (id) => {
        const tab = tabById.get(id);
        if (!tab) throw new Error('no tab');
        const surrogate = { ...tab, id: nextTabId++, discarded: true };
        tabById.delete(id);
        tabById.set(surrogate.id, surrogate);
        log.discarded.push(id);
        return surrogate;
      },
    },
    tabGroups: {
      update: async (groupId, props) => {
        log.groupUpdates.push({ groupId, ...props });
        return { id: groupId, ...props };
      },
    },
    windows: {
      getLastFocused: async () => {
        log.focused.push(windowId);
        return { id: windowId };
      },
    },
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === 'string') return localStore.has(key) ? { [key]: localStore.get(key) } : {};
          const out = {};
          for (const k of key ?? []) if (localStore.has(k)) out[k] = localStore.get(k);
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) localStore.set(k, v);
        },
      },
      session: {
        get: async (key) => (sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}),
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
        },
      },
    },
  };
  return { log, localStore, sessionStore, tabById };
}

const SET = {
  id: 'set-1',
  name: '仕事',
  items: [
    { url: 'https://a.example/', title: 'A', favIconUrl: '' },
    { url: 'https://b.example/', title: 'B', favIconUrl: '' },
    { url: 'https://c.example/', title: 'C', favIconUrl: '' },
  ],
  createdAt: 1,
  updatedAt: 1,
};

// ---- v2 の読み書き ----

test('loadEssentials: 空のストレージでは空セット一覧', async () => {
  installChrome();
  const payload = await loadEssentials();
  assert.deepEqual(payload, { version: 2, sets: [] });
});

test('addSet + loadEssentials: 追加したセットが往復する (名前は trim され、壊れたアイテムは除外)', async () => {
  const { localStore } = installChrome();
  const added = await addSet('  仕事  ', [
    { url: 'https://a.example/' },
    { title: 'タイトルだけ (URL 無し)' },
    { url: 'https://b.example/', title: 'B' },
  ]);
  assert.equal(added.name, '仕事');
  const payload = await loadEssentials();
  assert.equal(payload.sets.length, 1);
  assert.equal(payload.sets[0].items.length, 2); // URL の無いアイテムは落ちる
  assert.deepEqual(
    localStore.get(ESSENTIALS_V2_KEY).sets[0].items.map((i) => i.url),
    ['https://a.example/', 'https://b.example/'],
  );
});

test('deleteSet: 指定 id だけ消える', async () => {
  installChrome({ v2: { version: 2, sets: [SET, { ...SET, id: 'set-2', name: '私' }] } });
  assert.equal(await deleteSet('set-2'), true);
  const payload = await loadEssentials();
  assert.equal(payload.sets.length, 1);
  assert.equal(payload.sets[0].id, 'set-1');
  assert.equal(await deleteSet('nope'), false);
});

// ---- openSet (B 主軸) ----

test('openSet: 先頭 1 枚だけ前面・全員をセット名のグループへ・残りはロード完了後にアンロード', async () => {
  const { log } = installChrome();
  const result = await openSet(SET);
  assert.equal(result.tabIds.length, 3);
  // 先頭だけ active
  assert.deepEqual(
    log.created.map((c) => c.active),
    [true, false, false],
  );
  // 全員を 1 グループへ (作成順)
  assert.equal(log.grouped.length, 1);
  assert.deepEqual(log.grouped[0].tabIds, result.tabIds);
  // グループ名 = セット名
  assert.equal(log.groupUpdates.length, 1);
  assert.equal(log.groupUpdates[0].title, '仕事');
  // 先頭以外の 2 枚がアンロードされた
  assert.equal(log.discarded.length, 2);
  assert.equal(result.unloaded.length, 2);
  // 拡張が開いたタブは dedupe 抑制 (markExtensionManaged) が効いている:
  // (モックの storage.session に管理対象として記録されるわけではないが、
  //  openSet が例外なく完了することで統合を確認)
});

test('openSet: 空セットは例外', async () => {
  installChrome();
  await assert.rejects(() => openSet({ ...SET, items: [] }), /空です/);
});

test('openSetById: id で開く。無ければ null', async () => {
  installChrome({ v2: { version: 2, sets: [SET] } });
  const result = await openSetById('set-1');
  assert.equal(result.tabIds.length, 3);
  assert.equal(await openSetById('nope'), null);
});

test('openSet: windowId 未指定なら最後のフォーカスウィンドウに開く', async () => {
  const { log } = installChrome({ windowId: 42 });
  await openSet(SET);
  assert.equal(log.focused.length, 1);
  assert.ok(log.created.every((c) => c.windowId === 42));
});

// ---- convertSetToPins (A 退路) ----

test('convertSetToPins: 全アイテムをピンで開き、pinmap に追跡を登録し、アンロードする', async () => {
  const { log, sessionStore } = installChrome();
  const pinned = await convertSetToPins(SET);
  assert.equal(pinned.length, 3);
  assert.ok(log.created.every((c) => c.pinned === true && c.active === false));
  // pinmap (zen.pinned.v1・storage.session) に 3 件登録
  const map = sessionStore.get('zen.pinned.v1');
  assert.equal(Object.keys(map).length, 3);
  // discard は surrogate に ID を差し替える → 戻り値は discard 後の ID
  assert.equal(log.discarded.length, 3);
  for (const id of pinned) assert.notEqual(log.discarded.includes(id), true);
});

test('convertSetToPins: ロードが commit しないタブはアンロードを諦めて残す', async () => {
  const { log } = installChrome();
  const originalGet = globalThis.chrome.tabs.get;
  const realSetTimeout = globalThis.setTimeout;
  // ポールを即時化してテストを速くする (60 回ポールでも一瞬で回る)
  globalThis.setTimeout = (fn) => realSetTimeout(fn, 0);
  globalThis.chrome.tabs.get = async (id) => {
    const tab = await originalGet(id);
    if (tab && tab.url === 'https://b.example/') return { ...tab, status: 'loading' }; // commit しない
    return tab;
  };
  try {
    const pinned = await convertSetToPins(SET);
    assert.equal(pinned.length, 3);
    assert.equal(log.discarded.length, 2); // b.example は discard しない
  } finally {
    globalThis.chrome.tabs.get = originalGet;
    globalThis.setTimeout = realSetTimeout;
  }
});

// ---- 現在のウィンドウからセットを作る ----

test('isCapturableUrl: http(s)/file だけ。chrome-extension・内部ページは除外', () => {
  assert.equal(isCapturableUrl('https://a/'), true);
  assert.equal(isCapturableUrl('http://a/'), true);
  assert.equal(isCapturableUrl('file:///tmp/x.html'), true);
  assert.equal(isCapturableUrl('chrome-extension://abc/popup.html'), false);
  assert.equal(isCapturableUrl('chrome://settings/'), false);
  assert.equal(isCapturableUrl('about:blank'), false);
  assert.equal(isCapturableUrl(''), false);
});

test('captureWindowTabs: ピンと非 http(s)/file を除いたタブを採る', async () => {
  installChrome({
    windowId: 9,
    tabs: [
      makeTab({ id: 1, windowId: 9, url: 'https://a.example/', title: 'A', pinned: false }),
      makeTab({ id: 2, windowId: 9, url: 'https://b.example/', title: 'B', pinned: true }), // ピンは除外
      makeTab({ id: 3, windowId: 9, url: 'chrome-extension://x/options.html', pinned: false }), // 拡張ページ除外
      makeTab({ id: 4, windowId: 9, url: 'https://c.example/', title: 'C', favIconUrl: 'https://c/f.png' }),
    ],
  });
  const items = await captureWindowTabs(9);
  assert.deepEqual(
    items.map((i) => i.url),
    ['https://a.example/', 'https://c.example/'],
  );
  assert.equal(items[1].favIconUrl, 'https://c/f.png');
});

// ---- v1 移行 ----

test('toV2Set: v1 セットを v2 スキーマに寄せる (URL の無いセットは null)', () => {
  const v2 = toV2Set({ id: 'v1a', name: '  朝  ', items: [{ url: 'https://a/' }], createdAt: 'x' });
  assert.equal(v2.id, 'v1a');
  assert.equal(v2.name, '朝');
  assert.equal(Number.isFinite(v2.createdAt), true);
  assert.equal(toV2Set({ name: '空', items: [] }), null);
  assert.equal(toV2Set(null), null);
});

test('pendingV1Sets: 判定済みのセットは出ない。v1 は書き換えない', async () => {
  const v1 = {
    version: 1,
    pins: [],
    settings: {},
    essentials: [
      { id: 'v1a', name: '朝', items: [{ url: 'https://a/' }] },
      { id: 'v1b', name: '夜', items: [{ url: 'https://b/' }] },
    ],
  };
  const { localStore } = installChrome({ v1, migration: { decisions: { v1b: 'discarded' } } });
  const pending = await pendingV1Sets();
  assert.deepEqual(
    pending.map((s) => s.id),
    ['v1a'],
  );
  await recordDecision('v1a', 'imported');
  assert.deepEqual((await pendingV1Sets()).map((s) => s.id), []);
  // zen.state.v1 は無変更
  assert.equal(localStore.get('zen.state.v1'), v1);
});

test('loadMigration: 未記録なら空の decisions', async () => {
  installChrome();
  assert.deepEqual(await loadMigration(), { decisions: {} });
});

test('recordDecision: 未対応の判定は例外', async () => {
  installChrome();
  await assert.rejects(() => recordDecision('x', 'maybe'), /未対応/);
});
