# zen-chrome

Chrome 純正の**垂直タブ**と**ピン留めタブ**の挙動拡張 (Manifest V3)。
Zen Browser 風の「閉じても戻ってくるピン」を、Chrome の素の UI のまま実現します。

## 製品の形

この拡張は UI を持ちません。ピン留めの操作・表示はすべて Chrome 純正の機能です。

1. **垂直タブを有効にする** (Chrome 147 以降)
   - 設定 → デザイン → 「タブの位置」を左にする
   - またはタブストリップを右クリック →「タブを縦に表示」
2. **ピン留めする** — 固定したいタブを右クリック →「タブを固定」。
   左サイドバー上部のピン留めセクションに整列します
3. 拡張がその**固定した瞬間の URL** を記録します

## できること

- **閉じても戻ってくる** — ピン留めタブをタブバーや中クリックで閉じると、
  固定したときの URL を**ピン留めの裏タブ (アンロード状態)** として開き直します。
  ウィンドウをまるごと閉じたときは開き直しません
- **固定 URL への復帰** — 固定後にタブの中で遷移していても、閉じて開き直るのは
  固定したときのページです (セッション履歴は Chrome が持ちます)
- **起動時の再追跡** — ブラウザ再起動でタブ ID が変わったあとも、
  起動時にピン留めタブを記録し直して「閉じたら戻ってくる」を継続します
- **設定** — ツールバーのアイコンをクリックすると設定ページが開きます
  (開き直しの ON/OFF・起動時再追跡の ON/OFF)

垂直タブがなくても (横置きタブバーでも) 動作しますが、
左垂直タブ + 上部のピン留めセクションと組み合わせた使い方を想定しています。

## 旧パネル (Zen Pins サイドパネル) について

v0.1 のサイドパネル (ピン一覧・Essentials 保存セット) は廃止されました。
パネルで保存していたデータ (ピン / Essentials) はプロファイルの
`chrome.storage.local` (キー `zen.state.v1`) に**そのまま残しています**。
移行 (純正ピン留めへの変換) か廃止かは、設計報告で案内します。

セッション復元 (複数ウィンドウ) は今後追加予定です。

## インストール (unpacked)

```sh
git clone <this repo> && cd zen-chrome
npm run build          # dist/unpacked と dist/zen-pins-0.2.0.zip を作る
```

1. Chrome で `chrome://extensions` を開く
2. 右上の「デベロッパー モード」を入にする
3. 「パッケージ化されていない拡張機能を読み込む」で `dist/unpacked` を選ぶ
4. ツールバーのアイコンから設定ページを開けます

`dist/zen-pins-0.2.0.zip` は `dist/unpacked` の中身をまとめたものです。ストア配布はしていません。

## 開発

- `src/` をそのまま `dist/unpacked` にコピーするだけのビルド (`npm run build`)
- `background.js` — ピン留めの追跡と再オープン
- `lib/pinmap.js` — タブ ID → 固定時 URL の対応表 (`chrome.storage.session`)
- `lib/restore.js` — 起動時の再バインド
- `options.html` / `options.js` — 設定ページ

### 実装メモ (実測に基づく)

- `chrome.tabs.discard` はタブを**別 ID の surrogate に差し替える**。
  対応表は discard の戻り値 ID に付け替えること
- discard は URL が commit する前にかけると surrogate が `about:blank` を担いで
  URL を失う。commit 待ちをしてから discard すること
- 固定の検知は `tabs.onUpdated` の `changeInfo.pinned` (true/false)。タブ側の
  中クリックは通常の close として届くため、特別な経路は不要
- `closedViaPanel` (パネル経由 close の区別) は不要になった。
  区別が要るのはウィンドウ終了 (`removeInfo.isWindowClosing`) のみ
