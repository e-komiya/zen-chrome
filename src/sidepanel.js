// サイドパネル本体。状態はすべて chrome.storage.local にあり、
// ここは「表示 + 編集して保存」だけを行う（状態の持ち主は store.js）。
// 「開いているか」の判定はタブ ID の対応表 (lib/tabmap.js, storage.session) で行う。
// URL 一致だと、開いたタブが遷移した瞬間に「開いていない」扱いになり
// 二重にタブを作ってしまうため。

import {
  DEFAULT_SETTINGS,
  hostOf,
  isPinnableUrl,
  loadState,
  newId,
  normalizeUrl,
  saveState,
  watchState,
} from './lib/store.js';
import { aliveTabMap, watchTabMap } from './lib/tabmap.js';
import { attachReorder } from './lib/reorder.js';

const els = {
  pins: document.getElementById('pins'),
  pinsEmpty: document.getElementById('pins-empty'),
  pinsCount: document.getElementById('pins-count'),
  essentials: document.getElementById('essentials'),
  essentialsEmpty: document.getElementById('essentials-empty'),
  pinCurrent: document.getElementById('pin-current'),
  saveEssentials: document.getElementById('save-essentials'),
  essDialog: document.getElementById('essentials-dialog'),
  essForm: document.getElementById('essentials-form'),
  essName: document.getElementById('essentials-name'),
  confirmDialog: document.getElementById('confirm-dialog'),
  confirmMessage: document.getElementById('confirm-message'),
  restoreToggle: document.getElementById('restore-toggle'),
  reopenToggle: document.getElementById('reopen-toggle'),
  toast: document.getElementById('toast'),
};

let state = { version: 1, pins: [], essentials: [], settings: { ...DEFAULT_SETTINGS } };
// 正規化 URL → 開いているタブ ID（対応表ベース。遷移しても外れない）
let openTabsByMap = new Map();

function announce(message) {
  els.toast.textContent = '';
  // 少し遅らせないと、同じ文言が続いたときに読み上げが発火しない
  setTimeout(() => {
    els.toast.textContent = message;
  }, 30);
}

async function persist(next) {
  state = await saveState(next);
  render();
}

// ---- 描画 ----

function faviconNode(url, favIconUrl) {
  const wrap = document.createElement('span');
  wrap.className = 'favicon-wrap';

  const useFallback = () => {
    wrap.replaceChildren(monogramNode(url));
  };

  if (favIconUrl && /^(https?|data):/.test(favIconUrl)) {
    const img = document.createElement('img');
    img.className = 'favicon';
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = favIconUrl;
    img.addEventListener('error', useFallback, { once: true });
    wrap.append(img);
  } else {
    useFallback();
  }
  return wrap;
}

function monogramNode(url) {
  const host = hostOf(url);
  const span = document.createElement('span');
  span.className = 'favicon';
  span.setAttribute('aria-hidden', 'true');
  span.style.display = 'grid';
  span.style.placeItems = 'center';
  span.style.background = 'var(--accent-soft)';
  span.style.color = 'var(--accent)';
  span.style.fontSize = '9px';
  span.style.fontWeight = '600';
  span.style.textTransform = 'uppercase';
  span.textContent = (host.replace(/^www\./, '')[0] ?? '?').toUpperCase();
  return span;
}

/** 1 行 = ファビコン + タイトル + 補助情報。クリックで開閉、中クリックで固定 URL へ戻す。 */
function buildRow({ url, title, favIconUrl, id, opened, onOpen, onReset }) {
  const li = document.createElement('li');
  li.className = 'row';
  if (id) li.dataset.id = id;
  if (opened) li.classList.add('is-open');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'body pin-open';
  button.title = url;

  const label = document.createElement('span');
  label.className = 'label';
  const titleEl = document.createElement('span');
  titleEl.className = 'title';
  titleEl.textContent = title || url;
  const hostEl = document.createElement('span');
  hostEl.className = 'host';
  hostEl.textContent = hostOf(url);
  label.append(titleEl, hostEl);

  const dot = document.createElement('span');
  dot.className = 'open-dot';
  dot.setAttribute('aria-hidden', 'true');

  button.append(faviconNode(url, favIconUrl), label, dot);
  button.addEventListener('click', onOpen);
  // 中クリック = Zen のリセット相当: 対応タブを固定 URL へ戻す
  if (onReset) {
    button.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      onReset();
    });
  }
  li.append(button);
  return li;
}

function renderPins() {
  const fragment = document.createDocumentFragment();

  for (const pin of state.pins) {
    const li = buildRow({
      url: pin.url,
      title: pin.title,
      favIconUrl: pin.favIconUrl,
      id: pin.id,
      opened: openTabsByMap.has(pin.url),
      onOpen: () => openOrClose(pin.url),
      onReset: () => resetToPinnedUrl(pin.url, pin.title),
    });

    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'drag-handle';
    handle.setAttribute('aria-pressed', 'false');
    handle.setAttribute('aria-label', `${pin.title} を並べ替え`);
    handle.title = 'ドラッグで並べ替え / Space で掴む';
    handle.innerHTML = '<svg width="8" height="14" viewBox="0 0 8 14" aria-hidden="true" fill="currentColor"><circle cx="2" cy="2" r="1.1"/><circle cx="6" cy="2" r="1.1"/><circle cx="2" cy="7" r="1.1"/><circle cx="6" cy="7" r="1.1"/><circle cx="2" cy="12" r="1.1"/><circle cx="6" cy="12" r="1.1"/></svg>';
    li.prepend(handle);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-btn';
    remove.textContent = '×';
    remove.title = 'ピンを外す';
    remove.setAttribute('aria-label', `${pin.title} のピンを外す`);
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      unpin(pin.id);
    });
    // 行の body は <button> なので、削除ボタンは入れ子にせず li の兄弟に置く
    li.append(remove);

    fragment.append(li);
  }

  els.pins.replaceChildren(fragment);
  els.pinsCount.textContent = state.pins.length ? String(state.pins.length) : '';
  els.pinsEmpty.hidden = state.pins.length > 0;
}

function renderEssentials() {
  const fragment = document.createDocumentFragment();

  for (const set of state.essentials) {
    const group = document.createElement('li');
    group.className = 'ess-set';

    const head = document.createElement('div');
    head.className = 'ess-head';

    const nameBtn = document.createElement('button');
    nameBtn.type = 'button';
    nameBtn.className = 'ess-name';
    nameBtn.title = `${set.items.length} 個のタブをまとめて開く`;
    const nameTitle = document.createElement('span');
    nameTitle.className = 'title';
    nameTitle.textContent = set.name;
    const nameMeta = document.createElement('span');
    nameMeta.className = 'host';
    nameMeta.textContent = `${set.items.length} タブ`;
    nameBtn.append(nameTitle, nameMeta);
    nameBtn.addEventListener('click', () => openSet(set));

    const actions = document.createElement('div');
    actions.className = 'ess-actions';

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-btn';
    remove.textContent = '×';
    remove.title = 'Essentials を削除';
    remove.setAttribute('aria-label', `${set.name} を削除`);
    remove.addEventListener('click', async () => {
      const ok = await confirmDelete(set.name);
      if (!ok) return;
      await persist({
        ...state,
        essentials: state.essentials.filter((item) => item.id !== set.id),
      });
      announce(`${set.name} を削除しました`);
    });

    actions.append(remove);

    const items = document.createElement('ul');
    items.className = 'ess-items';
    for (const entry of set.items) {
      items.append(
        buildRow({
          url: entry.url,
          title: entry.title,
          favIconUrl: entry.favIconUrl,
          opened: openTabsByMap.has(entry.url),
          onOpen: () => openOrClose(entry.url, set.name),
          onReset: () => resetToPinnedUrl(entry.url, entry.title || set.name),
        }),
      );
    }

    head.append(nameBtn, actions);
    group.append(head, items);
    fragment.append(group);
  }

  els.essentials.replaceChildren(fragment);
  els.essentialsEmpty.hidden = state.essentials.length > 0;
}

function render() {
  renderPins();
  renderEssentials();
  els.restoreToggle.checked = state.settings.restorePinsOnStartup;
  els.reopenToggle.checked = state.settings.reopenOnTabClose;
}

// ---- タブ操作 ----

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    console.error(error);
    return { ok: false, error: String(error) };
  }
}

/** 左クリック: 対応タブがあれば閉じる、無ければ開く（service worker に任せる）。 */
async function openOrClose(url, label = '') {
  const name = label || 'タブ';
  const result = await send({ type: 'toggle-url', url });
  if (!result?.ok) {
    announce(`${name}を操作できませんでした`);
    return;
  }
  announce(result.closed ? `${name}を閉じました` : `${name}を開きました`);
}

/** 中クリック: 対応タブを固定 URL へ戻す（閉じていれば固定 URL で開く）。 */
async function resetToPinnedUrl(url, label = '') {
  const name = label || 'タブ';
  const result = await send({ type: 'reset-url', url });
  if (!result?.ok) {
    announce(`${name}を戻せませんでした`);
    return;
  }
  announce(result.reset ? `${name}を固定ページに戻しました` : `${name}を開きました`);
}

async function openSet(set) {
  const toOpen = set.items
    .map((item) => normalizeUrl(item.url))
    .filter((url) => url && !openTabsByMap.has(url));
  if (toOpen.length === 0) {
    announce(`${set.name} のタブはすべて開いています`);
    return;
  }
  await send({ type: 'open-urls', urls: toOpen });
  announce(`${set.name} を ${toOpen.length} タブ開きました`);
}

/** 対応表を読み直して表示を更新。タブの増減・対応表の変更のどちらでも呼ばれる。 */
async function refreshOpenTabs() {
  const tabs = await chrome.tabs.query({});
  const map = await aliveTabMap(tabs);
  openTabsByMap = new Map(Object.entries(map));
  render();
}

// ---- 変更操作 ----

async function pinCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.url || !isPinnableUrl(tab.url)) {
    announce('このタブはピンできません（http/https のページで試してください）');
    return;
  }

  const url = normalizeUrl(tab.url);
  if (state.pins.some((pin) => pin.url === url)) {
    announce('このタブは既にピンしてあります');
    return;
  }

  const pin = {
    id: newId(),
    url,
    title: tab.title || url,
    favIconUrl: tab.favIconUrl || '',
    addedAt: Date.now(),
  };
  await persist({ ...state, pins: [...state.pins, pin] });
  announce(`${pin.title} をピンしました`);
}

async function unpin(id) {
  const pin = state.pins.find((item) => item.id === id);
  if (!pin) return;
  await persist({ ...state, pins: state.pins.filter((item) => item.id !== id) });
  announce(`${pin.title} のピンを外しました`);
}

async function reorderPins(orderedIds) {
  const byId = new Map(state.pins.map((pin) => [pin.id, pin]));
  const pins = orderedIds.map((id) => byId.get(id)).filter(Boolean);
  // 想定外の取りこぼしがあれば元の順で補う
  for (const pin of state.pins) if (!pins.includes(pin)) pins.push(pin);
  await persist({ ...state, pins });
}

function confirmDelete(name) {
  els.confirmMessage.textContent = `「${name}」を削除します。保存したタブの一覧が消えます（開いているタブは閉じません）。`;
  els.confirmDialog.returnValue = '';
  els.confirmDialog.showModal();
  return new Promise((resolve) => {
    els.confirmDialog.addEventListener(
      'close',
      () => {
        const value = els.confirmDialog.returnValue;
        els.confirmDialog.returnValue = '';
        resolve(value === 'delete');
      },
      { once: true },
    );
  });
}

// ---- Essentials 保存ダイアログ ----

async function collectTabsFor(scope) {
  if (scope === 'pins') {
    return state.pins.map((pin) => ({ url: pin.url, title: pin.title, favIconUrl: pin.favIconUrl }));
  }
  const query = scope === 'open' ? { currentWindow: true } : { active: true, currentWindow: true };
  const tabs = await chrome.tabs.query(query);
  return tabs
    .filter((tab) => tab.url && isPinnableUrl(tab.url))
    .map((tab) => ({ url: normalizeUrl(tab.url), title: tab.title || tab.url, favIconUrl: tab.favIconUrl || '' }));
}

async function suggestName() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return '';
  const mode = tab.url === 'chrome://newtab/' || !tab.url ? 'Essentials' : hostOf(tab.url).replace(/^www\./, '');
  const stamp = new Date();
  return `${mode} ${stamp.getMonth() + 1}/${stamp.getDate()}`;
}

function openEssentialsDialog() {
  els.essName.value = '';
  els.essName.placeholder = '例: 仕事、調べもの';
  els.essForm.reset();
  els.essDialog.showModal();
  suggestName().then((name) => {
    if (!els.essName.value) els.essName.placeholder = name || '例: 仕事、調べもの';
  });
}

async function submitEssentials() {
  const name = els.essName.value.trim();
  const scope = new FormData(els.essForm).get('scope') ?? 'current';
  const items = await collectTabsFor(scope);

  if (!name) {
    announce('名前を入れてください');
    return false;
  }
  if (items.length === 0) {
    announce('保存できるタブがありません');
    return false;
  }

  // 同じ URL は 1 つに畳む
  const seen = new Set();
  const unique = items.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });

  const set = { id: newId(), name, items: unique, createdAt: Date.now(), updatedAt: Date.now() };
  await persist({ ...state, essentials: [...state.essentials, set] });
  announce(`${name} を保存しました（${unique.length} タブ）`);
  return true;
}

// ---- 配線 ----

els.pinCurrent.addEventListener('click', pinCurrentTab);

els.saveEssentials.addEventListener('click', openEssentialsDialog);

els.essDialog.addEventListener('close', async () => {
  if (els.essDialog.returnValue !== 'save') return;
  const ok = await submitEssentials();
  if (!ok) els.essDialog.showModal(); // 入力不備なら開き直す
});

els.essForm.addEventListener('submit', (event) => {
  if (!els.essName.value.trim()) {
    event.preventDefault();
    els.essName.focus();
  }
});

els.essDialog.querySelector('[data-close]').addEventListener('click', () => els.essDialog.close());

els.restoreToggle.addEventListener('change', async () => {
  await persist({
    ...state,
    settings: { ...state.settings, restorePinsOnStartup: els.restoreToggle.checked },
  });
  announce(els.restoreToggle.checked ? '起動時の復元をオンにしました' : '起動時の復元をオフにしました');
});

els.reopenToggle.addEventListener('change', async () => {
  await persist({
    ...state,
    settings: { ...state.settings, reopenOnTabClose: els.reopenToggle.checked },
  });
  announce(
    els.reopenToggle.checked
      ? '閉じたら開き直すをオンにしました'
      : '閉じたら開き直すをオフにしました',
  );
});

attachReorder(els.pins, { onCommit: reorderPins, announce });

chrome.tabs.onCreated.addListener(refreshOpenTabs);
chrome.tabs.onRemoved.addListener(refreshOpenTabs);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.url || info.status === 'complete') refreshOpenTabs();
});
chrome.tabs.onActivated.addListener(refreshOpenTabs);
chrome.windows.onFocusChanged.addListener(refreshOpenTabs);
// service worker が対応表を書き換えた（開いた・閉じた・開き直した）追いかけ
watchTabMap(() => {
  refreshOpenTabs();
});

watchState((next) => {
  state = next;
  render();
});

(async () => {
  state = await loadState();
  await refreshOpenTabs();
  render();
})();
