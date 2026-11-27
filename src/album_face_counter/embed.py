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
        out = []
        for i in range(0, len(x), 16):
            out.append(self.sess.run(None, {self.input_name: x[i:i + 16]})[0])
        return np.concatenate(out).reshape(len(x), -1)

    def embed(self, faces112: list[np.ndarray]) -> np.ndarray:
        """左右反転した顔とも平均をとり、長さ1に正規化した特徴ベクトルを返す。"""
        if not faces112:
            return np.zeros((0, 512), np.float32)
        arr = np.stack(faces112)
        e = self._forward(arr) + self._forward(arr[:, :, ::-1])
        return (e / (np.linalg.norm(e, axis=1, keepdims=True) + 1e-9)).astype(np.float32)


class FaceEmbedder:
    """ArcFace と AdaFace の2つで特徴を出し、類似度は2つの平均を使う。"""

    def __init__(self, arcface_path: str | Path, adaface_path: str | Path):
        self.models = [Recognizer(arcface_path, rgb=True), Recognizer(adaface_path, rgb=False)]

    def embed(self, faces112: list[np.ndarray], progress: Callable[[float], None] | None = None) -> np.ndarray:
        """戻り値は 2つのベクトルを連結して√2で割ったもの（内積＝2モデルのコサイン類似度の平均）。"""
        parts = []
        for i, m in enumerate(self.models):
            parts.append(m.embed(faces112))
            if progress:
                progress((i + 1) / len(self.models))
        return (np.concatenate(parts, axis=1) / np.sqrt(len(parts))).astype(np.float32)
