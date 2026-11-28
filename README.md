# zen-chrome

Zen Browser 風の使用感を目指す Chrome 拡張（Manifest V3）。
ピンと Essentials をサイドパネルで扱い、状態は `chrome.storage.local` に保存します。

## できること

- **ピン** — いま開いているタブをサイドパネルに固定。クリックで開閉、同じ URL の二重ピンは正規化して拒否
- **Essentials** — ピンの集合（または開いているタブ全部）に名前を付けて保存し、あとからまとめて開く
- **並べ替え** — ドラッグ、またはハンドルにフォーカスして Space → ↑↓ → Space。Escape で取り消し
- **起動時の復元** — 設定を入にすると、次回起動時に閉じているピンだけ裏で開く（前面タブは奪わない）
- **URL の記憶** — 状態はプロファイルの `chrome.storage.local`（キー `zen.state.v1`）に残る

## インストール（unpacked）

```sh
git clone <this repo> && cd zen-chrome
npm run build          # dist/unpacked と dist/zen-pins-0.1.0.zip を作る
```

1. Chrome で `chrome://extensions` を開く
2. 右上の「デベロッパー モード」を入にする
3. 「パッケージ化されていない拡張機能を読み込む」で `dist/unpacked` を選ぶ
4. ツールバーのアイコンを押すとサイドパネルが開きます

`dist/zen-pins-0.1.0.zip` は `dist/unpacked` の中身をまとめたものです。ストア配布はしていません。

## 開発

- `src/` がソース、`dist/` はビルド成果物（`.gitignore` 済み）
- `npm run build` — `src/` から `dist/unpacked` と zip を作る
- `npm run watch` — `src/` の変更でビルドし直す
- `npm run icons` — `src/icons/*.png` を生成し直す
- ビルドツールは Node の標準モジュールのみ（`node >= 20`）

## 既知の制限

- Chrome のサイドパネル前提。Firefox / Safari では動きません
- 同期なし。状態はそのプロファイルのローカルのみ
- ワークスペース、タブグループ、ショートカット設定は未実装（MVP の範囲外）
- 起動時の復元は `chrome.runtime.onStartup` で動くため、ブラウザのプロセスを終了して起動し直したときだけ効きます（ウィンドウを閉じただけでは発火しません）
- ストア配布、自動更新、多言語化はしていません（UI は日本語のみ）

## 確認したこと

Chrome 156 を `--remote-debugging-port` で起動し、実際のサイドパネルを CDP で操作して確認しました。

- ピンの追加・永続化・一覧描画・二重ピン拒否
- 閉じたピンのクリックでタブが開く／開いたピンのクリックで閉じる／既存タブを再利用する
- Essentials の保存（ピンの集合・並び順）・まとめて開く・確認ダイアログ経由の削除
- 並べ替え（ポインタ、キーボード、Escape での取り消し）と保存順の反映
- `restorePinnedTabs()` の単体挙動（復元 ON/OFF、二重起動の抑止、ピン 0 件、壊れた state）

未確認:

- ブラウザプロセスを終了しての `chrome.runtime.onStartup` 発火からの復元は、unpacked 拡張を CDP で読み込む都合で起動時に拡張が居らず、実機では再現できていません（関数単体では確認済み）
- Windows / macOS での動作
