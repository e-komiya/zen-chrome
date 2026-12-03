// タブグループ展開アンロード化 (lib/group-unload.js) の単体テスト (node:test)。
// chrome.* は最小のモックで置き換える。実行: npm test (node --test tests/)

import test from 'node:test';
import assert from 'node:assert/strict';

import { unloadExpandedGroup, isExpansionTransition } from '../src/lib/group-unload.js';

// ---- chrome モック ----

function installChrome(tabs) {
  const discarded = [];
  const tabById = new Map(tabs.map((t) => [t.id, { ...t }]));
  globalThis.chrome = {
    tabs: {
      query: async () => [...tabById.values()],
      get: async (id) => tabById.get(id) ?? null,
      discard: async (id) => {
        const tab = tabById.get(id);
        if (!tab || tab.active) throw new Error('cannot discard');
        discarded.push(id);
        const surrogate = { id: 1000 + discarded.length };
        tabById.delete(id);
        tabById.set(surrogate.id, { ...tab, ...surrogate, discarded: true });
        return tabById.get(surrogate.id);
      },
    },
  };
  return { discarded, tabById };
}

function tab(id, { active = false, discarded = false, groupId = 7, url = 'https://example.com/' } = {}) {
  return { id, active, discarded, groupId, pinned: false, status: 'complete', url, windowId: 1 };
}

test('unloadExpandedGroup: 非アクティブタブだけアンロードし、アクティブは残す', async () => {
  const { discarded } = installChrome([
    tab(1, { active: true }),
    tab(2),
    tab(3),
  ]);
  const unloaded = await unloadExpandedGroup(7);
  assert.deepEqual(discarded, [2, 3]);
  assert.equal(unloaded.length, 2);
  assert.ok(unloaded.every((t) => t.discarded));
});

test('unloadExpandedGroup: 1枚だけのグループ (そのタブがアクティブ) は何もしない', async () => {
  const { discarded } = installChrome([tab(1, { active: true })]);
  const unloaded = await unloadExpandedGroup(7);
  assert.deepEqual(discarded, []);
  assert.deepEqual(unloaded, []);
});

test('unloadExpandedGroup: 既にアンロード済みのタブは除外する', async () => {
  const { discarded } = installChrome([
    tab(1, { active: true }),
    tab(2, { discarded: true }),
    tab(3),
  ]);
  const unloaded = await unloadExpandedGroup(7);
  assert.deepEqual(discarded, [3]);
  assert.equal(unloaded.length, 1);
});

test('unloadExpandedGroup: 待機中に閉じたタブは諦めて、残りは続ける', async () => {
  const { discarded, tabById } = installChrome([
    tab(1, { active: true }),
    tab(2),
    tab(3),
  ]);
  tabById.get(2).status = 'loading'; // ロード完了しない
  const realGet = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async (id) => {
    if (id === 2) return null; // 閉じたとみなす
    return realGet(id);
  };
  const unloaded = await unloadExpandedGroup(7);
  assert.deepEqual(discarded, [3]); // 2 は諦め、3 は処理
  assert.equal(unloaded.length, 1);
});

test('unloadExpandedGroup: query が失敗しても例外にしない', async () => {
  globalThis.chrome = {
    tabs: {
      query: async () => { throw new Error('boom'); },
    },
  };
  const unloaded = await unloadExpandedGroup(7);
  assert.deepEqual(unloaded, []);
});

test('unloadExpandedGroup: groupId 不正なら何もしない', async () => {
  const { discarded } = installChrome([tab(1, { active: true })]);
  assert.deepEqual(await unloadExpandedGroup(undefined), []);
  assert.deepEqual(await unloadExpandedGroup('x'), []);
  assert.deepEqual(discarded, []);
});

test('isExpansionTransition: 遷移判定', () => {
  const group = { id: 7, collapsed: false };
  assert.equal(isExpansionTransition(undefined, group), true, 'onCreated での展開済み作成');
  assert.equal(isExpansionTransition(true, group), true, '折りたたみ → 展開');
  assert.equal(isExpansionTransition(false, group), false, '展開済みのままの更新 (名前変更など)');
  assert.equal(isExpansionTransition(true, { id: 7, collapsed: true }), false, '折りたたみ方向');
  assert.equal(isExpansionTransition(undefined, { id: 7, collapsed: true }), false, '作成時に折りたたまれている');
  assert.equal(isExpansionTransition(true, null), false, 'グループなし');
  assert.equal(isExpansionTransition(true, { collapsed: false }), false, 'id なし');
});
