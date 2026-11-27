"""ONNXモデルの一覧・置き場所・ダウンロード・検証。

モデルは必要になったとき（初回の解析時）に配布元（GitHub Releases）から取得し、SHA-256 で検証してから使います。
"""

from __future__ import annotations

import hashlib
import os
import sys
import tempfile
import time
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class ModelSpec:
    key: str
    filename: str
    url: str
    sha256: str
    size: int
    label: str


_UNIFACE = "https://github.com/yakhyo/uniface/releases/download/weights/"
MODELS: dict[str, ModelSpec] = {m.key: m for m in [
    ModelSpec("scrfd_10g", "scrfd_10g_kps.onnx", _UNIFACE + "scrfd_10g_kps.onnx",
              "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91", 16_923_827, "SCRFD-10G"),
    ModelSpec("scrfd_500m", "scrfd_500m_kps.onnx", _UNIFACE + "scrfd_500m_kps.onnx",
              "5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a", 2_524_817, "SCRFD-500M"),
    ModelSpec("retinaface_r50", "retinaface_r50.onnx", _UNIFACE + "retinaface_r50.onnx",
              "905eac744dc165dbcd62960938a191de3fecea6bef198fb1c5e13e690bc6a828", 109_458_344, "RetinaFace R50"),
    ModelSpec("arcface_r50", "w600k_r50.onnx", _UNIFACE + "w600k_r50.onnx",
              "4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43", 174_383_860, "ArcFace R50"),
    ModelSpec("adaface_ir50", "adaface_ir_50.onnx",
              "https://github.com/yakhyo/adaface-onnx/releases/download/weights/adaface_ir_50.onnx",
              "9c0ae385d7362323c92d218de598d32e52a9130b78faac6a8a924091aca62c0b", 174_396_180, "AdaFace IR-50"),
    ModelSpec("mbf", "w600k_mbf.onnx", _UNIFACE + "w600k_mbf.onnx",
              "9cc6e4a75f0e2bf0b1aed94578f144d15175f357bdc05e815e5c4a02b319eb4f", 13_616_099, "MobileFaceNet"),
]}


@dataclass(frozen=True)
class DetectorOption:
    key: str
    label: str
    model: str
    kind: str  # "scrfd" | "retinaface"
    note: str


@dataclass(frozen=True)
class RecognizerOption:
    key: str
    label: str
    parts: tuple[tuple[str, bool], ...]  # (モデルのキー, RGB入力か)
    t_core: float   # グループをくっつける類似度の下限
    t_small: float  # 小さい顔をグループに入れる類似度の下限
    note: str


DETECTORS: dict[str, DetectorOption] = {d.key: d for d in [
    DetectorOption("scrfd_10g", "SCRFD-10G（おすすめ）", "scrfd_10g", "scrfd", "小さい顔まで拾える標準の検出器"),
    DetectorOption("scrfd_500m", "SCRFD-500M（軽量・速い）", "scrfd_500m", "scrfd", "とても速いが、難しい顔（小さい・横向き・暗い）の精度は下がる"),
    DetectorOption("retinaface_r50", "RetinaFace R50（別方式）", "retinaface_r50", "retinaface",
                   "仕組みの違う検出器。見落としの確認用に"),
]}

RECOGNIZERS: dict[str, RecognizerOption] = {r.key: r for r in [
    RecognizerOption("arc_ada", "ArcFace＋AdaFace（おすすめ）", (("arcface_r50", True), ("adaface_ir50", False)),
                     0.35, 0.40, "2つのモデルの平均で判定する標準の設定"),
    # しきい値は、標準設定の分類結果との一致度（ARI）が最大になる値に合わせたもの
    RecognizerOption("arcface", "ArcFace R50のみ", (("arcface_r50", True),),
                     0.375, 0.425, "1モデルなので少し速い。結果は標準とほぼ同じ"),
    RecognizerOption("mbf", "MobileFaceNet（軽量・速い）", (("mbf", True),),
                     0.30, 0.35, "とても軽いが、似た人を混同しやすい"),
]}

DEFAULT_DETECTOR = "scrfd_10g"
DEFAULT_RECOGNIZER = "arc_ada"

# (model key, downloaded bytes, total bytes, bytes per second)
ProgressFn = Callable[[str, int, int, float], None]


def model_dir() -> Path:
    """モデルの保存先。環境変数 ALBUM_FACE_COUNTER_HOME で変更できます。"""
    env = os.environ.get("ALBUM_FACE_COUNTER_HOME")
    if env:
        base = Path(env)
    elif sys.platform == "win32" and os.environ.get("LOCALAPPDATA"):
        base = Path(os.environ["LOCALAPPDATA"]) / "album-face-counter"
    else:
        base = Path.home() / ".cache" / "album-face-counter"
    path = base / "models"
    path.mkdir(parents=True, exist_ok=True)
    return path


def model_path(key: str) -> Path:
    return model_dir() / MODELS[key].filename


def is_present(key: str) -> bool:
    p = model_path(key)
    return p.is_file() and p.stat().st_size == MODELS[key].size


def needed(detector: str, recognizer: str | None) -> list[str]:
    keys = [DETECTORS[detector].model]
    if recognizer:
        keys += [k for k, _ in RECOGNIZERS[recognizer].parts]
    return keys


def missing(keys: list[str] | None = None) -> list[str]:
    if keys is None:
        keys = needed(DEFAULT_DETECTOR, DEFAULT_RECOGNIZER)
    return [k for k in keys if not is_present(k)]


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(key: str, progress: ProgressFn | None = None, retries: int = 2) -> Path:
    """モデルをダウンロードして検証します。途中で失敗しても壊れたファイルは残しません。"""
    spec = MODELS[key]
    dest = model_path(key)
    last_error: Exception | None = None
    for _ in range(retries + 1):
        fd, tmp_name = tempfile.mkstemp(prefix=spec.filename + ".", suffix=".part", dir=dest.parent)
        tmp = Path(tmp_name)
        try:
            h = hashlib.sha256()
            done = 0
            t0 = time.monotonic()
            req = urllib.request.Request(spec.url, headers={"User-Agent": "album-face-counter"})
            # 先にファイルを開く（接続に失敗しても必ず閉じられ、Windowsでも一時ファイルを消せる）
            with os.fdopen(fd, "wb") as out, urllib.request.urlopen(req, timeout=60) as resp:
                total = int(resp.headers.get("Content-Length") or spec.size)
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    out.write(chunk)
                    h.update(chunk)
                    done += len(chunk)
                    if progress:
                        progress(key, done, total, done / max(1e-3, time.monotonic() - t0))
            if h.hexdigest() != spec.sha256:
                raise RuntimeError(f"{spec.filename} のチェックサムが一致しません（ダウンロードが壊れている可能性）")
            os.replace(tmp, dest)
            return dest
        except Exception as exc:  # noqa: BLE001 - retry on any network/IO error
            last_error = exc
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    raise RuntimeError(f"{spec.label} のダウンロードに失敗しました: {last_error}")


def verify(keys: list[str] | None = None) -> dict[str, bool]:
    """保存済みモデルのSHA-256を確認します（--check-models 用）。"""
    return {k: is_present(k) and _sha256(model_path(k)) == MODELS[k].sha256 for k in (keys or list(MODELS))}
