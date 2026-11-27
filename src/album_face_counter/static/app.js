'use strict';
(() => {
  // ================================================================ utilities
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  const FONT = '"Yu Gothic UI","Meiryo","Hiragino Sans","Noto Sans JP",sans-serif';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const pad2 = (n) => String(n).padStart(2, '0');
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function svgEl(tag, attrs) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function btn(label, fn, cls) {
    const b = el('button', cls || '', label);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }
  function toast(msg, isError) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.toggle('error', !!isError);
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), isError ? 4500 : 2200);
  }
  async function api(path, opts) {
    const r = await fetch(path, opts);
    if (!r.ok) {
      let msg = r.status + ' ' + r.statusText;
      try { const j = await r.json(); if (j.detail) msg = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail); } catch (e) { /* not json */ }
      const err = new Error(msg);
      err.status = r.status;
      throw err;
    }
    return r.json();
  }
  function postJSON(path, body) {
    return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  function download(name, data, type) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: type || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }
  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }
  const bw = (f) => f.box[2] - f.box[0];
  const bh = (f) => f.box[3] - f.box[1];
  const bsize = (f) => Math.max(bw(f), bh(f));
  const bcx = (f) => (f.box[0] + f.box[2]) / 2;
  const bcy = (f) => (f.box[1] + f.box[3]) / 2;
  const baseName = () => (S.image ? S.image.name.replace(/\.[^.]+$/, '') : 'album');
  async function sha1Hex(buf) {
    const d = await crypto.subtle.digest('SHA-1', buf);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // ================================================================ state
  const S = {
    image: null,        // {image_id, name, width, height, sha1, url}
    faces: [],          // {id, box, score, kps, kind:'face'|'noface', status:'ok'|'check'|'excluded', manual}
    nextManualId: 100000,
    groups: null,       // [{id, name, faces:[faceId], special?}]
    nextGroupId: 1,
    classifiedSig: null,
  };
  let file = null;      // 選択中の画像ファイル（サーバーが再起動したときの再アップロード用）
  let fileSha1 = null;
  let numbers = new Map();
  const view = { scale: 1, tx: 0, ty: 0, fitted: false };
  let mode = 'select';
  let popFaceId = null;
  const selected = new Set();
  const thumbs = new Map();
  let defaults = { ok_score: 0.6, check_score: 0.4, threshold: 0.3 };

  const countedFaces = () => S.faces.filter((f) => f.status !== 'excluded');
  const faceById = (id) => S.faces.find((f) => f.id === id);
  const countedSig = () => countedFaces().filter((f) => f.kind === 'face').map((f) => f.id).sort((a, b) => a - b).join(',');

  // ================================================================ navigation
  function showView(name) {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    closePopover();
    if (name === 'review') requestAnimationFrame(() => { if (!view.fitted) fit(); renderBoxes(); });
    if (name === 'persons') renderPersons();
  }
  function enableTabs() {
    document.querySelector('.tab[data-view="review"]').disabled = !S.image || !S.faces;
    document.querySelector('.tab[data-view="persons"]').disabled = !S.image;
    $('btnSaveProject').hidden = !S.image;
    $('btnLoadProject').hidden = false;
    $('imageName').textContent = S.image ? S.image.name : '';
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { if (!t.disabled) showView(t.dataset.view); }));

  // ================================================================ start view
  const drop = $('drop');
  $('fileInput').addEventListener('change', (e) => { if (e.target.files[0]) chooseFile(e.target.files[0]); e.target.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) chooseFile(f); });
  $('optThreshold').addEventListener('input', (e) => { $('optThresholdVal').textContent = Number(e.target.value).toFixed(2); });

  async function chooseFile(f) {
    if (!f.type.startsWith('image/') && !/\.(jpe?g|png|webp|bmp)$/i.test(f.name)) { toast('画像ファイルを選んでください', true); return; }
    file = f;
    const prev = $('startPreview');
    if (prev.src.startsWith('blob:')) URL.revokeObjectURL(prev.src);
    prev.src = URL.createObjectURL(f);
    prev.hidden = false;
    $('btnAnalyze').disabled = false;
    fileSha1 = await sha1Hex(await f.arrayBuffer());
    const saved = loadLocal(fileSha1);
    $('restoreBox').hidden = !saved;
    if (saved) $('restoreWhen').textContent = new Date(saved.savedAt).toLocaleString('ja-JP');
  }

  async function uploadImage() {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const info = await api('/api/images', { method: 'POST', body: fd });
    S.image = { ...info, url: `/api/images/${info.image_id}/image.jpg?t=${Date.now()}` };
    await Promise.all([loadImg($('mainImg'), S.image.url), loadImg($('miniImg'), S.image.url)]);
    $('mainImg').style.width = info.width + 'px';
    $('mainImg').style.height = info.height + 'px';
    thumbs.clear();
    view.fitted = false;
  }
  function loadImg(img, src) {
    return new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('画像を表示できませんでした'));
      img.src = src;
    });
  }
  async function pollJob(jobId, onProgress) {
    for (;;) {
      const j = await api('/api/jobs/' + jobId);
      if (onProgress) onProgress(j);
      if (j.status === 'done') return j.result;
      if (j.status === 'error') throw new Error(j.error || '処理に失敗しました');
      await sleep(500);
    }
  }
  function showProgress(stage, p, t0) {
    $('progressBox').hidden = false;
    $('progressStage').textContent = stage;
    $('progressFill').style.width = Math.round(clamp(p, 0, 1) * 100) + '%';
    $('progressTime').textContent = t0 ? Math.round((Date.now() - t0) / 1000) + '秒' : '';
  }

  $('btnAnalyze').addEventListener('click', async () => {
    if (!file) return;
    const b = $('btnAnalyze');
    b.disabled = true;
    const t0 = Date.now();
    try {
      showProgress('画像を読み込み中', 0.01, t0);
      await uploadImage();
      const precision = document.querySelector('input[name="precision"]:checked').value;
      const { job_id } = await postJSON('/api/analyze', {
        image_id: S.image.image_id,
        threshold: Number($('optThreshold').value),
        high_precision: precision === 'high',
        classify: $('optClassify').checked,
      });
      const res = await pollJob(job_id, (j) => showProgress(j.stage, j.progress, t0));
      applyAnalysis(res);
      showProgress(`完了（${res.seconds}秒）`, 1, null);
      enableTabs();
      saveLocalNow();
      showView('review');
      toast(`${countedFaces().length}人を数えました`);
    } catch (e) {
      showProgress('エラー：' + e.message, 0, null);
      toast(e.message, true);
    } finally {
      b.disabled = false;
    }
  });

  function applyAnalysis(res) {
    S.faces = res.faces.map((f) => ({
      id: f.id, box: f.box, score: f.score, kps: f.kps, kind: 'face', manual: false,
      status: f.score >= defaults.ok_score ? 'ok' : f.score >= defaults.check_score ? 'check' : 'excluded',
    }));
    S.nextManualId = 100000;
    S.groups = null;
    S.classifiedSig = null;
    if (res.classification) applyClassification(res.classification);
    selected.clear();
    renumber();
    updateCounts();
  }
  function applyClassification(c) {
    S.groups = c.groups.map((g, i) => ({ id: i + 1, name: '人物' + pad2(i + 1), faces: g.slice() }));
    S.groups.push({ id: 0, name: '未分類', faces: c.unassigned.slice(), special: true });
    S.nextGroupId = c.groups.length + 1;
    S.classifiedSig = countedSig();
    syncGroups();
  }

  // ================================================================ numbering / counts
  function renumber() {
    const c = countedFaces();
    const band = Math.max(20, 2.3 * (median(c.map(bsize)) || 40));
    c.sort((a, b) => Math.floor(bcy(a) / band) - Math.floor(bcy(b) / band) || bcx(a) - bcx(b));
    numbers = new Map(c.map((f, i) => [f.id, i + 1]));
  }
  function updateCounts() {
    const c = countedFaces();
    $('cTotal').textContent = c.length;
    $('cOk').textContent = c.filter((f) => f.kind === 'face' && f.status === 'ok').length;
    $('cCheck').textContent = c.filter((f) => f.kind === 'face' && f.status === 'check').length;
    $('cNoface').textContent = c.filter((f) => f.kind === 'noface').length;
    $('cExcluded').textContent = S.faces.length - c.length;
  }
  function changed() {
    renumber();
    updateCounts();
    renderBoxes();
    syncGroups();
    scheduleSave();
  }

  // ================================================================ review viewer
  const viewport = $('viewport');
  const stage = $('stage');
  const mainImg = $('mainImg');
  const svg = $('mainSvg');
  const pop = $('popover');

  function fitScale() {
    const r = viewport.getBoundingClientRect();
    return Math.min(r.width / S.image.width, r.height / S.image.height) * 0.98;
  }
  function applyView() {
    stage.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`;
    updateLabels();
    positionPopover();
  }
  function fit() {
    if (!S.image) return;
    const r = viewport.getBoundingClientRect();
    if (r.width < 10) return;
    view.scale = fitScale();
    view.tx = (r.width - S.image.width * view.scale) / 2;
    view.ty = (r.height - S.image.height * view.scale) / 2;
    view.fitted = true;
    applyView();
  }
  function zoomAt(factor, cx, cy) {
    const ns = clamp(view.scale * factor, fitScale() * 0.5, 24);
    const f = ns / view.scale;
    view.tx = cx - (cx - view.tx) * f;
    view.ty = cy - (cy - view.ty) * f;
    view.scale = ns;
    applyView();
  }
  function zoomCenter(factor) {
    const r = viewport.getBoundingClientRect();
    zoomAt(factor, r.width / 2, r.height / 2);
  }
  function toImage(e) {
    const r = viewport.getBoundingClientRect();
    return {
      x: clamp((e.clientX - r.left - view.tx) / view.scale, 0, S.image.width),
      y: clamp((e.clientY - r.top - view.ty) / view.scale, 0, S.image.height),
    };
  }
  function centerOn(f) {
    const r = viewport.getBoundingClientRect();
    view.scale = clamp(Math.max(view.scale, 140 / Math.max(8, bsize(f))), fitScale(), 10);
    view.tx = r.width / 2 - bcx(f) * view.scale;
    view.ty = r.height / 2 - bcy(f) * view.scale;
    applyView();
  }

  function renderBoxes() {
    if (!S.image) return;
    const W = S.image.width;
    const H = S.image.height;
    svg.setAttribute('width', W);
    svg.setAttribute('height', H);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.textContent = '';
    const gb = svgEl('g', {});
    const gl = svgEl('g', {});
    const showNums = $('optNumbers').checked;
    const order = S.faces.slice().sort((a, b) => bw(b) * bh(b) - bw(a) * bh(a));
    for (const f of order) {
      const [x1, y1, x2, y2] = f.box;
      gb.append(svgEl('rect', {
        x: x1, y: y1, width: x2 - x1, height: y2 - y1, 'data-id': f.id,
        class: `box st-${f.status} k-${f.kind}${f.id === popFaceId ? ' focus' : ''}`,
      }));
      if (showNums && f.status !== 'excluded') {
        const t = svgEl('text', { x: x1, y: y1, 'data-y': y1, class: 'lbl ' + (f.kind === 'noface' ? 'noface' : f.status) });
        t.textContent = numbers.get(f.id);
        gl.append(t);
      }
    }
    svg.append(gb, gl);
    svg.classList.toggle('hide-ex', !$('optShowExcluded').checked);
    updateLabels();
  }
  function updateLabels() {
    // 拡大しても線・文字の太さが画面上で一定になるよう、画像座標での太さを倍率で割る
    const k = 1 / view.scale;
    svg.style.setProperty('--sw', 2 * k + 'px');
    svg.style.setProperty('--sw2', 4 * k + 'px');
    svg.style.setProperty('--dash-ex', `${5 * k}px ${4 * k}px`);
    svg.style.setProperty('--dash-no', `${8 * k}px ${5 * k}px`);
    const fs = 13 / view.scale;
    const sw = 3 / view.scale;
    svg.querySelectorAll('.lbl').forEach((t) => {
      t.setAttribute('font-size', fs);
      t.setAttribute('stroke-width', sw);
      t.setAttribute('y', Number(t.dataset.y) - 3 / view.scale);
    });
  }

  let drag = null;
  viewport.addEventListener('pointerdown', (e) => {
    if (!S.image || e.button !== 0) return;
    viewport.setPointerCapture(e.pointerId);
    const p = toImage(e);
    const target = e.target.closest ? e.target.closest('rect.box') : null;
    drag = { sx: e.clientX, sy: e.clientY, tx: view.tx, ty: view.ty, moved: false, p0: p,
      targetId: target ? Number(target.dataset.id) : null, draw: null };
    if (mode !== 'select') {
      drag.draw = svgEl('rect', { class: 'drawing', x: p.x, y: p.y, width: 0, height: 0 });
      svg.append(drag.draw);
    }
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (drag.draw) {
      const p = toImage(e);
      drag.draw.setAttribute('x', Math.min(p.x, drag.p0.x));
      drag.draw.setAttribute('y', Math.min(p.y, drag.p0.y));
      drag.draw.setAttribute('width', Math.abs(p.x - drag.p0.x));
      drag.draw.setAttribute('height', Math.abs(p.y - drag.p0.y));
    } else if (drag.moved) {
      viewport.classList.add('panning');
      view.tx = drag.tx + dx;
      view.ty = drag.ty + dy;
      applyView();
    }
  });
  function endDrag(e, cancelled) {
    if (!drag) return;
    const d = drag;
    drag = null;
    viewport.classList.remove('panning');
    if (d.draw) {
      d.draw.remove();
      if (cancelled) return;
      const p = toImage(e);
      const box = [Math.min(p.x, d.p0.x), Math.min(p.y, d.p0.y), Math.max(p.x, d.p0.x), Math.max(p.y, d.p0.y)].map((v) => Math.round(v * 10) / 10);
      if (box[2] - box[0] >= 6 && box[3] - box[1] >= 6) addManual(box, mode === 'add-noface' ? 'noface' : 'face');
      return;
    }
    if (!cancelled && !d.moved) {
      if (d.targetId != null) openPopover(d.targetId);
      else closePopover();
    }
  }
  viewport.addEventListener('pointerup', (e) => endDrag(e, false));
  viewport.addEventListener('pointercancel', (e) => endDrag(e, true));
  viewport.addEventListener('wheel', (e) => {
    if (!S.image) return;
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  window.addEventListener('resize', () => {
    if ($('view-review').classList.contains('active') && S.image && view.scale <= fitScale() * 1.01) fit();
  });

  function setMode(m) {
    mode = m;
    document.querySelectorAll('.mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    viewport.className = 'viewport mode-' + m;
    if (m !== 'select') closePopover();
  }
  document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('btnFit').addEventListener('click', fit);
  $('btnZoomIn').addEventListener('click', () => zoomCenter(1.4));
  $('btnZoomOut').addEventListener('click', () => zoomCenter(1 / 1.4));
  $('optNumbers').addEventListener('change', renderBoxes);
  $('optShowExcluded').addEventListener('change', renderBoxes);
  $('btnToPersons').addEventListener('click', () => showView('persons'));
  $('btnNextCheck').addEventListener('click', nextCheck);

  function addManual(box, kind) {
    const f = { id: S.nextManualId++, box, score: null, kps: null, kind, status: 'ok', manual: true };
    S.faces.push(f);
    changed();
    toast(kind === 'noface' ? '「顔が見えない人」を追加しました' : '顔の枠を追加しました');
  }

  // ---- popover
  const curState = (f) => (f.status === 'excluded' ? 'excluded' : f.kind === 'noface' ? 'noface' : f.status);
  function openPopover(id) {
    const f = faceById(id);
    if (!f) return;
    popFaceId = id;
    pop.hidden = false;
    drawPreview(f);
    $('popTitle').textContent = f.status === 'excluded' ? '除外中' : 'No.' + numbers.get(id);
    $('popScore').textContent = f.manual ? '手で追加' : 'スコア ' + f.score.toFixed(2);
    pop.querySelectorAll('[data-set]').forEach((b) => b.classList.toggle('current', curState(f) === b.dataset.set));
    pop.querySelector('[data-set="delete"]').hidden = !f.manual;
    svg.querySelectorAll('rect.box').forEach((r) => r.classList.toggle('focus', Number(r.dataset.id) === id));
    positionPopover();
  }
  function closePopover() {
    if (popFaceId == null) return;
    popFaceId = null;
    pop.hidden = true;
    svg.querySelectorAll('rect.box.focus').forEach((r) => r.classList.remove('focus'));
  }
  function positionPopover() {
    if (popFaceId == null) return;
    const f = faceById(popFaceId);
    if (!f) return closePopover();
    const vr = $('viewer').getBoundingClientRect();
    const x1 = f.box[0] * view.scale + view.tx;
    const x2 = f.box[2] * view.scale + view.tx;
    const y1 = f.box[1] * view.scale + view.ty;
    const w = pop.offsetWidth || 190;
    let left = x2 + 14;
    if (left + w > vr.width - 6) left = x1 - w - 14;
    pop.style.left = clamp(left, 6, vr.width - w - 6) + 'px';
    pop.style.top = clamp(y1, 6, Math.max(6, vr.height - pop.offsetHeight - 6)) + 'px';
  }
  function drawPreview(f) {
    const c = $('popCanvas');
    const ctx = c.getContext('2d');
    const s = bsize(f) * 2.2;
    const sx = bcx(f) - s / 2;
    const sy = bcy(f) - s / 2;
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mainImg, sx, sy, s, s, 0, 0, c.width, c.height);
    const k = c.width / s;
    ctx.strokeStyle = { ok: '#22c55e', check: '#ff9600', excluded: '#9aa0a6', noface: '#3ba1ff' }[curState(f)];
    ctx.lineWidth = 2;
    ctx.setLineDash(f.kind === 'noface' || f.status === 'excluded' ? [6, 4] : []);
    ctx.strokeRect((f.box[0] - sx) * k, (f.box[1] - sy) * k, bw(f) * k, bh(f) * k);
    ctx.setLineDash([]);
  }
  function setState(v) {
    const f = faceById(popFaceId);
    if (!f) return;
    if (v === 'delete') {
      if (!f.manual) return;
      S.faces = S.faces.filter((x) => x.id !== f.id);
      closePopover();
      changed();
      toast('枠を削除しました');
      return;
    }
    if (v === 'excluded') f.status = 'excluded';
    else if (v === 'noface') { f.kind = 'noface'; f.status = 'ok'; }
    else { f.kind = 'face'; f.status = v; }
    changed();
    openPopover(f.id);
  }
  pop.querySelectorAll('[data-set]').forEach((b) => b.addEventListener('click', () => setState(b.dataset.set)));

  function nextCheck() {
    const list = countedFaces().filter((f) => f.kind === 'face' && f.status === 'check').sort((a, b) => numbers.get(a.id) - numbers.get(b.id));
    if (!list.length) { toast('要確認の枠はありません'); return; }
    const cur = popFaceId != null && numbers.has(popFaceId) ? numbers.get(popFaceId) : 0;
    const next = list.find((f) => numbers.get(f.id) > cur) || list[0];
    setMode('select');
    centerOn(next);
    openPopover(next.id);
  }

  document.addEventListener('keydown', (e) => {
    if (!$('view-review').classList.contains('active')) {
      if (e.key === 'Escape' && $('view-persons').classList.contains('active')) { selected.clear(); syncSel(); }
      return;
    }
    if (e.target.matches('input, textarea')) return;
    const k = e.key;
    if (popFaceId != null && ['1', '2', '3', '4'].includes(k)) { setState({ 1: 'ok', 2: 'check', 3: 'excluded', 4: 'noface' }[k]); e.preventDefault(); }
    else if (popFaceId != null && (k === 'Delete' || k === 'Backspace')) { setState('delete'); e.preventDefault(); }
    else if (k === 'Escape') closePopover();
    else if (k === 'Tab') { nextCheck(); e.preventDefault(); }
    else if (k === 'v' || k === 'V') setMode('select');
    else if (k === 'f' || k === 'F') setMode('add-face');
    else if (k === 'n' || k === 'N') setMode('add-noface');
    else if (k === '0') fit();
    else if (k === '+' || k === ';') zoomCenter(1.4);
    else if (k === '-') zoomCenter(1 / 1.4);
  });

  // ---- annotated image export
  $('btnExportImage').addEventListener('click', () => {
    if (!S.image) return;
    const W = S.image.width;
    const H = S.image.height;
    const k = Math.max(W, H) <= 2600 ? 1.5 : 1;
    const bar = Math.round(110 * k / 1.5);
    const c = document.createElement('canvas');
    c.width = Math.round(W * k);
    c.height = Math.round(H * k) + bar;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#141418';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mainImg, 0, 0, W * k, H * k);
    const counted = countedFaces();
    const color = (f) => (f.kind === 'noface' ? '#50b4ff' : f.status === 'check' ? '#ff9600' : '#28eb5a');
    for (const f of counted) {
      const [x1, y1, x2, y2] = f.box.map((v) => v * k);
      ctx.strokeStyle = color(f);
      ctx.lineWidth = x2 - x1 > 40 ? 3 : 2;
      ctx.setLineDash(f.kind === 'noface' ? [10, 7] : []);
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    }
    ctx.setLineDash([]);
    ctx.textBaseline = 'top';
    for (const f of counted) {
      const [x1, y1, x2] = f.box.map((v) => v * k);
      const sz = Math.round(clamp((x2 - x1) * 0.45, 13, 26));
      ctx.font = `bold ${sz}px ${FONT}`;
      const text = String(numbers.get(f.id));
      const tw = ctx.measureText(text).width;
      let ly = y1 - sz - 6;
      if (ly < 0) ly = y1 + 2;
      const lx = clamp(x1, 0, c.width - tw - 6);
      ctx.fillStyle = '#000';
      ctx.fillRect(lx, ly, tw + 6, sz + 6);
      ctx.fillStyle = color(f);
      ctx.fillText(text, lx + 3, ly + 3);
    }
    const nOk = counted.filter((f) => f.kind === 'face' && f.status === 'ok').length;
    const nCheck = counted.filter((f) => f.kind === 'face' && f.status === 'check').length;
    const nNo = counted.filter((f) => f.kind === 'noface').length;
    const y = Math.round(H * k) + 14;
    let x = 24;
    const big = Math.round(34 * k / 1.5);
    ctx.font = `bold ${big}px ${FONT}`;
    for (const [text, col] of [[`合計 ${counted.length}人`, '#ffffff'], [`■ 確実 ${nOk}`, '#28eb5a'],
      [`■ 要確認 ${nCheck}`, '#ff9600'], [`┅ 顔が見えない人 ${nNo}`, '#50b4ff']]) {
      if (text.includes('要確認') && !nCheck) continue;
      if (text.includes('顔が見えない') && !nNo) continue;
      ctx.fillStyle = col;
      ctx.fillText(text, x, y);
      x += ctx.measureText(text).width + 26;
    }
    ctx.font = `${Math.round(22 * k / 1.5)}px ${FONT}`;
    ctx.fillStyle = '#c8c8c8';
    ctx.fillText('※同じ人が複数の写真に写っている場合は、その回数分を数えています。', 24, y + Math.round(50 * k / 1.5));
    c.toBlob((b) => { download(`${baseName()}_count_${counted.length}.jpg`, b); toast('画像を保存しました'); }, 'image/jpeg', 0.92);
  });

  // ================================================================ persons view
  function syncGroups() {
    if (!S.groups) return;
    const counted = new Set(countedFaces().map((f) => f.id));
    const seen = new Set();
    for (const g of S.groups) {
      g.faces = g.faces.filter((id) => {
        if (!counted.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }
    let un = S.groups.find((g) => g.special);
    if (!un) { un = { id: 0, name: '未分類', faces: [], special: true }; S.groups.push(un); }
    for (const id of counted) if (!seen.has(id)) un.faces.push(id);
    S.groups = S.groups.filter((g) => g.special || g.faces.length);
  }
  const persons = () => (S.groups || []).filter((g) => !g.special && g.faces.length);
  const special = () => (S.groups || []).find((g) => g.special);
  const byNumber = (a, b) => (numbers.get(a) || 0) - (numbers.get(b) || 0);

  function thumbOf(f) {
    const key = f.id + ':' + f.box.join(',') + ':' + f.kind;
    if (thumbs.has(key)) return thumbs.get(key);
    const c = document.createElement('canvas');
    c.width = c.height = 96;
    const ctx = c.getContext('2d');
    const s = bsize(f) * (f.kind === 'noface' ? 1.1 : 1.8);
    ctx.fillStyle = '#ddd';
    ctx.fillRect(0, 0, 96, 96);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mainImg, bcx(f) - s / 2, bcy(f) - s / 2, s, s, 0, 0, 96, 96);
    const url = c.toDataURL('image/jpeg', 0.85);
    thumbs.set(key, url);
    return url;
  }

  function renderPersons() {
    const wrap = $('groups');
    wrap.textContent = '';
    const notice = $('personsNotice');
    if (!S.image) return;
    if (!S.groups) {
      notice.hidden = false;
      notice.textContent = 'まだ人物ごとに分けていません。「自動で分類し直す」を押すと分類します。';
    } else {
      syncGroups();
      const dirty = S.classifiedSig !== countedSig();
      notice.hidden = !dirty;
      if (dirty) notice.textContent = '検出結果を変更しました。追加・復活した顔は「未分類」に入っています。「自動で分類し直す」で全体をやり直せます（付けた名前はリセットされます）。';
      for (const g of S.groups) wrap.append(cardEl(g));
    }
    renderStats();
    renderBars();
    syncSel();
    highlight([], false);
  }
  function cardEl(g) {
    const card = el('div', 'card' + (g.special ? ' special' : ''));
    card.dataset.gid = g.id;
    const head = el('div', 'head');
    const name = document.createElement('input');
    name.value = g.name;
    name.disabled = !!g.special;
    name.setAttribute('aria-label', '人物名');
    name.addEventListener('change', () => { g.name = name.value.trim() || g.name; name.value = g.name; renderBars(); scheduleSave(); });
    const cnt = el('span', 'cnt', String(g.faces.length));
    cnt.append(el('small', '', g.special ? ' 件' : ' 回'));
    head.append(name, cnt, el('span', 'sp'),
      btn('ここへ移動', () => moveSelected(g.id), 'moveHere'),
      btn('場所', () => highlight(g.faces.slice(), true)),
      btn('全選択', () => { g.faces.forEach((id) => selected.add(id)); syncSel(); }));
    const fw = el('div', 'faces');
    for (const id of g.faces.slice().sort(byNumber)) {
      const f = faceById(id);
      if (f) fw.append(faceEl(f));
    }
    card.append(head, fw);
    return card;
  }
  function faceEl(f) {
    const d = el('div', `face k-${f.kind} st-${f.status}${selected.has(f.id) ? ' sel' : ''}`);
    d.dataset.id = f.id;
    const n = numbers.get(f.id);
    d.title = `${n}番` + (f.kind === 'noface' ? '（顔が見えない人）' : f.status === 'check' ? '（要確認）' : '');
    const img = document.createElement('img');
    img.src = thumbOf(f);
    img.alt = `${n}番`;
    img.loading = 'lazy';
    d.append(img, el('span', 'no', String(n)));
    d.addEventListener('click', () => {
      if (selected.has(f.id)) selected.delete(f.id); else selected.add(f.id);
      syncSel();
      highlight([f.id], false);
    });
    d.addEventListener('mouseenter', () => highlight([f.id], false));
    return d;
  }
  function syncSel() {
    document.querySelectorAll('#groups .face').forEach((d) => d.classList.toggle('sel', selected.has(Number(d.dataset.id))));
    $('view-persons').classList.toggle('selecting', selected.size > 0);
    $('selCount').textContent = selected.size + '件選択中';
  }
  function renderStats() {
    const ps = persons();
    const total = countedFaces().length;
    $('pPersons').textContent = ps.length;
    $('pAssigned').textContent = ps.reduce((s, g) => s + g.faces.length, 0);
    $('pUnassigned').textContent = special() ? special().faces.length : total;
    $('pTotal').textContent = total;
  }
  function renderBars() {
    const box = $('bars');
    box.textContent = '';
    const ps = persons().slice().sort((a, b) => b.faces.length - a.faces.length || a.id - b.id);
    const max = ps.length ? ps[0].faces.length : 1;
    for (const g of ps) {
      const row = el('div', 'barrow');
      const track = el('div', 'track');
      const fill = el('div', 'fill');
      fill.style.width = (100 * g.faces.length / max) + '%';
      track.append(fill);
      row.append(el('span', 'nm', g.name), track, el('span', 'n', g.faces.length + '回'));
      row.addEventListener('click', () => { focusCard(g.id); highlight(g.faces.slice(), true); });
      box.append(row);
    }
  }
  function focusCard(gid) {
    const c = document.querySelector(`.card[data-gid="${gid}"]`);
    if (!c) return;
    c.scrollIntoView({ block: 'center', behavior: 'smooth' });
    c.classList.add('focus');
    setTimeout(() => c.classList.remove('focus'), 1600);
  }
  function moveSelected(gid) {
    if (!selected.size || !S.groups) return;
    const target = S.groups.find((g) => g.id === gid);
    if (!target) return;
    const moving = [...selected];
    for (const g of S.groups) g.faces = g.faces.filter((id) => !selected.has(id));
    target.faces.push(...moving);
    selected.clear();
    S.groups = S.groups.filter((g) => g.special || g.faces.length);
    renderPersons();
    scheduleSave();
    toast(`${moving.length}件を「${target.name}」へ移動しました`);
  }
  $('btnSelNew').addEventListener('click', () => {
    if (!selected.size || !S.groups) return;
    const id = S.nextGroupId++;
    const g = { id, name: '人物' + pad2(id), faces: [] };
    const i = S.groups.findIndex((x) => x.special);
    S.groups.splice(i >= 0 ? i : S.groups.length, 0, g);
    moveSelected(id);
  });
  $('btnSelUn').addEventListener('click', () => { const sp = special(); if (sp) moveSelected(sp.id); });
  $('btnSelClear').addEventListener('click', () => { selected.clear(); syncSel(); });
  $('btnSortGroups').addEventListener('click', () => {
    if (!S.groups) return;
    S.groups.sort((a, b) => (a.special ? 1 : 0) - (b.special ? 1 : 0) || b.faces.length - a.faces.length || a.id - b.id);
    renderPersons();
    scheduleSave();
  });

  // ---- album mini view
  const miniSvg = $('miniSvg');
  function highlight(ids, labels) {
    miniSvg.textContent = '';
    if (!S.image || !ids.length) return;
    const W = S.image.width;
    const H = S.image.height;
    miniSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const pad = Math.max(6, W / 300);
    const mask = svgEl('mask', { id: 'holes' });
    mask.append(svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: 'white' }));
    const fs = ids.map(faceById).filter(Boolean);
    for (const f of fs) mask.append(svgEl('rect', { x: f.box[0] - pad, y: f.box[1] - pad, width: bw(f) + 2 * pad, height: bh(f) + 2 * pad, fill: 'black', rx: pad }));
    const defs = svgEl('defs', {});
    defs.append(mask);
    miniSvg.append(defs, svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: 'rgba(0,0,0,0.55)', mask: 'url(#holes)' }));
    for (const f of fs) {
      miniSvg.append(svgEl('rect', { x: f.box[0] - pad, y: f.box[1] - pad, width: bw(f) + 2 * pad, height: bh(f) + 2 * pad,
        fill: 'none', stroke: '#ff8a00', 'stroke-width': W / 320, rx: pad }));
      if (labels) {
        const t = svgEl('text', { x: f.box[0] - pad, y: Math.max(W / 60, f.box[1] - pad - W / 250), fill: '#fff', 'font-size': W / 65,
          'font-weight': 700, stroke: '#000', 'stroke-width': W / 330, 'paint-order': 'stroke' });
        t.textContent = numbers.get(f.id);
        miniSvg.append(t);
      }
    }
  }
  $('miniImg').addEventListener('click', (e) => {
    if (!S.image) return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * S.image.width;
    const y = (e.clientY - r.top) / r.height * S.image.height;
    let hit = null;
    let best = Infinity;
    for (const f of countedFaces()) {
      const m = 6;
      if (x >= f.box[0] - m && x <= f.box[2] + m && y >= f.box[1] - m && y <= f.box[3] + m && bw(f) * bh(f) < best) {
        best = bw(f) * bh(f);
        hit = f;
      }
    }
    if (!hit) { highlight([], false); return; }
    highlight([hit.id], false);
    const d = document.querySelector(`#groups .face[data-id="${hit.id}"]`);
    if (d) { d.scrollIntoView({ block: 'center', behavior: 'smooth' }); d.classList.remove('flash'); void d.offsetWidth; d.classList.add('flash'); }
  });

  // ---- re-classify (two-step confirm when names may be lost)
  const reBtn = $('btnReclassify');
  reBtn.addEventListener('click', async () => {
    if (S.groups && !reBtn.classList.contains('warn')) {
      reBtn.classList.add('warn');
      reBtn.textContent = 'もう一度押すと分類し直します（名前はリセット）';
      setTimeout(() => { reBtn.classList.remove('warn'); reBtn.textContent = '自動で分類し直す'; }, 3500);
      return;
    }
    reBtn.classList.remove('warn');
    reBtn.textContent = '自動で分類し直す';
    const faces = countedFaces().filter((f) => f.kind === 'face').map((f) => ({ id: f.id, box: f.box, kps: f.kps || null }));
    if (!faces.length) { toast('分類できる顔がありません', true); return; }
    reBtn.disabled = true;
    const notice = $('personsNotice');
    notice.hidden = false;
    try {
      const res = await runClassify(faces, (j) => { notice.textContent = `${j.stage}（${Math.round(j.progress * 100)}%）`; });
      applyClassification(res);
      selected.clear();
      renderPersons();
      saveLocalNow();
      toast(`人物ごとに分けました（${res.seconds}秒）`);
    } catch (e) {
      notice.textContent = 'エラー：' + e.message;
      toast(e.message, true);
    } finally {
      reBtn.disabled = false;
    }
  });
  async function runClassify(faces, onProgress) {
    const send = async () => {
      const { job_id } = await postJSON('/api/classify', { image_id: S.image.image_id, faces });
      return pollJob(job_id, onProgress);
    };
    try {
      return await send();
    } catch (e) {
      if (e.status !== 404 || !file) throw e;
      // サーバーが再起動して画像を忘れていたら、送り直してもう一度
      const keep = { ...S.image };
      await uploadImage();
      if (S.image.sha1 !== keep.sha1) throw new Error('画像が変わっています。最初からやり直してください。');
      return send();
    }
  }

  // ---- CSV / sheet export
  function csv(rows) {
    return '﻿' + rows.map((r) => r.map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  }
  $('btnCsvPersons').addEventListener('click', () => {
    if (!S.groups) { toast('まだ人物ごとに分けていません', true); return; }
    const rows = [['人物', '回数', '番号']];
    for (const g of persons().slice().sort((a, b) => b.faces.length - a.faces.length || a.id - b.id)) {
      rows.push([g.name, g.faces.length, g.faces.slice().sort(byNumber).map((id) => numbers.get(id)).join(' ')]);
    }
    const sp = special();
    if (sp && sp.faces.length) rows.push([sp.name, sp.faces.length, sp.faces.slice().sort(byNumber).map((id) => numbers.get(id)).join(' ')]);
    download(`${baseName()}_人物ごと.csv`, csv(rows), 'text/csv;charset=utf-8');
  });
  $('btnCsvFaces').addEventListener('click', () => {
    const owner = new Map();
    for (const g of S.groups || []) for (const id of g.faces) owner.set(id, g.name);
    const rows = [['番号', '人物', '種類', '状態', 'x1', 'y1', 'x2', 'y2', 'スコア']];
    for (const f of countedFaces().slice().sort((a, b) => numbers.get(a.id) - numbers.get(b.id))) {
      rows.push([numbers.get(f.id), owner.get(f.id) || '', f.kind === 'noface' ? '顔が見えない人' : '顔',
        f.status === 'check' ? '要確認' : '確実', ...f.box.map((v) => Math.round(v)), f.manual ? '手で追加' : f.score.toFixed(3)]);
    }
    download(`${baseName()}_顔ごと.csv`, csv(rows), 'text/csv;charset=utf-8');
  });
  $('btnExportSheet').addEventListener('click', () => {
    if (!S.groups) { toast('まだ人物ごとに分けていません', true); return; }
    const T = 64;
    const GAP = 4;
    const SW = 1560;
    const BH = 20 + T + 18;
    const blocks = [];
    for (const g of persons()) if (g.faces.length >= 2) blocks.push([`${g.name}  ${g.faces.length}回`, g.faces.slice().sort(byNumber), '#ffd23c']);
    const singles = persons().filter((g) => g.faces.length === 1).map((g) => g.faces[0]).sort(byNumber);
    if (singles.length) blocks.push([`1回だけの人物（${singles.length}人）`, singles, '#96d2ff']);
    const sp = special();
    if (sp && sp.faces.length) blocks.push([`未分類（${sp.faces.length}件）`, sp.faces.slice().sort(byNumber), '#c8c8c8']);
    const items = [];
    for (const [title, ids, col] of blocks) {
      const n = Math.ceil(ids.length / 22);
      const per = Math.ceil(ids.length / n);
      for (let i = 0; i < ids.length; i += per) items.push([i === 0 ? title : '', ids.slice(i, i + per), col]);
    }
    const rows = [];
    let cur = [];
    let x = 12;
    for (const [title, ids, col] of items) {
      const w = Math.max(ids.length * (T + GAP), 190) + 18;
      if (x + w > SW && cur.length) { rows.push(cur); cur = []; x = 12; }
      cur.push([title, ids, col, x]);
      x += w;
    }
    if (cur.length) rows.push(cur);
    const top = 54;
    const c = document.createElement('canvas');
    c.width = SW;
    c.height = top + rows.length * (BH + 10) + 40;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#18181c';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#fff';
    ctx.font = `bold 24px ${FONT}`;
    ctx.fillText(`人物ごとの一覧（人物 ${persons().length}・合計 ${countedFaces().length}）　番号は番号付き画像と共通`, 12, 14);
    rows.forEach((row, r) => {
      const y = top + r * (BH + 10);
      for (const [title, ids, col, bx] of row) {
        ctx.fillStyle = col;
        ctx.font = `bold 17px ${FONT}`;
        ctx.fillText(title, bx, y);
        ids.forEach((id, i) => {
          const f = faceById(id);
          const fx = bx + i * (T + GAP);
          const s = bsize(f) * (f.kind === 'noface' ? 1.1 : 1.8);
          ctx.drawImage(mainImg, bcx(f) - s / 2, bcy(f) - s / 2, s, s, fx, y + 22, T, T);
          if (f.kind === 'noface') { ctx.strokeStyle = '#50b4ff'; ctx.lineWidth = 2; ctx.strokeRect(fx + 1, y + 23, T - 2, T - 2); }
          ctx.fillStyle = '#c8ffc8';
          ctx.font = `12px ${FONT}`;
          ctx.fillText(String(numbers.get(id)), fx + 2, y + 23 + T);
        });
      }
    });
    ctx.fillStyle = '#b4b4b4';
    ctx.font = `12px ${FONT}`;
    ctx.fillText('※顔の似かたから自動でまとめた結果を手直ししたものです。', 12, c.height - 26);
    c.toBlob((b) => { download(`${baseName()}_人物一覧.jpg`, b); toast('一覧画像を保存しました'); }, 'image/jpeg', 0.92);
  });

  // ================================================================ save / restore
  const LS = (sha) => 'afc:' + sha;
  function snapshot() {
    return {
      app: 'album-face-counter', format: 1, savedAt: new Date().toISOString(),
      image: S.image ? { name: S.image.name, sha1: S.image.sha1, width: S.image.width, height: S.image.height } : null,
      faces: S.faces, nextManualId: S.nextManualId, groups: S.groups, nextGroupId: S.nextGroupId, classifiedSig: S.classifiedSig,
    };
  }
  function validSnapshot(p) {
    return p && p.app === 'album-face-counter' && p.image && Array.isArray(p.faces)
      && p.faces.every((f) => Array.isArray(f.box) && f.box.length === 4 && typeof f.id === 'number');
  }
  function applySnapshot(p) {
    S.faces = p.faces.map((f) => ({ ...f }));
    S.nextManualId = p.nextManualId || 100000;
    S.groups = p.groups ? p.groups.map((g) => ({ ...g, faces: g.faces.slice() })) : null;
    S.nextGroupId = p.nextGroupId || 1;
    S.classifiedSig = p.classifiedSig || null;
    selected.clear();
    renumber();
    updateCounts();
    syncGroups();
  }
  let saveTimer = null;
  function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveLocalNow, 600); }
  function saveLocalNow() {
    if (!S.image) return;
    try { localStorage.setItem(LS(S.image.sha1), JSON.stringify(snapshot())); } catch (e) { /* 保存できない環境では何もしない */ }
  }
  function loadLocal(sha) {
    try {
      const p = JSON.parse(localStorage.getItem(LS(sha)) || 'null');
      return validSnapshot(p) ? p : null;
    } catch (e) { return null; }
  }
  $('btnRestore').addEventListener('click', async () => {
    const p = loadLocal(fileSha1);
    if (!p || !file) return;
    try {
      showProgress('画像を読み込み中', 0.3, null);
      await uploadImage();
      applySnapshot(p);
      $('progressBox').hidden = true;
      $('restoreBox').hidden = true;
      enableTabs();
      showView('review');
      toast('前回の作業を復元しました');
    } catch (e) { toast(e.message, true); }
  });
  $('btnRestoreDiscard').addEventListener('click', () => {
    try { localStorage.removeItem(LS(fileSha1)); } catch (e) { /* ignore */ }
    $('restoreBox').hidden = true;
    toast('保存されていた作業を消しました');
  });
  $('btnSaveProject').addEventListener('click', () => {
    if (!S.image) return;
    download(`${baseName()}_作業データ.json`, JSON.stringify(snapshot()), 'application/json');
  });
  $('btnLoadProject').addEventListener('click', () => $('projectFile').click());
  $('projectFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    let p = null;
    try { p = JSON.parse(await f.text()); } catch (err) { p = null; }
    if (!validSnapshot(p)) { toast('作業データとして読み込めませんでした', true); return; }
    if (!S.image && fileSha1 === p.image.sha1 && file) {
      try { await uploadImage(); } catch (err) { toast(err.message, true); return; }
    }
    if (!S.image) { toast(`先に同じ画像（${p.image.name}）を①で選んでください`, true); return; }
    if (S.image.sha1 !== p.image.sha1) { toast(`画像が違います（作業データは ${p.image.name} 用）`, true); return; }
    applySnapshot(p);
    enableTabs();
    saveLocalNow();
    showView('review');
    toast('作業データを読み込みました');
  });

  // ================================================================ boot
  (async () => {
    enableTabs();
    try {
      const st = await api('/api/status');
      defaults = st.defaults || defaults;
      const miss = st.models.filter((m) => !m.present);
      if (miss.length) {
        const mb = Math.round(miss.reduce((s, m) => s + m.size, 0) / 1e6);
        $('modelNote').textContent = `初回はモデル（約${mb}MB）を自動でダウンロードするので、数分かかります。保存先：${st.model_dir}`;
      } else {
        $('modelNote').textContent = '画像はこのPCの中だけで処理されます（外部には送信しません）。';
      }
    } catch (e) {
      $('modelNote').textContent = 'サーバーに接続できません。album-face-counter を起動し直してください。';
    }
  })();
})();
