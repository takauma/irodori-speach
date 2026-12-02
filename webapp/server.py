#!/usr/bin/env python3
"""Irodori-Speach: LAN 内のブラウザから、登録した話者の声で Irodori-TTS に文章を読み上げさせる Web アプリ。

全端末からの読み上げ依頼は、1本の先着順の待ち行列に入る。ワーカースレッド1本が1件ずつ処理し、
順番が来たジョブごとに、そのジョブが選んだモデルと設定に切り替える。待ち件数・モデル切替中・
生成の進み具合などの状態は、Server-Sent Events（/api/events）で変化したときにページへ送る。

音声合成には Irodori-TTS（https://github.com/Aratako/Irodori-TTS, MIT License）を依存パッケージ
として使う。モデルの重みは、初めて使うときに Hugging Face から models/ へ自動でダウンロードされる。

主なデータの置き場所（いずれもアプリのフォルダの中。なければ自動で作る）:
    models/                   モデルの重み（Hugging Face のキャッシュ）
    speakers/                 話者（全員で共有）。<id>/01.wav, 02.wav, ... と clips.json
    speakers/speakers.json    話者の名前と並び順
    speakers/avatars.json     話者のアイコン（色と文字）
    outputs/webapp/<端末ID>/   端末ごとの履歴（<履歴ID>.mp3 と <履歴ID>.json）
    webapp/certs/             スマホから録音するための自己署名証明書

ふだんは start-irodori-speach.bat（Windows）か start-irodori-speach.command（Mac）をダブルクリックして
起動する。手動で起動するときは、
アプリのフォルダで次を実行する（NVIDIA の GPU がなければ、Mac も含めて --extra cpu）:
    uv run --extra cu128 python webapp/server.py
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import os
import random
import re
import shutil
import socket
import subprocess
import threading
import time
import unicodedata
import uuid
import webbrowser
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = Path(__file__).resolve().parent / "static"
SPEAKERS_DIR = ROOT / "speakers"
# 保存した履歴: outputs/webapp/<端末ID>/<履歴ID>.mp3 と .json
HISTORY_DIR = ROOT / "outputs" / "webapp"
DEVICE_COOKIE = "irodori_device"  # 端末を見分ける ID を入れる Cookie の名前
DEVICE_COOKIE_MAX_AGE = 10 * 365 * 24 * 3600  # 秒（約10年）

# モデルの重みは、環境変数 HF_HUB_CACHE が設定されていればその場所、なければアプリのフォルダの
# models/ に置く（すでにほかの場所へダウンロード済みのモデルを使い回せるように）。
os.environ.setdefault("HF_HUB_CACHE", str(ROOT / "models"))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import torch  # noqa: E402
import torchaudio.functional as AF  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile  # noqa: E402
from fastapi.responses import (  # noqa: E402
    FileResponse,
    HTMLResponse,
    JSONResponse,
    Response,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

from irodori_tts.gradio_emoji_palette import EMOJI_PALETTE_ITEMS  # noqa: E402
from irodori_tts.inference_runtime import (  # noqa: E402
    RuntimeKey,
    SamplingRequest,
    default_runtime_device,
    download_hf_checkpoint,
    get_cached_runtime,
)

# 選べるモデル。label と detail は画面に表示し、repo と精度はモデルの読み込みに使う。
MODELS: dict[str, dict[str, str]] = {
    "full": {
        "label": "標準（高品質）",
        "detail": "Irodori-TTS-v4.1-Small / fp32",
        "repo": "Aratako/Irodori-TTS-v4.1-Small",
        "model_precision": "fp32",
        "codec_precision": "fp32",
    },
    "int8": {
        "label": "軽量（INT8）",
        "detail": "v4.1-Small-Quantized int8-weight-only / bf16",
        "repo": "Aratako/Irodori-TTS-v4.1-Small-Quantized/int8-weight-only",
        "model_precision": "bf16",
        "codec_precision": "fp32",
        # bf16 での計算と INT8 のカーネルは NVIDIA の GPU（CUDA）向け。Irodori-TTS も bf16 を
        # CUDA / XPU でしか許さないので、それ以外（Mac の GPU や CPU）では選択肢に出さない。
        "devices": "cuda,xpu",
    },
}
DEFAULT_MODEL = "full"

# 表現の強さ: 話し方を、テキスト（絵文字を含む）にどれだけ従わせ、参照音声（話者の声）にどれだけ
# 寄せるか。テキストの CFG を上げて話者の CFG を下げるほど、絵文字の指示が効きやすくなる。
EXPRESSIONS: dict[str, dict] = {
    # cfg_min_t: タイムステップ t がこの値以上のときにガイダンスをかける（ランタイムの既定は 0.5）。
    # 小さいほどサンプリングの広い範囲でかかり、条件（特に話し方の指示）が強く反映される。
    "weak": {"label": "弱", "cfg_text": 2.5, "cfg_speaker": 6.0, "cfg_caption": 2.5, "cfg_min_t": 0.5},
    "normal": {"label": "標準", "cfg_text": 3.0, "cfg_speaker": 5.0, "cfg_caption": 3.0, "cfg_min_t": 0.5},
    "strong": {"label": "強", "cfg_text": 4.5, "cfg_speaker": 3.5, "cfg_caption": 6.0, "cfg_min_t": 0.3},
}
DEFAULT_EXPRESSION = "normal"

# 話し方の指示（キャプション）: 声の雰囲気・気分・状況などを自由な文章で指示する。
# 声そのものは、これまでどおり話者の参照音声から決まる。
MAX_CAPTION_CHARS = 200
# 画面に出す「話し方の指示」の例（タップで入る）。
CAPTION_EXAMPLES = [
    {"label": "落ち着いて", "caption": "落ち着いた声で、ゆっくり丁寧に話している。"},
    {"label": "元気に", "caption": "明るく元気に、楽しそうに話している。"},
    {"label": "優しく", "caption": "小さな子どもに優しく語りかけるように話している。"},
    {"label": "ささやき", "caption": "耳元でささやくように、小さな声で話している。"},
    {"label": "眠そう", "caption": "眠そうに、気だるげな声で話している。"},
    {"label": "悲しげ", "caption": "悲しそうに、涙をこらえながら話している。"},
    {"label": "怒り気味", "caption": "怒りを抑えながら、低い声で不機嫌そうに話している。"},
    {"label": "アナウンサー風", "caption": "アナウンサーのように、はきはきと明瞭に読み上げている。"},
]

# 出力は常に MP3。libsndfile の LAME エンコーダーを VBR・最高品質で使う
# （モノラルの音声で約 140kbps。16bit WAV の約 1/6 の大きさ）。
MP3_KWARGS = {"format": "MP3", "subtype": "MPEG_LAYER_III", "compression_level": 0.0}
OUTPUT_SAMPLE_RATE = 44100  # Hz。モデルは 48kHz で出力するので、エンコード前に変換する

MAX_TEXT_CHARS = 2000  # 1回に読み上げられる最大文字数
CHUNK_CHARS = 90  # 1回の生成で読む最大文字数。1回の生成の上限（30秒）に十分収まる長さ
CHUNK_GAP_SECONDS = 0.3  # 秒。分割して生成した音声をつなぐときに挟む無音

# 話者の参照音声（ページから登録する）。1つの声は1つ以上のクリップでできている
# （speakers/<id>/01.wav, 02.wav, ...。古い声は speakers/<id>.wav の1ファイル）。
# モデルは短い発話をいくつも並べた参照音声で学習しているので、全クリップをまとめてモデルに渡す。
REF_MIN_SECONDS = 3.0  # 秒。声全体の最低の長さ
REF_MAX_TOTAL_SECONDS = 90.0  # 秒。声全体の最大の長さ（モデル自体は 120秒まで受け付ける）
REF_CLIP_MIN_SECONDS = 1.5  # 秒。クリップ1つの最低の長さ
REF_MAX_SECONDS = 30.0  # 秒。クリップ1つの最大の長さ（超えた分は切り捨てる）
REF_MAX_CLIPS = 20  # 1つの声に使えるクリップの数
REF_MIN_SAMPLE_RATE = 16000  # Hz。これより低い音質の音声は受け付けない
REF_MAX_UPLOAD_BYTES = 40 * 1024 * 1024  # アップロードできる音声ファイル1つの大きさ
SPEAKER_NAME_MAX = 20  # 話者の名前の最大文字数

MAX_QUEUE = 20  # 全端末を合わせて待てるジョブの数
ABANDON_SECONDS = 120  # 秒。ページから問い合わせがなくなった待ち中のジョブは、これを過ぎたら取り消す
RESULT_TTL_SECONDS = 600  # 秒。完了したジョブの結果をページのために残しておく時間


# ---------------------------------------------------------------- 話者


# 話者の名前と並び順: {"<話者ID>": "<名前>", ...}。この順番で画面に並ぶ。
LABELS_PATH = SPEAKERS_DIR / "speakers.json"
_SPEAKER_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_speakers_lock = threading.Lock()  # 話者の追加・編集・削除・並べ替えを1つずつ行うためのロック


def _read_labels() -> dict[str, str]:
    """speakers.json（話者の名前と並び順）を読む。

    Returns:
        {話者ID: 名前} の辞書。並び順は表示順。ファイルがなければ空。
    """
    if LABELS_PATH.is_file():
        return json.loads(LABELS_PATH.read_text(encoding="utf-8"))
    return {}


def _write_labels(labels: dict[str, str]) -> None:
    """speakers.json を書き換える（一時ファイルに書いてから置き換えるので、途中の状態は読まれない）。

    Args:
        labels: {話者ID: 名前} の辞書。この順番が表示順になる。
    """
    SPEAKERS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = LABELS_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(labels, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, LABELS_PATH)


# 話者のアイコン: {"<話者ID>": {"hue": 0〜359, "icon": "<1〜2文字。空なら名前の1文字目>"}}
AVATARS_PATH = SPEAKERS_DIR / "avatars.json"
DEFAULT_HUES = (340, 200, 145, 35, 265, 15)  # 色を決めていない話者に、並び順で割り当てる色相
AVATAR_ICON_MAX = 8  # 文字（コードポイント）数。いくつもの文字を組み合わせた絵文字1つが入る長さ


def _read_avatars() -> dict[str, dict]:
    """avatars.json（話者のアイコン）を読む。

    Returns:
        {話者ID: {"hue": 色相, "icon": 文字}} の辞書。ファイルがない・壊れているときは空。
    """
    try:
        data = json.loads(AVATARS_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_avatars(avatars: dict[str, dict]) -> None:
    """avatars.json を書き換える（一時ファイルに書いてから置き換える）。

    Args:
        avatars: {話者ID: {"hue": 色相, "icon": 文字}} の辞書。
    """
    SPEAKERS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = AVATARS_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(avatars, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, AVATARS_PATH)


def _pin_hues() -> dict[str, dict]:
    """色を決めていない話者の今の色を avatars.json に書き込んで固定する。

    色を決めていない話者の色は並び順で決まるので、並べ替え・追加・削除で一覧が変わると、
    ほかの話者の色まで変わってしまう。一覧を変える前にこれを呼び、誰の色も変わらないようにする。

    Returns:
        固定したあとのアイコンの辞書（呼び出し側が続けて書き換えて保存するために返す）。
    """
    avatars = _read_avatars()
    changed = False
    for s in list_speakers():
        entry = avatars.setdefault(s["id"], {})
        if "hue" not in entry:
            entry["hue"] = s["hue"]
            changed = True
    if changed:
        _write_avatars(avatars)
    return avatars


def _clean_hue(hue: int | None) -> int | None:
    """色相を 0〜359 に収める。

    Args:
        hue: 送られてきた色相。None なら変更しない。

    Returns:
        0〜359 の色相。hue が None なら None。
    """
    return None if hue is None else int(hue) % 360


def _clean_icon(icon: str | None) -> str | None:
    """アイコンの文字から空白を取り除き、長さを確かめる。

    Args:
        icon: 送られてきた文字。None なら変更しない。空文字は「名前の1文字目を使う」。

    Returns:
        空白を除いた文字。icon が None なら None。

    Raises:
        HTTPException: 長すぎるとき（400）。
    """
    if icon is None:
        return None
    icon = "".join(icon.split())
    if len(icon) > AVATAR_ICON_MAX:
        raise HTTPException(status_code=400, detail="アイコンの文字は2文字までにしてください。")
    return icon


def _set_avatar(avatars: dict[str, dict], speaker_id: str, hue: int | None, icon: str | None) -> None:
    """アイコンの辞書の中の、1人分の色と文字を書き換える（保存はしない）。

    Args:
        avatars: アイコンの辞書（その場で書き換える）。
        speaker_id: 話者 ID。
        hue: 新しい色相。None なら変えない。
        icon: 新しい文字。None なら変えない。
    """
    entry = avatars.setdefault(speaker_id, {})
    if hue is not None:
        entry["hue"] = hue
    if icon is not None:
        entry["icon"] = icon


def _speaker_ids() -> list[str]:
    """ディスク上にある話者の ID を集める。

    話者は、クリップの入ったフォルダか、古い形式の .wav 1ファイル。名前にドットを含むフォルダ
    （保存途中の一時フォルダ）は ID の形に合わないので除かれる。

    Returns:
        話者 ID の一覧（名前順）。
    """
    ids = set()
    if SPEAKERS_DIR.is_dir():
        for p in SPEAKERS_DIR.iterdir():
            sid = p.name if p.is_dir() else (p.stem if p.suffix.lower() == ".wav" else "")
            if _SPEAKER_ID_RE.match(sid):
                ids.add(sid)
    return sorted(ids)


def _check_id(speaker_id: str) -> str:
    """話者 ID の形を確かめる（パスとして使う前に、おかしな文字を含まないことを保証する）。

    Args:
        speaker_id: 話者 ID。

    Returns:
        そのままの話者 ID。

    Raises:
        HTTPException: 形が正しくないとき（404）。
    """
    if not _SPEAKER_ID_RE.match(speaker_id):
        raise HTTPException(status_code=404, detail="話者が見つかりません")
    return speaker_id


def speaker_clips(speaker_id: str) -> list[Path]:
    """話者の声のクリップを順番どおりに返す。

    Args:
        speaker_id: 話者 ID。

    Returns:
        クリップのパスの一覧。話者がいなければ空。

    Raises:
        HTTPException: 話者 ID の形が正しくないとき（404）。
    """
    folder = SPEAKERS_DIR / _check_id(speaker_id)
    if folder.is_dir():
        clips = sorted(p for p in folder.glob("*.wav") if p.is_file())
        if clips:
            return clips
    single = SPEAKERS_DIR / f"{speaker_id}.wav"
    return [single] if single.is_file() else []


def list_speakers() -> list[dict]:
    """話者の一覧を、表示順で返す（画面に送る形）。

    speakers.json に載っている話者がその順で先に並び、載っていない話者はその後ろに続く。

    Returns:
        話者ごとの辞書の一覧。各辞書のキーは id, name, seconds（合計秒数）, clips（クリップ数）,
        mode（登録方法）, version（声が変わるたびに変わる値）, hue（色相）, icon（アイコンの文字）。
    """
    labels = _read_labels()
    speakers = []
    for sid in _speaker_ids():
        clips = speaker_clips(sid)
        if not clips:
            continue
        seconds = 0.0
        for clip in clips:
            try:
                seconds += sf.info(str(clip)).duration
            except Exception:  # noqa: BLE001 - 読めないファイルがあっても一覧には出し、直せるようにする
                pass
        speakers.append({
            "id": sid,
            "name": labels.get(sid, sid),
            "seconds": round(seconds, 1),
            "clips": len(clips),
            "mode": _voice_mode(sid),
            # 声が差し替えられるたびに変わる値（ブラウザに古い音声のキャッシュを使わせないため）。
            "version": max(c.stat().st_mtime_ns for c in clips) + len(clips),
        })
    # speakers.json に載っている話者を、その順番で先に並べる。
    order = {key: i for i, key in enumerate(labels)}
    speakers.sort(key=lambda s: order.get(s["id"], len(order)))
    avatars = _read_avatars()
    for i, s in enumerate(speakers):
        a = avatars.get(s["id"]) or {}
        hue = a.get("hue")
        s["hue"] = int(hue) % 360 if isinstance(hue, (int, float)) else DEFAULT_HUES[i % len(DEFAULT_HUES)]
        s["icon"] = str(a.get("icon") or "")
    return speakers


def _voice_mode(speaker_id: str) -> str:
    """声の登録方法を clips.json から読む。

    Args:
        speaker_id: 話者 ID。

    Returns:
        "simple" / "detail" / "files"。分からなければ空文字。
    """
    try:
        meta = json.loads((SPEAKERS_DIR / speaker_id / "clips.json").read_text(encoding="utf-8"))
        return str(meta.get("mode") or "")
    except (OSError, ValueError, AttributeError):
        return ""


def speaker_refs(speaker_id: str) -> list[str]:
    """生成に使う参照音声（話者のクリップ）のパスを返す。

    Args:
        speaker_id: 話者 ID。

    Returns:
        クリップのパス（文字列）の一覧。

    Raises:
        HTTPException: 話者が見つからないとき（400）。
    """
    clips = speaker_clips(speaker_id)
    if not clips:
        raise HTTPException(status_code=400, detail=f"話者が見つかりません: {speaker_id}")
    return [str(c) for c in clips]


def _name_key(name: str) -> str:
    """名前の重複を調べるための比較用の値を作る。

    空白・全角半角・大文字小文字だけが違う名前は、同じ名前とみなす。

    Args:
        name: 名前。

    Returns:
        比較用の値。
    """
    return "".join(unicodedata.normalize("NFKC", name).casefold().split())


def _clean_name(name: str, labels: dict[str, str], own_id: str | None) -> str:
    """話者の名前を整え（連続する空白を1つにする）、使える名前か確かめる。

    Args:
        name: 入力された名前。
        labels: 今の {話者ID: 名前}。
        own_id: 編集中の話者 ID（自分自身とは重複とみなさない）。新規登録なら None。

    Returns:
        整えた名前。

    Raises:
        HTTPException: 空・長すぎる・ほかの話者と同じ名前のとき（400）。
    """
    name = " ".join(name.split())
    if not name:
        raise HTTPException(status_code=400, detail="名前を入力してください。")
    if len(name) > SPEAKER_NAME_MAX:
        raise HTTPException(status_code=400, detail=f"名前は {SPEAKER_NAME_MAX} 文字までです。")
    key = _name_key(name)
    for sid in _speaker_ids():
        other = labels.get(sid, sid)
        if sid != own_id and _name_key(other) == key:
            raise HTTPException(status_code=400, detail=f"「{other}」と同じ名前は登録できません。")
    return name


def prepare_reference(data: bytes, min_seconds: float = REF_CLIP_MIN_SECONDS) -> tuple[np.ndarray, int]:
    """アップロードされた声のサンプルを読み込み、参照音声として使える形にする。

    モノラルにし、前後の無音を取り除き、REF_MAX_SECONDS を超える分は切り捨てる。
    音量は録音されたまま変えない（音量の調整は voice_gain_db() を参照）。

    Args:
        data: 音声ファイルの中身。
        min_seconds: 必要な最低の長さ（秒）。

    Returns:
        (サンプル, サンプリング周波数) の組。

    Raises:
        HTTPException: 空・大きすぎる・読めない・音質が低い・音が入っていない・短すぎるとき（400）。
    """
    if not data:
        raise HTTPException(status_code=400, detail="音声ファイルが空です。")
    if len(data) > REF_MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="音声ファイルが大きすぎます。")
    try:
        audio, sr = sf.read(io.BytesIO(data), dtype="float32", always_2d=True)
    except Exception:  # noqa: BLE001
        raise HTTPException(
            status_code=400,
            detail="この音声ファイルは読み込めませんでした。WAV / MP3 / FLAC / OGG を使ってください。",
        ) from None
    if sr < REF_MIN_SAMPLE_RATE:
        raise HTTPException(
            status_code=400, detail=f"音質が低すぎます（{sr}Hz）。16kHz 以上の音声を使ってください。"
        )
    audio = audio.mean(axis=1)
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak < 1e-3:
        raise HTTPException(status_code=400, detail="音が入っていません。マイクの設定を確認してください。")

    # 無音の削除: 最大音量より 40dB 以上小さい 20ms の区間を両端から削る。0.15秒の余白は残す。
    frame = max(1, int(sr * 0.02))
    n = audio.size // frame
    if n:
        rms = np.sqrt(np.mean(audio[: n * frame].reshape(n, frame) ** 2, axis=1))
        loud = np.nonzero(rms > peak * 10 ** (-40 / 20))[0]
        if loud.size:
            margin = int(sr * 0.15)
            start = max(0, loud[0] * frame - margin)
            end = min(audio.size, (loud[-1] + 1) * frame + margin)
            audio = audio[start:end]
    audio = audio[: int(REF_MAX_SECONDS * sr)]
    seconds = audio.size / sr
    if seconds < min_seconds:
        raise HTTPException(
            status_code=400,
            detail=f"声の部分が短すぎます（{seconds:.1f}秒）。{min_seconds:g}秒以上話してください。",
        )
    return audio.astype(np.float32), sr


# 声の音量: 1つの声の全クリップに同じ調整量（ゲイン）をかける。調整量は「普段どおりに」のクリップ
# （なければ最初のクリップ）の話し声が REF_TARGET_DBFS になるように決める。全クリップに同じだけ
# かけるので、ささやき声は小さく、怒った声は大きく、録音したときの差がそのまま残る。
# それ以外の加工（コンプレッサーやノイズゲートなど）はしない。
REF_TARGET_DBFS = -20.0  # 基準のクリップの、話している部分の RMS（dBFS）
REF_MAX_GAIN_DB = 30.0  # とても小さい録音でも、上げるのはこの dB まで
REF_CEILING = 0.89  # 約 -1dBFS。これを超えるピークは soft_limit() で丸める
NORMAL_PATTERN = 0  # 詳細モードの「普段どおりに」のパターン番号


def speech_level_db(audio: np.ndarray, sr: int) -> float:
    """話している部分の音量（RMS）を測る。

    50ms ごとに区切り、大きい側（上位 5%）から 30dB 以内の区間を話している部分とみなす。

    Args:
        audio: 音声のサンプル。
        sr: サンプリング周波数（Hz）。

    Returns:
        音量（dBFS）。
    """
    x = audio.astype(np.float64)
    hop = max(1, int(sr * 0.05))
    n = max(1, x.size // hop)
    frames = x[: n * hop].reshape(n, hop) if x.size >= hop else x.reshape(1, -1)
    rms = np.sqrt(np.mean(frames**2, axis=1)) + 1e-9
    voiced = rms > np.percentile(rms, 95) * 10 ** (-30 / 20)
    return float(20 * np.log10(np.sqrt(np.mean(rms[voiced] ** 2))))


def voice_gain_db(reference: np.ndarray, sr: int) -> float:
    """基準のクリップを REF_TARGET_DBFS にするための調整量を求める（上限 REF_MAX_GAIN_DB）。

    Args:
        reference: 基準のクリップのサンプル。
        sr: サンプリング周波数（Hz）。

    Returns:
        調整量（dB）。
    """
    return float(min(REF_TARGET_DBFS - speech_level_db(reference, sr), REF_MAX_GAIN_DB))


def soft_limit(y: np.ndarray) -> np.ndarray:
    """大きすぎるピークをなめらかに丸める（音割れのように急に切り取らない）。

    REF_CEILING の 8割（ニー）より小さい部分は変えず、それを超える部分だけを tanh で丸めて
    REF_CEILING に収める。

    Args:
        y: 音声のサンプル。

    Returns:
        丸めたサンプル（float32）。
    """
    y = y.astype(np.float64)
    knee = REF_CEILING * 0.8
    over = np.abs(y) > knee
    if over.any():
        room = REF_CEILING - knee
        a = np.abs(y[over]) - knee
        y[over] = np.sign(y[over]) * (knee + room * np.tanh(a / room))
    return y.astype(np.float32)


def apply_gain(audio: np.ndarray, gain_db: float) -> np.ndarray:
    """音量を調整し、大きすぎるピークを丸める。

    Args:
        audio: 音声のサンプル。
        gain_db: 調整量（dB）。

    Returns:
        調整したサンプル。
    """
    return soft_limit(audio * (10 ** (gain_db / 20)))


CLIP_FILE_RE = re.compile(r"^\d{2}\.wav$")  # 声のフォルダの中のクリップのファイル名（01.wav など）
CLIPS_META = "clips.json"  # 声のフォルダごとに置く、登録方法と各クリップの内容


def voice_meta(speaker_id: str) -> dict:
    """声の内訳（登録方法・音量調整・各クリップ）を返す（編集画面で使う）。

    クリップの名前（label）は clips.json にあればそれを使い、なければファイルから作る。

    Args:
        speaker_id: 話者 ID。

    Returns:
        {"mode": "simple" | "detail" | "files" | "", "gain_db": 調整量 または None,
        "clips": [{"file", "label", "pattern", "seconds"}, ...]}。clips はクリップの順番どおり。
    """
    clips = speaker_clips(speaker_id)
    meta: dict = {}
    folder = SPEAKERS_DIR / speaker_id
    try:
        meta = json.loads((folder / CLIPS_META).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        meta = {}
    by_file = {c.get("file"): c for c in meta.get("clips", []) if isinstance(c, dict)}
    out = []
    for i, clip in enumerate(clips):
        info = by_file.get(clip.name, {})
        try:
            seconds = round(sf.info(str(clip)).duration, 2)
        except Exception:  # noqa: BLE001
            seconds = 0.0
        out.append({
            "file": clip.name,
            "label": str(info.get("label") or (f"音声 {i + 1}" if len(clips) > 1 else "声")),
            "pattern": info.get("pattern") if isinstance(info.get("pattern"), int) else None,
            "seconds": seconds,
        })
    gain = meta.get("gain_db")
    return {
        "mode": str(meta.get("mode") or ""),
        "gain_db": float(gain) if isinstance(gain, (int, float)) else None,
        "clips": out,
    }


def build_voice(
    speaker_id: str | None, layout: dict | None, datas: list[bytes]
) -> tuple[list[dict], str, float]:
    """新しい声（または変更後の声）のクリップの構成を決める。

    layout（省略可）は、最終的なクリップを順番に並べたもの:
        {"mode": "detail", "clips": [{"keep": "03.wav" または "new": 0, "label": "...", "pattern": 2}, ...]}
    "keep" は今の声のクリップをそのまま使い、"new" は n 番目にアップロードされたファイルを使う。
    layout がなければ、アップロードされたファイルを順番にすべてクリップにする。

    Args:
        speaker_id: 変更する話者の ID。新規登録なら None。
        layout: クリップの構成。None ならアップロードされたファイルをそのまま使う。
        datas: アップロードされた音声ファイルの中身。

    Returns:
        (クリップの一覧, 登録方法, 調整量 dB) の組。クリップは {"audio": (サンプル, sr)}（新しいもの。
        声の調整量をかけ済み）か {"copy": パス, "rescale_db": 追加の調整量}（今の声のもの）に、
        "label" と "pattern" を加えた辞書。

    Raises:
        HTTPException: 構成が正しくない・元のクリップがない・長さが範囲外のとき（400）。
    """
    if layout is None:
        layout = {"mode": "files", "clips": [{"new": i} for i in range(len(datas))]}
    items = layout.get("clips")
    if not isinstance(items, list) or not items:
        raise HTTPException(status_code=400, detail="声のサンプルがありません。")
    if len(items) > REF_MAX_CLIPS:
        raise HTTPException(status_code=400, detail=f"音声は {REF_MAX_CLIPS} 本までです。")
    current = {c.name: c for c in speaker_clips(speaker_id)} if speaker_id else {}
    used_new: set[int] = set()
    entries: list[dict] = []
    total = 0.0
    for item in items:
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail="声の指定が正しくありません。")
        entry = {
            "label": str(item.get("label") or "")[:40],
            "pattern": item.get("pattern") if isinstance(item.get("pattern"), int) else None,
        }
        if "keep" in item:
            src = current.get(str(item["keep"]))
            if src is None:
                raise HTTPException(status_code=400, detail="元の声が見つかりません。もう一度編集し直してください。")
            entry["copy"] = src
            total += sf.info(str(src)).duration
        else:
            k = item.get("new")
            if not isinstance(k, int) or not 0 <= k < len(datas) or k in used_new:
                raise HTTPException(status_code=400, detail="声の指定が正しくありません。")
            used_new.add(k)
            audio, sr = prepare_reference(datas[k])
            entry["audio"] = (audio, sr)
            total += audio.size / sr
        entries.append(entry)
    if total < REF_MIN_SECONDS:
        raise HTTPException(
            status_code=400,
            detail=f"声が短すぎます（合計 {total:.1f}秒）。{REF_MIN_SECONDS:g}秒以上にしてください。",
        )
    if total > REF_MAX_TOTAL_SECONDS:
        raise HTTPException(
            status_code=400,
            detail=f"声が長すぎます（合計 {total:.0f}秒）。{REF_MAX_TOTAL_SECONDS:.0f}秒以内にしてください。",
        )
    gain = _decide_gain(speaker_id, entries)
    for entry in entries:
        if "audio" in entry:
            audio, sr = entry["audio"]
            entry["audio"] = (apply_gain(audio, gain), sr)
    return entries, str(layout.get("mode") or ""), gain


def _decide_gain(speaker_id: str | None, entries: list[dict]) -> float:
    """声の音量の調整量を決める。

    「普段どおりに」のクリップ（なければ最初のクリップ）から決める。そのクリップが新しく録音された
    ときは、残すクリップにも新しい調整量との差（rescale_db）を付け、声全体の音量をそろえる。

    Args:
        speaker_id: 変更する話者の ID。新規登録なら None。
        entries: クリップの一覧（必要なら "rescale_db" を書き加える）。

    Returns:
        調整量（dB）。
    """
    ref = next((e for e in entries if e["pattern"] == NORMAL_PATTERN), entries[0])
    old_gain = _stored_gain(speaker_id) if speaker_id else None
    if "audio" in ref:
        gain = voice_gain_db(*ref["audio"])
        if old_gain is not None:
            for e in entries:
                if "copy" in e:
                    e["rescale_db"] = gain - old_gain
        return gain
    if old_gain is not None:
        return old_gain  # 基準のクリップはそのまま: 新しいクリップには今の声と同じ調整量をかける
    # 調整量が記録されていない古い声: 新しいクリップをひとまとまりとして音量をそろえる。
    new = [e["audio"] for e in entries if "audio" in e]
    if not new:
        return 0.0
    return float(np.median([voice_gain_db(a, sr) for a, sr in new]))


def _stored_gain(speaker_id: str) -> float | None:
    """clips.json に記録された、声の音量の調整量を読む。

    Args:
        speaker_id: 話者 ID。

    Returns:
        調整量（dB）。記録がなければ None。
    """
    try:
        meta = json.loads((SPEAKERS_DIR / speaker_id / CLIPS_META).read_text(encoding="utf-8"))
        value = meta.get("gain_db")
        return float(value) if isinstance(value, (int, float)) else None
    except (OSError, ValueError, AttributeError):
        return None


def _remove_voice(speaker_id: str) -> None:
    """話者の声のファイル（フォルダ、または古い形式の .wav）を削除する。

    Args:
        speaker_id: 話者 ID。
    """
    folder = SPEAKERS_DIR / speaker_id
    if folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)
    (SPEAKERS_DIR / f"{speaker_id}.wav").unlink(missing_ok=True)


def _save_voice(speaker_id: str, entries: list[dict], mode: str, gain_db: float) -> None:
    """声のクリップと clips.json を保存する。

    一時フォルダに書いてから古い声と入れ替えるので、生成中のジョブが書きかけの声を読むことはない。

    Args:
        speaker_id: 話者 ID。
        entries: build_voice() が返したクリップの一覧。
        mode: 登録方法。
        gain_db: 声の音量の調整量（clips.json に記録する）。
    """
    SPEAKERS_DIR.mkdir(parents=True, exist_ok=True)
    tag = uuid.uuid4().hex[:8]
    tmp = SPEAKERS_DIR / f"{speaker_id}.new-{tag}"
    tmp.mkdir()
    meta = {"mode": mode, "gain_db": round(gain_db, 2), "clips": []}
    for i, entry in enumerate(entries, 1):
        name = f"{i:02d}.wav"
        if "copy" in entry and abs(entry.get("rescale_db", 0.0)) > 0.05:
            audio, sr = sf.read(str(entry["copy"]), dtype="float32")
            sf.write(str(tmp / name), apply_gain(audio, entry["rescale_db"]), sr, subtype="PCM_16")
        elif "copy" in entry:
            shutil.copy2(entry["copy"], tmp / name)  # 残すクリップ: そのままコピーする
        else:
            audio, sr = entry["audio"]
            sf.write(str(tmp / name), audio, sr, subtype="PCM_16")
        meta["clips"].append({"file": name, "label": entry["label"], "pattern": entry["pattern"]})
    (tmp / CLIPS_META).write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    folder = SPEAKERS_DIR / speaker_id
    old = SPEAKERS_DIR / f"{speaker_id}.old-{tag}"
    if folder.is_dir():
        folder.rename(old)
    tmp.rename(folder)
    (SPEAKERS_DIR / f"{speaker_id}.wav").unlink(missing_ok=True)  # 古い形式（.wav 1ファイル）の声
    shutil.rmtree(old, ignore_errors=True)


def _parse_layout(layout: str | None) -> dict | None:
    """フォームで送られてきた layout（JSON 文字列）を読む。

    Args:
        layout: JSON 文字列。空なら指定なし。

    Returns:
        layout の辞書。指定がなければ None。

    Raises:
        HTTPException: JSON として読めない・辞書でないとき（400）。
    """
    if not layout:
        return None
    try:
        value = json.loads(layout)
    except ValueError:
        raise HTTPException(status_code=400, detail="声の指定が正しくありません。") from None
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="声の指定が正しくありません。")
    return value


# ---------------------------------------------------------------- テキスト


_SENTENCE_END = re.compile(r"(?<=[。！？!?…])|\n+")


def split_text(text: str) -> list[str]:
    """長いテキストを、モデルが1回で読める長さ（CHUNK_CHARS 文字まで）のかたまりに分ける。

    文の終わり（。！？…や改行）で区切り、短い文は CHUNK_CHARS を超えない範囲でまとめる。

    Args:
        text: 読み上げるテキスト。

    Returns:
        かたまりの一覧（順番どおり）。
    """
    sentences = [s.strip() for s in _SENTENCE_END.split(text) if s and s.strip()]
    pieces: list[str] = []
    for sentence in sentences:
        # 1文が長すぎるときは読点などで切る。切れる場所がなければ文字数で切る。
        while len(sentence) > CHUNK_CHARS:
            cut = max(sentence.rfind(c, 0, CHUNK_CHARS) for c in "、,，　 ")
            cut = cut + 1 if cut > CHUNK_CHARS // 3 else CHUNK_CHARS
            pieces.append(sentence[:cut])
            sentence = sentence[cut:].strip()
        if sentence:
            pieces.append(sentence)
    chunks: list[str] = []
    for piece in pieces:
        if chunks and len(chunks[-1]) + len(piece) <= CHUNK_CHARS:
            chunks[-1] += piece
        else:
            chunks.append(piece)
    return chunks


# ---------------------------------------------------------------- 生成した音声の後処理
# モデルが生成した音声には、2種類のノイズが残ることがある:
#  - 一部のかたまりの最後、話し終わったあと（生成が打ち切られる位置）に入る、短く大きな「ボッ」という音。
#    文の切れ目で聞こえる。
#  - 間（文と文の間、読点、話し始めの前と話し終わりの後）に入る、低いゴーッ・サーッという音。
# どちらもかたまりごとに取り除く。話している部分には手を加えない。
# 音量はすべて、そのかたまりの音量の上位 10%（90パーセンタイル）を基準にした相対値（dB）。

PAUSE_CORE_DB = -22.0  # 基準からこの dB 以内の区間は、確実に話している部分とみなす
PAUSE_GROW_DB = -38.0  # 話している部分を、この dB までの隣の区間へ広げる（話し始めや語尾の小さい音）
PAUSE_PRE_S = 0.03  # 秒。話している部分の前に残す長さ
PAUSE_POST_S = 0.06  # 秒。話している部分の後に残す長さ（語尾は小さくなりながら消えていくため）
PAUSE_MIN_S = 0.10  # 秒。これより短い間はそのまま残す
PAUSE_FLOOR_DB = -50.0  # 間の音を、この dB まで下げる
PAUSE_RAMP_S = 0.015  # 秒。間の前後で音量をなめらかに変える長さ
TAIL_BURST_MAX_S = 0.15  # 秒。かたまりの最後にある、この長さ以下の音が…
TAIL_BURST_GAP_S = 0.08  # 秒。…この長さ以上の静かな部分の後にあれば、それを最後の「ボッ」とみなす


def _frame_db(x: np.ndarray, sr: int) -> tuple[np.ndarray, int]:
    """音声を 10ms ごとに区切り、区間ごとの音量（dB）を求める。

    Args:
        x: 音声のサンプル。
        sr: サンプリング周波数（Hz）。

    Returns:
        (区間ごとの音量 dB の配列, 1区間のサンプル数) の組。
    """
    hop = max(1, int(sr * 0.01))
    n = x.size // hop
    frames = x[: n * hop].reshape(n, hop).astype(np.float64)
    return 20 * np.log10(np.sqrt((frames**2).mean(1)) + 1e-9), hop


def _grow(seed: np.ndarray, allowed: np.ndarray) -> np.ndarray:
    """seed で True の連続部分を、allowed が True の隣の区間へ広げる（前向き・後ろ向きの両方）。

    Args:
        seed: 広げる元（確実に話している区間）。
        allowed: 広げてよい区間。

    Returns:
        広げたあとの真偽値の配列。
    """
    out = seed.copy()
    for i in range(1, out.size):
        if not out[i] and allowed[i] and out[i - 1]:
            out[i] = True
    for i in range(out.size - 2, -1, -1):
        if not out[i] and allowed[i] and out[i + 1]:
            out[i] = True
    return out


def cut_tail_burst(x: np.ndarray, sr: int) -> np.ndarray:
    """かたまりの最後、話し終わったあとにある短く大きな音（「ボッ」）を切り取る。

    最後の音が TAIL_BURST_MAX_S 以下の長さで、その前に TAIL_BURST_GAP_S 以上の静かな部分が
    あるときだけ切り取る。それ以外はそのまま返す。

    Args:
        x: 1つのかたまりの音声。
        sr: サンプリング周波数（Hz）。

    Returns:
        切り取ったあとの音声。
    """
    db, hop = _frame_db(x, sr)
    n = db.size
    if n < 30:
        return x
    level = np.percentile(db, 90)
    k = n
    while k > 0 and db[k - 1] < level - 30:  # 最後に残るごく小さな音は飛ばす
        k -= 1
    j = k
    while j > 0 and db[j - 1] > level - 25:  # 最後の音
        j -= 1
    q = j
    while q > 0 and db[q - 1] <= level - 25:  # その前の静かな部分（ノイズは含む）
        q -= 1
    if 0 < (k - j) * 0.01 <= TAIL_BURST_MAX_S and (j - q) * 0.01 >= TAIL_BURST_GAP_S and q > 0:
        return x[: j * hop]  # その前の間は残す（clean_pauses で静かにする）
    return x


def clean_pauses(x: np.ndarray, sr: int) -> np.ndarray:
    """間のノイズを PAUSE_FLOOR_DB まで下げる。

    話している部分（と、その前後に残す余白）以外で、PAUSE_MIN_S 以上続く部分（または先頭・末尾に
    接する部分）を間とみなす。音量は間の内側でなめらかに変えるので、話している部分には影響しない。

    Args:
        x: 1つのかたまりの音声。
        sr: サンプリング周波数（Hz）。

    Returns:
        間を静かにした音声。
    """
    db, hop = _frame_db(x, sr)
    n = db.size
    if n < 10:
        return x
    level = np.percentile(db, 90)
    speech = _grow(db > level + PAUSE_CORE_DB, db > level + PAUSE_GROW_DB)
    pre, post = round(PAUSE_PRE_S / 0.01), round(PAUSE_POST_S / 0.01)
    keep = speech.copy()
    for i in np.flatnonzero(speech):
        keep[max(0, i - pre): min(n, i + post + 1)] = True
    pause = np.zeros(n, dtype=bool)
    i = 0
    while i < n:
        if keep[i]:
            i += 1
            continue
        j = i
        while j < n and not keep[j]:
            j += 1
        if (j - i) * 0.01 >= PAUSE_MIN_S or i == 0 or j == n:
            pause[i:j] = True
        i = j
    if not pause.any():
        return x
    p = np.repeat(pause, hop).astype(np.float64)
    p = np.concatenate([p, np.full(x.size - p.size, float(pause[-1]))])
    # 各間を両端から音量変化の長さだけ縮めてから、なめらかにする: 音量の変化が間の内側に収まる
    r = max(1, int(sr * PAUSE_RAMP_S))
    w = 2 * r + 1
    eroded = (np.convolve(np.pad(p, (r, r), mode="edge"), np.ones(w), mode="valid") >= w - 0.5).astype(np.float64)
    gain = 1.0 - (1.0 - 10 ** (PAUSE_FLOOR_DB / 20)) * eroded
    gain = np.convolve(np.pad(gain, (r, r), mode="edge"), np.ones(w) / w, mode="valid")
    return (x * gain).astype(np.float32)


def clean_output(x: np.ndarray, sr: int) -> np.ndarray:
    """生成した1つのかたまりの後処理: 最後の「ボッ」を切り、間を静かにし、両端を 5ms でフェードする。

    Args:
        x: 1つのかたまりの音声。
        sr: サンプリング周波数（Hz）。

    Returns:
        後処理した音声（float32）。
    """
    y = clean_pauses(cut_tail_burst(x.astype(np.float32), sr), sr)
    k = min(int(sr * 0.005), y.size // 2)
    if k:
        y[:k] *= np.linspace(0.0, 1.0, k, dtype=np.float32)
        y[-k:] *= np.linspace(1.0, 0.0, k, dtype=np.float32)
    return y


# ---------------------------------------------------------------- モデル


_checkpoint_paths: dict[str, str] = {}  # {モデルID: ダウンロード済みのチェックポイントのパス}


_available_models: list[str] | None = None


def available_models() -> list[str]:
    """この PC で使えるモデルの ID を返す（MODELS の順番どおり）。

    MODELS に "devices" があるモデルは、その種類の GPU で動いているときだけ使える
    （例: 軽量（INT8）は NVIDIA の GPU が必要）。結果は最初に調べたものを使い回す。

    Returns:
        モデル ID の一覧。
    """
    global _available_models
    if _available_models is None:
        device = default_runtime_device()
        _available_models = [
            k for k, v in MODELS.items() if "devices" not in v or device in v["devices"].split(",")
        ]
    return _available_models


def _model_downloaded(model_id: str) -> bool:
    """モデルの重みがダウンロード済み（Hugging Face のキャッシュにある）か調べる。

    画面に「ダウンロード中」と「準備中」のどちらを出すかを決めるために使う。

    Args:
        model_id: MODELS のキー。

    Returns:
        ダウンロード済みなら True。
    """
    from huggingface_hub import try_to_load_from_cache

    parts = MODELS[model_id]["repo"].split("/")
    repo_id, subfolder = "/".join(parts[:2]), "/".join(parts[2:])
    filename = f"{subfolder}/model.safetensors" if subfolder else "model.safetensors"
    try:
        return isinstance(try_to_load_from_cache(repo_id, filename), str)
    except Exception:  # noqa: BLE001 - 分からなければ「準備中」と表示するだけ
        return True


def _runtime_key(model_id: str) -> RuntimeKey:
    """モデルを読み込むためのキーを作る（チェックポイントがなければダウンロードする）。

    Args:
        model_id: MODELS のキー。

    Returns:
        get_cached_runtime() に渡すキー。
    """
    spec = MODELS[model_id]
    if model_id not in _checkpoint_paths:
        _checkpoint_paths[model_id] = str(download_hf_checkpoint(spec["repo"]))
    device = default_runtime_device()
    return RuntimeKey(
        checkpoint=_checkpoint_paths[model_id],
        model_device=device,
        model_precision=spec["model_precision"],
        codec_device=device,
        codec_precision=spec["codec_precision"],
    )


# ---------------------------------------------------------------- 履歴の保存

_ID_RE = re.compile(r"^[0-9a-f]{32}$")  # 端末 ID・履歴 ID の形（32桁の16進数）


def _device_dir(device: str) -> Path:
    """端末の履歴フォルダのパスを返す。

    Args:
        device: 端末 ID。

    Returns:
        履歴フォルダのパス（まだないこともある）。

    Raises:
        HTTPException: 端末 ID の形が正しくないとき（400）。
    """
    if not _ID_RE.match(device):
        raise HTTPException(status_code=400, detail="不正な端末IDです")
    return HISTORY_DIR / device


def _item_paths(device: str, item_id: str) -> tuple[Path, Path]:
    """履歴1件の音声とメタデータのパスを返す。

    Args:
        device: 端末 ID。
        item_id: 履歴 ID。

    Returns:
        (音声 .mp3 のパス, メタデータ .json のパス) の組。

    Raises:
        HTTPException: 履歴 ID の形が正しくないとき（404）、端末 ID の形が正しくないとき（400）。
    """
    if not _ID_RE.match(item_id):
        raise HTTPException(status_code=404, detail="履歴が見つかりません")
    d = _device_dir(device)
    return d / f"{item_id}.mp3", d / f"{item_id}.json"


def save_history(job: "Job", mp3: bytes) -> dict:
    """完成した音声を履歴として保存する。

    Args:
        job: 完了したジョブ。
        mp3: 音声（MP3）の中身。

    Returns:
        保存したメタデータ（ページに送る形）。
    """
    audio_path, meta_path = _item_paths(job.device, job.id)
    audio_path.parent.mkdir(parents=True, exist_ok=True)
    meta = {
        "id": job.id,
        "text": job.text,
        "speaker": job.speaker,
        "model": job.model,
        "speed": job.speed,
        "expression": job.expression,
        "caption": job.caption,
        "seed": job.seed,
        "duration": round(job.duration, 2),
        "elapsed": round(job.elapsed, 2),
        "wait": round(max(0.0, (job.started or job.created) - job.created), 2),
        "chars": len(job.text),
        "size": len(mp3),
        "created": time.time(),
    }
    audio_path.write_bytes(mp3)
    # .json は最後に書く: 履歴は音声を書き終えてから初めて存在することになる。
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    return meta


def list_history(device: str) -> list[dict]:
    """端末の履歴を新しい順に返す。

    音声ファイルがあるものだけを返す。.mp3 が手で削除されて残った .json は、ここで削除する。

    Args:
        device: 端末 ID。

    Returns:
        メタデータの一覧（size にファイルの大きさを入れる）。
    """
    d = _device_dir(device)
    if not d.is_dir():
        return []
    items = []
    for meta_path in d.glob("*.json"):
        audio_path = meta_path.with_suffix(".mp3")
        if not audio_path.is_file():
            meta_path.unlink(missing_ok=True)
            print(f"[webapp] history {meta_path.stem[:8]}: audio was removed, dropping entry", flush=True)
            continue
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        meta["size"] = audio_path.stat().st_size
        items.append(meta)
    items.sort(key=lambda m: m.get("created", 0), reverse=True)
    return items


def set_favorite(device: str, item_id: str, favorite: bool) -> dict:
    """履歴をお気に入りにする・外す（その履歴の .json に記録する）。

    Args:
        device: 端末 ID。
        item_id: 履歴 ID。
        favorite: お気に入りにするなら True。

    Returns:
        書き換えたあとのメタデータ。

    Raises:
        HTTPException: 履歴が見つからないとき（404）。
    """
    audio_path, meta_path = _item_paths(device, item_id)
    if not (audio_path.is_file() and meta_path.is_file()):
        raise HTTPException(status_code=404, detail="履歴が見つかりません")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["favorite"] = bool(favorite)
    tmp = meta_path.with_name(meta_path.stem + ".tmp")  # *.json にしない: 書きかけを一覧に出さないため
    tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, meta_path)
    meta["size"] = audio_path.stat().st_size
    return meta


def delete_history(device: str, item_id: str) -> bool:
    """履歴1件（音声とメタデータ）を削除する。

    Args:
        device: 端末 ID。
        item_id: 履歴 ID。

    Returns:
        削除する前に存在していれば True。
    """
    audio_path, meta_path = _item_paths(device, item_id)
    existed = audio_path.exists() or meta_path.exists()
    audio_path.unlink(missing_ok=True)
    meta_path.unlink(missing_ok=True)
    return existed


# ---------------------------------------------------------------- ジョブの待ち行列


class Notifier:
    """待ち行列やジョブが変わったことを、開いているイベントストリーム（/api/events）に知らせる。

    ワーカースレッドからも、リクエストの処理（イベントループ）からも呼ばれる。
    """

    def __init__(self) -> None:
        """購読者のいない状態で作る。"""
        self._lock = threading.Lock()
        self._subs: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()

    def subscribe(self) -> tuple[asyncio.AbstractEventLoop, asyncio.Event]:
        """変化の知らせを受け取る購読を始める（イベントループの中から呼ぶ）。

        Returns:
            (イベントループ, 変化があったときにセットされる Event) の組。unsubscribe() に渡す。
        """
        sub = (asyncio.get_running_loop(), asyncio.Event())
        with self._lock:
            self._subs.add(sub)
        return sub

    def unsubscribe(self, sub) -> None:
        """購読をやめる。

        Args:
            sub: subscribe() が返した組。
        """
        with self._lock:
            self._subs.discard(sub)

    def notify(self) -> None:
        """すべての購読者に変化を知らせる（どのスレッドから呼んでもよい）。"""
        with self._lock:
            subs = list(self._subs)
        for loop, event in subs:
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:  # イベントループがもうない（サーバーの終了中）
                pass


notifier = Notifier()  # アプリ全体で1つの通知役


@dataclass
class Job:
    """読み上げのジョブ1件。

    Attributes:
        id: ジョブ ID（完成した履歴の ID にもなる）。
        text: 読み上げるテキスト。
        speaker: 話者 ID。
        model: モデル ID。
        speed: 話す速さ（1.0 が標準）。
        expression: 表現の強さ（EXPRESSIONS のキー）。
        seed: 生成に使うシード値。
        chunks: 1回ずつ生成するテキストのかたまり。
        ref_wavs: 参照音声（話者のクリップ）のパス。
        device: 依頼した端末の ID。
        caption: 話し方の指示。
        created: 受け付けた時刻。
        started: 処理を始めた時刻。
        last_seen: ページが最後に状態を確かめた時刻（放置されたジョブの判定に使う）。
        state: 状態（queued / loading / running / done / error / canceled）。
        progress: 進み具合（0〜1）。
        message: エラーや取り消しの理由。
        cancel: 取り消しを頼まれたら True。
        finished: 終わった時刻。
        duration: 完成した音声の長さ（秒）。
        elapsed: 生成にかかった時間（秒）。
        history: 完成したときに保存した履歴のメタデータ。
    """

    id: str
    text: str
    speaker: str
    model: str
    speed: float
    expression: str
    seed: int
    chunks: list[str]
    ref_wavs: list[str]
    device: str
    caption: str = ""
    created: float = field(default_factory=time.time)
    started: float | None = None
    last_seen: float = field(default_factory=time.time)
    state: str = "queued"  # queued（待機中）| loading（モデル切替中）| running（生成中）| done | error | canceled
    progress: float = 0.0
    message: str = ""
    cancel: bool = False
    finished: float | None = None
    duration: float = 0.0
    elapsed: float = 0.0
    history: dict | None = None  # 完成したときに保存した履歴


class Scheduler:
    """全端末のジョブを、受け付けた順番どおりに1件ずつ処理する（ワーカースレッド1本）。

    待ち行列とジョブの状態は self._cv（Condition）で守る。名前が _locked で終わるメソッドは、
    そのロックを持った状態で呼ぶ。

    Attributes:
        loaded: 読み込み済みのモデル ID。
        loading: 読み込み中のモデル ID。
        phase: 読み込み中の段階。"download"（重みをダウンロード中）か "load"（メモリに読み込み中）。
        error: 直近のモデル読み込みのエラー。
    """

    def __init__(self) -> None:
        """待ち行列を空にして、ワーカースレッドを起動する。"""
        self._cv = threading.Condition()
        self._jobs: dict[str, Job] = {}
        self._queue: deque[str] = deque()
        self._current: Job | None = None
        self._preload: str | None = None
        self.loaded: str | None = None
        self.loading: str | None = None
        self.phase: str | None = None  # モデルの読み込み中の段階: "download"（初回のダウンロード）か "load"
        self.error: str | None = None
        threading.Thread(target=self._run, name="tts-worker", daemon=True).start()

    # ---- リクエストの処理から呼ぶ

    def submit(self, job: Job) -> Job:
        """ジョブを待ち行列の最後に加える。

        Args:
            job: 新しいジョブ。

        Returns:
            加えたジョブ。

        Raises:
            HTTPException: 待ち行列がいっぱいのとき（429）。
        """
        with self._cv:
            self._expire_locked()
            if len(self._queue) >= MAX_QUEUE:
                raise HTTPException(
                    status_code=429, detail="混み合っています。しばらくしてからお試しください。"
                )
            self._jobs[job.id] = job
            self._queue.append(job.id)
            self._cv.notify_all()
        notifier.notify()
        return job

    def get(self, job_id: str) -> Job:
        """ジョブを取り出し、ページが状態を確かめた時刻（last_seen）を更新する。

        Args:
            job_id: ジョブ ID。

        Returns:
            ジョブ。

        Raises:
            HTTPException: ジョブが見つからない（期限切れなど）とき（404）。
        """
        with self._cv:
            job = self._jobs.get(job_id)
            if job is None:
                raise HTTPException(status_code=404, detail="ジョブが見つかりません（期限切れ）")
            job.last_seen = time.time()
            return job

    def ahead(self, job: Job) -> int:
        """このジョブより先に処理されるジョブの数。

        Args:
            job: ジョブ。

        Returns:
            先に処理されるジョブの数（処理中のものも含む）。待機中でなければ 0。
        """
        with self._cv:
            if job.state != "queued":
                return 0
            try:
                idx = self._queue.index(job.id)
            except ValueError:
                return 0
            # 先に処理中のジョブがあれば、それも数える。起動時のモデルの事前読み込み（ジョブではない）は数えない。
            return idx + (1 if self._current is not None else 0)

    def cancel(self, job_id: str) -> None:
        """ジョブを取り消す。待機中ならすぐに取り消し、処理中なら次のかたまりの前で止まる。

        Args:
            job_id: ジョブ ID（見つからなければ何もしない）。
        """
        with self._cv:
            job = self._jobs.get(job_id)
            if job is None:
                return
            job.cancel = True
            if job.state == "queued":
                self._queue.remove(job.id)
                self._finish_locked(job, "canceled", "キャンセルしました")

    def get_owned(self, job_id: str, device: str) -> Job:
        """その端末が依頼したジョブだけを取り出す（ほかの端末のジョブは見えないようにする）。

        Args:
            job_id: ジョブ ID。
            device: 端末 ID。

        Returns:
            ジョブ。

        Raises:
            HTTPException: 見つからない、またはほかの端末のジョブのとき（404）。
        """
        job = self.get(job_id)
        if job.device != device:
            raise HTTPException(status_code=404, detail="ジョブが見つかりません（期限切れ）")
        return job

    def request_preload(self, model_id: str) -> None:
        """起動時にモデルを読み込んでおく。その後は、ジョブが必要としたときだけモデルを切り替える。

        Args:
            model_id: 読み込むモデル ID。
        """
        with self._cv:
            if self._queue or self._current is not None or self.loaded == model_id:
                return
            self._preload = model_id
            self._cv.notify_all()

    def status(self) -> dict:
        """サーバー全体の状態（画面上部の表示に使う）。

        Returns:
            {"loaded", "loading", "phase", "error", "busy", "queued"} の辞書。
        """
        with self._cv:
            return {
                "loaded": self.loaded,
                "loading": self.loading,
                "phase": self.phase,
                "error": self.error,
                "busy": self._current is not None,
                "queued": len(self._queue),
            }

    # ---- ワーカー

    def _finish_locked(self, job: Job, state: str, message: str = "") -> None:
        """ジョブを終わった状態にする（ロックを持って呼ぶ）。

        Args:
            job: ジョブ。
            state: 終わったときの状態（done / error / canceled）。
            message: エラーや取り消しの理由。
        """
        job.state = state
        job.message = message
        job.finished = time.time()
        notifier.notify()

    def _expire_locked(self) -> None:
        """放置された待機中のジョブを取り消し、古くなった完了済みのジョブを忘れる（ロックを持って呼ぶ）。"""
        now = time.time()
        for job_id in list(self._queue):
            job = self._jobs[job_id]
            if now - job.last_seen > ABANDON_SECONDS:
                self._queue.remove(job_id)
                self._finish_locked(job, "canceled", "ページが閉じられたため取り消しました")
                print(f"[webapp] dropped abandoned job {job_id[:8]}", flush=True)
        for job_id, job in list(self._jobs.items()):
            if job.finished is not None and now - job.finished > RESULT_TTL_SECONDS:
                del self._jobs[job_id]

    def _load(self, model_id: str):
        """モデルを読み込む（読み込み済みならそれを使う）。

        Args:
            model_id: モデル ID。

        Returns:
            読み込んだランタイム。

        Raises:
            Exception: 読み込みに失敗したとき（self.error にも記録する）。
        """
        if self.loaded != model_id:
            self.loading = model_id
            self.phase = "load" if _model_downloaded(model_id) else "download"
            notifier.notify()
        self.error = None
        try:
            t0 = time.perf_counter()
            key = _runtime_key(model_id)  # 重みがなければ、ここでダウンロードする
            if self.phase == "download":
                self.phase = "load"
                notifier.notify()
            runtime, reloaded = get_cached_runtime(key)
            if reloaded:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                print(f"[webapp] loaded {model_id} in {time.perf_counter() - t0:.1f}s", flush=True)
        except Exception as exc:
            self.error = f"{type(exc).__name__}: {exc}"
            raise
        finally:
            self.loading = None
            self.phase = None
            notifier.notify()
        self.loaded = model_id
        return runtime

    def _run(self) -> None:
        """ワーカースレッドの本体。待ち行列からジョブを1件ずつ取り出して処理し続ける。"""
        while True:
            with self._cv:
                while not self._queue and self._preload is None:
                    self._cv.wait(timeout=30)
                    self._expire_locked()
                self._expire_locked()
                if self._queue:
                    job = self._jobs[self._queue.popleft()]
                    job.started = time.time()
                    self._preload = None
                    job.state = "loading" if self.loaded != job.model else "running"
                    self._current = job
                    notifier.notify()
                else:
                    job = None
                    preload, self._preload = self._preload, None

            if job is None:
                if preload is not None:
                    try:
                        self._load(preload)
                    except Exception as exc:
                        print(f"[webapp] preload {preload} failed: {exc}", flush=True)
                continue

            try:
                self._process(job)
            except Exception as exc:  # noqa: BLE001 - エラーはページに伝える
                print(f"[webapp] job {job.id[:8]} failed: {exc}", flush=True)
                with self._cv:
                    self._finish_locked(job, "error", f"{type(exc).__name__}: {exc}")
            finally:
                with self._cv:
                    self._current = None
                notifier.notify()

    def _process(self, job: Job) -> None:
        """ジョブを1件処理する: かたまりごとに生成・後処理し、つないで MP3 にして履歴に保存する。

        Args:
            job: 処理するジョブ。
        """
        t0 = time.perf_counter()
        if not all(Path(p).is_file() for p in job.ref_wavs):
            with self._cv:
                self._finish_locked(job, "error", "話者が削除されたため生成できませんでした")
            return
        runtime = self._load(job.model)
        job.state = "running"
        notifier.notify()
        n = len(job.chunks)
        pieces: list[np.ndarray] = []
        sample_rate = 0
        for i, chunk in enumerate(job.chunks):
            if job.cancel:
                with self._cv:
                    self._finish_locked(job, "canceled", "キャンセルしました")
                return

            def on_step(step: int, total: int, i: int = i) -> None:
                """サンプリングの1ステップごとに、進み具合を更新して知らせる。"""
                job.progress = (i + min(step, total) / max(total, 1)) / n
                notifier.notify()

            result = runtime.synthesize(
                SamplingRequest(
                    text=chunk,
                    # クリップが1つなら ref_wav で渡す。複数なら ref_wavs で渡し、それぞれ符号化してから
                    # つなぐ（学習のときと同じ）。
                    ref_wav=job.ref_wavs[0] if len(job.ref_wavs) == 1 else None,
                    ref_wavs=job.ref_wavs if len(job.ref_wavs) > 1 else None,
                    duration_scale=1.0 / job.speed,
                    cfg_scale_text=EXPRESSIONS[job.expression]["cfg_text"],
                    cfg_scale_speaker=EXPRESSIONS[job.expression]["cfg_speaker"],
                    caption=job.caption or None,
                    cfg_scale_caption=EXPRESSIONS[job.expression]["cfg_caption"],
                    cfg_min_t=EXPRESSIONS[job.expression]["cfg_min_t"],
                    seed=job.seed,
                ),
                step_callback=on_step,
            )
            sample_rate = result.sample_rate
            audio = result.audio.detach().float().cpu()
            audio = audio.mean(dim=0) if audio.ndim == 2 else audio.reshape(-1)
            if i:
                pieces.append(np.zeros(int(sample_rate * CHUNK_GAP_SECONDS), dtype=np.float32))
            pieces.append(clean_output(audio.numpy(), sample_rate))
            job.progress = (i + 1) / n

        wav = np.concatenate(pieces)
        if sample_rate != OUTPUT_SAMPLE_RATE:
            wav = AF.resample(torch.from_numpy(wav), sample_rate, OUTPUT_SAMPLE_RATE).numpy()
            sample_rate = OUTPUT_SAMPLE_RATE
        buf = io.BytesIO()
        sf.write(buf, np.clip(wav, -1.0, 1.0), sample_rate, **MP3_KWARGS)
        job.duration = len(wav) / sample_rate
        job.elapsed = time.perf_counter() - t0
        job.history = save_history(job, buf.getvalue())
        with self._cv:
            self._finish_locked(job, "done")
        print(
            f"[webapp] job {job.id[:8]} {job.speaker}/{job.model}: {len(job.text)} chars, "
            f"{n} chunk(s), {job.duration:.1f}s audio in {job.elapsed:.1f}s",
            flush=True,
        )


scheduler: Scheduler | None = None  # 最初に使うときに作る（インポートしただけではスレッドを起動しない）


def _sched() -> Scheduler:
    """アプリ全体で1つの Scheduler を返す（なければ作る）。

    Returns:
        Scheduler。
    """
    global scheduler
    if scheduler is None:
        scheduler = Scheduler()
    return scheduler


# ---------------------------------------------------------------- Web アプリ


class TTSBody(BaseModel):
    """読み上げの依頼（POST /api/jobs の本文）。"""

    text: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    speaker: str
    model: str = DEFAULT_MODEL
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    expression: str = DEFAULT_EXPRESSION
    caption: str = Field(default="", max_length=MAX_CAPTION_CHARS)
    seed: int | None = None


app = FastAPI(title="Irodori-Speach")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.middleware("http")
async def device_cookie(request: Request, call_next):
    """ブラウザごとに、長く使うランダムな端末 ID を Cookie で持たせる（ミドルウェア）。

    Cookie はサーバー側で設定する（HttpOnly）ので、スマホのブラウザでも普通のサイトデータと
    同じだけ長く残る。端末 ID は request.state.device に入れて、各 API で使う。
    """
    device = request.cookies.get(DEVICE_COOKIE, "")
    is_new = not _ID_RE.match(device)
    if is_new:
        device = uuid.uuid4().hex
    request.state.device = device
    response = await call_next(request)
    if is_new or request.url.path == "/":
        response.set_cookie(
            DEVICE_COOKIE,
            device,
            max_age=DEVICE_COOKIE_MAX_AGE,
            httponly=True,
            samesite="lax",
        )
    return response


@app.middleware("http")
async def revalidate_static(request: Request, call_next):
    """静的ファイルに Cache-Control: no-cache を付ける（ミドルウェア）。

    ブラウザに、古い app.js や CSS を黙って使い続けさせず、新しいものがないか毎回確かめさせる。
    """
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


_STATIC_REF = re.compile(r'(/static/[\w.-]+\.(?:js|css))"')  # ページ内の JS・CSS への参照


def _render_page(name: str) -> str:
    """ページの HTML を返す。JS・CSS への参照には ?v=<更新時刻> を付け、更新がキャッシュに隠れないようにする。

    Args:
        name: static フォルダの中の HTML ファイル名。

    Returns:
        HTML。
    """
    html = (STATIC_DIR / name).read_text(encoding="utf-8")

    def versioned(m: re.Match) -> str:
        """参照1つに ?v=<更新時刻> を付ける。"""
        path = STATIC_DIR / m.group(1).removeprefix("/static/")
        version = int(path.stat().st_mtime) if path.is_file() else 0
        return f'{m.group(1)}?v={version}"'

    return _STATIC_REF.sub(versioned, html)

# モバイル版を返すユーザーエージェント
_MOBILE_UA = re.compile(r"Mobi|Android|iPhone|iPod|iPad|Windows Phone", re.IGNORECASE)


@app.get("/")
def index(request: Request, ui: str | None = None) -> HTMLResponse:
    """トップページ。ユーザーエージェントでモバイル版かデスクトップ版を選ぶ。

    Args:
        request: リクエスト。
        ui: "mobile" か "desktop" を指定すると、その版を返す。
    """
    if ui not in {"mobile", "desktop"}:
        ui = "mobile" if _MOBILE_UA.search(request.headers.get("user-agent", "")) else "desktop"
    return HTMLResponse(_render_page(f"{ui}.html"), headers={"Cache-Control": "no-cache"})


@app.get("/api/config")
def config() -> dict:
    """ページの初期化に使う設定（話者・モデル・制限・例・絵文字など）を返す。"""
    return {
        "speakers": list_speakers(),
        "models": [
            {"id": k, "label": MODELS[k]["label"], "detail": MODELS[k]["detail"]} for k in available_models()
        ],
        "default_model": DEFAULT_MODEL,
        "max_chars": MAX_TEXT_CHARS,
        "max_caption_chars": MAX_CAPTION_CHARS,
        "caption_examples": CAPTION_EXAMPLES,
        "speaker_limits": {
            "min_seconds": REF_MIN_SECONDS,
            "max_seconds": REF_MAX_SECONDS,
            "clip_min_seconds": REF_CLIP_MIN_SECONDS,
            "max_total_seconds": REF_MAX_TOTAL_SECONDS,
            "max_clips": REF_MAX_CLIPS,
            "name_max": SPEAKER_NAME_MAX,
        },
        "https_port": HTTPS_PORT,
        "emojis": [
            {"emoji": e.emoji, "label": e.label, "description": e.description}
            for e in EMOJI_PALETTE_ITEMS
        ],
    }


@app.get("/api/status")
def status() -> dict:
    """サーバー全体の状態を返す。"""
    return _sched().status()


def _job_view(job: Job) -> dict:
    """ジョブの状態を、ページに送る形にする。

    Args:
        job: ジョブ。

    Returns:
        {"id", "state", "ahead", "progress", "message", "model", "seed", "duration", "elapsed",
        "history"} の辞書。
    """
    return {
        "id": job.id,
        "state": job.state,
        "ahead": _sched().ahead(job),
        "progress": round(job.progress, 3),
        "message": job.message,
        "model": job.model,
        "seed": job.seed,
        "duration": round(job.duration, 2),
        "elapsed": round(job.elapsed, 2),
        "history": job.history,
    }


@app.post("/api/jobs")
def create_job(body: TTSBody, request: Request) -> dict:
    """読み上げを依頼する（ジョブを待ち行列に加える）。

    Raises:
        HTTPException: モデルや表現の強さが不明・話者が見つからない・テキストが空のとき（400）、
            待ち行列がいっぱいのとき（429）。
    """
    if body.model not in MODELS:
        raise HTTPException(status_code=400, detail=f"不明なモデル: {body.model}")
    if body.model not in available_models():
        raise HTTPException(
            status_code=400,
            detail=f"このPCでは「{MODELS[body.model]['label']}」は使えません（NVIDIA の GPU が必要です）。",
        )
    if body.expression not in EXPRESSIONS:
        raise HTTPException(status_code=400, detail=f"不明な表現の強さ: {body.expression}")
    refs = speaker_refs(body.speaker)
    chunks = split_text(body.text)
    if not chunks:
        raise HTTPException(status_code=400, detail="読み上げるテキストを入力してください。")
    job = Job(
        id=uuid.uuid4().hex,
        text=body.text,
        speaker=body.speaker,
        model=body.model,
        speed=body.speed,
        expression=body.expression,
        seed=body.seed if body.seed is not None else random.randint(0, 2**31 - 1),
        chunks=chunks,
        ref_wavs=refs,
        device=request.state.device,
        caption=" ".join(body.caption.split()),
    )
    return _job_view(_sched().submit(job))


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str, request: Request) -> dict:
    """ジョブの状態を返す（イベントストリームが届かないときの予備）。"""
    return _job_view(_sched().get_owned(job_id, request.state.device))


@app.post("/api/jobs/{job_id}/cancel")
def job_cancel(job_id: str, request: Request) -> dict:
    """ジョブを取り消す。"""
    _sched().get_owned(job_id, request.state.device)
    _sched().cancel(job_id)
    return {"ok": True}


EVENT_MIN_INTERVAL_S = 0.2  # 秒。進み具合はサンプリングの1ステップごとに変わるが、表示にはこの間隔で十分
EVENT_PING_S = 15.0  # 秒。変化がなくてもこの間隔でコメント行を送り、切れた接続に気づけるようにする
SERVERS: list = []  # 動いている uvicorn サーバー。終了するときは、開いているストリームも閉じる


@app.get("/api/events")
async def events(request: Request, job: str | None = None) -> StreamingResponse:
    """Server-Sent Events: サーバーの状態（?job= を付けたときはそのジョブの状態も）を、変化したときに送る。

    ページから毎秒問い合わせる代わりに使う。接続している間は、ジョブがページから確かめられている
    ものとして扱う（放置されたジョブとして取り消されない）。

    Args:
        request: リクエスト。
        job: 状態を受け取りたいジョブの ID（省略可）。

    Returns:
        text/event-stream の応答。各メッセージは {"status": ..., "job": ...} の JSON。
        ジョブが見つからないときの job は {"id", "state": "gone", "message"}。
    """
    sched = _sched()
    device = request.state.device

    def snapshot() -> str:
        """今の状態を JSON 文字列にする。"""
        payload: dict = {"status": sched.status()}
        if job:
            try:
                # get_owned は、開いているページがまだジョブを待っていることの記録も兼ねる
                payload["job"] = _job_view(sched.get_owned(job, device))
            except HTTPException as exc:
                payload["job"] = {"id": job, "state": "gone", "message": exc.detail}
        return json.dumps(payload, ensure_ascii=False)

    async def stream():
        """状態が変わるたびに送り、変化がない間はときどき ping を送る。"""
        sub = notifier.subscribe()
        last = None
        idle = 0.0
        try:
            yield "retry: 2000\n\n"
            while not any(s.should_exit for s in SERVERS):
                sub[1].clear()
                data = snapshot()
                if data != last:
                    last = data
                    idle = 0.0
                    yield f"data: {data}\n\n"
                elif idle >= EVENT_PING_S:
                    idle = 0.0
                    yield ": ping\n\n"
                try:
                    await asyncio.wait_for(sub[1].wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    idle += 1.0
                    continue
                await asyncio.sleep(EVENT_MIN_INTERVAL_S)
                idle += EVENT_MIN_INTERVAL_S
        finally:
            notifier.unsubscribe(sub)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@app.get("/api/history")
def history_list(request: Request) -> dict:
    """この端末の履歴を新しい順に返す。"""
    return {"items": list_history(request.state.device)}


@app.api_route("/api/history/{item_id}/audio", methods=["GET", "HEAD"])
def history_audio(item_id: str, request: Request) -> FileResponse:
    """履歴の音声（MP3）を返す。

    Raises:
        HTTPException: 音声ファイルが見つからないとき（404）。
    """
    audio_path, _ = _item_paths(request.state.device, item_id)
    if not audio_path.is_file():
        raise HTTPException(status_code=404, detail="音声ファイルが見つかりません")
    return FileResponse(audio_path, media_type="audio/mpeg", headers={"Cache-Control": "no-cache"})


class FavoriteBody(BaseModel):
    """お気に入りの変更（PUT /api/history/{id}/favorite の本文）。"""

    favorite: bool


@app.put("/api/history/{item_id}/favorite")
def history_favorite(item_id: str, body: FavoriteBody, request: Request) -> dict:
    """履歴をお気に入りにする・外す。"""
    return {"item": set_favorite(request.state.device, item_id, body.favorite)}


class DeleteManyBody(BaseModel):
    """履歴のまとめて削除（POST /api/history/delete の本文）。"""

    ids: list[str] = Field(max_length=1000)


@app.post("/api/history/delete")
def history_delete_many(body: DeleteManyBody, request: Request) -> dict:
    """履歴をまとめて削除する（履歴一覧の複数選択から）。

    Returns:
        {"deleted": 実際に削除できた履歴 ID の一覧}。
    """
    deleted = [i for i in dict.fromkeys(body.ids) if delete_history(request.state.device, i)]
    return {"deleted": deleted}


@app.delete("/api/history/{item_id}")
def history_delete(item_id: str, request: Request) -> dict:
    """履歴を1件削除する。"""
    return {"deleted": delete_history(request.state.device, item_id)}


# ---- 話者の管理（LAN の全員で共有）


def _speaker_view(speaker_id: str) -> dict:
    """話者1人分を、一覧と同じ形で返す。

    Args:
        speaker_id: 話者 ID。

    Returns:
        話者の辞書。見つからなければ {"id": speaker_id} だけ。
    """
    return next((s for s in list_speakers() if s["id"] == speaker_id), {"id": speaker_id})


@app.get("/api/speakers")
def speakers_list() -> dict:
    """話者の一覧を表示順で返す。"""
    return {"speakers": list_speakers()}


@app.api_route("/api/speakers/{speaker_id}/audio", methods=["GET", "HEAD"])
def speaker_audio(speaker_id: str) -> Response:
    """試聴用に、声全体（全クリップを順番に、間に短い無音を挟んでつないだもの）を返す。

    Raises:
        HTTPException: 話者が見つからないとき（404）。
    """
    clips = speaker_clips(speaker_id)
    if not clips:
        raise HTTPException(status_code=404, detail="話者が見つかりません")
    if len(clips) == 1:
        return FileResponse(clips[0], media_type="audio/wav", headers={"Cache-Control": "no-cache"})
    parts: list[np.ndarray] = []
    sr0 = 0
    for clip in clips:
        audio, sr = sf.read(str(clip), dtype="float32", always_2d=True)
        audio = audio.mean(axis=1)
        if not sr0:
            sr0 = sr
        elif sr != sr0:
            audio = AF.resample(torch.from_numpy(audio), sr, sr0).numpy()
        if parts:
            parts.append(np.zeros(int(sr0 * 0.4), dtype=np.float32))
        parts.append(audio)
    buf = io.BytesIO()
    sf.write(buf, np.concatenate(parts), sr0, format="WAV", subtype="PCM_16")
    return Response(buf.getvalue(), media_type="audio/wav", headers={"Cache-Control": "no-cache"})


@app.post("/api/speakers/preview")
async def speaker_preview(audio: UploadFile = File(...), gain_db: float | None = Form(None)) -> Response:
    """クリップを、保存するときと同じ処理（無音の削除と音量調整）をした音声にして返す（保存前の試聴用）。

    Args:
        audio: 元の音声ファイル。
        gain_db: そのクリップが属する声の調整量（「普段どおりに」のクリップで決まったもの）。
            省略すると、このクリップ自身を基準として調整量を決める。

    Returns:
        WAV の応答。ヘッダー X-Seconds（長さ）、X-Gain-Db（使った調整量）、
        X-Clipped（音割れしていれば "1"）を付ける。
    """
    data = await audio.read()
    raw, sr = prepare_reference(data)
    gain = voice_gain_db(raw, sr) if gain_db is None else max(-40.0, min(float(gain_db), REF_MAX_GAIN_DB))
    ref = apply_gain(raw, gain)
    headers = {"X-Seconds": f"{ref.size / sr:.2f}", "X-Gain-Db": f"{gain:.2f}", "Cache-Control": "no-store"}
    if _clipped(data):
        headers["X-Clipped"] = "1"
    buf = io.BytesIO()
    sf.write(buf, ref, sr, format="WAV", subtype="PCM_16")
    return Response(
        buf.getvalue(),
        media_type="audio/wav",
        headers=headers,
    )


def _clipped(data: bytes) -> bool:
    """録音が音割れしているか（音量の上限に張り付いた部分があるか）を調べる。音割れは音量調整では直せない。

    Args:
        data: 元の音声ファイルの中身。

    Returns:
        音割れしていれば True。
    """
    try:
        x, _ = sf.read(io.BytesIO(data), dtype="float32", always_2d=True)
    except Exception:  # noqa: BLE001
        return False
    return x.size > 0 and float(np.mean(np.abs(x) >= 0.99)) > 0.001


async def _read_all(files: list[UploadFile] | None) -> list[bytes]:
    """アップロードされたファイルをすべて読む。

    Args:
        files: アップロードされたファイル（None なら空とみなす）。

    Returns:
        ファイルの中身の一覧。
    """
    return [await f.read() for f in (files or [])]


@app.get("/api/speakers/{speaker_id}")
def speaker_detail(speaker_id: str) -> dict:
    """話者1人分を、クリップの内訳（名前・パターン・長さ）付きで返す（編集画面で使う）。

    Raises:
        HTTPException: 話者が見つからないとき（404）。
    """
    if not speaker_clips(speaker_id):
        raise HTTPException(status_code=404, detail="話者が見つかりません")
    return {**_speaker_view(speaker_id), **voice_meta(speaker_id)}


@app.api_route("/api/speakers/{speaker_id}/clips/{file}", methods=["GET", "HEAD"])
def speaker_clip(speaker_id: str, file: str) -> FileResponse:
    """話者のクリップ1つを返す（編集画面の試聴用）。

    Raises:
        HTTPException: クリップが見つからないとき（404）。
    """
    clip = next((c for c in speaker_clips(speaker_id) if c.name == file), None)
    if clip is None or not (CLIP_FILE_RE.match(file) or clip.parent == SPEAKERS_DIR):
        raise HTTPException(status_code=404, detail="音声が見つかりません")
    return FileResponse(clip, media_type="audio/wav", headers={"Cache-Control": "no-cache"})


@app.post("/api/speakers")
async def speaker_create(
    name: str = Form(...),
    audio: list[UploadFile] = File(...),
    layout: str | None = Form(None),
    hue: int | None = Form(None),
    icon: str | None = Form(None),
) -> dict:
    """話者を新しく登録する。

    Args:
        name: 名前。
        audio: 声のサンプルの音声ファイル。
        layout: クリップの構成（JSON 文字列。build_voice() を参照）。
        hue: アイコンの色相。省略すると、並び順で次の色にする。
        icon: アイコンの文字。

    Returns:
        登録した話者。

    Raises:
        HTTPException: 名前・声・アイコンに問題があるとき（400）。
    """
    hue, icon = _clean_hue(hue), _clean_icon(icon)
    entries, mode, gain = build_voice(None, _parse_layout(layout), await _read_all(audio))
    with _speakers_lock:
        labels = _read_labels()
        clean = _clean_name(name, labels, None)
        avatars = _pin_hues()
        speaker_id = f"spk-{uuid.uuid4().hex[:8]}"
        _save_voice(speaker_id, entries, mode, gain)
        labels[speaker_id] = clean
        _write_labels(labels)
        if hue is None:  # 以前と同じく、並び順で次の色にする
            hue = DEFAULT_HUES[(len(labels) - 1) % len(DEFAULT_HUES)]
        _set_avatar(avatars, speaker_id, hue, icon)
        _write_avatars(avatars)
    print(f"[webapp] speaker added: {clean} ({speaker_id}, {len(entries)} clip(s), {mode or 'files'})", flush=True)
    return _speaker_view(speaker_id)


class SpeakerOrderBody(BaseModel):
    """話者の並べ替え（PUT /api/speakers/order の本文）。"""

    ids: list[str] = Field(max_length=500)


@app.put("/api/speakers/order")
def speaker_order(body: SpeakerOrderBody) -> dict:
    """話者の表示順を決める（全員に反映される）。

    知らない ID は無視する。一覧に含まれていない話者は、含まれている話者の後ろに今の順番で並ぶ。

    Returns:
        {"speakers": 並べ替えたあとの話者の一覧}。
    """
    with _speakers_lock:
        _pin_hues()
        current = [s["id"] for s in list_speakers()]
        known = set(current)
        ids = list(dict.fromkeys(i for i in body.ids if i in known))
        ids += [i for i in current if i not in ids]
        labels = _read_labels()
        _write_labels({i: labels.get(i, i) for i in ids})
    return {"speakers": list_speakers()}


@app.put("/api/speakers/{speaker_id}")
async def speaker_update(
    speaker_id: str,
    name: str = Form(...),
    audio: list[UploadFile] | None = File(None),
    layout: str | None = Form(None),
    hue: int | None = Form(None),
    icon: str | None = Form(None),
) -> dict:
    """話者の名前とアイコンを変え、必要なら声も変える。

    声は、全部差し替える（ファイルだけを送る）ことも、一部のクリップを残してほかを差し替える
    （layout に "keep" を含める）こともできる。

    Args:
        speaker_id: 話者 ID。
        name: 名前。
        audio: 新しい声のサンプル（声を変えないなら省略）。
        layout: クリップの構成（JSON 文字列。build_voice() を参照）。
        hue: アイコンの色相（変えないなら省略）。
        icon: アイコンの文字（変えないなら省略）。

    Returns:
        変更後の話者。

    Raises:
        HTTPException: 話者が見つからないとき（404）、名前・声・アイコンに問題があるとき（400）。
    """
    _check_id(speaker_id)
    hue, icon = _clean_hue(hue), _clean_icon(icon)
    datas = await _read_all(audio)
    plan = _parse_layout(layout)
    with _speakers_lock:
        if not speaker_clips(speaker_id):
            raise HTTPException(status_code=404, detail="話者が見つかりません（削除された可能性があります）")
        labels = _read_labels()
        clean = _clean_name(name, labels, speaker_id)
        if plan is not None or datas:
            entries, mode, gain = build_voice(speaker_id, plan, datas)
            _save_voice(speaker_id, entries, mode, gain)
        labels[speaker_id] = clean
        _write_labels(labels)
        if hue is not None or icon is not None:
            avatars = _pin_hues()
            _set_avatar(avatars, speaker_id, hue, icon)
            _write_avatars(avatars)
    print(f"[webapp] speaker updated: {clean} ({speaker_id})", flush=True)
    return _speaker_view(speaker_id)


@app.delete("/api/speakers/{speaker_id}")
def speaker_delete(speaker_id: str) -> dict:
    """話者を削除する（作成済みの履歴は残る）。

    Returns:
        {"deleted": 削除したら True、もういなければ False}。

    Raises:
        HTTPException: 最後の1人を削除しようとしたとき（400）。
    """
    _check_id(speaker_id)
    with _speakers_lock:
        if not speaker_clips(speaker_id):
            return {"deleted": False}
        if len(list_speakers()) <= 1:
            raise HTTPException(status_code=400, detail="最後の話者は削除できません。")
        avatars = _pin_hues()
        _remove_voice(speaker_id)
        labels = _read_labels()
        if labels.pop(speaker_id, None) is not None:
            _write_labels(labels)
        if avatars.pop(speaker_id, None) is not None:
            _write_avatars(avatars)
    print(f"[webapp] speaker deleted: {speaker_id}", flush=True)
    return {"deleted": True}


@app.exception_handler(HTTPException)
def http_error(_: Request, exc: HTTPException) -> JSONResponse:
    """エラーを {"detail": メッセージ} の JSON で返す（ページはこのメッセージをそのまま表示する）。"""
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})


def _lan_addresses() -> list[str]:
    """この PC の LAN の IP アドレスを調べる。

    Returns:
        IP アドレスの一覧（分からなければ空）。
    """
    addrs: set[str] = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # パケットは送らない。LAN 側のネットワークを選ばせるだけ
            addrs.add(s.getsockname()[0])
    except OSError:
        pass
    return sorted(addrs)


HTTPS_PORT: int | None = None  # HTTPS でも待ち受けるときに main() で設定する
CERT_DIR = Path(__file__).resolve().parent / "certs"  # 自己署名証明書の置き場所


def _find_openssl() -> str | None:
    """openssl コマンドを探す（PATH になければ Git for Windows に付属のものを探す）。

    Returns:
        openssl のパス。見つからなければ None。
    """
    found = shutil.which("openssl")
    if found:
        return found
    for base in (os.environ.get("ProgramFiles", r"C:\Program Files"), r"C:\Program Files (x86)"):
        for sub in (r"Git\usr\bin\openssl.exe", r"Git\mingw64\bin\openssl.exe"):
            p = Path(base) / sub
            if p.is_file():
                return str(p)
    return None


def ensure_certificate() -> tuple[Path, Path] | None:
    """この PC の LAN アドレス向けの自己署名証明書を用意する（LAN アドレスが変わったら作り直す）。

    ブラウザは https://（か localhost）でしかマイクを使わせないので、スマホから録音するには必要。

    Returns:
        (証明書のパス, 秘密鍵のパス) の組。openssl がない・作れないときは None（HTTPS は使わない）。
    """
    cert, key, names_file = CERT_DIR / "cert.pem", CERT_DIR / "key.pem", CERT_DIR / "names.txt"
    names = ["DNS:localhost", f"DNS:{socket.gethostname()}", "IP:127.0.0.1"]
    names += [f"IP:{a}" for a in _lan_addresses()]
    san = ",".join(names)
    if cert.is_file() and key.is_file() and names_file.is_file():
        if names_file.read_text(encoding="utf-8").strip() == san:
            return cert, key
    openssl = _find_openssl()
    if openssl is None:
        print("[webapp] openssl not found: HTTPS (needed for recording on phones) is off", flush=True)
        return None
    CERT_DIR.mkdir(parents=True, exist_ok=True)
    (CERT_DIR / ".gitignore").write_text("*\n", encoding="utf-8")  # 秘密鍵をコミットしないようにする
    cmd = [
        openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256",
        "-keyout", str(key), "-out", str(cert),
        "-days", "825",  # Apple は、これより長い有効期限のサーバー証明書を受け付けない
        "-subj", "/CN=Irodori-TTS LAN",
        "-addext", f"subjectAltName={san}",
        "-addext", "extendedKeyUsage=serverAuth",
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"[webapp] could not create a certificate ({exc}): HTTPS is off", flush=True)
        return None
    names_file.write_text(san, encoding="utf-8")
    print(f"[webapp] created a self-signed certificate in {CERT_DIR}", flush=True)
    return cert, key


def _quiet_disconnects(loop: asyncio.AbstractEventLoop, context: dict) -> None:
    """イベントループの例外ハンドラー。ブラウザが接続を突然切ったときのエラーだけを表示しない。

    Windows の asyncio は、ブラウザが接続を突然切るたび（スマホのスリープ、タブを閉じた、
    イベントストリームが切れた など）にトレースバックを丸ごと表示する。Web サーバーではよくある
    ことで対応はいらないので表示しない。それ以外のエラーは、これまでどおり表示する。

    Args:
        loop: イベントループ。
        context: エラーの情報。
    """
    exc = context.get("exception")
    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
        return
    loop.default_exception_handler(context)


async def _open_browser_when_ready(server, url: str) -> None:
    """サーバーが接続を受け付けられるようになったら、既定のブラウザでページを開く。

    Args:
        server: 待つ uvicorn のサーバー。
        url: 開く URL。
    """
    for _ in range(600):  # 最大 60 秒待つ
        if server.started:
            webbrowser.open(url)
            return
        if server.should_exit:
            return
        await asyncio.sleep(0.1)


async def _serve_all(servers: list, open_url: str | None = None) -> None:
    """HTTP と HTTPS のサーバーを同じイベントループで動かし、どちらかが止まったらすべて止める。

    Args:
        servers: uvicorn のサーバーの一覧。
        open_url: 起動したらブラウザで開く URL。None なら開かない。
    """
    SERVERS[:] = servers
    asyncio.get_running_loop().set_exception_handler(_quiet_disconnects)
    if open_url:
        asyncio.create_task(_open_browser_when_ready(servers[0], open_url))
    tasks = [asyncio.create_task(s.serve()) for s in servers]
    _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for s in servers:  # Ctrl+C はどれか1つにしか届かないので、ほかも止める
        s.should_exit = True
    if pending:
        await asyncio.wait(pending)


def main() -> None:
    """コマンドライン引数を読み、モデルの事前読み込みを頼んでから、サーバーを起動する。"""
    parser = argparse.ArgumentParser(description="Irodori-TTS LAN read-aloud web app")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=7870)
    parser.add_argument(
        "--preload",
        choices=[*MODELS, "none"],
        default=DEFAULT_MODEL,
        help="Model to load at startup (default: %(default)s).",
    )
    parser.add_argument(
        "--https-port",
        type=int,
        default=7871,
        help="Also serve HTTPS here, for recording voices from phones; 0 turns it off "
        "(default: %(default)s).",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Do not open the page in a web browser after starting.",
    )
    args = parser.parse_args()

    print(f"[webapp] model cache: {os.environ['HF_HUB_CACHE']}", flush=True)
    print(f"[webapp] speakers: {', '.join(s['name'] for s in list_speakers()) or '(none)'}")
    sched = _sched()
    if args.preload != "none":
        if args.preload not in available_models():
            print(f"[webapp] {args.preload} はこのPCでは使えないため、{DEFAULT_MODEL} を読み込みます", flush=True)
            args.preload = DEFAULT_MODEL
        sched.request_preload(args.preload)
    global HTTPS_PORT
    servers = [uvicorn.Server(uvicorn.Config(app, host=args.host, port=args.port, log_level="warning"))]
    tls = ensure_certificate() if args.https_port else None
    if tls is not None:
        HTTPS_PORT = args.https_port
        servers.append(uvicorn.Server(uvicorn.Config(
            app, host=args.host, port=args.https_port, log_level="warning",
            ssl_certfile=str(tls[0]), ssl_keyfile=str(tls[1]),
        )))
    for addr in _lan_addresses():
        print(f"[webapp] LAN URL: http://{addr}:{args.port}/", flush=True)
        if HTTPS_PORT:
            print(f"[webapp] LAN URL (recording): https://{addr}:{HTTPS_PORT}/", flush=True)
    open_url = None if args.no_browser else f"http://localhost:{args.port}/"
    print(f"[webapp] このPCで開く: http://localhost:{args.port}/", flush=True)
    try:
        asyncio.run(_serve_all(servers, open_url))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
