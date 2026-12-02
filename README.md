# Irodori-Speach

登録した声で文章を読み上げる Web アプリです。
音声合成には [Irodori-TTS](https://github.com/Aratako/Irodori-TTS)（Aratako 氏, MIT License）を使っています。

- 話者（声）を録音やファイルから登録し、その声で読み上げ
- 絵文字や「話し方の指示」で、話し方や感情を調整
- 生成した音声は端末ごとに履歴として保存（お気に入り・まとめて削除）
- 同じ LAN の複数の端末から同時に使える（先着順に1件ずつ処理）

## 必要なもの

- Windows 10 / 11、または Apple Silicon（M1 以降）の Mac
  - Intel の Mac には対応していません（必要な torch が提供されていないため）
- インターネット接続（初回のダウンロード用）
- 空きディスク 約15GB（Python・パッケージ・モデル）
- Windows では NVIDIA の GPU を推奨（なくても CPU で動きますが、生成にかなり時間がかかります）
- Mac では Apple Silicon の GPU を自動で使います
- 「軽量（INT8）」のモデルは NVIDIA の GPU があるときだけ選べます

## 使い方

1. 起動用のファイルをダブルクリックします。
   - Windows: `start-irodori-speach.bat`
   - Mac: `start-irodori-speach.command`（下の「Mac で初めて起動するとき」も参照）
2. 初回は、必要なものが自動でダウンロードされます（数分〜数十分）。
   - [uv](https://docs.astral.sh/uv/)（Python とパッケージの管理ツール。PATH になければこのフォルダの `.tools\` に入れます）
   - Python、Irodori-TTS、torch などの依存パッケージ（このフォルダの `.venv\` に入ります）
   - モデルの重み（Hugging Face から、このフォルダの `models\` に入ります。`HF_HUB_CACHE` が設定されていればその場所）
3. 準備ができると、ブラウザで `http://localhost:7870/` が開きます。
4. 「話者を登録する」から声を登録すると、読み上げに使えます。

止めるときは、起動したウィンドウ（Windows はコマンドプロンプト、Mac はターミナル）を閉じるか、Ctrl+C を押します。

### Mac で初めて起動するとき

- ダウンロードした ZIP から展開した場合など、「開発元を確認できないため開けません」と表示されることがあります。
  そのときは `start-irodori-speach.command` を右クリック（control + クリック）して「開く」を選んでください。
- ダブルクリックしても開かないときは、ターミナルでこのフォルダに移動して `chmod +x start-irodori-speach.command` を実行してから、もう一度開いてください。
- 「軽量（INT8）」のモデルは NVIDIA の GPU 専用のため、Mac では選択肢に出ません（「標準（高品質）」を使います）。

### スマホなど、ほかの端末から使う

起動したときのウィンドウに表示される `LAN URL` を、同じ LAN の端末のブラウザで開きます。

- 初回は Windows のファイアウォールの確認が出ることがあります。プライベートネットワークで許可してください。
- スマホで声を録音するときは、`LAN URL (recording)` の https のページを使います（ブラウザは https でしかマイクを使わせないため）。
  このPCで作った証明書なので警告が出ますが、「詳細を表示」から進めば使えます。

### 起動オプション

起動用のファイル（`start-irodori-speach.bat` / `start-irodori-speach.command`）に付けた引数は、そのままサーバーに渡ります。

| オプション | 説明 |
| --- | --- |
| `--port 7870` | http のポート |
| `--https-port 7871` | https（スマホからの録音用）のポート。`0` で使わない |
| `--preload full` | 起動時に読み込むモデル（`full` / `int8` / `none`） |
| `--no-browser` | 起動してもブラウザを開かない |

## フォルダ構成

| 場所 | 内容 |
| --- | --- |
| `webapp\server.py` | サーバー（FastAPI） |
| `webapp\static\` | 画面（HTML / CSS / JavaScript） |
| `speakers\` | 登録した話者の声（自動で作られます） |
| `outputs\webapp\` | 端末ごとの履歴（自動で作られます） |
| `models\` | モデルの重み（自動でダウンロードされます） |
| `scripts\start.ps1` | Windows の起動の手順（`start-irodori-speach.bat` から呼ばれます） |
| `start-irodori-speach.command` | Mac（と Linux）の起動の手順 |

`speakers\`、`outputs\`、`models\`、`.venv\`、`.tools\`、`webapp\certs\` は Git の管理対象外です。

モデルの重みは、環境変数 `HF_HUB_CACHE` が設定されていればその場所、なければこのフォルダの `models\` に置きます。
ほかのアプリで Hugging Face のモデルをダウンロード済みなら、`HF_HUB_CACHE` でその場所を指定すると使い回せます。

## 利用上の注意

Irodori-TTS のモデルには、ライセンスとは別に次の倫理上の制限があります。このアプリを使うときも守ってください。

- 本人の明確な同意なしに、実在の人（声優・有名人・知人など）の声を複製したり、なりすましに使ったりしないでください。
- 人を欺くディープフェイクや偽情報のために、合成音声を作らないでください。
- 生成した音声の使い方については、利用者自身がお住まいの地域の法律に従う責任を負います。

## ライセンス

このアプリのコードは [MIT License](LICENSE) で公開しています。
依存パッケージとモデルには、それぞれのライセンスが適用されます（下のクレジットを参照）。

## クレジット

- [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) — Copyright (c) 2026 Aratako, MIT License
  - モデル: [Aratako/Irodori-TTS-v4.1-Small](https://huggingface.co/Aratako/Irodori-TTS-v4.1-Small)、
    [Aratako/Irodori-TTS-v4.1-Small-Quantized](https://huggingface.co/Aratako/Irodori-TTS-v4.1-Small-Quantized)
