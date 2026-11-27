"""似ている顔をまとめる（制約付きの平均連結クラスタリング）。

- 「同じ写真に並んで写っている顔は別人」という制約を入れて、集合写真での取り違えを防ぐ
- 小さすぎる顔は特徴が不安定なので、まずは大きい顔だけでまとめ、
  小さい顔は十分に似ているグループがあるときだけ入れる（なければ未分類）
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

T_CORE = 0.35   # グループをくっつける類似度の下限
T_SMALL = 0.40  # 小さい顔をグループに入れる類似度の下限
MARGIN = 0.05   # 小さい顔：1位と2位の差がこれ未満なら迷っているので入れない
MIN_GOOD = 24   # これ未満（px）の顔は「小さい顔」扱い


def cannot_link(boxes: np.ndarray) -> np.ndarray:
    """近くに同じくらいの大きさで並ぶ顔どうし（＝同じ写真の別人）を True にした行列。"""
    n = len(boxes)
    size = np.maximum(boxes[:, 2] - boxes[:, 0], boxes[:, 3] - boxes[:, 1])
    ctr = np.stack([(boxes[:, 0] + boxes[:, 2]) / 2, (boxes[:, 1] + boxes[:, 3]) / 2], 1)
    big = np.maximum(size[:, None], size[None, :])
    small = np.maximum(1e-6, np.minimum(size[:, None], size[None, :]))
    dist = np.linalg.norm(ctr[:, None, :] - ctr[None, :, :], axis=2)
    cl = (big / small <= 1.5) & (dist < 2.0 * big)
    np.fill_diagonal(cl, False)
    return cl if n else np.zeros((0, 0), bool)


def cluster(emb: np.ndarray, boxes: Sequence[Sequence[float]], *, t_core: float = T_CORE,
            t_small: float = T_SMALL, min_good: float = MIN_GOOD,
            extra_cannot: np.ndarray | None = None) -> tuple[list[list[int]], list[int]]:
    """emb: N×D（内積が類似度になる正規化済みベクトル）。戻り値: (グループのリスト, 未分類のリスト)。"""
    n = len(emb)
    if n == 0:
        return [], []
    b = np.asarray(boxes, dtype=np.float64)
    sim = emb @ emb.T
    cl = cannot_link(b)
    if extra_cannot is not None:
        cl |= extra_cannot
    size = np.maximum(b[:, 2] - b[:, 0], b[:, 3] - b[:, 1])
    good = np.where(size >= min_good)[0]
    small = np.where(size < min_good)[0]

    # --- 大きい顔：平均連結を少しずつ（くっつけてはいけないペアがあるグループ同士は結合しない）---
    members = [[int(i)] for i in good]
    k = len(members)
    if k:
        ssum = sim[np.ix_(good, good)].astype(np.float64).copy()   # グループ間の類似度の合計
        ban = cl[np.ix_(good, good)].copy()
        cnt = np.ones(k)
        alive = np.ones(k, bool)
        np.fill_diagonal(ban, True)
        while True:
            avg = ssum / np.outer(cnt, cnt)
            avg[ban] = -np.inf
            avg[~alive, :] = -np.inf
            avg[:, ~alive] = -np.inf
            idx = int(np.argmax(avg))
            i, j = divmod(idx, k)
            if not np.isfinite(avg[i, j]) or avg[i, j] < t_core:
                break
            # j を i に吸収
            members[i] += members[j]
            members[j] = []
            ssum[i, :] += ssum[j, :]
            ssum[:, i] += ssum[:, j]
            ban[i, :] |= ban[j, :]
            ban[:, i] |= ban[:, j]
            ban[i, i] = True
            cnt[i] += cnt[j]
            alive[j] = False
    groups = [m for m in members if m]

    # --- 小さい顔：十分似ているグループがあれば入れる ---
    unassigned: list[int] = []
    for i in small:
        scores = []
        for gi, g in enumerate(groups):
            if cl[i, g].any():
                continue
            scores.append((float(sim[i, g].mean()), gi))
        scores.sort(reverse=True)
        if scores and scores[0][0] >= t_small and (len(scores) == 1 or scores[0][0] - scores[1][0] >= MARGIN):
            groups[scores[0][1]].append(int(i))
        else:
            unassigned.append(int(i))

    groups.sort(key=lambda g: (-len(g), min(g)))
    return [sorted(g) for g in groups], sorted(unassigned)
