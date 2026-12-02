#!/bin/bash
# Irodori-Speachを起動する（Mac: Finder でダブルクリック / Linux: ターミナルで ./start-irodori-speach.command）
#
#  1. uv（Python とパッケージの管理ツール）がなければ、このフォルダの .tools/uv に入れる
#     （PATH やシェルの設定ファイルは変更しない）
#  2. Python・Irodori-TTS・torch などの依存パッケージを .venv にそろえる（初回のみ時間がかかる）
#     torch は、NVIDIA の GPU があれば CUDA 版、なければ CPU 版（Mac では Apple Silicon の GPU も使える版）
#  3. サーバーを起動し、ブラウザでページを開く。モデルの重みは、初めて使うときに
#     models/（環境変数 HF_HUB_CACHE が設定されていればその場所）へ自動でダウンロードされる
#
#  このファイルに付けた引数は、そのまま webapp/server.py に渡す（例: --port 8000）

cd "$(dirname "$0")" || exit 1
ROOT="$(pwd)"
export PYTHONUTF8=1

step() { echo "[Irodori-Speach] $*"; }

# 終了するときは、ウィンドウがすぐ閉じないように Enter を待つ（エラーのメッセージを読めるように）
finish() {
    echo
    read -r -p "[Irodori-Speach] Enter キーを押すと閉じます" _
    exit "$1"
}

# ---- 動かせる環境か（Intel の Mac には torch 2.10 がない）
if [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" != "arm64" ]; then
    step "Intel の Mac には対応していません（Apple Silicon の Mac が必要です）。"
    finish 1
fi

# ---- uv を探す。PATH になければ、このフォルダに入れる
UV="$(command -v uv)"
if [ -z "$UV" ]; then
    UV="$ROOT/.tools/uv/uv"
    if [ ! -x "$UV" ]; then
        step "uv をダウンロードしています..."
        # 公式のインストーラー。UV_UNMANAGED_INSTALL を指定すると、指定したフォルダに入れるだけで、
        # PATH などは変更しない。
        curl -LsSf https://astral.sh/uv/0.13.10/install.sh | env UV_UNMANAGED_INSTALL="$ROOT/.tools/uv" sh
        if [ ! -x "$UV" ]; then
            step "uv をダウンロードできませんでした。インターネットの接続を確認してください。"
            finish 1
        fi
    fi
fi

# ---- 壊れた実行環境を作り直す: .venv の Python が ssl を読み込めない（Homebrew などの Python で
#      作られ、その後 OpenSSL が更新された など）ときは、.venv を消して uv の Python で作り直させる。
#      .venv は自動で作り直せるので、話者や履歴は消えない。
if [ -x .venv/bin/python ] && ! .venv/bin/python -c "import ssl" > /dev/null 2>&1; then
    step "実行環境（.venv）が壊れているので作り直します..."
    rm -rf .venv
fi

# ---- torch の種類: NVIDIA の GPU があれば CUDA 版、なければ CPU 版
TORCH=cpu
if command -v nvidia-smi > /dev/null 2>&1; then
    TORCH=cu128
fi

step "依存パッケージを確認しています（torch: ${TORCH}）..."
step "初回は Python・パッケージ・モデルのダウンロードで数GB、数分〜数十分かかります。"
"$UV" run --locked --extra "$TORCH" python webapp/server.py "$@"
code=$?
if [ "$code" -ne 0 ] && [ "$code" -ne 130 ]; then  # 130 は Ctrl+C で止めたとき
    step "エラーで終了しました。上のメッセージを確認してください。"
    finish "$code"
fi
exit "$code"
