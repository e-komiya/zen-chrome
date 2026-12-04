// 重複オープン防止 (lib/dedupe.js) の単体テスト (node:test)。
// chrome.* は最小モックで置き換える。実行: npm test (node --test tests/)

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeUrlForCompare,
  findExistingTab,
  maybeDedupeNewTab,
  markExtensionManaged,
  suppressDedupe,
  noteTabCreatedById,
  isPendingNewTab,
  stopTrackingNewTab,
  noteTabRemoved,
} from '../src/lib/dedupe.js';

// ---- chrome モック ----

function installChrome({ tabs = [], settings = {}, pinMap = {} } = {}) {
  const tabById = new Map(tabs.map((t) => [t.id, { ...t }]));
  const log = { activated: [], focused: [], removed: [] };
  globalThis.chrome = {
    tabs: {
      get: async (id) => tabById.get(id) ?? null,
      query: async () => [...tabById.values()].map((t) => ({ ...t })),
      update: async (id, props) => {
        const tab = tabById.get(id);
        if (!tab) throw new Error('no tab');
        Object.assign(tab, props);
        log.activated.push(id);
        return tab;
      },
      remove: async (id) => {
        if (!tabById.has(id)) throw new Error('no tab');
        tabById.delete(id);
        log.removed.push(id);
      },
    },
    windows: {
      update: async (id, props) => {
        log.focused.push(id);
        return { id, ...props };
      },
    },
    storage: {
      local: {
        get: async (key) => ({ [key]: { version: 1, pins: [], essentials: [], settings } }),
      },
      session: {
        get: async (key) => ({ [key]: pinMap }),
      },
    },
  };
  return { tabById, log };
}

function tab(id, { url = 'https://example.com/a', windowId = 1, pinned = false, active = false } = {}) {
  return { id, url, windowId, pinned, active };
}

// ---- normalizeUrlForCompare ----

test('normalizeUrlForCompare: http/https/file はフラグメントを落として正規化', () => {
  assert.equal(normalizeUrlForCompare('https://example.com/a'), 'https://example.com/a');
  assert.equal(normalizeUrlForCompare('https://example.com/a#sec'), 'https://example.com/a');
  assert.equal(normalizeUrlForCompare('https://example.com/a?q=1#frag'), 'https://example.com/a?q=1');
  assert.equal(normalizeUrlForCompare('http://example.com/'), 'http://example.com/');
  assert.equal(normalizeUrlForCompare('file:///home/x/readme.md'), 'file:///home/x/readme.md');
});

test('normalizeUrlForCompare: 内部ページ・非対応スキームは null', () => {
  assert.equal(normalizeUrlForCompare('chrome://newtab/'), null);
  assert.equal(normalizeUrlForCompare('chrome-extension://abc/popup.html'), null);
  assert.equal(normalizeUrlForCompare('about:blank'), null);
  assert.equal(normalizeUrlForCompare('devtools://devtools/bundled/inspector.html'), null);
  assert.equal(normalizeUrlForCompare('view-source:https://example.com/'), null);
  assert.equal(normalizeUrlForCompare('data:text/html,hi'), null);
  assert.equal(normalizeUrlForCompare('blob:https://example.com/uuid'), null);
  assert.equal(normalizeUrlForCompare(''), null);
  assert.equal(normalizeUrlForCompare(null), null);
  assert.equal(normalizeUrlForCompare(':::: not a url'), null);
});

// ---- findExistingTab ----

test('findExistingTab: クエリまで完全一致・フラグメント差は同一視', () => {
  const tabs = [tab(1), tab(2, { url: 'https://example.com/a#top' }), tab(3, { url: 'https://example.com/b' })];
  assert.equal(findExistingTab(tabs, 99, 'https://example.com/a').id, 1);
  assert.equal(findExistingTab(tabs, 99, 'https://example.com/a?q=1'), null); // クエリ違いは不一致
  assert.equal(findExistingTab(tabs, 99, null), null);
});

test('findExistingTab: 自分自身は候補にならない・同一ウィンドウを優先', () => {
  const tabs = [
    tab(1, { url: 'https://example.com/a', windowId: 1 }),
    tab(2, { url: 'https://example.com/a', windowId: 2 }),
    tab(50, { url: 'https://example.com/a', windowId: 2 }),
  ];
  const hit = findExistingTab(tabs, 50, 'https://example.com/a');
  assert.equal(hit.id, 2); // 別ウィンドウより同一ウィンドウ (id=2) を優先
  // 自分以外に一致がなければ寄せない
  assert.equal(findExistingTab([tab(9, { url: 'https://example.com/a' })], 9, 'https://example.com/a'), null);
  assert.equal(findExistingTab(tabs, 3, 'https://example.com/zzz'), null);
});

test('findExistingTab: ピン留めタブは候補になる (フォーカスは許す)', () => {
  const tabs = [tab(7, { url: 'https://example.com/a', pinned: true })];
  assert.equal(findExistingTab(tabs, 99, 'https://example.com/a').id, 7);
});

// ---- maybeDedupeNewTab ----

test('maybeDedupeNewTab: 重複なら既存を前面化して新規を閉じる', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a', windowId: 5 }), tab(2, { url: 'https://example.com/a', windowId: 1 })],
    settings: { dedupeFocusExistingTab: true },
  });
  const moved = await maybeDedupeNewTab(2, 'https://example.com/a#x');
  assert.equal(moved, true);
  assert.deepEqual(log.activated, [1]);
  assert.deepEqual(log.focused, [5]); // 別ウィンドウなら前面化
  assert.deepEqual(log.removed, [2]); // 閉じるのは新しく開いた方だけ
});

test('maybeDedupeNewTab: 同一ウィンドウなら windows.update しない', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a', windowId: 5 }), tab(2, { url: 'https://example.com/a', windowId: 5 })],
    settings: { dedupeFocusExistingTab: true },
  });
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), true);
  assert.deepEqual(log.focused, []);
});

test('maybeDedupeNewTab: 重複がなければ何もしない', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/b' }), tab(2, { url: 'https://example.com/a' })],
    settings: { dedupeFocusExistingTab: true },
  });
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
});

test('maybeDedupeNewTab: 設定オフなら何もしない', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a' }), tab(2, { url: 'https://example.com/a' })],
    settings: { dedupeFocusExistingTab: false },
  });
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
});

test('maybeDedupeNewTab: 内部ページは対象外', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'chrome://newtab/' }), tab(2, { url: 'chrome://newtab/' })],
    settings: { dedupeFocusExistingTab: true },
  });
  assert.equal(await maybeDedupeNewTab(2, 'chrome://newtab/'), false);
  assert.deepEqual(log.removed, []);
});

test('maybeDedupeNewTab: 新しい方がピン留めなら閉じない', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a' }), tab(2, { url: 'https://example.com/a', pinned: true })],
    settings: { dedupeFocusExistingTab: true },
  });
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
});

test('maybeDedupeNewTab: pinmap 管理タブ (拡張の裏再オープン) は対象外', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a' }), tab(2, { url: 'https://example.com/a' })],
    settings: { dedupeFocusExistingTab: true },
    pinMap: { 2: 'https://example.com/a' },
  });
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
});

test('maybeDedupeNewTab: 拡張が作ったタブ (markExtensionManaged) は対象外', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a' }), tab(2, { url: 'https://example.com/a' })],
    settings: { dedupeFocusExistingTab: true },
  });
  markExtensionManaged(2);
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
  noteTabRemoved(2); // 後片付け (次テストに持ち越さない)
});

test('maybeDedupeNewTab: suppressDedupe 中は何もしない', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a' }), tab(2, { url: 'https://example.com/a' })],
    settings: { dedupeFocusExistingTab: true },
  });
  suppressDedupe(1000);
  assert.equal(await maybeDedupeNewTab(2, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
});

test('maybeDedupeNewTab: タブが既に消えていたら静かに何もしない', async () => {
  const { log } = installChrome({
    tabs: [tab(1, { url: 'https://example.com/a' })],
    settings: { dedupeFocusExistingTab: true },
  });
  assert.equal(await maybeDedupeNewTab(999, 'https://example.com/a'), false);
  assert.deepEqual(log.removed, []);
});

test('追跡ライフサイクル: noteTabCreatedById → stopTrackingNewTab / noteTabRemoved', () => {
  noteTabCreatedById(42);
  assert.equal(isPendingNewTab(42), true);
  stopTrackingNewTab(42); // URL commit 完了
  assert.equal(isPendingNewTab(42), false);
  noteTabCreatedById(43);
  noteTabRemoved(43); // タブを閉じた
  assert.equal(isPendingNewTab(43), false);
});
