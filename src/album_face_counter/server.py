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
from .detect import SCRFD, detect_faces, landmarks_for_box
from .embed import FaceEmbedder, align_face, crop_face
from .imageio import ImageDecodeError, decode_image

STATIC_DIR = resources.files("album_face_counter") / "static"
CLASSIFY_MIN_SCORE = 0.4  # 一括解析で分類に使う顔（画面で最初から数に入る顔と同じ基準）
DEFAULTS = {"ok_score": 0.6, "check_score": 0.4, "threshold": 0.3}
MAX_SESSIONS = 3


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


class Engine:
    """モデルは最初に必要になったときに読み込む。"""

    def __init__(self) -> None:
        self.detector: SCRFD | None = None
        self.embedder: FaceEmbedder | None = None
        self.lock = threading.Lock()

    def ensure(self, job: Job, need_embedder: bool) -> None:
        todo = models.missing()
        if todo:
            total = sum(models.MODELS[k].size for k in todo)
            base = 0
            for key in todo:
                spec = models.MODELS[key]

                def prog(_k: str, done: int, _total: int, spec=spec, base=base) -> None:
                    job.stage = f"モデルをダウンロード中：{spec.label}（{done / 1e6:.0f} / {spec.size / 1e6:.0f} MB）"
                    job.progress = (base + done) / total

                models.download(key, prog)
                base += spec.size
        with self.lock:
            if self.detector is None:
                job.stage = "顔検出モデルを読み込み中"
                self.detector = SCRFD(models.model_path("detector"))
            if need_embedder and self.embedder is None:
                job.stage = "顔認識モデルを読み込み中"
                self.embedder = FaceEmbedder(models.model_path("arcface"), models.model_path("adaface"))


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

    executor.submit(run)
    # 古いジョブを掃除
    if len(jobs) > 50:
        for k in list(jobs)[:-50]:
            jobs.pop(k, None)
    return job.id


# ---------------------------------------------------------------- work
def _box_key(box: list[float]) -> str:
    return "_".join(str(round(v)) for v in box)


def _classify(job: Job, s: Session, faces: list[dict], base: float, span: float) -> dict:
    """faces: [{id, box}] → {groups: [[id]], unassigned: [id]}"""
    assert engine.detector is not None and engine.embedder is not None
    need = [f for f in faces if _box_key(f["box"]) not in s.emb_cache]
    crops = []
    for i, f in enumerate(need):
        det = s.faces.get(f["id"])
        kps = f.get("kps")
        if not (isinstance(kps, list) and len(kps) == 5 and all(len(p) == 2 for p in kps)):
            kps = det["kps"] if det and _box_key(det["box"]) == _box_key(f["box"]) else None
        if kps is None:
            kps = landmarks_for_box(s.img, engine.detector, f["box"])
        crops.append(align_face(s.img, kps) if kps else crop_face(s.img, f["box"]))
        job.stage = f"顔の特徴を計算中（{i + 1} / {len(need)}）"
        job.progress = base + span * 0.4 * (i + 1) / max(1, len(need))
    if crops:
        def prog(p: float) -> None:
            job.stage = "顔の特徴を計算中（認識モデル）"
            job.progress = base + span * (0.4 + 0.5 * p)

        emb = engine.embedder.embed(crops, prog)
        for f, e in zip(need, emb):
            s.emb_cache[_box_key(f["box"])] = e
    job.stage = "人物ごとにまとめています"
    if not faces:
        return {"groups": [], "unassigned": []}
    mat = np.stack([s.emb_cache[_box_key(f["box"])] for f in faces])
    groups, unassigned = cluster(mat, [f["box"] for f in faces])
    ids = [f["id"] for f in faces]
    return {"groups": [[ids[i] for i in g] for g in groups], "unassigned": [ids[i] for i in unassigned]}


def analyze_job(job: Job, s: Session, threshold: float, high_precision: bool, classify: bool) -> dict:
    t0 = time.time()
    engine.ensure(job, need_embedder=classify)
    span_det = 0.6 if classify else 1.0

    def prog(p: float) -> None:
        job.stage = "顔を検出中"
        job.progress = span_det * p

    found = detect_faces(s.img, engine.detector, thresh=threshold, high_precision=high_precision, progress=prog)
    s.faces = {i + 1: f for i, f in enumerate(found)}
    result: dict[str, Any] = {"faces": [{"id": k, **v} for k, v in s.faces.items()], "classification": None}
    if classify:
        targets = [{"id": k, "box": v["box"]} for k, v in s.faces.items() if v["score"] >= CLASSIFY_MIN_SCORE]
        result["classification"] = _classify(job, s, targets, span_det, 1 - span_det)
    result["seconds"] = round(time.time() - t0, 1)
    return result


def classify_job(job: Job, s: Session, faces: list[dict]) -> dict:
    t0 = time.time()
    engine.ensure(job, need_embedder=True)
    out = _classify(job, s, faces, 0.0, 1.0)
    out["seconds"] = round(time.time() - t0, 1)
    return out


# ---------------------------------------------------------------- API
class AnalyzeReq(BaseModel):
    image_id: str
    threshold: float = Field(DEFAULTS["threshold"], ge=0.1, le=0.9)
    high_precision: bool = True
    classify: bool = True


class FaceIn(BaseModel):
    id: int
    box: list[float] = Field(min_length=4, max_length=4)
    kps: list[list[float]] | None = None


class ClassifyReq(BaseModel):
    image_id: str
    faces: list[FaceIn]


app = FastAPI(title="album-face-counter", version=__version__)


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"), headers={"Cache-Control": "no-store"})


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/api/status")
def status() -> dict:
    return {
        "version": __version__,
        "defaults": DEFAULTS,
        "model_dir": str(models.model_dir()),
        "models": [{"key": k, "label": m.label, "size": m.size, "present": models.is_present(k)}
                   for k, m in models.MODELS.items()],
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
    s = get_session(req.image_id)
    return {"job_id": submit(analyze_job, s, req.threshold, req.high_precision, req.classify)}


@app.post("/api/classify")
def classify(req: ClassifyReq) -> dict:
    s = get_session(req.image_id)
    return {"job_id": submit(classify_job, s, [f.model_dump() for f in req.faces])}


@app.get("/api/jobs/{job_id}")
def job(job_id: str) -> dict:
    j = jobs.get(job_id)
    if j is None:
        raise HTTPException(404, "処理が見つかりません")
    return {"id": j.id, "status": j.status, "stage": j.stage, "progress": round(j.progress, 4),
            "result": j.result if j.status == "done" else None, "error": j.error}
