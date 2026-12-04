// 設定ページ: chrome.storage.local の設定 (zen.state.v1.settings) を編集する。
// 旧パネルデータ (pins / essentials) はここからは触らない。

import { loadState, saveState } from './lib/store.js';

const $reopen = document.getElementById('reopenOnTabClose');
const $rebind = document.getElementById('rebindPinsOnStartup');
const $restore = document.getElementById('restoreSessionOnStartup');
const $groupUnload = document.getElementById('unloadGroupTabsOnExpand');
const $dedupe = document.getElementById('dedupeFocusExistingTab');
const $status = document.getElementById('status');

let statusTimer = null;
function flash(message) {
  $status.textContent = message;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    $status.textContent = '';
  }, 1500);
}

async function render() {
  const state = await loadState();
  $reopen.checked = state.settings.reopenOnTabClose;
  $rebind.checked = state.settings.rebindPinsOnStartup;
  $restore.checked = state.settings.restoreSessionOnStartup;
  $groupUnload.checked = state.settings.unloadGroupTabsOnExpand;
  $dedupe.checked = state.settings.dedupeFocusExistingTab;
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
render();
