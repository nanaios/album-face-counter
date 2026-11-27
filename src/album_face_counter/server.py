"""ローカルWebサーバー（FastAPI）。画像は外部に送らず、このPCの中だけで処理します。"""

from __future__ import annotations

import hashlib
import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from importlib import resources
from typing import Any

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__, models
from .cluster import cluster
from .detect import detect_faces, landmarks_for_box, make_detector
from .embed import FaceEmbedder, align_face, crop_face
from .imageio import ImageDecodeError, decode_image

STATIC_DIR = resources.files("album_face_counter") / "static"
CLASSIFY_MIN_SCORE = 0.4  # 一括解析で分類に使う顔（画面で最初から数に入る顔と同じ基準）
DEFAULTS = {"ok_score": 0.6, "check_score": 0.4, "threshold": 0.3,
            "detector": models.DEFAULT_DETECTOR, "recognizer": models.DEFAULT_RECOGNIZER}
MAX_SESSIONS = 3
STEP_LABELS = {"models": "モデルの準備", "detect": "顔の検出", "features": "顔の特徴", "cluster": "人物ごとに分類"}


# ---------------------------------------------------------------- state
@dataclass
class Session:
    id: str
    name: str
    img: np.ndarray
    display: bytes
    sha1: str
    faces: dict[int, dict] = field(default_factory=dict)
    emb_cache: dict[str, np.ndarray] = field(default_factory=dict)


@dataclass
class Job:
    id: str
    status: str = "queued"
    stage: str = "待機中"
    progress: float = 0.0
    result: Any = None
    error: str | None = None
    steps: list[dict] = field(default_factory=list)
    weights: dict[str, float] = field(default_factory=dict)
    started: float = field(default_factory=time.monotonic)

    def plan(self, weights: dict[str, float]) -> None:
        self.weights = weights
        self.steps = [{"key": k, "label": STEP_LABELS[k], "state": "pending", "detail": "", "progress": 0.0,
                       "eta": None, "started": None, "seconds": None} for k in weights]

    def update(self, key: str, *, state: str | None = None, detail: str | None = None,
               progress: float | None = None, eta: float | None = None) -> None:
        st = next(s for s in self.steps if s["key"] == key)
        now = time.monotonic()
        if state:
            if state == "running" and st["started"] is None:
                st["started"] = now
            if state in ("done", "skipped"):
                st["progress"], st["eta"] = 1.0, None
                if st["started"] is not None:
                    st["seconds"] = round(now - st["started"], 1)
            st["state"] = state
        if detail is not None:
            st["detail"] = detail
        if progress is not None:
            st["progress"] = max(0.0, min(1.0, progress))
        if state != "done":
            st["eta"] = None if eta is None else max(0, round(eta))
        total = sum(self.weights.values()) or 1.0
        self.progress = sum(self.weights[s["key"]] * s["progress"] for s in self.steps) / total
        if st["state"] == "running":
            self.stage = st["label"] + (f"：{st['detail']}" if st["detail"] else "")

    def elapsed(self, key: str) -> float:
        st = next(s for s in self.steps if s["key"] == key)
        return 0.0 if st["started"] is None else time.monotonic() - st["started"]


class Engine:
    """モデルは最初に必要になったときに読み込み、使い回す。"""

    def __init__(self) -> None:
        self.detectors: dict[str, Any] = {}
        self.embedders: dict[str, FaceEmbedder] = {}
        self.lock = threading.Lock()

    def ensure(self, job: Job, detector: str, recognizer: str | None) -> None:
        job.update("models", state="running", detail="モデルを確認しています", progress=0.0)
        keys = models.needed(detector, recognizer)
        todo = models.missing(keys)
        total = sum(models.MODELS[k].size for k in todo) or 1
        base = 0
        for n, key in enumerate(todo, 1):
            spec = models.MODELS[key]

            def prog(_k: str, done: int, _t: int, speed: float, spec=spec, base=base, n=n) -> None:
                remain = total - base - done
                job.update("models", detail=(f"{spec.label} をダウンロード中（{n}/{len(todo)}）"
                                             f" {done / 1e6:.1f} / {spec.size / 1e6:.1f} MB・{speed / 1e6:.1f} MB/秒"),
                           progress=0.9 * (base + done) / total, eta=remain / max(speed, 1.0))

            models.download(key, prog)
            base += spec.size
        with self.lock:
            if detector not in self.detectors:
                opt = models.DETECTORS[detector]
                job.update("models", detail=f"顔検出モデルを読み込み中（{opt.label}）", progress=0.92)
                self.detectors[detector] = make_detector(opt.kind, models.model_path(opt.model))
            if recognizer and recognizer not in self.embedders:
                opt = models.RECOGNIZERS[recognizer]
                job.update("models", detail=f"顔の特徴モデルを読み込み中（{opt.label}）", progress=0.96)
                self.embedders[recognizer] = FaceEmbedder(
                    [(models.model_path(k), rgb, models.MODELS[k].label) for k, rgb in opt.parts])
        names = "・".join(models.MODELS[k].label for k in keys)
        job.update("models", state="done",
                   detail=(f"{len(todo)}個ダウンロードして準備完了（{names}）" if todo else f"準備完了（{names}）"))


engine = Engine()
sessions: OrderedDict[str, Session] = OrderedDict()
jobs: dict[str, Job] = {}
executor = ThreadPoolExecutor(max_workers=1)


def get_session(image_id: str) -> Session:
    s = sessions.get(image_id)
    if s is None:
        raise HTTPException(404, "画像が見つかりません。もう一度画像を読み込んでください。")
    sessions.move_to_end(image_id)
    return s


def submit(fn, *args) -> str:
    job = Job(id=uuid.uuid4().hex[:12])
    jobs[job.id] = job

    def run() -> None:
        job.status = "running"
        try:
            job.result = fn(job, *args)
            job.status, job.stage, job.progress = "done", "完了", 1.0
        except Exception as exc:  # noqa: BLE001 - surface any failure to the UI
            job.status, job.error = "error", str(exc)
            for st in job.steps:
                if st["state"] == "running":
                    st["state"] = "error"

    executor.submit(run)
    if len(jobs) > 50:  # 古いジョブを掃除
        for k in list(jobs)[:-50]:
            jobs.pop(k, None)
    return job.id


# ---------------------------------------------------------------- work
def _box_key(box: list[float]) -> str:
    return "_".join(str(round(v)) for v in box)


def _classify(job: Job, s: Session, faces: list[dict], detector: str, recognizer: str) -> dict:
    """faces: [{id, box, kps?}] → {groups: [[id]], unassigned: [id]}"""
    opt = models.RECOGNIZERS[recognizer]
    embedder = engine.embedders[recognizer]
    det_model = engine.detectors.get(detector) or next(iter(engine.detectors.values()))
    ck = lambda f: f"{recognizer}:{_box_key(f['box'])}"  # noqa: E731
    need = [f for f in faces if ck(f) not in s.emb_cache]
    n_models = len(opt.parts)
    job.update("features", state="running", progress=0.0,
               detail=(f"{len(faces)}顔のうち{len(need)}顔を計算します（{len(faces) - len(need)}顔は計算済み）"
                       if need else f"{len(faces)}顔すべて計算済み"))
    crops = []
    for i, f in enumerate(need):
        det = s.faces.get(f["id"])
        kps = f.get("kps")
        if not (isinstance(kps, list) and len(kps) == 5 and all(len(p) == 2 for p in kps)):
            kps = det["kps"] if det and _box_key(det["box"]) == _box_key(f["box"]) else None
        if kps is None:
            kps = landmarks_for_box(s.img, det_model, f["box"])
        crops.append(align_face(s.img, kps) if kps else crop_face(s.img, f["box"]))
        if (i + 1) % 8 == 0 or i + 1 == len(need):
            job.update("features", detail=f"顔の向きをそろえています（{i + 1} / {len(need)}）",
                       progress=0.1 * (i + 1) / len(need))
    if crops:
        units = n_models * len(crops)

        def prog(mi: int, nm: int, name: str, done: int, total: int) -> None:
            finished = mi * total + done
            el = job.elapsed("features")
            rate = finished / max(el, 1e-3)
            job.update("features", detail=f"{name}（{mi + 1}/{nm}）で特徴を計算中 {done} / {total}顔・{rate:.1f}顔/秒",
                       progress=0.1 + 0.9 * finished / units, eta=(units - finished) / max(rate, 1e-3))

        emb = embedder.embed(crops, prog)
        for f, e in zip(need, emb):
            s.emb_cache[ck(f)] = e
    job.update("features", state="done", detail=f"{len(faces)}顔の特徴（{opt.label}）")
    job.update("cluster", state="running", detail=f"{len(faces)}顔の似かたを比べてまとめています", progress=0.3)
    if not faces:
        job.update("cluster", state="done", detail="分類する顔がありません")
        return {"groups": [], "unassigned": []}
    mat = np.stack([s.emb_cache[ck(f)] for f in faces])
    groups, unassigned = cluster(mat, [f["box"] for f in faces], t_core=opt.t_core, t_small=opt.t_small)
    multi = sum(1 for g in groups if len(g) > 1)
    job.update("cluster", state="done",
               detail=f"人物 {len(groups)}（2回以上 {multi}・1回 {len(groups) - multi}）・未分類 {len(unassigned)}")
    ids = [f["id"] for f in faces]
    return {"groups": [[ids[i] for i in g] for g in groups], "unassigned": [ids[i] for i in unassigned]}


def analyze_job(job: Job, s: Session, threshold: float, high_precision: bool, classify: bool,
                detector: str, recognizer: str) -> dict:
    t0 = time.monotonic()
    job.plan({"models": 0.08, "detect": 0.32, "features": 0.55, "cluster": 0.05} if classify
             else {"models": 0.1, "detect": 0.9})
    engine.ensure(job, detector, recognizer if classify else None)
    job.update("detect", state="running", detail="準備中", progress=0.0)

    def prog(done: int, total: int, label: str, found: int) -> None:
        el = job.elapsed("detect")
        job.update("detect", detail=f"{label}・顔の候補 {found}件", progress=done / total,
                   eta=el / done * (total - done))

    found = detect_faces(s.img, engine.detectors[detector], thresh=threshold, high_precision=high_precision,
                         progress=prog)
    s.faces = {i + 1: f for i, f in enumerate(found)}
    n_main = sum(1 for f in found if f["score"] >= CLASSIFY_MIN_SCORE)
    job.update("detect", state="done", detail=f"候補 {len(found)}件（スコア0.4以上 {n_main}件）")
    result: dict[str, Any] = {"faces": [{"id": k, **v} for k, v in s.faces.items()], "classification": None,
                              "detector": detector, "recognizer": recognizer if classify else None}
    if classify:
        targets = [{"id": k, "box": v["box"]} for k, v in s.faces.items() if v["score"] >= CLASSIFY_MIN_SCORE]
        result["classification"] = _classify(job, s, targets, detector, recognizer)
    result["seconds"] = round(time.monotonic() - t0, 1)
    return result


def classify_job(job: Job, s: Session, faces: list[dict], detector: str, recognizer: str) -> dict:
    t0 = time.monotonic()
    job.plan({"models": 0.05, "features": 0.9, "cluster": 0.05})
    engine.ensure(job, detector, recognizer)
    out = _classify(job, s, faces, detector, recognizer)
    out["seconds"] = round(time.monotonic() - t0, 1)
    out["recognizer"] = recognizer
    return out


# ---------------------------------------------------------------- API
def _check_models(detector: str, recognizer: str | None) -> None:
    if detector not in models.DETECTORS:
        raise HTTPException(400, f"不明な検出モデルです: {detector}")
    if recognizer is not None and recognizer not in models.RECOGNIZERS:
        raise HTTPException(400, f"不明な特徴モデルです: {recognizer}")


class AnalyzeReq(BaseModel):
    image_id: str
    threshold: float = Field(DEFAULTS["threshold"], ge=0.1, le=0.9)
    high_precision: bool = True
    classify: bool = True
    detector: str = models.DEFAULT_DETECTOR
    recognizer: str = models.DEFAULT_RECOGNIZER


class FaceIn(BaseModel):
    id: int
    box: list[float] = Field(min_length=4, max_length=4)
    kps: list[list[float]] | None = None


class ClassifyReq(BaseModel):
    image_id: str
    faces: list[FaceIn]
    detector: str = models.DEFAULT_DETECTOR
    recognizer: str = models.DEFAULT_RECOGNIZER


app = FastAPI(title="album-face-counter", version=__version__)


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"), headers={"Cache-Control": "no-store"})


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def _option(keys: list[str]) -> dict:
    todo = models.missing(keys)
    return {"download": sum(models.MODELS[k].size for k in todo), "present": not todo,
            "files": [models.MODELS[k].label for k in keys]}


@app.get("/api/status")
def status() -> dict:
    return {
        "version": __version__,
        "defaults": DEFAULTS,
        "model_dir": str(models.model_dir()),
        "detectors": [{"key": d.key, "label": d.label, "note": d.note, **_option([d.model])}
                      for d in models.DETECTORS.values()],
        "recognizers": [{"key": r.key, "label": r.label, "note": r.note, **_option([k for k, _ in r.parts])}
                        for r in models.RECOGNIZERS.values()],
    }


@app.post("/api/images")
async def upload(file: UploadFile = File(...)) -> dict:
    data = await file.read()
    try:
        img = decode_image(data)
    except ImageDecodeError as exc:
        raise HTTPException(400, str(exc)) from exc
    ok, enc = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 95])
    if not ok:
        raise HTTPException(500, "画像の変換に失敗しました")
    s = Session(id=uuid.uuid4().hex[:12], name=file.filename or "image", img=img, display=enc.tobytes(),
                sha1=hashlib.sha1(data).hexdigest())
    sessions[s.id] = s
    while len(sessions) > MAX_SESSIONS:
        sessions.popitem(last=False)
    h, w = img.shape[:2]
    return {"image_id": s.id, "name": s.name, "width": w, "height": h, "sha1": s.sha1}


@app.get("/api/images/{image_id}/image.jpg")
def image(image_id: str) -> Response:
    return Response(get_session(image_id).display, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.post("/api/analyze")
def analyze(req: AnalyzeReq) -> dict:
    _check_models(req.detector, req.recognizer)
    s = get_session(req.image_id)
    return {"job_id": submit(analyze_job, s, req.threshold, req.high_precision, req.classify,
                             req.detector, req.recognizer)}


@app.post("/api/classify")
def classify(req: ClassifyReq) -> dict:
    _check_models(req.detector, req.recognizer)
    s = get_session(req.image_id)
    return {"job_id": submit(classify_job, s, [f.model_dump() for f in req.faces], req.detector, req.recognizer)}


@app.get("/api/jobs/{job_id}")
def job(job_id: str) -> dict:
    j = jobs.get(job_id)
    if j is None:
        raise HTTPException(404, "処理が見つかりません")
    steps = [{k: v for k, v in s.items() if k != "started"} for s in j.steps]
    for s, raw in zip(steps, j.steps):
        if raw["state"] == "running" and raw["started"] is not None:
            s["seconds"] = round(time.monotonic() - raw["started"], 1)
    return {"id": j.id, "status": j.status, "stage": j.stage, "progress": round(j.progress, 4), "steps": steps,
            "elapsed": round(time.monotonic() - j.started, 1),
            "result": j.result if j.status == "done" else None, "error": j.error}
