<#
.SYNOPSIS
    Irodori-Speachを起動する（start-irodori-speach.bat から呼ばれる）。

.DESCRIPTION
    1. uv（Python とパッケージの管理ツール）がなければ、アプリのフォルダの .tools\uv に入れる
       （PATH や PC の設定は変更しない）。
    2. Python・Irodori-TTS・torch などの依存パッケージを .venv にそろえる（初回のみ時間がかかる）。
       torch は、NVIDIA の GPU があれば CUDA 版、なければ CPU 版を使う。
    3. サーバーを起動し、ブラウザでページを開く。モデルの重みは、初めて使うときに models\ へ
       自動でダウンロードされる。

    このスクリプトに付けた引数は、そのまま webapp\server.py に渡す（例: --port 8000）。
#>

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Host.UI.RawUI.WindowTitle = "Irodori-Speach"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:PYTHONUTF8 = "1"  # Python の出力を UTF-8 にする（日本語のメッセージが文字化けしないように）

function Write-Step([string]$Message) {
    Write-Host "[Irodori-Speach] $Message"
}

# ---- uv を探す。PATH になければ、このフォルダに入れる
$uv = (Get-Command uv -ErrorAction SilentlyContinue).Source
if (-not $uv) {
    $uvDir = Join-Path $Root ".tools\uv"
    $uv = Join-Path $uvDir "uv.exe"
    if (-not (Test-Path $uv)) {
        Write-Step "uv をダウンロードしています..."
        # 公式のインストーラーを別のプロセスで実行する。UV_UNMANAGED_INSTALL を指定すると、
        # 指定したフォルダに入れるだけで、PATH などは変更しない。
        $env:UV_UNMANAGED_INSTALL = $uvDir
        & powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/0.13.10/install.ps1 | iex"
        Remove-Item Env:UV_UNMANAGED_INSTALL
        if (-not (Test-Path $uv)) {
            Write-Step "uv をダウンロードできませんでした。インターネットの接続を確認してください。"
            exit 1
        }
    }
}

# ---- torch の種類: NVIDIA の GPU があれば CUDA 版、なければ CPU 版
$torch = if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { "cu128" } else { "cpu" }

Write-Step "依存パッケージを確認しています（torch: ${torch}）..."
Write-Step "初回は Python・パッケージ・モデルのダウンロードで数GB、数分〜数十分かかります。"
& $uv run --locked --extra $torch python webapp\server.py @args
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Step "エラーで終了しました。上のメッセージを確認してください。"
}
exit $LASTEXITCODE
