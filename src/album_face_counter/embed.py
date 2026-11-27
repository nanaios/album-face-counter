"""顔の位置合わせと特徴ベクトル（ArcFace + AdaFace）。"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from pathlib import Path

import cv2
import numpy as np

from .detect import make_session

# ArcFace系モデルが前提にしている 112×112 画像内の目・鼻・口の位置
TEMPLATE = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
                     [41.5493, 92.3655], [70.7299, 92.2041]], dtype=np.float64)


def _similarity(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Umeyama法で src→dst の相似変換（回転・拡大・平行移動）を求める。2×3行列。"""
    n = src.shape[0]
    mu_s, mu_d = src.mean(0), dst.mean(0)
    s, d = src - mu_s, dst - mu_d
    cov = d.T @ s / n
    u, sig, vt = np.linalg.svd(cov)
    sign = np.eye(2)
    if np.linalg.det(u) * np.linalg.det(vt) < 0:
        sign[1, 1] = -1
    r = u @ sign @ vt
    var_s = (s ** 2).sum() / n
    scale = (sig * np.diag(sign)).sum() / max(var_s, 1e-9)
    t = mu_d - scale * r @ mu_s
    return np.hstack([scale * r, t[:, None]])


def align_face(img: np.ndarray, kps: Sequence[Sequence[float]]) -> np.ndarray:
    m = _similarity(np.asarray(kps, np.float64), TEMPLATE)
    return cv2.warpAffine(img, m, (112, 112), flags=cv2.INTER_CUBIC, borderValue=(0, 0, 0))


def crop_face(img: np.ndarray, box: Sequence[float]) -> np.ndarray:
    """目・鼻・口が取れない顔用：枠の周りを正方形に切り出して112×112にする。"""
    h, w = img.shape[:2]
    x1, y1, x2, y2 = box
    side = max(x2 - x1, y2 - y1) * 1.15
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    a, b = int(max(0, cx - side / 2)), int(max(0, cy - side / 2))
    c, d = int(min(w, cx + side / 2)), int(min(h, cy + side / 2))
    if c - a < 2 or d - b < 2:
        return np.zeros((112, 112, 3), np.uint8)
    return cv2.resize(img[b:d, a:c], (112, 112), interpolation=cv2.INTER_CUBIC)


class Recognizer:
    def __init__(self, model_path: str | Path, rgb: bool):
        self.sess = make_session(model_path)
        self.input_name = self.sess.get_inputs()[0].name
        self.rgb = rgb

    def _forward(self, faces: np.ndarray) -> np.ndarray:
        x = faces[..., ::-1] if self.rgb else faces
        x = (x.astype(np.float32) - 127.5) / 127.5
        x = np.ascontiguousarray(x.transpose(0, 3, 1, 2))
        return self.sess.run(None, {self.input_name: x})[0].reshape(len(x), -1)

    def embed(self, faces112: list[np.ndarray], progress: Callable[[int, int], None] | None = None) -> np.ndarray:
        """左右反転した顔とも平均をとり、長さ1に正規化した特徴ベクトルを返す。progress(処理済み, 全体)。"""
        if not faces112:
            return np.zeros((0, 512), np.float32)
        arr = np.stack(faces112)
        out = []
        for i in range(0, len(arr), 16):
            b = arr[i:i + 16]
            out.append(self._forward(b) + self._forward(b[:, :, ::-1]))
            if progress:
                progress(min(i + 16, len(arr)), len(arr))
        e = np.concatenate(out)
        return (e / (np.linalg.norm(e, axis=1, keepdims=True) + 1e-9)).astype(np.float32)


class FaceEmbedder:
    """1つ以上の認識モデルで特徴を出す。類似度は各モデルのコサイン類似度の平均になる。"""

    def __init__(self, parts: list[tuple[str | Path, bool, str]]):
        """parts: [(モデルのパス, RGB入力か, 表示名)]"""
        self.models = [(Recognizer(path, rgb=rgb), name) for path, rgb, name in parts]

    def embed(self, faces112: list[np.ndarray],
              progress: Callable[[int, int, str, int, int], None] | None = None) -> np.ndarray:
        """戻り値は各モデルのベクトルを連結して√(モデル数)で割ったもの（内積＝コサイン類似度の平均）。
        progress(モデル番号, モデル数, モデル名, 処理済み, 全体)"""
        parts = []
        for i, (m, name) in enumerate(self.models):
            cb = (lambda d, t, i=i, name=name: progress(i, len(self.models), name, d, t)) if progress else None
            parts.append(m.embed(faces112, cb))
        return (np.concatenate(parts, axis=1) / np.sqrt(len(parts))).astype(np.float32)
