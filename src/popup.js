// ポップアップ: 現在のピン留めタブ一覧 + 表示名の編集。
// 編集はインライン (「名前を変更」→ その場の input)。Enter で確定、Escape で取消。
// 確定した表示名は zen.titles.v1 (URL → 名前) に保存され、background が
// document.title への書き込みと維持 (再読込・遷移後の書き戻し) を担う。

import { loadTitleMap, setTitle, removeTitle } from './lib/titles.js';
import { applyTitleToTab } from './lib/title-apply.js';

const $pins = document.getElementById('pins');
const $empty = document.getElementById('empty');
const $status = document.getElementById('status');

let statusTimer = null;
function flash(message) {
  $status.textContent = message;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    $status.textContent = '';
  }, 2000);
}

function makeRow(tab, custom) {
  const li = document.createElement('li');

  const head = document.createElement('div');
  head.className = 'head';

  const name = document.createElement('span');
  name.className = 'name' + (custom ? ' custom' : '');
  name.textContent = custom || tab.title || tab.url;
  name.title = tab.url;

  const actions = document.createElement('div');
  actions.className = 'actions';

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.textContent = '名前を変更';
  edit.setAttribute('aria-label', `${name.textContent} の表示名を変更`);

  const reset = document.createElement('button');
  reset.type = 'button';
  reset.textContent = '戻す';
  reset.setAttribute('aria-label', `${name.textContent} の表示名を既定に戻す`);
  reset.hidden = !custom;
  if (custom) reset.setAttribute('aria-pressed', 'true');

  actions.append(edit, reset);
  head.append(name, actions);
  li.append(head);

  const urlLine = document.createElement('div');
  urlLine.className = 'url';
  urlLine.textContent = tab.url;
  li.append(urlLine);

  // ---- インライン編集 ----
  let editor = null;

  function closeEditor(commit) {
    if (!editor) return;
    const input = editor.querySelector('input');
    const value = input?.value ?? '';
    editor.remove();
    editor = null;
    edit.hidden = false;
    reset.hidden = !custom;
    if (commit) {
      const saved = setTitle(tab.url, value).then(() => value.trim());
      saved
        .then((name2) => {
          if (name2) {
            return applyTitleToTab(tab.id, name2).then((ok) => {
              flash(ok ? '保存しました' : '保存しました (このページは書き換え不可)');
              render();
            });
          }
          flash('名前を空にしました');
          render();
        })
        .catch(() => flash('保存に失敗しました'));
    }
  }

  function openEditor(initial) {
    edit.hidden = true;
    reset.hidden = true;
    editor = document.createElement('div');
    editor.className = 'editor';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = initial;
    input.maxLength = 120;
    input.setAttribute('aria-label', 'ピンの新しい表示名');
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = '保存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    editor.append(input, save, cancel);
    li.append(editor);
    input.focus();
    input.select();
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        closeEditor(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeEditor(false);
        flash('取り消しました');
      }
    });
    save.addEventListener('click', () => closeEditor(true));
    cancel.addEventListener('click', () => {
      closeEditor(false);
      flash('取り消しました');
    });
  }

  edit.addEventListener('click', () => openEditor(custom || tab.title || ''));

  reset.addEventListener('click', () => {
    removeTitle(tab.url)
      .then(() => {
        flash('既定に戻しました (再読込で元に戻ります)');
        render();
      })
      .catch(() => flash('失敗しました'));
  });

  return li;
}

async function render() {
  const [tabs, titles] = await Promise.all([
    chrome.tabs.query({ pinned: true }).catch(() => []),
    loadTitleMap(),
  ]);
  $pins.replaceChildren(...tabs.map((tab) => makeRow(tab, titles[tab.url] ?? null)));
  $empty.hidden = tabs.length > 0;
}

render().catch(() => flash('読み込みに失敗しました'));
