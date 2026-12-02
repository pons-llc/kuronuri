# kuronuri（黒塗り）

ブラウザだけで完結する PDF 黒塗りツールです。HTML ファイル 1 つで動き、インストールもサーバーも要りません。

## 解決したい問題

よくある「黒い四角を上に重ねるだけ」の黒塗りでは、**黒塗りの下に元の文字データが残ります**。
コピー＆ペーストやテキスト抽出で、隠したはずの氏名や電話番号が読めてしまいます。

kuronuri は次の手順で、下の文字を**原理的に残さない**ようにしています。

1. 各ページを画像（ビットマップ）として描画する
2. その画素の上に黒を塗る（ここで元の画素は失われます）
3. **その画像だけから新しい PDF を組み立てる**

元 PDF の文字・フォント・メタデータ・注釈・フォーム・添付ファイル・JavaScript・しおり・非表示レイヤーは、新しい PDF に一切コピーされません。
書き出し後にはアプリ自身が出力 PDF を開き直し、**文字情報が 0 件であることを自動で検証**します。

### トレードオフ

- 出力 PDF は画像だけなので、文字の検索・コピーはできません（OCR は含みません）。
- ファイルサイズは元より大きくなることがあります（解像度・形式で調整できます）。

## 使い方

1. `dist/kuronuri.html` をブラウザ（最新の Chrome / Edge / Firefox / Safari）で開く
2. PDF をドロップ、または「PDFを開く」
3. 黒塗りの範囲を指定する
   - ページ上をドラッグして追加
   - 右側で文字を検索して自動で追加（全角/半角の違い、空白・改行、正規表現に対応。縦書きにも対応）
   - クリックで選択して × / Delete キーで削除。Ctrl+Z で元に戻す
4. 「黒塗りPDFを作成」→ 検証 OK を確認 → ダウンロード

### 黒塗り漏れチェック（検知）

すでに黒塗りされた PDF を開いて「隠れた文字を検知」を押すと、**見た目は隠れているのに文字データが残っている箇所**を一覧にします。

- 文字データがある位置を 1 文字ずつ画像で調べ、単色で塗りつぶされていれば検知します
- 黒（RGB がすべて 55 以下）、白・淡色（すべて 200 以上）、その他の単色に分類します。しきい値は画面で変更できます
- 「検知した箇所を黒塗り範囲に追加」→「黒塗りPDFを作成」で、そのまま修正できます
- スキャン画像に直接描いた黒塗りは、もともと下に文字データがないので対象外です（安全です）

出力 PDF は画像だけで作り直すため、元 PDF の電子署名も引き継がれません。

ファイルは外部に送信されません。HTML 内の Content-Security-Policy で外部通信（`connect-src 'none'`）を禁止しています。

> ⚠ 検索による自動指定はあくまで補助です。最終的な黒塗り位置は必ず目視で確認してください。

## 配布

`kuronuri.html` を 1 ファイルだけ配れば動きます（社内共有フォルダ、メール添付、Web サーバーへの設置など）。

GitHub Pages には、`main` ブランチへの push のたびに GitHub Actions（[.github/workflows/pages.yml](.github/workflows/pages.yml)）がソースからビルドして公開します。

- 案内ページ（ダウンロードボタン・使い方）：https://pons-llc.github.io/kuronuri/
- ブラウザで使う：https://pons-llc.github.io/kuronuri/app.html
- 配布用ファイル：https://pons-llc.github.io/kuronuri/kuronuri.html（SHA-256 は `kuronuri.html.sha256`。案内ページにも表示）
- 案内ページのソースは [src/site.html](src/site.html)。バージョン・サイズ・SHA-256 はビルド時に埋め込みます
- 初回のみ、リポジトリの Settings → Pages → Source を「GitHub Actions」にしてください
同梱しているオープンソースのライセンス全文は HTML 内に含まれていて、画面右下の「ライセンス」から表示できます。
**このファイルを改変せずに配る限り、追加の作業は不要です。**

## ビルド

```sh
npm install
npm run build   # dist/kuronuri.html と THIRD_PARTY_NOTICES.md を生成
npm test        # ヘッドレス Chrome/Edge で E2E テスト（黒塗り後に文字が残らないことを確認）
```

ソースは `src/`（`app.js`, `pdf-writer.js`, `style.css`, `template.html`）にあります。
ビルドでは pdf.js などを**改変せずに** gzip + base64 で HTML に埋め込みます。各ファイルの SHA-256 は `THIRD_PARTY_NOTICES.md` に記録しているので、npm 配布物と同じものか確かめられます。

## ライセンス

kuronuri 本体は [MIT License](LICENSE) です。

### 同梱しているサードパーティ製ソフトウェア

| コンポーネント | ライセンス | 用途 |
|---|---|---|
| [PDF.js](https://github.com/mozilla/pdf.js)（pdfjs-dist） | Apache-2.0 | PDF の読み込み・描画・文字抽出 |
| Adobe CMap（pdfjs-dist/cmaps） | BSD-3-Clause | フォントが埋め込まれていない日本語 PDF の表示 |
| OpenJPEG（pdfjs-dist/wasm） | BSD-2-Clause | JPEG 2000 画像のデコード |
| PDFium JBIG2 デコーダ（pdfjs-dist/wasm） | BSD-3-Clause / Apache-2.0 | スキャン PDF によくある JBIG2 画像のデコード |

ライセンス全文は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
どれも MIT のプロジェクトに同梱して、商用を含めて再配布できる許容型ライセンスです。条件は「著作権表示とライセンス文を一緒に配ること」で、ビルド時に自動で満たされます。

#### ライセンス上の設計判断

- **PDF の書き出しは自前実装**（`src/pdf-writer.js`、約 150 行）にしました。PDF ライブラリへの依存を増やさず、同梱物を最小限にするためです。
- **MuPDF.js などの AGPL ライブラリは使っていません。** AGPL のコードを同梱すると、配布物全体を AGPL で公開する義務が生じるためです。
- pdfjs-dist のうち、使わない部分（標準フォント、ICC プロファイル、QuickJS、qcms）は同梱していません。
- テストにだけ使う `puppeteer-core`（Apache-2.0）は devDependency で、配布物には含まれません。

### 改変して配布する場合

- `LICENSE` の著作権者名（現在は `kuronuri contributors`）を必要に応じて書き換えてください。
- 同梱ライブラリのライセンス表示（HTML 内の「ライセンス」ダイアログ、`THIRD_PARTY_NOTICES.md`）は消さないでください。
- pdf.js 自体を改変する場合は、Apache-2.0 に従って変更した旨を明記してください。
