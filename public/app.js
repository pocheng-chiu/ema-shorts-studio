const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const fmt = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const COLORS = ['#ff2e93', '#7a5cff', '#00e5ff', '#c6ff3d'];
const CHECKS = [
  '已回到原片，確認每個片段的前後文，沒有扭曲原意',
  '重點完整，沒看過節目的人也聽得懂',
  '長度在 30 秒到 1 分鐘之間',
  '畫面為 9:16 直式，人物與重點沒有被裁掉',
  '沒有跳卡、閃黑、聲音中斷或畫面對不上',
  '沒有個人資料、未公開內容或未授權素材',
  '說明欄已註明 AI 協助剪輯，並附完整節目連結',
];
const STEPS = ['上傳影片', '解析內容', '挑出亮點', '剪接轉直式', '自動檢查', '人工放行'];

/* ================= 背景粒子 ================= */
(() => {
  const c = $('#fx'), x = c.getContext('2d');
  let W, H, P = [], mx = 0.5, my = 0.5;
  const rs = () => { W = c.width = innerWidth; H = c.height = innerHeight; };
  rs(); addEventListener('resize', rs);
  addEventListener('mousemove', e => { mx = e.clientX / W; my = e.clientY / H; });
  for (let i = 0; i < 90; i++) P.push({ x: Math.random(), y: Math.random(), z: Math.random() * 0.9 + 0.1, c: COLORS[i % 4] });
  (function f() {
    x.clearRect(0, 0, W, H);
    for (const p of P) {
      p.y -= 0.0004 * p.z; if (p.y < -0.02) { p.y = 1.02; p.x = Math.random(); }
      const px = p.x * W + (mx - .5) * 60 * p.z, py = p.y * H + (my - .5) * 40 * p.z;
      x.globalAlpha = 0.25 + p.z * 0.6; x.fillStyle = p.c; x.shadowColor = p.c; x.shadowBlur = 12;
      x.beginPath(); x.arc(px, py, p.z * 2.2, 0, 7); x.fill();
    }
    requestAnimationFrame(f);
  })();
})();

/* ================= 狀態 ================= */
let job = null, es = null, file = null;
const opts = { count: 4, minLen: 30, maxLen: 60, mode: 'crop' };
const clips = {};
let wave = null, dur = 0, drawerClip = null, draft = null;

fetch('/api/status').then(r => r.json()).then(s => {
  $('#chips').innerHTML = `<span class="chip on">FFmpeg 本機剪輯</span>` +
    `<span class="chip ${s.whisper ? 'on' : ''}">Whisper 逐字稿</span>` +
    `<span class="chip ${s.claude ? 'on' : ''}">Claude 選亮點</span>`;
});

function show(v) { $$('.view').forEach(e => e.classList.remove('show')); $('#view-' + v).classList.add('show'); scrollTo({ top: 0, behavior: 'smooth' }); }
function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('show'); clearTimeout(e._t); e._t = setTimeout(() => e.classList.remove('show'), 2800); }

/* ================= 上傳頁 ================= */
const drop = $('#drop');
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => pick(e.dataTransfer.files[0]));
$('#file').addEventListener('change', e => pick(e.target.files[0]));
function pick(f) {
  if (!f) return;
  file = f; drop.classList.add('has');
  $('#drop-title').textContent = f.name;
  $('#drop-hint').textContent = `${(f.size / 1048576).toFixed(1)} MB · 準備就緒`;
  $('#go').disabled = false;
}
$$('.stepper button').forEach(b => b.onclick = () => {
  const t = b.dataset.t, d = +b.dataset.d;
  if (t === 'count') opts.count = Math.min(10, Math.max(1, opts.count + d));
  else { opts.minLen = Math.min(50, Math.max(15, opts.minLen + d)); opts.maxLen = Math.min(60, Math.max(opts.minLen + 15, opts.maxLen + d)); if (opts.maxLen > 60) opts.maxLen = 60; }
  $('#count').textContent = opts.count; $('#minLen').textContent = opts.minLen; $('#maxLen').textContent = opts.maxLen;
});
$$('#modeSeg button').forEach(b => b.onclick = () => { opts.mode = b.dataset.v; $$('#modeSeg button').forEach(x => x.classList.toggle('on', x === b)); });

$('#go').onclick = () => {
  const fd = new FormData();
  Object.entries(opts).forEach(([k, v]) => fd.append(k, v));
  fd.append('video', file);
  show('work'); $('#work-title').textContent = '上傳中 0%'; $('#work-file').textContent = file.name;
  renderSteps({}); $('#console').innerHTML = ''; wave = null; drawWave($('#wave'), null);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.upload.onprogress = e => { $('#work-title').textContent = `上傳中 ${Math.round(e.loaded / e.total * 100)}%`; };
  xhr.onload = () => { const r = JSON.parse(xhr.responseText); if (r.error) return toast(r.error); connect(r.id); };
  xhr.onerror = () => toast('上傳失敗');
  xhr.send(fd);
};
$('#again').onclick = () => { if (es) es.close(); closeDrawer(); file = null; drop.classList.remove('has'); $('#drop-title').textContent = '把節目影片拖到這裡'; $('#drop-hint').textContent = '或點擊選擇檔案 · 支援 MP4 / MOV / MKV · 請只放可使用的節目'; $('#go').disabled = true; $('#file').value = ''; show('upload'); };

/* ================= 事件流 ================= */
function connect(id) {
  es = new EventSource(`/api/jobs/${id}/events`);
  es.onmessage = m => {
    const e = JSON.parse(m.data);
    if (e.type === 'snapshot') { job = e.job; Object.assign(clips, {}); job.clips.forEach(c => clips[c.id] = c); renderSteps(job.steps); if (job.wave) { wave = job.wave; dur = job.meta.duration; drawWave($('#wave'), wave); } $('#work-title').textContent = '魔法進行中…'; }
    if (e.type === 'step') { job.steps[e.step] = e; renderSteps(job.steps); }
    if (e.type === 'log') logLine(e.text);
    if (e.type === 'wave') { wave = e.wave; dur = e.duration; drawWave($('#wave'), wave); logLine('波形解析完成'); }
    if (e.type === 'clips') { e.clips.forEach(c => clips[c.id] = c); drawWave($('#wave'), wave, Object.values(clips)); logLine(`鎖定 ${e.clips.length} 個亮點`); }
    if (e.type === 'clip') { clips[e.clip.id] = e.clip; if (job.status === 'ready' || $('#view-results').classList.contains('show')) updateCard(e.clip); if (drawerClip === e.clip.id) fillDrawer(); }
    if (e.type === 'ready') { job.status = 'ready'; showResults(); }
    if (e.type === 'error') { toast('❌ ' + e.message); $('#work-title').textContent = '發生錯誤'; logLine('錯誤：' + e.message); }
  };
}
function logLine(t) { const c = $('#console'); c.insertAdjacentHTML('beforeend', `<div>${t}</div>`); c.scrollTop = 1e9; }
function renderSteps(st) {
  $('#steps').innerHTML = STEPS.map((n, i) => { const s = st[i + 1] || {}; return `<div class="st ${s.status || ''}"><div class="n">STEP ${i + 1}</div><div class="t">${n}</div><div class="d">${s.detail || ''}</div></div>`; }).join('');
}

/* ================= 波形 ================= */
function drawWave(cv, w, cl = []) {
  const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  cv.width = r.width * dpr; cv.height = r.height * dpr;
  const x = cv.getContext('2d'); x.scale(dpr, dpr);
  const W = r.width, H = r.height; x.clearRect(0, 0, W, H);
  if (!w) { x.fillStyle = 'rgba(255,255,255,.08)'; for (let i = 0; i < 120; i++) { const h = 6 + Math.abs(Math.sin(i * .4)) * 20; x.fillRect(i * (W / 120), H / 2 - h / 2, W / 120 - 2, h); } return; }
  const bw = W / w.length;
  w.forEach((v, i) => {
    const t = i / w.length * dur, hit = cl.findIndex(c => c.segments.some(s => t >= s.start && t <= s.end));
    const h = Math.max(2, v * H * 0.85);
    x.fillStyle = hit >= 0 ? COLORS[hit % 4] : 'rgba(255,255,255,.2)';
    if (hit >= 0) { x.shadowColor = COLORS[hit % 4]; x.shadowBlur = 10; } else x.shadowBlur = 0;
    x.fillRect(i * bw, (H - h) / 2, Math.max(1, bw - 1.2), h);
  });
  x.shadowBlur = 0; x.font = '600 11px system-ui'; x.textBaseline = 'top';
  cl.forEach((c, i) => { const s = c.segments[0]; x.fillStyle = COLORS[i % 4]; x.fillText('#' + (i + 1), s.start / dur * W + 3, 4); });
}

/* ================= 成果頁 ================= */
function showResults() {
  show('results');
  const list = Object.values(clips);
  $('#res-count').textContent = `${list.filter(c => c.status === 'ready').length} 支`;
  $('#res-sub').textContent = `${job.originalName}　·　AI 只負責剪，放行由你決定`;
  requestAnimationFrame(() => drawWave($('#wave2'), wave, list));
  $('#cards').innerHTML = list.map((c, i) => cardHTML(c, i)).join('');
  bindCards();
  confetti(60);
}
function qaTags(c) {
  if (!c.qa) return '';
  if (c.qa.ok) return '<span class="tag good">✓ 自動檢查通過</span>';
  return c.qa.issues.map(i => `<span class="tag ${i.level}">${i.text}</span>`).join('');
}
function cardHTML(c, i) {
  const ready = c.status === 'ready';
  return `<div class="card ${c.approved ? 'approved' : ''}" id="card-${c.id}" style="animation-delay:${i * 90}ms">
    <div class="phone">
      ${ready ? `<video src="/media/${job.id}/${c.id}.mp4?v=${c.version}" muted loop playsinline preload="metadata"></video><span class="badge">#${i + 1} · ${c.duration.toFixed(0)}s</span>` : ''}
      ${c.status === 'rendering' ? `<div class="rendering"><div><div class="loader"></div>重新輸出中…</div></div>` : ''}
      ${c.status === 'error' ? `<div class="rendering"><div>⚠ ${c.error || '失敗'}</div></div>` : ''}
    </div>
    <h3>${c.title}</h3>
    <div class="meta">${c.approved ? '<span class="tag good">✔ 已放行 · ' + c.review.reviewer + '</span>' : '<span class="tag warn">待檢核</span>'}${qaTags(c)}</div>
    <div class="btns"><button class="pri" data-open="${c.id}">${c.approved ? '查看 / 下載' : '檢核 & 調整'}</button></div>
  </div>`;
}
function updateCard(c) {
  const old = $('#card-' + c.id); if (!old) return;
  const i = Object.keys(clips).indexOf(c.id);
  const t = document.createElement('div'); t.innerHTML = cardHTML(c, i);
  const n = t.firstElementChild; n.style.animation = 'none'; old.replaceWith(n); bindCards();
  $('#res-count').textContent = `${Object.values(clips).filter(c => c.status === 'ready').length} 支`;
  drawWave($('#wave2'), wave, Object.values(clips));
}
function bindCards() {
  $$('.card').forEach(card => {
    const v = card.querySelector('video');
    card.onmouseenter = () => v && v.play().catch(() => { });
    card.onmouseleave = () => { if (v) { v.pause(); card.style.transform = ''; } };
    card.onmousemove = e => {
      const r = card.getBoundingClientRect(), px = (e.clientX - r.left) / r.width - .5, py = (e.clientY - r.top) / r.height - .5;
      card.style.transform = `rotateY(${px * 14}deg) rotateX(${-py * 14}deg) translateZ(14px)`;
    };
  });
  $$('[data-open]').forEach(b => b.onclick = () => openDrawer(b.dataset.open));
}

/* ================= 檢核抽屜 ================= */
const dv = $('#dv-out'), ds = $('#dv-src');
let checks = [], loopSeg = null;
function openDrawer(id) {
  drawerClip = id; const c = clips[id];
  draft = { segments: c.segments.map(s => ({ ...s })), focus: c.focus, mode: c.mode };
  checks = c.approved ? CHECKS.map(() => true) : CHECKS.map(() => false);
  $('#reviewer').value = c.review?.reviewer || localStorage.reviewer || '';
  ds.src = `/media/${job.id}/proxy.mp4`;
  setTab('out'); fillDrawer(true);
  $('#drawer').classList.add('open');
}
function closeDrawer() { $('#drawer').classList.remove('open'); dv.pause(); ds.pause(); drawerClip = null; }
$('#dx').onclick = $('#drawer-bg').onclick = closeDrawer;
addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });
$$('.tabs button').forEach(b => b.onclick = () => setTab(b.dataset.tab));
function setTab(t) {
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  $('#stage-out').classList.toggle('hide', t !== 'out'); $('#stage-src').classList.toggle('hide', t !== 'src');
  if (t === 'src') { placeCrop(); seekSeg(0); dv.pause(); } else { ds.pause(); loopSeg = null; }
}
function fillDrawer(first) {
  const c = clips[drawerClip]; if (!c) return;
  $('#d-title').textContent = c.title;
  $('#d-why').textContent = c.reason; $('#d-risk').textContent = c.risk;
  $('#d-qa').innerHTML = c.status === 'rendering' ? '<span class="tag warn">⏳ 重新輸出中…</span>' : qaTags(c);
  if (c.status === 'ready') { const u = `/media/${job.id}/${c.id}.mp4?v=${c.version}`; if (!dv.src.endsWith(u)) { dv.src = u; dv.play().catch(() => { }); } }
  if (first) { renderSegs(); $('#focus').value = draft.focus * 100; $('#focusv').textContent = Math.round(draft.focus * 100) + '%'; setMode(draft.mode); renderChecks(); }
  syncApprove();
}
function renderSegs() {
  $('#d-segs').innerHTML = draft.segments.map((s, i) => `<div class="segrow">
    <button data-play="${i}">▶</button>
    <input type="number" step="0.1" value="${s.start.toFixed(1)}" data-i="${i}" data-k="start"><span>→</span>
    <input type="number" step="0.1" value="${s.end.toFixed(1)}" data-i="${i}" data-k="end">
    <div class="sp">${(s.end - s.start).toFixed(1)} 秒</div>
    <button data-nudge="${i}:-0.5" title="整段前移">⇤</button><button data-nudge="${i}:0.5" title="整段後移">⇥</button>
    ${draft.segments.length > 1 ? `<button data-del="${i}">✕</button>` : ''}</div>`).join('');
  $$('#d-segs input').forEach(inp => inp.onchange = () => { draft.segments[+inp.dataset.i][inp.dataset.k] = +inp.value; renderSegs(); });
  $$('[data-play]').forEach(b => b.onclick = () => { setTab('src'); seekSeg(+b.dataset.play); });
  $$('[data-del]').forEach(b => b.onclick = () => { draft.segments.splice(+b.dataset.del, 1); renderSegs(); });
  $$('[data-nudge]').forEach(b => b.onclick = () => { const [i, d] = b.dataset.nudge.split(':'); const s = draft.segments[+i]; s.start = Math.max(0, s.start + +d); s.end += +d; renderSegs(); });
}
$('#addseg').onclick = () => { const l = draft.segments.at(-1); draft.segments.push({ start: l.end + 1, end: l.end + 11 }); renderSegs(); };
function seekSeg(i) { const s = draft.segments[i]; if (!s) return; ds.currentTime = s.start; loopSeg = s; ds.play().catch(() => { }); }
ds.ontimeupdate = () => { if (loopSeg && ds.currentTime >= loopSeg.end) ds.currentTime = loopSeg.start; };
function setMode(m) { draft.mode = m; $$('#dmode button').forEach(b => b.classList.toggle('on', b.dataset.v === m)); placeCrop(); }
$$('#dmode button').forEach(b => b.onclick = () => setMode(b.dataset.v));
$('#focus').oninput = e => { draft.focus = e.target.value / 100; $('#focusv').textContent = e.target.value + '%'; placeCrop(); };
function placeCrop() {
  const ov = $('#cropov'), w = job.meta.width, h = job.meta.height;
  if (draft.mode === 'blur') { ov.style.cssText = 'left:0;width:100%;box-shadow:none;border-style:dashed'; return; }
  const frac = Math.min(1, (h * 9 / 16) / w);
  ov.style.cssText = `width:${frac * 100}%;left:${draft.focus * (1 - frac) * 100}%`;
}
(() => { // 拖曳裁切框
  const ov = $('#cropov'); let drag = false;
  ov.onpointerdown = e => { drag = true; ov.setPointerCapture(e.pointerId); };
  ov.onpointerup = () => drag = false;
  ov.onpointermove = e => {
    if (!drag || draft.mode === 'blur') return;
    const r = $('#srcbox').getBoundingClientRect(), frac = Math.min(1, (job.meta.height * 9 / 16) / job.meta.width);
    const left = (e.clientX - r.left) / r.width - frac / 2;
    draft.focus = frac >= 1 ? .5 : Math.min(1, Math.max(0, left / (1 - frac)));
    $('#focus').value = draft.focus * 100; $('#focusv').textContent = Math.round(draft.focus * 100) + '%'; placeCrop();
  };
})();
$('#rerender').onclick = async () => {
  const c = clips[drawerClip];
  await fetch(`/api/jobs/${job.id}/clips/${c.id}/render`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) });
  c.status = 'rendering'; updateCard(c); fillDrawer(); setTab('out'); toast('重新輸出中…');
};

function renderChecks() {
  $('#d-checks').innerHTML = CHECKS.map((t, i) => `<div class="chk ${checks[i] ? 'on' : ''}" data-c="${i}"><i>✓</i><span>${t}</span></div>`).join('');
  $$('.chk').forEach(e => e.onclick = () => { if (clips[drawerClip].approved) return; checks[+e.dataset.c] = !checks[+e.dataset.c]; e.classList.toggle('on'); syncApprove(); });
}
$('#reviewer').oninput = syncApprove;
function syncApprove() {
  const c = clips[drawerClip]; if (!c) return;
  const ok = checks.every(Boolean) && $('#reviewer').value.trim() && c.status === 'ready';
  $('#approve').disabled = !ok || c.approved;
  $('#approve').textContent = c.approved ? '✔ 已放行' : '✓ 放行';
  const dl = $('#dl'); dl.style.display = c.approved ? 'block' : 'none'; dl.href = `/media/${job.id}/${c.id}.mp4?download=1`;
}
$('#approve').onclick = async () => {
  const c = clips[drawerClip]; localStorage.reviewer = $('#reviewer').value.trim();
  const r = await fetch(`/api/jobs/${job.id}/clips/${c.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ checks, reviewer: $('#reviewer').value, result: 'approve' }) });
  if (!r.ok) return toast((await r.json()).error);
  confetti(160); toast('🎉 已放行，可以下載了');
};
$('#reject').onclick = async () => {
  const c = clips[drawerClip];
  await fetch(`/api/jobs/${job.id}/clips/${c.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewer: $('#reviewer').value, result: 'reject' }) });
  toast('已退回，請調整片段後重新輸出'); setTab('src');
};

/* ================= 彩帶 ================= */
function confetti(n) {
  const c = document.createElement('canvas'); Object.assign(c.style, { position: 'fixed', inset: 0, zIndex: 99, pointerEvents: 'none' });
  c.width = innerWidth; c.height = innerHeight; document.body.append(c);
  const x = c.getContext('2d'), P = Array.from({ length: n }, () => ({ x: innerWidth / 2 + (Math.random() - .5) * 200, y: innerHeight * .6, vx: (Math.random() - .5) * 18, vy: -Math.random() * 20 - 6, r: Math.random() * 6 + 3, c: COLORS[Math.random() * 4 | 0], a: Math.random() * 7, va: Math.random() * .4 }));
  let t = 0;
  (function f() {
    x.clearRect(0, 0, c.width, c.height);
    P.forEach(p => { p.vy += .45; p.x += p.vx; p.y += p.vy; p.a += p.va; x.save(); x.translate(p.x, p.y); x.rotate(p.a); x.fillStyle = p.c; x.fillRect(-p.r, -p.r / 2, p.r * 2, p.r); x.restore(); });
    if (++t < 130) requestAnimationFrame(f); else c.remove();
  })();
}
