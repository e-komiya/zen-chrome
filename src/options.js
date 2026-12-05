// 設定ページ: chrome.storage.local の設定 (zen.state.v1.settings) を編集する +
// Item 45: Essentials (zen.essentials.v2) の管理と旧パネル Essentials の一回限り移行。
// 旧パネルデータ (pins / essentials) の元 (zen.state.v1) はここからは書き換えない。

import { loadState, saveState } from './lib/store.js';
import {
  loadEssentials,
  addSet,
  deleteSet,
  captureWindowTabs,
  recordDecision,
  pendingV1Sets,
} from './lib/essentials.js';

// タブを開く操作 (openSet / convertSetToPins) は options のコンテキストで直接
// 実行しない。SW で実行させる (SW 側 dedupe の管理印を正しく付けるため)。
// 詳細は background.js の runtime.onMessage ハンドラのコメントを参照。
async function runInWorker(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res?.ok) throw new Error(res?.error || 'バックグラウンドでの処理に失敗しました');
  return res;
}

const $reopen = document.getElementById('reopenOnTabClose');
const $rebind = document.getElementById('rebindPinsOnStartup');
const $restore = document.getElementById('restoreSessionOnStartup');
const $groupUnload = document.getElementById('unloadGroupTabsOnExpand');
const $dedupe = document.getElementById('dedupeFocusExistingTab');
const $status = document.getElementById('status');

const $migration = document.getElementById('migration');
const $migrationList = document.getElementById('migrationList');
const $setList = document.getElementById('setList');
const $newSetName = document.getElementById('newSetName');
const $captureNow = document.getElementById('captureNow');

let statusTimer = null;
function flash(message) {
  $status.textContent = message;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    $status.textContent = '';
  }, 1500);
}

async function onChange() {
  const state = await loadState();
  state.settings.reopenOnTabClose = $reopen.checked;
  state.settings.rebindPinsOnStartup = $rebind.checked;
  state.settings.restoreSessionOnStartup = $restore.checked;
  state.settings.unloadGroupTabsOnExpand = $groupUnload.checked;
  state.settings.dedupeFocusExistingTab = $dedupe.checked;
  await saveState(state);
  flash('保存しました');
}

$reopen.addEventListener('change', onChange);
$rebind.addEventListener('change', onChange);
$restore.addEventListener('change', onChange);
$groupUnload.addEventListener('change', onChange);
$dedupe.addEventListener('change', onChange);

// ---- Essentials: 管理画面 ----

function setRow(set, extra = {}) {
  const li = document.createElement('li');

  const name = document.createElement('div');
  name.textContent = set.name;

  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${set.items.length} 件の URL`;

  const actions = document.createElement('div');
  actions.className = 'actions';

  for (const [label, handler] of Object.entries(extra)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => {
      Promise.resolve(handler()).catch((error) => flash(`失敗: ${error.message}`));
    });
    actions.append(button);
  }

  li.append(name, meta, actions);
  return li;
}

function firstUrlLine(set) {
  const line = document.createElement('div');
  line.className = 'meta';
  line.textContent = set.items.map((item) => item.url).join(' · ');
  return line;
}

async function renderEssentials() {
  const payload = await loadEssentials();
  $setList.replaceChildren();
  for (const set of payload.sets) {
    const li = setRow(set, {
      開く: async () => {
        await runInWorker({ type: 'zen-essentials-open', set });
        flash(`「${set.name}」をタブグループで開きました`);
      },
      'ピンへ変換': async () => {
        await runInWorker({ type: 'zen-essentials-convert', set });
        await deleteSet(set.id);
        flash(`「${set.name}」をピン留めタブに変換しました`);
        await renderEssentials();
      },
      削除: async () => {
        await deleteSet(set.id);
        flash(`「${set.name}」を削除しました`);
        await renderEssentials();
      },
    });
    li.insertBefore(firstUrlLine(set), li.querySelector('.actions'));
    $setList.append(li);
  }
  if (payload.sets.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'セットがありません。「このウィンドウのタブから作成」で作れます。';
    $setList.append(li);
  }
}

$captureNow.addEventListener('click', () => {
  (async () => {
    const name = $newSetName.value.trim() || 'Essentials';
    const items = await captureWindowTabs();
    if (items.length === 0) {
      flash('採れるタブがありません (ピンと内部ページは採りません)');
      return;
    }
    await addSet(name, items);
    $newSetName.value = '';
    flash(`「${name}」に ${items.length} 件を保存しました`);
    await renderEssentials();
  })().catch((error) => flash(`失敗: ${error.message}`));
});

// ---- 旧パネル Essentials: 一回限りの移行パネル ----

async function renderMigration() {
  const pending = await pendingV1Sets();
  $migration.hidden = pending.length === 0;
  $migrationList.replaceChildren();
  for (const v1Set of pending) {
    const li = setRow(v1Set, {
      引き継ぐ: async () => {
        await addSet(v1Set.name, v1Set.items);
        await recordDecision(v1Set.id, 'imported');
        flash(`「${v1Set.name}」を Essentials に引き継ぎました`);
        await render();
      },
      'ピンへ変換': async () => {
        await runInWorker({ type: 'zen-essentials-convert', set: v1Set });
        await recordDecision(v1Set.id, 'pins');
        flash(`「${v1Set.name}」をピン留めタブに変換しました`);
        await render();
      },
      破棄: async () => {
        await recordDecision(v1Set.id, 'discarded');
        flash(`「${v1Set.name}」を破棄扱いにしました (旧データは残っています)`);
        await render();
      },
    });
    li.insertBefore(firstUrlLine(v1Set), li.querySelector('.actions'));
    $migrationList.append(li);
  }
}


async function render() {
  const state = await loadState();
  $reopen.checked = state.settings.reopenOnTabClose;
  $rebind.checked = state.settings.rebindPinsOnStartup;
  $restore.checked = state.settings.restoreSessionOnStartup;
  $groupUnload.checked = state.settings.unloadGroupTabsOnExpand;
  $dedupe.checked = state.settings.dedupeFocusExistingTab;
  await renderEssentials();
  await renderMigration();
}

render();
