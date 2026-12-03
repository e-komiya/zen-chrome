// ピン表示名 (titles / title-apply) の単体テスト (node:test)。
// chrome.* は最小のモックで置き換える。実行: npm test (node --test tests/)

import test from 'node:test';
import assert from 'node:assert/strict';

import { TITLES_KEY, normalizeTitleMap, loadTitleMap, setTitle, getTitle, removeTitle } from '../src/lib/titles.js';
import { shouldApplyTitle, applyTitlesToPinnedTabs } from '../src/lib/title-apply.js';

// ---- chrome モック ----

function installChrome() {
  const state = {
    storageData: {},
    tabs: [],
    executed: [],
  };
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => {
          const out = {};
          if (key === TITLES_KEY && TITLES_KEY in state.storageData) out[TITLES_KEY] = state.storageData[TITLES_KEY];
          return out;
        },
        set: async (payload) => {
          Object.assign(state.storageData, payload);
        },
      },
    },
    tabs: {
      query: async () => state.tabs,
    },
    scripting: {
      executeScript: async (injection) => {
        state.executed.push({ tabId: injection.target.tabId, args: injection.args });
        return [{ result: null }];
      },
    },
  };
  return state;
}

// ---- titles.js ----

test('normalizeTitleMap: 文字列のみ・空キー/空名は落とし、前後空白を詰める', () => {
  const map = normalizeTitleMap({
    'https://a.example/': '  名前  ',
    'https://b.example/': '',
    '': 'x',
    'https://c.example/': 123,
    'https://d.example/': null,
    'https://e.example/': 'y'.repeat(200),
  });
  assert.deepEqual(Object.keys(map).sort(), ['https://a.example/', 'https://e.example/']);
  assert.equal(map['https://a.example/'], '名前');
  assert.equal(map['https://e.example/'].length, 120); // 長さ上限
});

test('normalizeTitleMap: 配列や null は空マップに寄せる (例外にしない)', () => {
  assert.deepEqual(normalizeTitleMap(null), {});
  assert.deepEqual(normalizeTitleMap([1, 2]), {});
  assert.deepEqual(normalizeTitleMap('str'), {});
});

test('setTitle / getTitle / removeTitle: 保存と削除の往復', async () => {
  const state = installChrome();
  await setTitle('https://a.example/', '表示名A');
  assert.equal(await getTitle('https://a.example/'), '表示名A');
  assert.equal(await getTitle('https://b.example/'), null);

  // 空文字は「削除」と同じ
  await setTitle('https://a.example/', '');
  assert.equal(await getTitle('https://a.example/'), null);
  assert.equal(Object.keys((await loadTitleMap())).length, 0);

  await setTitle('https://a.example/', 'A');
  await setTitle('https://b.example/', 'B');
  await removeTitle('https://a.example/');
  assert.equal(await getTitle('https://a.example/'), null);
  assert.equal(await getTitle('https://b.example/'), 'B');
  // 存在しないキーの削除でも例外にしない
  await removeTitle('https://none.example/');
  assert.equal(state.storageData[TITLES_KEY]['https://b.example/'], 'B');
});

// ---- title-apply.js ----

test('shouldApplyTitle: ピン・ロード済み・名前登録済み・タイトル不一致のときのみ true', () => {
  const titles = { 'https://a.example/': 'カスタム名' };
  const base = { id: 1, url: 'https://a.example/', status: 'complete', discarded: false, pinned: true, title: '本来のタイトル' };
  assert.equal(shouldApplyTitle(base, titles), true);
  assert.equal(shouldApplyTitle({ ...base, pinned: false }, titles), false); // 非ピン
  assert.equal(shouldApplyTitle({ ...base, status: 'loading' }, titles), false); // ロード中
  assert.equal(shouldApplyTitle({ ...base, discarded: true }, titles), false); // アンロード済み
  assert.equal(shouldApplyTitle({ ...base, url: 'https://other.example/' }, titles), false); // 名前未登録
  assert.equal(shouldApplyTitle({ ...base, title: 'カスタム名' }, titles), false); // 適用済み (無限ループ防止)
  assert.equal(shouldApplyTitle({ ...base, url: '' }, titles), false);
  assert.equal(shouldApplyTitle(null, titles), false);
});

test('applyTitlesToPinnedTabs: 該当するピンだけに executeScript が飛ぶ', async () => {
  const state = installChrome();
  await setTitle('https://a.example/', '名前A');
  await setTitle('https://c.example/', '名前C');
  state.tabs = [
    { id: 11, pinned: true, url: 'https://a.example/', status: 'complete', discarded: false, title: 'サイトA' },
    { id: 12, pinned: true, url: 'https://b.example/', status: 'complete', discarded: false, title: 'サイトB' }, // 名前なし
    { id: 13, pinned: true, url: 'https://c.example/', status: 'complete', discarded: false, title: '名前C' }, // 適用済み
    { id: 14, pinned: false, url: 'https://a.example/', status: 'complete', discarded: false, title: 'サイトA' }, // 非ピン
    { id: 15, pinned: true, url: 'https://a.example/', status: 'complete', discarded: true, title: 'サイトA' }, // アンロード済み
  ];
  const applied = await applyTitlesToPinnedTabs();
  assert.equal(applied, 1);
  assert.equal(state.executed.length, 1);
  assert.equal(state.executed[0].tabId, 11);
  assert.deepEqual(state.executed[0].args, ['名前A']);
});

test('applyTitlesToPinnedTabs: 名前が一つもなければ何もしない', async () => {
  const state = installChrome();
  state.tabs = [
    { id: 21, pinned: true, url: 'https://a.example/', status: 'complete', discarded: false, title: 'A' },
  ];
  const applied = await applyTitlesToPinnedTabs();
  assert.equal(applied, 0);
  assert.equal(state.executed.length, 0);
});

test('applyTitleToTab: executeScript が失敗したら false (例外にしない)', async () => {
  installChrome();
  globalThis.chrome.scripting.executeScript = async () => {
    throw new Error('cannot access contents of the page');
  };
  const { applyTitleToTab } = await import('../src/lib/title-apply.js');
  assert.equal(await applyTitleToTab(1, 'x'), false);
  assert.equal(await applyTitleToTab(1, ''), false);
  assert.equal(await applyTitleToTab(null, 'x'), false);
});
