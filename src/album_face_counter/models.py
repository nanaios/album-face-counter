"""ONNXモデルの置き場所・ダウンロード・検証。

モデルは初回起動時に配布元（GitHub Releases）から取得し、SHA-256 で検証してから使います。
"""

from __future__ import annotations

import hashlib
import os
import sys
import tempfile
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


MODELS: dict[str, ModelSpec] = {
    "detector": ModelSpec(
        key="detector",
        filename="scrfd_10g_kps.onnx",
        url="https://github.com/yakhyo/uniface/releases/download/weights/scrfd_10g_kps.onnx",
        sha256="5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
        size=16_923_827,
        label="顔検出（SCRFD-10G）",
    ),
    "arcface": ModelSpec(
        key="arcface",
        filename="w600k_r50.onnx",
        url="https://github.com/yakhyo/uniface/releases/download/weights/w600k_r50.onnx",
        sha256="4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43",
        size=174_383_860,
        label="顔の特徴（ArcFace R50）",
    ),
    "adaface": ModelSpec(
        key="adaface",
        filename="adaface_ir_50.onnx",
        url="https://github.com/yakhyo/adaface-onnx/releases/download/weights/adaface_ir_50.onnx",
        sha256="9c0ae385d7362323c92d218de598d32e52a9130b78faac6a8a924091aca62c0b",
        size=174_396_180,
        label="顔の特徴（AdaFace IR-50）",
    ),
}

ProgressFn = Callable[[str, int, int], None]  # (model key, downloaded bytes, total bytes)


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


def missing() -> list[str]:
    return [k for k in MODELS if not is_present(k)]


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
                        progress(key, done, total)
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


def ensure_all(progress: ProgressFn | None = None) -> dict[str, Path]:
    for key in missing():
        download(key, progress)
    return {k: model_path(k) for k in MODELS}


def verify_all() -> dict[str, bool]:
    """保存済みモデルのSHA-256を確認します（起動時には使わず、--check-models 用）。"""
    return {k: is_present(k) and _sha256(model_path(k)) == MODELS[k].sha256 for k in MODELS}
