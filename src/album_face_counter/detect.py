"""SCRFD による顔検出（複数の縮尺＋タイル分割で小さい顔から大きい顔まで拾う）。"""

from __future__ import annotations

import os
from collections.abc import Callable, Iterator
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

STRIDES = (8, 16, 32)
NUM_ANCHORS = 2
MAX_WORK_SIDE = 4096  # これより大きい画像は縮小して検出し、座標を元に戻す


def make_session(path: str | Path) -> ort.InferenceSession:
    so = ort.SessionOptions()
    so.log_severity_level = 3
    so.intra_op_num_threads = max(1, (os.cpu_count() or 2))
    return ort.InferenceSession(str(path), sess_options=so, providers=["CPUExecutionProvider"])


class SCRFD:
    def __init__(self, model_path: str | Path):
        self.sess = make_session(model_path)
        self.input_name = self.sess.get_inputs()[0].name
        self.output_names = [o.name for o in self.sess.get_outputs()]

    def run(self, img: np.ndarray, thresh: float) -> tuple[np.ndarray, np.ndarray]:
        """1枚の画像を検出。戻り値: (N×5 [x1,y1,x2,y2,score], N×5×2 の目・鼻・口の位置)。"""
        h, w = img.shape[:2]
        H, W = int(np.ceil(h / 32) * 32), int(np.ceil(w / 32) * 32)
        canvas = np.zeros((H, W, 3), dtype=np.uint8)
        canvas[:h, :w] = img
        blob = (canvas[:, :, ::-1].astype(np.float32) - 127.5) / 128.0
        blob = np.ascontiguousarray(blob.transpose(2, 0, 1)[None])
        outs = self.sess.run(self.output_names, {self.input_name: blob})
        boxes, points = [], []
        for i, stride in enumerate(STRIDES):
            scores = outs[i][:, 0]
            keep = np.where(scores >= thresh)[0]
            if len(keep) == 0:
                continue
            fh, fw = H // stride, W // stride
            centers = np.stack(np.mgrid[:fh, :fw][::-1], axis=-1).astype(np.float32).reshape(-1, 2) * stride
            centers = np.repeat(centers, NUM_ANCHORS, axis=0)[keep]
            d = outs[i + 3][keep] * stride
            k = outs[i + 6][keep].reshape(-1, 5, 2) * stride
            boxes.append(np.stack([centers[:, 0] - d[:, 0], centers[:, 1] - d[:, 1],
                                   centers[:, 0] + d[:, 2], centers[:, 1] + d[:, 3], scores[keep]], axis=1))
            points.append(centers[:, None, :] + k)
        if not boxes:
            return np.zeros((0, 5), np.float32), np.zeros((0, 5, 2), np.float32)
        return np.concatenate(boxes).astype(np.float32), np.concatenate(points).astype(np.float32)


class RetinaFace:
    """RetinaFace（ResNet-50）。SCRFDと同じ run() の形で使えるようにしたもの。"""

    STEPS = (8, 16, 32)
    MIN_SIZES = ((16, 32), (64, 128), (256, 512))
    VARIANCE = (0.1, 0.2)

    def __init__(self, model_path: str | Path):
        self.sess = make_session(model_path)
        self.input_name = self.sess.get_inputs()[0].name
        self._priors: dict[tuple[int, int], np.ndarray] = {}

    def _anchors(self, h: int, w: int) -> np.ndarray:
        key = (h, w)
        if key not in self._priors:
            levels = []
            for step, sizes in zip(self.STEPS, self.MIN_SIZES):
                fh, fw = int(np.ceil(h / step)), int(np.ceil(w / step))
                ys, xs = np.meshgrid(np.arange(fh), np.arange(fw), indexing="ij")
                cx = np.repeat(((xs + 0.5) * step / w)[..., None], len(sizes), axis=-1)
                cy = np.repeat(((ys + 0.5) * step / h)[..., None], len(sizes), axis=-1)
                sw = np.broadcast_to(np.array(sizes, np.float32) / w, cx.shape)
                sh = np.broadcast_to(np.array(sizes, np.float32) / h, cx.shape)
                levels.append(np.stack([cx, cy, sw, sh], axis=-1).reshape(-1, 4))
            if len(self._priors) > 8:
                self._priors.clear()
            self._priors[key] = np.concatenate(levels).astype(np.float32)
        return self._priors[key]

    def run(self, img: np.ndarray, thresh: float) -> tuple[np.ndarray, np.ndarray]:
        h, w = img.shape[:2]
        x = (img.astype(np.float32) - np.array([104, 117, 123], np.float32)).transpose(2, 0, 1)[None]
        loc, conf, lm = (o[0] for o in self.sess.run(None, {self.input_name: np.ascontiguousarray(x)}))
        scores = conf[:, 1]
        keep = np.where(scores >= thresh)[0]
        if len(keep) == 0:
            return np.zeros((0, 5), np.float32), np.zeros((0, 5, 2), np.float32)
        pr = self._anchors(h, w)[keep]
        loc, lm = loc[keep], lm[keep].reshape(-1, 5, 2)
        v0, v1 = self.VARIANCE
        c = pr[:, :2] + loc[:, :2] * v0 * pr[:, 2:]
        s = pr[:, 2:] * np.exp(loc[:, 2:] * v1)
        scale = np.array([w, h], np.float32)
        boxes = np.concatenate([(c - s / 2) * scale, (c + s / 2) * scale, scores[keep, None]], axis=1)
        pts = (pr[:, None, :2] + lm * v0 * pr[:, None, 2:]) * scale
        return boxes.astype(np.float32), pts.astype(np.float32)


def make_detector(kind: str, model_path: str | Path) -> SCRFD | RetinaFace:
    return RetinaFace(model_path) if kind == "retinaface" else SCRFD(model_path)


def nms(dets: np.ndarray, iou_thr: float = 0.4, contain_thr: float = 0.7) -> np.ndarray:
    """スコア順に残し、重なり（IoU）か包含が大きいものを消す。残したインデックスを返す。"""
    if len(dets) == 0:
        return np.zeros(0, dtype=int)
    x1, y1, x2, y2, s = dets[:, 0], dets[:, 1], dets[:, 2], dets[:, 3], dets[:, 4]
    areas = np.maximum(1e-6, (x2 - x1) * (y2 - y1))
    order = s.argsort()[::-1]
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        rest = order[1:]
        iw = np.maximum(0, np.minimum(x2[i], x2[rest]) - np.maximum(x1[i], x1[rest]))
        ih = np.maximum(0, np.minimum(y2[i], y2[rest]) - np.maximum(y1[i], y1[rest]))
        inter = iw * ih
        iou = inter / (areas[i] + areas[rest] - inter)
        contain = inter / np.minimum(areas[i], areas[rest])
        order = rest[(iou <= iou_thr) & (contain <= contain_thr)]
    return np.array(keep, dtype=int)


def _tiles(w: int, h: int, tile: int, step: int) -> Iterator[tuple[int, int]]:
    ty = 0
    while True:
        tx = 0
        y0 = min(ty, max(0, h - tile))
        while True:
            x0 = min(tx, max(0, w - tile))
            yield x0, y0
            if tx + tile >= w:
                break
            tx += step
        if ty + tile >= h:
            break
        ty += step


def detect_faces(img: np.ndarray, model: SCRFD | RetinaFace, *, thresh: float = 0.3, high_precision: bool = True,
                 progress: Callable[[int, int, str, int], None] | None = None) -> list[dict]:
    """顔を検出して [{box, score, kps}] を返す（座標は元画像）。"""
    h0, w0 = img.shape[:2]
    s0 = min(1.0, MAX_WORK_SIDE / max(h0, w0))
    work = cv2.resize(img, (round(w0 * s0), round(h0 * s0)), interpolation=cv2.INTER_AREA) if s0 < 1 else img
    h, w = work.shape[:2]

    scales = [0.25, 0.5, 0.75, 1.0]
    tile, step = 640, 480
    up = 2.0 if max(h, w) <= 2600 else 1.0
    tiles = list(_tiles(w, h, tile, step)) if high_precision else []
    total = len(scales) + len(tiles)
    done = 0
    all_d, all_k = [], []

    def collect(d: np.ndarray, k: np.ndarray, label: str) -> None:
        nonlocal done
        keep = nms(d, 0.4)
        all_d.append(d[keep])
        all_k.append(k[keep])
        done += 1
        if progress:
            merged = np.concatenate(all_d)
            progress(done, total, label, int(len(nms(merged[merged[:, 4] >= 0.4], 0.35, 0.7))))

    for i, sc in enumerate(scales, 1):
        im = work if sc == 1.0 else cv2.resize(work, (max(32, round(w * sc)), max(32, round(h * sc))),
                                               interpolation=cv2.INTER_AREA)
        fx, fy = im.shape[1] / w, im.shape[0] / h
        d, k = model.run(im, thresh)
        d[:, [0, 2]] /= fx
        d[:, [1, 3]] /= fy
        k[:, :, 0] /= fx
        k[:, :, 1] /= fy
        collect(d, k, f"画像全体を{sc:g}倍で検出（{i}/{len(scales)}）")
    for j, (x0, y0) in enumerate(tiles, 1):
        crop = work[y0:y0 + tile, x0:x0 + tile]
        if up != 1.0:
            crop = cv2.resize(crop, None, fx=up, fy=up, interpolation=cv2.INTER_CUBIC)
        d, k = model.run(crop, thresh)
        d[:, :4] /= up
        k /= up
        d[:, [0, 2]] += x0
        d[:, [1, 3]] += y0
        k[:, :, 0] += x0
        k[:, :, 1] += y0
        collect(d, k, f"タイル {j}/{len(tiles)}（{tile}px四方を{up:g}倍に拡大）")

    dets = np.concatenate(all_d) if all_d else np.zeros((0, 5), np.float32)
    kps = np.concatenate(all_k) if all_k else np.zeros((0, 5, 2), np.float32)
    keep = nms(dets, 0.35, 0.7)
    dets, kps = dets[keep], kps[keep]
    dets[:, :4] /= s0
    kps /= s0
    dets[:, [0, 2]] = np.clip(dets[:, [0, 2]], 0, w0)
    dets[:, [1, 3]] = np.clip(dets[:, [1, 3]], 0, h0)
    faces = []
    for d, k in zip(dets, kps):
        if d[2] - d[0] < 4 or d[3] - d[1] < 4:
            continue
        faces.append({"box": [round(float(v), 1) for v in d[:4]], "score": round(float(d[4]), 3),
                      "kps": [[round(float(x), 1), round(float(y), 1)] for x, y in k]})
    return faces


def landmarks_for_box(img: np.ndarray, model: SCRFD | RetinaFace, box: list[float]) -> list[list[float]] | None:
    """手で追加した枠などの、目・鼻・口の位置を周辺を拡大して探す。見つからなければ None。"""
    h0, w0 = img.shape[:2]
    x1, y1, x2, y2 = box
    bw, bh = x2 - x1, y2 - y1
    side = max(bw, bh) * 2.2
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    rx1, ry1 = int(max(0, cx - side / 2)), int(max(0, cy - side / 2))
    rx2, ry2 = int(min(w0, cx + side / 2)), int(min(h0, cy + side / 2))
    if rx2 - rx1 < 4 or ry2 - ry1 < 4:
        return None
    crop = img[ry1:ry2, rx1:rx2]
    sc = min(8.0, max(1.0, 160.0 / max(bw, bh, 1)))
    if sc > 1:
        crop = cv2.resize(crop, None, fx=sc, fy=sc, interpolation=cv2.INTER_CUBIC)
    d, k = model.run(crop, 0.15)
    if len(d) == 0:
        return None
    tx1, ty1, tx2, ty2 = (x1 - rx1) * sc, (y1 - ry1) * sc, (x2 - rx1) * sc, (y2 - ry1) * sc
    iw = np.maximum(0, np.minimum(d[:, 2], tx2) - np.maximum(d[:, 0], tx1))
    ih = np.maximum(0, np.minimum(d[:, 3], ty2) - np.maximum(d[:, 1], ty1))
    inter = iw * ih
    iou = inter / ((d[:, 2] - d[:, 0]) * (d[:, 3] - d[:, 1]) + (tx2 - tx1) * (ty2 - ty1) - inter + 1e-6)
    best = int(np.argmax(iou))
    if iou[best] < 0.3:
        return None
    pts = k[best] / sc + np.array([rx1, ry1], np.float32)
    return [[round(float(x), 1), round(float(y), 1)] for x, y in pts]
