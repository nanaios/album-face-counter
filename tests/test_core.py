"""モデルを使わずに確認できる部分のテスト（uv run pytest）。"""

import numpy as np

from album_face_counter.cluster import cannot_link, cluster
from album_face_counter.detect import _tiles, nms
from album_face_counter.embed import TEMPLATE, _similarity, align_face


def test_nms_removes_overlaps_and_contained_boxes():
    dets = np.array([
        [10, 10, 50, 50, 0.9],
        [12, 12, 52, 52, 0.8],    # ほぼ同じ枠 → 消える
        [20, 20, 30, 30, 0.7],    # 大きい枠に含まれる → 消える
        [100, 100, 140, 140, 0.6],
    ], dtype=np.float32)
    assert sorted(nms(dets).tolist()) == [0, 3]


def test_tiles_cover_whole_image_without_duplicates():
    tiles = list(_tiles(2268, 1512, 640, 480))
    assert len(tiles) == len(set(tiles))
    covered = np.zeros((1512, 2268), bool)
    for x, y in tiles:
        covered[y:y + 640, x:x + 640] = True
    assert covered.all()


def test_similarity_transform_recovers_known_transform():
    ang, s, t = 0.3, 2.5, np.array([40.0, -12.0])
    r = np.array([[np.cos(ang), -np.sin(ang)], [np.sin(ang), np.cos(ang)]])
    src = TEMPLATE.copy()
    dst = (s * (r @ src.T)).T + t
    m = _similarity(src, dst)
    np.testing.assert_allclose(m[:, :2], s * r, atol=1e-6)
    np.testing.assert_allclose(m[:, 2], t, atol=1e-6)


def test_align_face_output_shape():
    img = np.zeros((300, 300, 3), np.uint8)
    kps = TEMPLATE * 1.5 + 50
    assert align_face(img, kps).shape == (112, 112, 3)


def _unit(v):
    v = np.asarray(v, np.float32)
    return v / np.linalg.norm(v)


def test_cluster_groups_similar_faces_and_respects_same_photo_rule():
    rng = np.random.default_rng(0)
    a, b = _unit(rng.normal(size=64)), _unit(rng.normal(size=64))
    noise = lambda: rng.normal(scale=0.05, size=64)  # noqa: E731
    emb = np.stack([_unit(a + noise()), _unit(a + noise()), _unit(b + noise()), _unit(b + noise()),
                    _unit(a + noise())])
    boxes = [
        [0, 0, 40, 40],          # A
        [1000, 0, 1040, 40],     # A（別の写真）
        [0, 500, 40, 540],       # B
        [1000, 500, 1040, 540],  # B（別の写真）
        [50, 0, 90, 40],         # Aに似ているが、0番のすぐ隣＝同じ写真の別人として扱う
    ]
    groups, unassigned = cluster(emb, boxes)
    as_sets = [set(g) for g in groups]
    assert {2, 3} in as_sets
    assert not any({0, 4} <= g for g in as_sets)
    assert unassigned == []


def test_cannot_link_only_neighbours_of_similar_size():
    boxes = np.array([[0, 0, 40, 40], [50, 0, 90, 40], [500, 0, 540, 40], [0, 50, 200, 250]], float)
    cl = cannot_link(boxes)
    assert cl[0, 1] and cl[1, 0]
    assert not cl[0, 2]
    assert not cl[0, 3]   # 大きさが違いすぎる


def test_small_faces_stay_unassigned_when_ambiguous():
    rng = np.random.default_rng(1)
    a = _unit(rng.normal(size=32))
    emb = np.stack([_unit(a + rng.normal(scale=0.05, size=32)), _unit(a + rng.normal(scale=0.05, size=32)),
                    _unit(rng.normal(size=32))])
    boxes = [[0, 0, 40, 40], [900, 0, 940, 40], [400, 400, 410, 410]]  # 最後は10pxの小さい顔・無関係
    groups, unassigned = cluster(emb, boxes)
    assert unassigned == [2]
    assert [0, 1] in groups
