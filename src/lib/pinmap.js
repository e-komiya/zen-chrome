// 純正ピン留めタブの対応表。tab id → 固定時の URL。
// 保存先は chrome.storage.session: ブラウザ再起動で tab id は必ず変わるため、
// 再起動で消える領域に置き、起動時の再バインド (restore.js) で作り直す。
// service worker の一時停止では消えないので、起動中の追跡はこの表で続く。

const PIN_KEY = 'zen.pinned.v1';

export async function loadPinMap() {
  const stored = await chrome.storage.session.get(PIN_KEY);
  const raw = stored?.[PIN_KEY];
  const map = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      const id = Number(key);
      if (Number.isInteger(id) && typeof value === 'string') map[id] = value;
    }
  }
  return map;
}

async function writePinMap(map) {
  await chrome.storage.session.set({ [PIN_KEY]: map });
}

/** 固定を記録する。url に空文字を渡すと「固定されたが URL 未知」のマーカー。 */
export async function setPinUrl(tabId, url) {
  const map = await loadPinMap();
  map[tabId] = url ?? '';
  await writePinMap(map);
}

/** 固定時 URL を返す。未記録なら null、URL 未知マーカーなら ''。 */
export async function getPinUrl(tabId) {
  const map = await loadPinMap();
  const url = map[tabId];
  return typeof url === 'string' ? url : null;
}

export async function removePinTab(tabId) {
  const map = await loadPinMap();
  if (!(tabId in map)) return;
  delete map[tabId];
  await writePinMap(map);
}

/** 起動時の再バインド用: 表を丸ごと作り直す。entries は { tabId: url }。 */
export async function replacePinMap(entries) {
  const map = {};
  for (const [tabId, url] of Object.entries(entries)) {
    const id = Number(tabId);
    if (Number.isInteger(id) && typeof url === 'string' && url) map[id] = url;
  }
  await writePinMap(map);
}

/** discard などでタブ ID が差し替わったときに、表の付け替えを 1 回の書き込みで行う。 */
export async function movePinTab(oldId, newId) {
  const map = await loadPinMap();
  const url = map[oldId];
  if (url === undefined) return;
  delete map[oldId];
  map[newId] = url;
  await writePinMap(map);
}
