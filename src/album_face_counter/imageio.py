"""画像の読み込み（日本語パスでも読めるよう cv2.imread は使わない）。"""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np


class ImageDecodeError(ValueError):
    pass


def decode_image(data: bytes) -> np.ndarray:
    """バイト列をBGR画像にします。EXIFの回転情報も反映されます。"""
    arr = np.frombuffer(data, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ImageDecodeError("画像として読み込めませんでした（JPEG / PNG / WebP / BMP に対応）")
    return img


def read_image(path: str | Path) -> np.ndarray:
    return decode_image(Path(path).read_bytes())
