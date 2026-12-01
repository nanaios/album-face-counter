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
  // action: {label, fn} を渡すと「元に戻す」などのボタンを付ける
  function toast(msg, isError, action) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.toggle('error', !!isError);
    t.classList.toggle('has-action', !!action);
    if (action) {
      t.append(btn(action.label, () => { t.classList.remove('show', 'has-action'); action.fn(); }));
    }
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show', 'has-action'), action ? 7000 : isError ? 4500 : 2200);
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
  const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)}分${pad2(Math.round(s % 60))}秒` : `${Math.round(s)}秒`);
  const fmtMB = (b) => (b >= 1e6 ? `${Math.round(b / 1e6)}MB` : `${Math.max(1, Math.round(b / 1e3))}KB`);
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
  function loadPrefs() { try { return JSON.parse(localStorage.getItem('afc:prefs') || '{}'); } catch (e) { return {}; } }
  function savePrefs(p) { try { localStorage.setItem('afc:prefs', JSON.stringify({ ...loadPrefs(), ...p })); } catch (e) { /* ignore */ } }

  // ================================================================ state
  const S = {
    image: null,        // {image_id, name, width, height, sha1, url}
    faces: [],          // {id, box, score, kps, kind:'face'|'noface', status:'ok'|'check'|'excluded', manual, override}
    nextManualId: 100000,
    areas: [],          // 除外エリア {id, box}
    nextAreaId: 1,
    groups: null,       // [{id, name, faces:[faceId], special?}]
    nextGroupId: 1,
    classifiedSig: null,
    settings: { detector: null, recognizer: null },
  };
  let file = null;      // 選択中の画像ファイル（サーバーが再起動したときの再アップロード用）
  let fileSha1 = null;
  let numbers = new Map();
  const view = { scale: 1, tx: 0, ty: 0, fitted: false };
  let mode = 'select';
  let popFaceId = null;
  let popAreaId = null;
  const selected = new Set();
  const thumbs = new Map();
  const desktop = window.afcDesktop || null;  // デスクトップ版（Electron）のときだけある
  let status = null;    // /api/status の内容
  let defaults = { ok_score: 0.6, check_score: 0.4, threshold: 0.3, detector: 'scrfd_10g', recognizer: 'arc_ada' };

  const inArea = (f) => S.areas.some((a) => bcx(f) >= a.box[0] && bcx(f) <= a.box[2] && bcy(f) >= a.box[1] && bcy(f) <= a.box[3]);
  const areaExcluded = (f) => !f.manual && !f.override && inArea(f);
  const isCounted = (f) => f.status !== 'excluded' && !areaExcluded(f);
  const countedFaces = () => S.faces.filter(isCounted);
  const faceById = (id) => S.faces.find((f) => f.id === id);
  const countedSig = () => countedFaces().filter((f) => f.kind === 'face').map((f) => f.id).sort((a, b) => a - b).join(',');
  // 人物名：「人物NN」は自動で付けた番号。それ以外は自分で付けた名前
  const AUTO_NAME = /^人物(\d+)$/;
  // 名前の比べ方：全角と半角、大文字と小文字、空白の有無の違いは同じ名前とみなす
  const nameKey = (s) => String(s).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  // 日本語入力の変換中の Enter / Esc は、変換の確定・取り消しなので、こちらでは扱わない
  const imeBusy = (e) => e.isComposing || e.keyCode === 229;
  const isNamed = (g) => !!g && !g.special && !AUTO_NAME.test(g.name);
  const groupOf = (id) => (S.groups || []).find((g) => g.faces.includes(id)) || null;
  function namedOwners() {  // 顔ID → 自分で付けた名前
    const m = new Map();
    for (const g of S.groups || []) if (isNamed(g)) for (const id of g.faces) m.set(id, g.name);
    return m;
  }
  const detLabel = (k) => ((status && status.detectors.find((d) => d.key === k)) || { label: k || '-' }).label;
  const recLabel = (k) => ((status && status.recognizers.find((d) => d.key === k)) || { label: k || '-' }).label;

  // ================================================================ navigation
  function showView(name) {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    closePopover();
    closeAreaPop();
    if (name === 'review') requestAnimationFrame(() => { if (!view.fitted) fit(); renderBoxes(); });
    if (name === 'persons') renderPersons();
  }
  function enableTabs() {
    document.querySelector('.tab[data-view="review"]').disabled = !S.image;
    document.querySelector('.tab[data-view="persons"]').disabled = !S.image;
    $('btnSaveProject').hidden = !S.image;
    $('btnPrint').hidden = !S.image;
    $('btnLoadProject').hidden = false;
    $('imageName').textContent = S.image ? S.image.name : '';
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { if (!t.disabled) showView(t.dataset.view); }));

  // ================================================================ progress (shared)
  const ICON = { done: '✓', error: '!', running: '', pending: '', skipped: '–' };
  function renderSteps(list, steps) {
    list.textContent = '';
    for (const s of steps || []) {
      const li = el('li', s.state);
      li.append(el('span', 'ic', ICON[s.state] || ''), el('span', 'lb', s.label), el('span', 'dt', s.detail || (s.state === 'pending' ? '待機中' : '')));
      let tm = '';
      if (s.state === 'done' && s.seconds != null) tm = fmtSec(s.seconds);
      else if (s.state === 'running') tm = s.eta != null ? `残り約${fmtSec(s.eta)}` : (s.seconds != null ? fmtSec(s.seconds) : '');
      li.append(el('span', 'tm', tm));
      if (s.state === 'running') {
        const mini = el('div', 'mini');
        const bar = el('div');
        bar.style.width = Math.round((s.progress || 0) * 100) + '%';
        mini.append(bar);
        li.append(mini);
      }
      list.append(li);
    }
  }
  function showProgress(j, text) {
    $('progressBox').hidden = false;
    if (j) {
      const pct = Math.round(clamp(j.progress, 0, 1) * 100);
      // 詳しい内容は下の段階リストに出すので、上の行は段階名だけにする
      const run = (j.steps || []).find((s) => s.state === 'running');
      $('progressStage').textContent = text || `${pct}%　${run ? run.label : j.stage}`;
      $('progressFill').style.width = pct + '%';
      $('progressTime').textContent = j.elapsed != null ? `経過 ${fmtSec(j.elapsed)}` : '';
      renderSteps($('progressSteps'), j.steps);
    } else {
      $('progressStage').textContent = text || '';
      $('progressFill').style.width = '0%';
      $('progressTime').textContent = '';
      $('progressSteps').textContent = '';
    }
  }

  // ================================================================ start view
  const drop = $('drop');
  $('fileInput').addEventListener('change', (e) => { if (e.target.files[0]) chooseFile(e.target.files[0]); e.target.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) chooseFile(f); });
  // 枠の外に画像を落としたときに、画面がその画像に切り替わってしまわないようにする
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer && !drop.contains(e.target)) e.dataTransfer.dropEffect = 'none';
  });
  document.addEventListener('drop', (e) => e.preventDefault());
  $('optThreshold').addEventListener('input', (e) => { $('optThresholdVal').textContent = Number(e.target.value).toFixed(2); });

  function fillModelSelects() {
    if (!status) return;
    const prefs = loadPrefs();
    const fill = (sel, list, value) => {
      sel.textContent = '';
      for (const o of list) {
        const opt = el('option', '', o.label + (o.present ? '' : `（初回 ${fmtMB(o.download)}）`));
        opt.value = o.key;
        sel.append(opt);
      }
      sel.value = list.some((o) => o.key === value) ? value : list[0].key;
    };
    fill($('optDetector'), status.detectors, prefs.detector || defaults.detector);
    fill($('optRecognizer'), status.recognizers, prefs.recognizer || defaults.recognizer);
    fill($('pRecognizer'), status.recognizers, S.settings.recognizer || $('optRecognizer').value);
    updateModelInfo();
  }
  function updateModelInfo() {
    if (!status) return;
    const d = status.detectors.find((o) => o.key === $('optDetector').value);
    const classify = $('optClassify').checked;
    const r = classify ? status.recognizers.find((o) => o.key === $('optRecognizer').value) : null;
    $('optRecognizer').disabled = !classify;
    const need = (d.present ? 0 : d.download) + (r && !r.present ? r.download : 0);
    const parts = [`検出：${d.note}`];
    if (r) parts.push(`特徴：${r.note}`);
    parts.push(need ? `この組み合わせは初回に約${fmtMB(need)}をダウンロードします。` : 'モデルはダウンロード済みです。');
    $('modelInfo').textContent = parts.join('　');
  }
  $('optDetector').addEventListener('change', () => { savePrefs({ detector: $('optDetector').value }); updateModelInfo(); });
  $('optRecognizer').addEventListener('change', () => { savePrefs({ recognizer: $('optRecognizer').value }); updateModelInfo(); });
  $('optClassify').addEventListener('change', updateModelInfo);
  async function refreshStatus() {
    try {
      status = await api('/api/status');
      defaults = { ...defaults, ...(status.defaults || {}) };
      fillModelSelects();
      $('modelNote').textContent = `画像はこのPCの中だけで処理されます（外部には送信しません）。モデルの保存先：${status.model_dir}`;
    } catch (e) {
      $('modelNote').textContent = 'サーバーに接続できません。album-face-counter を起動し直してください。';
    }
  }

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
    if (!S.image || S.image.sha1 !== info.sha1) { S.areas = []; S.nextAreaId = 1; }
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
      await sleep(400);
    }
  }

  $('btnAnalyze').addEventListener('click', async () => {
    if (!file) return;
    const b = $('btnAnalyze');
    b.disabled = true;
    let last = null;
    try {
      showProgress(null, '画像を読み込み中');
      await uploadImage();
      const classify = $('optClassify').checked;
      const precision = document.querySelector('input[name="precision"]:checked').value;
      const { job_id } = await postJSON('/api/analyze', {
        image_id: S.image.image_id,
        threshold: Number($('optThreshold').value),
        high_precision: precision === 'high',
        classify,
        detector: $('optDetector').value,
        recognizer: $('optRecognizer').value,
      });
      const res = await pollJob(job_id, (j) => { last = j; showProgress(j); });
      applyAnalysis(res);
      showProgress({ ...last, progress: 1, stage: '完了', steps: last ? last.steps.map((s) => (s.state === 'running' ? { ...s, state: 'done' } : s)) : [] },
        `完了（${fmtSec(res.seconds)}）　合計 ${countedFaces().length}人`);
      enableTabs();
      saveLocalNow();
      refreshStatus();
      showView('review');
      toast(`${countedFaces().length}人を数えました`);
    } catch (e) {
      if (last) showProgress(last, 'エラー：' + e.message); else showProgress(null, 'エラー：' + e.message);
      toast(e.message, true);
    } finally {
      b.disabled = false;
    }
  });

  function applyAnalysis(res) {
    S.faces = res.faces.map((f) => ({
      id: f.id, box: f.box, score: f.score, kps: f.kps, kind: 'face', manual: false, override: false,
      status: f.score >= defaults.ok_score ? 'ok' : f.score >= defaults.check_score ? 'check' : 'excluded',
    }));
    S.nextManualId = 100000;
    S.groups = null;
    S.classifiedSig = null;
    S.settings = { detector: res.detector, recognizer: res.recognizer || $('optRecognizer').value };
    $('pRecognizer').value = S.settings.recognizer;
    if (res.classification) applyClassification(res.classification);
    selected.clear();
    renumber();
    updateCounts();
  }
  // keepNames：分類し直す前に付けていた名前を、新しいグループへ引き継ぐ
  function applyClassification(c, keepNames) {
    const prev = keepNames && S.groups ? S.groups : [];
    S.groups = c.groups.map((g, i) => ({ id: i + 1, name: '', faces: g.slice() }));
    const carried = carryNames(prev, S.groups);
    let k = 0;
    for (const g of S.groups) if (!g.name) g.name = '人物' + pad2(++k);
    S.groups.push({ id: 0, name: '未分類', faces: c.unassigned.slice(), special: true });
    S.nextGroupId = c.groups.length + 1;
    S.classifiedSig = countedSig();
    syncGroups();
    fillNameList();
    return carried;
  }
  // 名前を付けていた人物ごとに、顔がいちばん多く重なる新しいグループを探して名前を移す。
  // 新しいグループの半分以上がその人の顔のときだけ（別の人の集まりに名前が付かないように）
  function carryNames(prev, groups) {
    const named = prev.filter((g) => isNamed(g) && g.faces.length);
    const owner = new Map();
    for (const g of named) for (const id of g.faces) owner.set(id, g);
    const pairs = [];
    for (const ng of groups) {
      const cnt = new Map();
      for (const id of ng.faces) {
        const o = owner.get(id);
        if (o) cnt.set(o, (cnt.get(o) || 0) + 1);
      }
      for (const [o, n] of cnt) if (2 * n >= ng.faces.length) pairs.push([n, ng, o]);
    }
    pairs.sort((a, b) => b[0] - a[0]);
    const usedNew = new Set();
    const usedOld = new Set();
    for (const [, ng, o] of pairs) {
      if (usedNew.has(ng) || usedOld.has(o)) continue;
      ng.name = o.name;
      usedNew.add(ng);
      usedOld.add(o);
    }
    return { kept: usedOld.size, lost: named.filter((o) => !usedOld.has(o)).map((o) => o.name) };
  }

  // ================================================================ numbering / counts
  function renumber() {
    const c = countedFaces();
    const band = Math.max(20, 2.3 * (median(c.map(bsize)) || 40));
    c.sort((a, b) => Math.floor(bcy(a) / band) - Math.floor(bcy(b) / band) || bcx(a) - bcx(b));
    numbers = new Map(c.map((f, i) => [f.id, i + 1]));
  }
  function tally() {
    const c = countedFaces();
    return {
      total: c.length,
      ok: c.filter((f) => f.kind === 'face' && f.status === 'ok').length,
      check: c.filter((f) => f.kind === 'face' && f.status === 'check').length,
      noface: c.filter((f) => f.kind === 'noface').length,
      excluded: S.faces.length - c.length,
    };
  }
  function updateCounts() {
    const t = tally();
    $('cTotal').textContent = t.total;
    $('cOk').textContent = t.ok;
    $('cCheck').textContent = t.check;
    $('cNoface').textContent = t.noface;
    $('cExcluded').textContent = t.excluded;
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
  const areaPop = $('areaPop');

  function fitScale() {
    const r = viewport.getBoundingClientRect();
    return Math.min(r.width / S.image.width, r.height / S.image.height) * 0.98;
  }
  function applyView() {
    stage.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`;
    updateLabels();
    positionPopover();
    positionAreaPop();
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
  const boxClass = (f) => `box ${areaExcluded(f) ? 'st-area' : 'st-' + f.status} k-${f.kind}${f.id === popFaceId ? ' focus' : ''}`;

  function renderBoxes() {
    if (!S.image) return;
    const W = S.image.width;
    const H = S.image.height;
    svg.setAttribute('width', W);
    svg.setAttribute('height', H);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.textContent = '';
    const ga = svgEl('g', {});
    const gb = svgEl('g', {});
    const gl = svgEl('g', {});
    for (const a of S.areas) {
      const [x1, y1, x2, y2] = a.box;
      ga.append(svgEl('rect', { x: x1, y: y1, width: x2 - x1, height: y2 - y1, 'data-area': a.id,
        class: 'area' + (a.id === popAreaId ? ' focus' : '') }));
      const t = svgEl('text', { x: x1, y: y1, 'data-y': y1, 'data-dy': -3, class: 'area-lbl' });
      t.textContent = '除外エリア';
      gl.append(t);
    }
    const showNums = $('optNumbers').checked;
    const names = $('optNames').checked ? namedOwners() : null;
    const order = S.faces.slice().sort((a, b) => bw(b) * bh(b) - bw(a) * bh(a));
    for (const f of order) {
      const [x1, y1, x2, y2] = f.box;
      gb.append(svgEl('rect', { x: x1, y: y1, width: x2 - x1, height: y2 - y1, 'data-id': f.id, class: boxClass(f) }));
      const nm = names && isCounted(f) ? names.get(f.id) : null;
      if ((showNums || nm) && isCounted(f)) {
        const t = svgEl('text', { x: x1, y: y1, 'data-y': y1, 'data-dy': -3, class: 'lbl ' + (f.kind === 'noface' ? 'noface' : f.status) });
        if (showNums) t.textContent = numbers.get(f.id);
        if (nm) {
          const s = svgEl('tspan', { class: 'nm' });
          s.textContent = (showNums ? ' ' : '') + nm;
          t.append(s);
        }
        gl.append(t);
      }
    }
    svg.append(ga, gb, gl);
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
    svg.querySelectorAll('.lbl, .area-lbl').forEach((t) => {
      t.setAttribute('font-size', 13 * k);
      t.setAttribute('stroke-width', 3 * k);
      t.setAttribute('y', Number(t.dataset.y) + Number(t.dataset.dy) * k);
    });
  }

  let drag = null;
  viewport.addEventListener('pointerdown', (e) => {
    if (!S.image || e.button !== 0) return;
    viewport.setPointerCapture(e.pointerId);
    const p = toImage(e);
    const face = e.target.closest ? e.target.closest('rect.box') : null;
    const area = e.target.closest ? e.target.closest('rect.area') : null;
    drag = { sx: e.clientX, sy: e.clientY, tx: view.tx, ty: view.ty, moved: false, p0: p,
      faceId: face ? Number(face.dataset.id) : null, areaId: area ? Number(area.dataset.area) : null, draw: null };
    if (mode !== 'select') {
      drag.draw = svgEl('rect', { class: 'drawing' + (mode === 'area' ? ' area-draw' : ''), x: p.x, y: p.y, width: 0, height: 0 });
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
      if (box[2] - box[0] < 6 || box[3] - box[1] < 6) return;
      if (mode === 'area') addArea(box);
      else addManual(box, mode === 'add-noface' ? 'noface' : 'face');
      return;
    }
    if (!cancelled && !d.moved) {
      if (d.faceId != null) { closeAreaPop(); openPopover(d.faceId); } else if (d.areaId != null) { closePopover(); openAreaPop(d.areaId); } else { closePopover(); closeAreaPop(); }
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
    if (m !== 'select') { closePopover(); closeAreaPop(); }
  }
  document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('btnFit').addEventListener('click', fit);
  $('btnZoomIn').addEventListener('click', () => zoomCenter(1.4));
  $('btnZoomOut').addEventListener('click', () => zoomCenter(1 / 1.4));
  $('optNumbers').addEventListener('change', renderBoxes);
  $('optNames').addEventListener('change', () => { savePrefs({ showNames: $('optNames').checked }); renderBoxes(); });
  $('optShowExcluded').addEventListener('change', renderBoxes);
  $('btnToPersons').addEventListener('click', () => showView('persons'));
  $('btnNextCheck').addEventListener('click', nextCheck);

  function addManual(box, kind) {
    S.faces.push({ id: S.nextManualId++, box, score: null, kps: null, kind, status: 'ok', manual: true, override: false });
    changed();
    toast(kind === 'noface' ? '「顔が見えない人」を追加しました' : '顔の枠を追加しました');
  }

  // ---- exclusion areas
  function addArea(box) {
    const before = countedFaces().length;
    S.areas.push({ id: S.nextAreaId++, box });
    changed();
    toast(`除外エリアを追加しました（${before - countedFaces().length}件を除外）`);
  }
  const facesInArea = (a) => S.faces.filter((f) => !f.manual && !f.override && bcx(f) >= a.box[0] && bcx(f) <= a.box[2] && bcy(f) >= a.box[1] && bcy(f) <= a.box[3]);
  function openAreaPop(id) {
    const a = S.areas.find((x) => x.id === id);
    if (!a) return;
    popAreaId = id;
    areaPop.hidden = false;
    $('areaInfo').textContent = `${facesInArea(a).length}件を除外中`;
    svg.querySelectorAll('rect.area').forEach((r) => r.classList.toggle('focus', Number(r.dataset.area) === id));
    positionAreaPop();
  }
  function closeAreaPop() {
    if (popAreaId == null) return;
    popAreaId = null;
    areaPop.hidden = true;
    svg.querySelectorAll('rect.area.focus').forEach((r) => r.classList.remove('focus'));
  }
  function positionAreaPop() {
    if (popAreaId == null) return;
    const a = S.areas.find((x) => x.id === popAreaId);
    if (!a) { closeAreaPop(); return; }
    const vr = $('viewer').getBoundingClientRect();
    const w = areaPop.offsetWidth || 230;
    const x2 = a.box[2] * view.scale + view.tx;
    const y1 = a.box[1] * view.scale + view.ty;
    areaPop.style.left = clamp(x2 + 10, 6, vr.width - w - 6) + 'px';
    areaPop.style.top = clamp(y1, 6, Math.max(6, vr.height - areaPop.offsetHeight - 6)) + 'px';
  }
  function deleteArea() {
    if (popAreaId == null) return;
    const before = countedFaces().length;
    S.areas = S.areas.filter((a) => a.id !== popAreaId);
    closeAreaPop();
    changed();
    toast(`除外エリアを削除しました（${countedFaces().length - before}件が数に戻りました）`);
  }
  $('btnAreaDelete').addEventListener('click', deleteArea);

  // ---- face popover
  const curState = (f) => (f.status === 'excluded' || areaExcluded(f) ? 'excluded' : f.kind === 'noface' ? 'noface' : f.status);
  function openPopover(id) {
    const f = faceById(id);
    if (!f) return;
    popFaceId = id;
    pop.hidden = false;
    drawPreview(f);
    $('popTitle').textContent = isCounted(f) ? 'No.' + numbers.get(id) : '除外中';
    $('popScore').textContent = f.manual ? '手で追加' : 'スコア ' + f.score.toFixed(2);
    const note = $('popNote');
    if (areaExcluded(f)) { note.hidden = false; note.textContent = '除外エリアの中にあります。「確実」か「要確認」を選ぶと、この顔だけ数に入れます。'; }
    else if (f.override && inArea(f) && isCounted(f)) { note.hidden = false; note.textContent = '除外エリアの中ですが、この顔は個別に数に入れています。'; }
    else note.hidden = true;
    fillPopPerson(f);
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
    if (!f) { closePopover(); return; }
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
    ctx.setLineDash(f.kind === 'noface' || !isCounted(f) ? [6, 4] : []);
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
    if (v === 'excluded') { f.status = 'excluded'; f.override = false; }
    else if (v === 'noface') { f.kind = 'noface'; f.status = 'ok'; if (inArea(f)) f.override = true; }
    else { f.kind = 'face'; f.status = v; if (inArea(f)) f.override = true; }
    changed();
    openPopover(f.id);
  }
  pop.querySelectorAll('[data-set]').forEach((b) => b.addEventListener('click', () => setState(b.dataset.set)));

  // ---- 枠のプレビューから、その人の名前を付ける（③で分類したあと）
  function fillPopPerson(f) {
    const g = S.groups && isCounted(f) ? groupOf(f.id) : null;
    $('popPerson').hidden = !g;
    if (!g) return;
    const input = $('popName');
    input.dataset.fid = f.id;
    if (g.special) {
      $('popPersonInfo').textContent = '未分類の顔';
      input.value = '';
      input.placeholder = '名前を入れると人物に';
    } else {
      $('popPersonInfo').textContent = `この人の名前（${g.faces.length}回）`;
      input.value = isNamed(g) ? g.name : '';
      input.placeholder = `${g.name}・名前を入力`;
    }
  }
  $('popName').addEventListener('change', (e) => {
    const fid = Number(e.target.dataset.fid);
    const f = faceById(fid);
    if (!f) return;
    nameFace(f, e.target.value);
    if (popFaceId === fid) openPopover(fid);
  });
  // Escape は候補の一覧を閉じるのに使うので、入力を取り消さない
  $('popName').addEventListener('keydown', (e) => {
    if (imeBusy(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
  });

  function nextCheck() {
    const list = countedFaces().filter((f) => f.kind === 'face' && f.status === 'check').sort((a, b) => numbers.get(a.id) - numbers.get(b.id));
    if (!list.length) { toast('要確認の枠はありません'); return; }
    const cur = popFaceId != null && numbers.has(popFaceId) ? numbers.get(popFaceId) : 0;
    const next = list.find((f) => numbers.get(f.id) > cur) || list[0];
    setMode('select');
    closeAreaPop();
    centerOn(next);
    openPopover(next.id);
  }

  document.addEventListener('keydown', (e) => {
    if (!$('printDlg').hidden) { if (e.key === 'Escape') closePrintDlg(); return; }
    if (!$('view-review').classList.contains('active')) {
      if ($('view-persons').classList.contains('active') && !e.target.matches('input, textarea, select')) {
        if (e.key === 'Escape') { selected.clear(); syncSel(); }
        else if (e.key === 'Delete' && selected.size) { excludeSelected(); e.preventDefault(); }
      }
      return;
    }
    if (e.target.matches('input, textarea, select')) return;
    const k = e.key;
    if (popFaceId != null && ['1', '2', '3', '4'].includes(k)) { setState({ 1: 'ok', 2: 'check', 3: 'excluded', 4: 'noface' }[k]); e.preventDefault(); }
    else if (popFaceId != null && (k === 'Delete' || k === 'Backspace')) { setState('delete'); e.preventDefault(); }
    else if (popAreaId != null && (k === 'Delete' || k === 'Backspace')) { deleteArea(); e.preventDefault(); }
    else if (k === 'Escape') { closePopover(); closeAreaPop(); }
    else if (k === 'Tab') { nextCheck(); e.preventDefault(); }
    else if (k === 'v' || k === 'V') setMode('select');
    else if (k === 'f' || k === 'F') setMode('add-face');
    else if (k === 'n' || k === 'N') setMode('add-noface');
    else if (k === 'e' || k === 'E') setMode('area');
    else if (k === '0') fit();
    else if (k === '+' || k === ';') zoomCenter(1.4);
    else if (k === '-') zoomCenter(1 / 1.4);
  });

  // ---- annotated image (export / print)
  // opts.names：自分で付けた名前も番号の横に入れる
  function renderAnnotated(opts) {
    const names = opts && opts.names ? namedOwners() : null;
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
      const nm = names ? names.get(f.id) : null;
      const nmText = nm ? ' ' + nm : '';
      const numW = ctx.measureText(text).width;
      const tw = numW + (nm ? ctx.measureText(nmText).width : 0);
      let ly = y1 - sz - 6;
      if (ly < 0) ly = y1 + 2;
      const lx = clamp(x1, 0, c.width - tw - 6);
      ctx.fillStyle = '#000';
      ctx.fillRect(lx, ly, tw + 6, sz + 6);
      ctx.fillStyle = color(f);
      ctx.fillText(text, lx + 3, ly + 3);
      if (nm) {
        ctx.fillStyle = '#ffffff';
        ctx.fillText(nmText, lx + 3 + numW, ly + 3);
      }
    }
    const t = tally();
    const y = Math.round(H * k) + 14;
    let x = 24;
    const big = Math.round(34 * k / 1.5);
    ctx.font = `bold ${big}px ${FONT}`;
    for (const [text, col, show] of [[`合計 ${t.total}人`, '#ffffff', true], [`■ 確実 ${t.ok}`, '#28eb5a', true],
      [`■ 要確認 ${t.check}`, '#ff9600', t.check > 0], [`┅ 顔が見えない人 ${t.noface}`, '#50b4ff', t.noface > 0]]) {
      if (!show) continue;
      ctx.fillStyle = col;
      ctx.fillText(text, x, y);
      x += ctx.measureText(text).width + 26;
    }
    ctx.font = `${Math.round(22 * k / 1.5)}px ${FONT}`;
    ctx.fillStyle = '#c8c8c8';
    ctx.fillText('※同じ人が複数の写真に写っている場合は、その回数分を数えています。', 24, y + Math.round(50 * k / 1.5));
    return c;
  }
  $('btnExportImage').addEventListener('click', () => {
    if (!S.image) return;
    const n = countedFaces().length;
    renderAnnotated({ names: $('optNames').checked }).toBlob((b) => { download(`${baseName()}_count_${n}.jpg`, b); toast('画像を保存しました'); }, 'image/jpeg', 0.92);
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
  const sortedPersons = () => persons().slice().sort((a, b) => b.faces.length - a.faces.length || a.id - b.id);

  function thumbOf(f, px) {
    const size = px || 96;
    const key = `${f.id}:${f.box.join(',')}:${f.kind}:${size}`;
    if (thumbs.has(key)) return thumbs.get(key);
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    const s = bsize(f) * (f.kind === 'noface' ? 1.1 : 1.8);
    ctx.fillStyle = '#ddd';
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mainImg, bcx(f) - s / 2, bcy(f) - s / 2, s, s, 0, 0, size, size);
    const url = c.toDataURL('image/jpeg', 0.85);
    thumbs.set(key, url);
    return url;
  }

  function renderPersons(keepNotice) {
    const wrap = $('groups');
    wrap.textContent = '';
    if (!S.image) return;
    if (!keepNotice) {
      $('personsSteps').textContent = '';
      const notice = $('personsNotice');
      if (!S.groups) {
        notice.hidden = false;
        $('personsNoticeText').textContent = 'まだ人物ごとに分けていません。特徴モデルを選んで「自動で分類し直す」を押すと分類します。';
      } else {
        // 分類のあとで追加・復活した顔があるときだけ知らせる（外しただけなら分類し直す必要はない）
        const known = new Set(String(S.classifiedSig || '').split(',').filter(Boolean).map(Number));
        const added = countedFaces().filter((f) => f.kind === 'face' && !known.has(f.id)).length;
        notice.hidden = !added;
        if (added) $('personsNoticeText').textContent = `分類のあとで追加・復活した顔（${added}件）は「未分類」に入っています。「自動で分類し直す」で全体をやり直すこともできます（付けた名前はできるだけ引き継ぎます）。`;
      }
    }
    if (S.groups) {
      syncGroups();
      for (const g of S.groups) wrap.append(cardEl(g));
    }
    fillNameList();
    renderStats();
    renderBars();
    syncSel();
    highlight([], false);
  }
  function cardEl(g) {
    const card = el('div', 'card' + (g.special ? ' special' : ''));
    card.dataset.gid = g.id;
    const head = el('div', 'head');
    const field = el('label', 'name-field' + (g.special ? ' off' : ''));
    const name = document.createElement('input');
    name.className = 'name-input';
    name.setAttribute('aria-label', '人物名');
    if (g.special) {
      name.value = g.name;
      name.disabled = true;
      field.append(name);
    } else {
      name.autocomplete = 'off';
      name.spellcheck = false;
      name.maxLength = 40;
      name.title = '名前を入力して Enter（次の人へ進みます）。空にすると番号に戻ります';
      syncNameInput(name, g);
      name.addEventListener('focus', () => highlight(g.faces.slice(), true));
      name.addEventListener('change', () => { renameGroup(g, name.value); syncNameInput(name, g); });
      name.addEventListener('keydown', (e) => {
        if (imeBusy(e)) return;
        if (e.key === 'Enter') { e.preventDefault(); focusNextName(name, e.shiftKey); }
        else if (e.key === 'Escape') { syncNameInput(name, g); name.blur(); }
      });
      field.append(el('span', 'pen', '✎'), name);
    }
    const cnt = el('span', 'cnt', String(g.faces.length));
    cnt.append(el('small', '', g.special ? ' 件' : ' 回'));
    head.append(field, cnt, el('span', 'sp'),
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
    if (!selected.size) { closeMoveList(); moveTo.value = ''; }
  }
  function renderStats() {
    const ps = persons();
    const total = countedFaces().length;
    $('pPersons').textContent = ps.length;
    $('pAssigned').textContent = ps.reduce((s, g) => s + g.faces.length, 0);
    $('pUnassigned').textContent = special() ? special().faces.length : total;
    $('pTotal').textContent = total;
    $('pNamed').textContent = ps.filter(isNamed).length;
    // 同じ名前の人物がいるときだけ押せる（何組あるかも出す）
    const dups = sameNameSets().length;
    $('btnMergeSameNames').disabled = !dups;
    $('btnMergeSameNames').textContent = dups ? `同じ名前をまとめる（${dups}組）` : '同じ名前をまとめる';
  }
  function renderBars() {
    const box = $('bars');
    box.textContent = '';
    const ps = sortedPersons();
    const max = ps.length ? ps[0].faces.length : 1;
    for (const g of ps) {
      const row = el('div', 'barrow');
      const track = el('div', 'track');
      const fill = el('div', 'fill');
      fill.style.width = (100 * g.faces.length / max) + '%';
      track.append(fill);
      row.append(el('span', 'nm' + (isNamed(g) ? '' : ' auto'), g.name), track, el('span', 'n', g.faces.length + '回'));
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
  // 新しい人物には、いま使っている「人物NN」の次の番号を付ける
  function nextPersonName() {
    let max = 0;
    for (const g of S.groups || []) {
      const m = AUTO_NAME.exec(g.name);
      if (m && !g.special) max = Math.max(max, Number(m[1]));
    }
    return '人物' + pad2(max + 1);
  }

  // ---- 人物の名前
  // 名前がまだない人物は欄を空にして、番号（人物NN）を薄く出す
  function syncNameInput(input, g) {
    input.value = isNamed(g) ? g.name : '';
    input.placeholder = isNamed(g) ? '' : `${g.name}・名前を入力`;
    input.closest('.name-field')?.classList.toggle('named', isNamed(g));
  }
  function focusNextName(cur, back) {
    const all = [...document.querySelectorAll('#groups .name-input:not(:disabled)')];
    const next = all[all.indexOf(cur) + (back ? -1 : 1)];
    if (!next) { cur.blur(); return; }
    next.focus();
    next.select();
    next.closest('.card').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function fillNameList() {
    const dl = $('nameList');
    dl.textContent = '';
    const names = [...new Set(persons().filter(isNamed).map((g) => g.name))].sort((a, b) => a.localeCompare(b, 'ja'));
    for (const n of names) {
      const o = document.createElement('option');
      o.value = n;
      dl.append(o);
    }
  }
  // 名前だけが変わったとき（一覧のカードは作り直さない＝入力中の欄を消さない）
  function namesChanged() {
    fillNameList();
    renderBars();
    renderStats();
    renderBoxes();
    if (popFaceId != null && document.activeElement !== $('popName')) { const f = faceById(popFaceId); if (f) fillPopPerson(f); }
    scheduleSave();
  }
  // 人物の顔の入れ替えがあったとき
  function groupsChanged() {
    S.groups = S.groups.filter((g) => g.special || g.faces.length);
    if ($('view-persons').classList.contains('active')) renderPersons();
    namesChanged();
  }
  function renameGroup(g, raw) {
    if (!g || g.special || !S.groups.includes(g)) return;
    const v = String(raw).trim().slice(0, 40);
    const others = S.groups.filter((x) => x !== g && !x.special && x.faces.length);
    if (!v) {
      // 空にしたら番号に戻す（前の番号が空いていればその番号）
      if (!isNamed(g)) return;
      const old = g.name;
      g.name = g.auto && !others.some((x) => x.name === g.auto) ? g.auto : nextPersonName();
      delete g.auto;
      namesChanged();
      toast(`「${old}」の名前を外しました（${g.name} に戻りました）`);
      return;
    }
    if (v === g.name) return;
    if (!isNamed(g)) g.auto = g.name;
    g.name = v;
    if (!isNamed(g)) delete g.auto;
    namesChanged();
    const dup = others.find((x) => nameKey(x.name) === nameKey(v));
    if (dup) {
      toast(`「${v}」はほかの人物（${dup.faces.length}回）にも付いています。同じ人なら1人にまとめられます`, false,
        { label: '1人にまとめる', fn: () => mergeGroups(g, dup) });
    }
  }
  // 未分類の顔に名前を入れたら、その名前の人物に入れる（いなければ新しい人物にする）
  function nameFace(f, raw) {
    const g = groupOf(f.id);
    if (!g) return;
    if (!g.special) { renameGroup(g, raw); return; }
    const v = String(raw).trim().slice(0, 40);
    if (!v) return;
    g.faces = g.faces.filter((id) => id !== f.id);
    const target = S.groups.find((x) => !x.special && x.faces.length && nameKey(x.name) === nameKey(v));
    if (target) {
      target.faces.push(f.id);
      toast(`${numbers.get(f.id)}番を「${v}」に入れました（${target.faces.length}回）`);
    } else {
      const i = S.groups.findIndex((x) => x.special);
      S.groups.splice(i >= 0 ? i : S.groups.length, 0, { id: S.nextGroupId++, name: v, faces: [f.id] });
      toast(`${numbers.get(f.id)}番を新しい人物「${v}」にしました`);
    }
    groupsChanged();
  }
  function mergeGroups(src, dst) {
    if (!S.groups.includes(src) || !S.groups.includes(dst)) return;
    const undo = mergeInto([[src, dst]]);
    toast(`「${dst.name}」を1人にまとめました（${dst.faces.length}回）`, false, { label: '元に戻す', fn: undo });
  }
  // pairs：[[まとめる人物, まとめ先], …]。まとめた人物は一覧から消える。戻すための関数を返す
  function mergeInto(pairs) {
    const removed = pairs.map(([src, dst]) => ({ src, dst, idx: S.groups.indexOf(src), faces: src.faces.slice() }));
    for (const r of removed) r.dst.faces.push(...r.faces);
    const gone = new Set(removed.map((r) => r.src));
    S.groups = S.groups.filter((g) => !gone.has(g));
    groupsChanged();
    return () => {
      if (removed.some((r) => S.groups.includes(r.src))) return;
      const moved = new Set(removed.flatMap((r) => r.faces));
      for (const x of S.groups) x.faces = x.faces.filter((id) => !moved.has(id));
      // 元の並び順の前から順に差し戻す
      for (const r of removed.slice().sort((a, b) => a.idx - b.idx)) {
        r.src.faces = r.faces.slice();
        const sp = S.groups.findIndex((x) => x.special);
        S.groups.splice(Math.min(r.idx, sp >= 0 ? sp : S.groups.length), 0, r.src);
      }
      syncGroups();
      groupsChanged();
      toast('まとめる前に戻しました');
    };
  }
  // 同じ名前の人物をまとめて1人ずつにする（一覧でいちばん上の人物にまとめる）
  function sameNameSets() {
    const m = new Map();
    for (const g of S.groups || []) {
      if (!isNamed(g) || !g.faces.length) continue;
      const k = nameKey(g.name);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(g);
    }
    return [...m.values()].filter((list) => list.length > 1);
  }
  function mergeSameNames() {
    if (!S.groups) { toast('まだ人物ごとに分けていません', true); return; }
    syncGroups();
    const sets = sameNameSets();
    if (!sets.length) { toast('同じ名前の人物はいません'); return; }
    const pairs = sets.flatMap(([dst, ...srcs]) => srcs.map((src) => [src, dst]));
    const names = sets.map((list) => `${list[0].name}（${list.length}→1）`);
    const shown = names.length > 4 ? `${names.slice(0, 4).join('、')} ほか${names.length - 4}人` : names.join('、');
    const undo = mergeInto(pairs);
    toast(`同じ名前の人物をまとめました：${shown}`, false, { label: '元に戻す', fn: undo });
  }
  $('btnMergeSameNames').addEventListener('click', mergeSameNames);
  // 選んだ顔で新しい人物を作る（name がなければ次の人物番号）
  function newPersonWithSelected(name) {
    if (!selected.size || !S.groups) return;
    const id = S.nextGroupId++;
    const g = { id, name: name || nextPersonName(), faces: [] };
    const i = S.groups.findIndex((x) => x.special);
    S.groups.splice(i >= 0 ? i : S.groups.length, 0, g);
    moveSelected(id);
  }
  $('btnSelNew').addEventListener('click', () => newPersonWithSelected());

  // ---- 移動先を名前で選ぶ（入力すると絞り込み。一覧にない名前なら新しい人物にする）
  const moveTo = $('moveTo');
  const moveList = $('moveList');
  let moveItems = [];
  let moveActive = -1;
  function moveTargets(q) {
    const k = nameKey(q);
    const list = (S.groups || []).filter((g) => (g.special || g.faces.length) && (!k || nameKey(g.name).includes(k)));
    list.sort((a, b) => (a.special ? 1 : 0) - (b.special ? 1 : 0));  // 未分類はいちばん下（ほかは一覧と同じ順）
    const items = list.map((g) => ({ g }));
    const v = q.trim().slice(0, 40);
    if (v && !list.some((g) => nameKey(g.name) === k)) items.push({ create: v });
    return items;
  }
  function openMoveList() {
    if (!S.groups || !selected.size) return;
    moveItems = moveTargets(moveTo.value);
    // 入力があるときは先頭（いちばん近い候補）を選んだ状態にして、Enter ですぐ移動できるようにする
    moveActive = moveTo.value.trim() && moveItems.length ? 0 : -1;
    renderMoveList();
    moveList.hidden = false;
    moveTo.setAttribute('aria-expanded', 'true');
  }
  function closeMoveList() {
    moveList.hidden = true;
    moveTo.setAttribute('aria-expanded', 'false');
    moveTo.removeAttribute('aria-activedescendant');
    moveActive = -1;
  }
  function renderMoveList() {
    moveList.textContent = '';
    if (!moveItems.length) {
      moveList.append(el('li', 'empty', '該当する人物がいません'));
      return;
    }
    moveItems.forEach((it, i) => {
      const li = el('li', 'opt' + (it.create ? ' create' : '') + (it.g && it.g.special ? ' special' : ''));
      li.id = 'moveOpt' + i;
      li.setAttribute('role', 'option');
      if (it.create) {
        li.append(el('span', 'plus', '＋'), el('span', 'nm', `新しい人物「${it.create}」にする`));
      } else {
        const g = it.g;
        const first = g.faces.slice().sort(byNumber).map(faceById).find(Boolean);
        const img = document.createElement('img');
        img.alt = '';
        if (first) img.src = thumbOf(first);
        li.append(img, el('span', 'nm' + (isNamed(g) || g.special ? '' : ' auto'), g.name),
          el('span', 'ct', `${g.faces.length}${g.special ? '件' : '回'}`));
      }
      li.setAttribute('aria-label', it.create ? `新しい人物「${it.create}」にする` : `${it.g.name}（${it.g.faces.length}${it.g.special ? '件' : '回'}）`);
      // mousedown で選ぶ（入力欄からフォーカスが外れて一覧が閉じる前に）
      li.addEventListener('mousedown', (e) => { e.preventDefault(); chooseMove(it); });
      li.addEventListener('mousemove', () => { if (moveActive !== i) { moveActive = i; syncMoveActive(false); } });
      moveList.append(li);
    });
    syncMoveActive(false);
  }
  function syncMoveActive(scroll) {
    moveList.querySelectorAll('li.opt').forEach((li, i) => {
      li.classList.toggle('active', i === moveActive);
      li.setAttribute('aria-selected', String(i === moveActive));
    });
    const a = moveList.querySelector('li.active');
    if (a) moveTo.setAttribute('aria-activedescendant', a.id); else moveTo.removeAttribute('aria-activedescendant');
    if (a && scroll) a.scrollIntoView({ block: 'nearest' });
  }
  function chooseMove(it) {
    closeMoveList();
    moveTo.value = '';
    moveTo.blur();
    if (it.create) newPersonWithSelected(it.create);
    else moveSelected(it.g.id);
  }
  moveTo.addEventListener('focus', openMoveList);
  moveTo.addEventListener('click', () => { if (moveList.hidden) openMoveList(); });
  moveTo.addEventListener('input', openMoveList);
  moveTo.addEventListener('blur', closeMoveList);
  moveTo.addEventListener('keydown', (e) => {
    if (imeBusy(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (moveList.hidden) openMoveList();
      const n = moveItems.length;
      if (!n) return;
      moveActive = e.key === 'ArrowDown' ? (moveActive + 1) % n : (moveActive <= 0 ? n - 1 : moveActive - 1);
      syncMoveActive(true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const it = moveItems[moveActive] || (moveItems.length === 1 ? moveItems[0] : null);
      if (it && !moveList.hidden) chooseMove(it);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!moveList.hidden) closeMoveList(); else moveTo.blur();
    }
  });
  $('moveToggle').addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (moveList.hidden) { moveTo.focus(); openMoveList(); } else closeMoveList();
  });
  $('btnSelUn').addEventListener('click', () => { const sp = special(); if (sp) moveSelected(sp.id); });
  $('btnSelClear').addEventListener('click', () => { selected.clear(); syncSel(); });
  $('btnSortGroups').addEventListener('click', () => {
    if (!S.groups) return;
    S.groups.sort((a, b) => (a.special ? 1 : 0) - (b.special ? 1 : 0) || b.faces.length - a.faces.length || a.id - b.id);
    renderPersons();
    scheduleSave();
  });

  // ---- 人物番号を詰める：一覧の上から順に 人物01, 02, … と付け直す（自分で付けた名前はそのまま・顔の番号は変えない）
  function renumberPersons() {
    if (!S.groups) { toast('まだ人物ごとに分けていません', true); return; }
    syncGroups();
    const targets = S.groups.filter((g) => !g.special && g.faces.length && AUTO_NAME.test(g.name));
    const before = new Map(targets.map((g) => [g.id, g.name]));
    let changedN = 0;
    targets.forEach((g, i) => {
      const name = '人物' + pad2(i + 1);
      if (g.name !== name) { g.name = name; changedN++; }
    });
    if (!changedN) { toast(targets.length ? `欠番はありません（人物01〜${pad2(targets.length)}）` : '番号で呼んでいる人物がいません'); return; }
    renderPersons();
    scheduleSave();
    toast(`人物番号を詰めました（人物01〜${pad2(targets.length)}・${changedN}人の名前が変わりました）`, false, {
      label: '元に戻す',
      fn: () => {
        for (const g of S.groups || []) if (before.has(g.id)) g.name = before.get(g.id);
        renderPersons();
        scheduleSave();
        toast('人物番号を元に戻しました');
      },
    });
  }
  $('btnRenumberPersons').addEventListener('click', renumberPersons);

  // ---- 選んだ顔を数から外す（誤検出）。②の画面と同じ「除外」になり、顔の番号は読み順で付け直される
  function excludeSelected() {
    if (!selected.size || !S.groups) return;
    const undo = [];
    S.groups.forEach((g, gi) => {
      for (const id of g.faces) if (selected.has(id)) undo.push({ id, gid: g.id, gname: g.name, gauto: g.auto, gidx: gi, special: !!g.special });
    });
    for (const u of undo) {
      const f = faceById(u.id);
      Object.assign(u, { status: f.status, kind: f.kind, override: f.override });
      f.status = 'excluded';
      f.override = false;
    }
    selected.clear();
    changed();
    renderPersons();
    toast(`${undo.length}件を数から外しました（②の画面で戻すこともできます）`, false, { label: '元に戻す', fn: () => restoreExcluded(undo) });
  }
  function restoreExcluded(undo) {
    for (const u of undo) {
      const f = faceById(u.id);
      if (!f) continue;
      f.status = u.status;
      f.kind = u.kind;
      f.override = u.override;
      let g = S.groups.find((x) => x.id === u.gid && !!x.special === u.special);
      if (!g) {
        // 全員を外して消えた人物は、同じ名前で元の位置に戻す
        g = { id: u.gid, name: u.gname, faces: [] };
        if (u.gauto) g.auto = u.gauto;
        const sp = S.groups.findIndex((x) => x.special);
        S.groups.splice(Math.min(u.gidx, sp >= 0 ? sp : S.groups.length), 0, g);
      }
      for (const x of S.groups) x.faces = x.faces.filter((id) => id !== u.id);
      g.faces.push(u.id);
    }
    changed();
    renderPersons();
    toast(`${undo.length}件を元に戻しました`);
  }
  $('btnSelExclude').addEventListener('click', excludeSelected);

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
      reBtn.textContent = 'もう一度押すと分類し直します（手直しした分け方は消えます）';
      setTimeout(() => { reBtn.classList.remove('warn'); reBtn.textContent = '自動で分類し直す'; }, 3500);
      return;
    }
    reBtn.classList.remove('warn');
    reBtn.textContent = '自動で分類し直す';
    const faces = countedFaces().filter((f) => f.kind === 'face').map((f) => ({ id: f.id, box: f.box, kps: f.kps || null }));
    if (!faces.length) { toast('分類できる顔がありません', true); return; }
    const recognizer = $('pRecognizer').value;
    reBtn.disabled = true;
    $('personsNotice').hidden = false;
    $('personsNoticeText').textContent = `「${recLabel(recognizer)}」で分類しています`;
    try {
      const res = await runClassify(faces, recognizer, (j) => {
        const run = (j.steps || []).find((s) => s.state === 'running');
        $('personsNoticeText').textContent = `${Math.round(j.progress * 100)}%　${run ? run.label : j.stage}（経過 ${fmtSec(j.elapsed || 0)}）`;
        renderSteps($('personsSteps'), j.steps);
      });
      const carried = applyClassification(res, true);
      S.settings.recognizer = recognizer;
      selected.clear();
      renderPersons(true);
      renderBoxes();
      const kept = carried.kept ? `・付けた名前 ${carried.kept}人分を引き継ぎました` : '';
      const lost = carried.lost.length ? `。引き継げなかった名前：${carried.lost.join('、')}（その人の顔がほかの人と混ざったため。付け直してください）` : '';
      $('personsNoticeText').textContent = `分類しました（${fmtSec(res.seconds)}・${recLabel(recognizer)}）${kept}${lost}`;
      saveLocalNow();
      refreshStatus();
      toast(`人物ごとに分けました（${fmtSec(res.seconds)}）`);
    } catch (e) {
      $('personsNoticeText').textContent = 'エラー：' + e.message;
      toast(e.message, true);
    } finally {
      reBtn.disabled = false;
    }
  });
  async function runClassify(faces, recognizer, onProgress) {
    const send = async () => {
      const { job_id } = await postJSON('/api/classify', {
        image_id: S.image.image_id, faces, recognizer, detector: S.settings.detector || defaults.detector,
      });
      return pollJob(job_id, onProgress);
    };
    try {
      return await send();
    } catch (e) {
      if (e.status !== 404 || !file) throw e;
      // サーバーが再起動して画像を忘れていたら、送り直してもう一度
      const keep = { ...S.image };
      const areas = S.areas;
      await uploadImage();
      S.areas = areas;
      if (S.image.sha1 !== keep.sha1) throw new Error('画像が変わっています。最初からやり直してください。');
      return send();
    }
  }

  // ---- CSV / sheet export
  function csv(rows) {
    return '﻿' + rows.map((r) => r.map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  }
  const numList = (ids) => ids.slice().sort(byNumber).map((id) => numbers.get(id)).join(' ');
  $('btnCsvPersons').addEventListener('click', () => {
    if (!S.groups) { toast('まだ人物ごとに分けていません', true); return; }
    const rows = [['人物', '回数', '番号']];
    for (const g of sortedPersons()) rows.push([g.name, g.faces.length, numList(g.faces)]);
    const sp = special();
    if (sp && sp.faces.length) rows.push([sp.name, sp.faces.length, numList(sp.faces)]);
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
    // 名前を付けた人は1回だけでも名前つきで出す
    for (const g of persons()) if (g.faces.length >= 2 || isNamed(g)) blocks.push([`${g.name}  ${g.faces.length}回`, g.faces.slice().sort(byNumber), '#ffd23c']);
    const singles = persons().filter((g) => g.faces.length === 1 && !isNamed(g)).map((g) => g.faces[0]).sort(byNumber);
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

  // ================================================================ print
  function openPrintDlg() {
    if (!S.image) return;
    const hasGroups = !!S.groups;
    for (const id of ['prPersons', 'prTable']) {
      $(id).disabled = !hasGroups;
      $(id).closest('label').classList.toggle('off', !hasGroups);
      if (!hasGroups) $(id).checked = false;
    }
    if (hasGroups && !$('prPersons').checked && !$('prTable').checked && !$('prImage').checked) $('prPersons').checked = true;
    $('prNames').checked = persons().some(isNamed) && $('optNames').checked;
    syncPrNames();
    const pdfHint = desktop ? '「PDFに保存」でPDFファイルにもできます。' : '印刷画面で「PDFに保存」を選ぶとPDFにもできます。';
    $('printNote').textContent = hasGroups
      ? `人物 ${persons().length}・合計 ${countedFaces().length}人。${pdfHint}`
      : `人物ごとの一覧は、③で分類したあとに印刷できます。${pdfHint}`;
    $('btnPrintPdf').hidden = !desktop;
    $('printDlg').hidden = false;
  }
  function closePrintDlg() { $('printDlg').hidden = true; }
  // 「名前も入れる」は、名前を付けた人がいて番号付き画像を印刷するときだけ選べる
  function syncPrNames() {
    const on = $('prImage').checked && persons().some(isNamed);
    $('prNames').disabled = !on;
    $('prNames').closest('label').classList.toggle('off', !on);
  }
  $('prImage').addEventListener('change', syncPrNames);
  async function buildPrint(opts) {
    const area = $('printArea');
    area.textContent = '';
    const W = S.image.width;
    const H = S.image.height;
    const landscape = W >= H;
    const paper = opts.paper === 'A3' ? 'A3' : 'A4';
    const [pw, ph] = paper === 'A3' ? [297, 420] : [210, 297];
    const pageH = landscape ? pw : ph;
    const m = 8;
    $('printStyle').textContent =
      `@page imgpage { size: ${paper} ${landscape ? 'landscape' : 'portrait'}; margin: ${m}mm; }\n` +
      `@page listpage { size: ${paper} portrait; margin: 10mm; }\n` +
      `.pp-image .imgwrap { height: ${pageH - 2 * m - 22}mm; }`;
    const t = tally();
    if (opts.image) {
      const sec = el('section', 'pp pp-image');
      sec.append(el('h1', '', `${S.image.name}　合計 ${t.total}人`),
        el('p', 'sub', `確実 ${t.ok}・要確認 ${t.check}・顔が見えない人 ${t.noface}（同じ人が何枚にも写っている場合はその回数分）`));
      const wrap = el('div', 'imgwrap');
      const img = document.createElement('img');
      img.src = renderAnnotated({ names: opts.names }).toDataURL('image/jpeg', 0.92);
      wrap.append(img);
      sec.append(wrap);
      area.append(sec);
    }
    if (opts.persons && S.groups) {
      const sec = el('section', 'pp pp-list');
      sec.append(el('h1', '', `人物ごとの一覧（${S.image.name}）`),
        el('p', 'sub', `人物 ${persons().length}・合計 ${t.total}人。番号は番号付き画像と共通です。`));
      const list = sortedPersons();
      const sp = special();
      if (sp && sp.faces.length) list.push(sp);
      const grid = el('div', 'pp-persons');
      for (const g of list) {
        const blk = el('div', 'pp-person' + (g.special ? ' special' : ''));
        const head = el('div', 'hd');
        head.append(el('span', 'nm', g.name), el('span', 'ct', `${g.faces.length}${g.special ? '件' : '回'}`));
        const th = el('div', 'pp-thumbs');
        for (const id of g.faces.slice().sort(byNumber)) {
          const f = faceById(id);
          if (!f) continue;
          const cell = el('div', 'pp-thumb');
          const img = document.createElement('img');
          img.src = thumbOf(f, 120);
          cell.append(img, el('div', '', String(numbers.get(id))));
          th.append(cell);
        }
        blk.append(head, th);
        grid.append(blk);
      }
      sec.append(grid);
      area.append(sec);
    }
    if (opts.table && S.groups) {
      const sec = el('section', 'pp pp-list');
      sec.append(el('h1', '', `番号と人物の対応表（${S.image.name}）`));
      const tbl = el('table');
      const thead = el('thead');
      const hr = el('tr');
      hr.append(el('th', '', '人物'), el('th', '', '回数'), el('th', '', '番号'));
      thead.append(hr);
      const tbody = el('tbody');
      const list = sortedPersons();
      const sp = special();
      if (sp && sp.faces.length) list.push(sp);
      for (const g of list) {
        const tr = el('tr');
        tr.append(el('td', '', g.name), el('td', 'num', String(g.faces.length)), el('td', '', numList(g.faces)));
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      sec.append(tbl);
      area.append(sec);
    }
    await Promise.all([...area.querySelectorAll('img')].map((i) => (i.decode ? i.decode().catch(() => {}) : null)));
    return area.children.length;
  }
  $('btnPrint').addEventListener('click', openPrintDlg);
  $('btnPrintCancel').addEventListener('click', closePrintDlg);
  $('printDlg').addEventListener('click', (e) => { if (e.target === $('printDlg')) closePrintDlg(); });
  function printOptions() {
    const opts = {
      image: $('prImage').checked, persons: $('prPersons').checked, table: $('prTable').checked,
      names: $('prNames').checked && !$('prNames').disabled,
      paper: document.querySelector('input[name="prPaper"]:checked').value,
    };
    if (!opts.image && !opts.persons && !opts.table) { toast('印刷する内容を選んでください', true); return null; }
    return opts;
  }
  async function runPrint(asPdf) {
    const opts = printOptions();
    if (!opts) return;
    const buttons = [$('btnPrintGo'), $('btnPrintPdf')];
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const pages = await buildPrint(opts);
      closePrintDlg();
      if (!pages) return;
      if (asPdf) {
        const r = await desktop.savePdf(`${baseName()}_印刷.pdf`);
        $('printArea').textContent = '';
        if (r && r.path) toast('PDFを保存しました', false, { label: 'フォルダを開く', fn: () => desktop.showItem(r.path) });
        else if (r && r.error) toast('PDFを保存できませんでした：' + r.error, true);
      } else if (desktop) {
        // デスクトップ版は背景色も印刷できる方法で印刷する
        const r = await desktop.print();
        $('printArea').textContent = '';
        if (r && !r.success && r.reason && r.reason !== 'cancelled') toast('印刷できませんでした：' + r.reason, true);
      } else {
        setTimeout(() => window.print(), 60);
      }
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  }
  $('btnPrintGo').addEventListener('click', () => runPrint(false));
  $('btnPrintPdf').addEventListener('click', () => runPrint(true));
  window.addEventListener('afterprint', () => { if (!desktop) $('printArea').textContent = ''; });
  window.__afcBuildPrint = buildPrint;  // 動作確認用

  // ================================================================ save / restore
  const LS = (sha) => 'afc:' + sha;
  function snapshot() {
    return {
      app: 'album-face-counter', format: 2, savedAt: new Date().toISOString(),
      image: S.image ? { name: S.image.name, sha1: S.image.sha1, width: S.image.width, height: S.image.height } : null,
      faces: S.faces, nextManualId: S.nextManualId, areas: S.areas, nextAreaId: S.nextAreaId,
      groups: S.groups, nextGroupId: S.nextGroupId, classifiedSig: S.classifiedSig, settings: S.settings,
    };
  }
  function validSnapshot(p) {
    return p && p.app === 'album-face-counter' && p.image && Array.isArray(p.faces)
      && p.faces.every((f) => Array.isArray(f.box) && f.box.length === 4 && typeof f.id === 'number');
  }
  function applySnapshot(p) {
    S.faces = p.faces.map((f) => ({ override: false, ...f }));
    S.nextManualId = p.nextManualId || 100000;
    S.areas = Array.isArray(p.areas) ? p.areas.map((a) => ({ ...a })) : [];
    S.nextAreaId = p.nextAreaId || (S.areas.reduce((m, a) => Math.max(m, a.id), 0) + 1);
    S.groups = p.groups ? p.groups.map((g) => ({ ...g, faces: g.faces.slice() })) : null;
    S.nextGroupId = p.nextGroupId || 1;
    S.classifiedSig = p.classifiedSig || null;
    S.settings = { detector: defaults.detector, recognizer: defaults.recognizer, ...(p.settings || {}) };
    if ([...$('pRecognizer').options].some((o) => o.value === S.settings.recognizer)) $('pRecognizer').value = S.settings.recognizer;
    selected.clear();
    renumber();
    updateCounts();
    syncGroups();
    fillNameList();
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
      showProgress(null, '画像を読み込み中');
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
  if (loadPrefs().showNames === false) $('optNames').checked = false;
  enableTabs();
  refreshStatus();
})();
