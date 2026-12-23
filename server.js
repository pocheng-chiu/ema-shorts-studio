// EMA Shorts Studio — 節目長片 → 9:16 直式短影音
// 流程：上傳 → (語音轉文字) → 挑亮點 → 剪接+裁直式 → 自動檢查 → 人工檢核放行
import express from 'express';
import multer from 'multer';
import ffmpegPath from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });

// ---- 讀 .env（金鑰只放這裡，不進程式碼）----
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const HAS_WHISPER = !!process.env.OPENAI_API_KEY;
const HAS_CLAUDE = !!process.env.ANTHROPIC_API_KEY;
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const jobs = new Map();
const listeners = new Map();

// ---------- 工具函式 ----------
function run(args, { collectStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-nostdin', ...args]);
    const out = [];
    let err = '';
    p.stdout.on('data', d => collectStdout && out.push(d));
    p.stderr.on('data', d => (err += d));
    p.on('error', reject);
    p.on('close', code => resolve({ code, err, out: Buffer.concat(out) }));
  });
}

async function probe(file) {
  const { err } = await run(['-i', file]);
  const dur = err.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
  const vid = err.match(/Stream #.*Video:.*?,\s*(\d{2,5})x(\d{2,5})/);
  return {
    duration: dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : 0,
    width: vid ? +vid[1] : 0,
    height: vid ? +vid[2] : 0,
    hasAudio: /Stream #.*Audio:/.test(err),
  };
}

function emit(job, evt) {
  const msg = `data: ${JSON.stringify(evt)}\n\n`;
  (listeners.get(job.id) || []).forEach(res => res.write(msg));
}
function setStep(job, step, status, detail = '') {
  job.steps[step] = { status, detail };
  emit(job, { type: 'step', step, status, detail });
  save(job);
}
function log(job, text) {
  job.log.push(text);
  emit(job, { type: 'log', text });
}
function save(job) {
  fs.writeFileSync(path.join(DATA, job.id, 'job.json'), JSON.stringify(job, null, 2));
}
const fmt = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;

// ---------- 音訊分析（本地、免金鑰）----------
const FR = 0.25; // 每個分析視窗 0.25 秒
async function analyzeAudio(file) {
  const { out } = await run(['-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { collectStdout: true });
  const n = Math.floor(out.length / 2);
  const per = Math.floor(8000 * FR);
  const rms = [];
  for (let i = 0; i + per <= n; i += per) {
    let s = 0;
    for (let j = 0; j < per; j++) {
      const v = out.readInt16LE((i + j) * 2) / 32768;
      s += v * v;
    }
    rms.push(Math.sqrt(s / per));
  }
  return rms;
}

function percentile(arr, p) {
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))] ?? 0;
}

// 找出靜音間隙，作為「完整句子」的剪接點
function findPauses(rms) {
  const thr = Math.max(percentile(rms, 0.2) * 1.6, 0.004);
  const pauses = [];
  let st = -1;
  rms.forEach((v, i) => {
    if (v < thr) { if (st < 0) st = i; }
    else if (st >= 0) { if ((i - st) * FR >= 0.35) pauses.push({ a: st * FR, b: i * FR }); st = -1; }
  });
  return { thr, pauses };
}

function heuristicHighlights(rms, duration, { count, minLen, maxLen }) {
  const { thr, pauses } = findPauses(rms);
  const cuts = [0, ...pauses.map(p => (p.a + p.b) / 2), duration];
  const maxR = percentile(rms, 0.98) || 1;
  const norm = v => Math.min(1, v / maxR);
  const target = (minLen + maxLen) / 2;
  const cands = [];
  for (const s of cuts) {
    // 找離 s+target 最近、且長度合格的結尾
    let best = null;
    for (const e of cuts) {
      const L = e - s;
      if (L < minLen || L > maxLen) continue;
      if (!best || Math.abs(L - target) < Math.abs(best - s - target)) best = e;
    }
    if (best == null) continue;
    const i0 = Math.floor(s / FR), i1 = Math.floor(best / FR);
    const seg = rms.slice(i0, i1);
    if (seg.length < 4) continue;
    const mean = seg.reduce((a, b) => a + b, 0) / seg.length;
    const sd = Math.sqrt(seg.reduce((a, b) => a + (b - mean) ** 2, 0) / seg.length);
    const speech = seg.filter(v => v > thr).length / seg.length;
    const hook = rms.slice(i0, i0 + 12).reduce((a, b) => a + b, 0) / Math.max(1, rms.slice(i0, i0 + 12).length);
    const score = 0.4 * norm(mean) + 0.25 * norm(sd * 2.2) + 0.25 * speech + 0.1 * norm(hook);
    cands.push({ s, e: best, score, mean: norm(mean), sd: norm(sd * 2.2), speech, hook: norm(hook) });
  }
  cands.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of cands) {
    if (picked.length >= count) break;
    if (picked.every(p => c.e <= p.s - 1 || c.s >= p.e + 1)) picked.push(c);
  }
  picked.sort((a, b) => a.s - b.s);
  return picked.map((c, i) => {
    const why = [];
    if (c.mean > 0.55) why.push('整體音量與情緒張力高');
    if (c.sd > 0.5) why.push('語氣起伏明顯、節奏有變化');
    if (c.speech > 0.7) why.push('說話密度高、少冷場');
    if (c.hook > 0.55) why.push('開頭 3 秒就有力道');
    return {
      title: `亮點 ${i + 1}｜${fmt(c.s)} 起`,
      segments: [{ start: +c.s.toFixed(2), end: +c.e.toFixed(2) }],
      reason: (why.join('、') || '綜合聲音能量評分較高') + `（亮點分數 ${(c.score * 100).toFixed(0)}）`,
      risk: '本次用聲音能量挑選、未讀逐字稿，無法判斷語意，務必回到原片確認前後文。',
      score: c.score,
    };
  });
}

// ---------- 選配：語音轉文字 + Claude 挑亮點 ----------
async function transcribe(job, src) {
  const mp3 = path.join(DATA, job.id, 'audio.mp3');
  await run(['-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', mp3]);
  if (fs.statSync(mp3).size > 24 * 1024 * 1024) throw new Error('音訊超過 25MB 上限，略過逐字稿');
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(mp3)]), 'audio.mp3');
  fd.append('model', 'whisper-1');
  fd.append('response_format', 'verbose_json');
  fd.append('timestamp_granularities[]', 'segment');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: fd,
  });
  if (!r.ok) throw new Error('Whisper ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  return (j.segments || []).map(s => ({ start: s.start, end: s.end, text: s.text.trim() }));
}

const PROMPT = (count, minLen, maxLen) => `你是節目的直式短影音剪輯助理，以下是一集節目附時間碼的逐字稿。
請找出 ${count} 個適合剪成 ${minLen} 到 ${maxLen} 秒直式短影音的亮點，每個亮點只講一個觀念，沒看過完整節目的人也要聽得懂。
開頭 3 秒要出現問題、反差或結論，片段必須從完整的句子開始，並在完整的句子結束。
不可改變講者原意，如果刪掉前後文會造成誤解，請不要選。不可加入逐字稿沒有的內容。
可以把多個不連續的片段拼接成一個亮點（掐頭去尾、保留重點），但時間碼必須取自逐字稿的段落邊界。
只輸出 JSON，格式：{"highlights":[{"title":"建議標題","segments":[{"start":秒,"end":秒}],"reason":"入選理由","risk":"可能造成誤解的地方"}]}`;

async function claudePick(transcript, opts) {
  const text = transcript.map(s => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`).join('\n');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: CLAUDE_MODEL, max_tokens: 4000,
      messages: [{ role: 'user', content: PROMPT(opts.count, opts.minLen, opts.maxLen) + '\n\n逐字稿：\n' + text.slice(0, 180000) }],
    }),
  });
  if (!r.ok) throw new Error('Claude ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  const raw = j.content.map(c => c.text || '').join('');
  const json = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  return json.highlights || [];
}

// ---------- 剪接 + 轉 9:16 ----------
function buildFilter(segs, { mode, focus }, hasAudio, W, H) {
  const parts = [];
  const f = Math.min(1, Math.max(0, focus));
  segs.forEach((s, i) => {
    const d = s.end - s.start;
    let v = `[0:v]trim=start=${s.start}:end=${s.end},setpts=PTS-STARTPTS`;
    if (mode === 'blur') {
      v += `,split[bg${i}][fg${i}];[bg${i}]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=40:6,eq=brightness=-0.08[b${i}];` +
        `[fg${i}]scale=1080:-2:force_original_aspect_ratio=decrease[f${i}];[b${i}][f${i}]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30[v${i}]`;
    } else {
      v += `,crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*${f}':y='(ih-oh)/2',scale=1080:1920:flags=lanczos,setsar=1,fps=30[v${i}]`;
    }
    parts.push(v);
    if (hasAudio) parts.push(`[0:a]atrim=start=${s.start}:end=${s.end},asetpts=PTS-STARTPTS,afade=t=in:d=0.04,afade=t=out:st=${Math.max(0, d - 0.06).toFixed(3)}:d=0.06[a${i}]`);
  });
  const ins = segs.map((_, i) => `[v${i}]` + (hasAudio ? `[a${i}]` : '')).join('');
  parts.push(`${ins}concat=n=${segs.length}:v=1:a=${hasAudio ? 1 : 0}[v]${hasAudio ? '[a]' : ''}`);
  return parts.join(';');
}

async function renderClip(job, clip) {
  const src = path.join(DATA, job.id, job.srcName);
  const out = path.join(DATA, job.id, `${clip.id}.mp4`);
  const filter = buildFilter(clip.segments, clip, job.meta.hasAudio, job.meta.width, job.meta.height);
  const args = ['-y', '-i', src, '-filter_complex', filter, '-map', '[v]'];
  if (job.meta.hasAudio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '160k');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
  const r = await run(args);
  if (r.code !== 0) throw new Error('ffmpeg 轉檔失敗：' + r.err.slice(-300));
  clip.duration = clip.segments.reduce((a, s) => a + (s.end - s.start), 0);
  clip.version = (clip.version || 0) + 1;
  clip.qa = await qaCheck(out, clip);
  clip.approved = false;
}

// 自動檢查：閃黑、聲音中斷、長度
async function qaCheck(file, clip) {
  const r = await run(['-i', file, '-vf', 'blackdetect=d=0.12:pix_th=0.08', '-af', 'silencedetect=n=-48dB:d=1.2', '-f', 'null', '-']);
  const black = [...r.err.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)].map(m => ({ a: +m[1], b: +m[2] }));
  const silent = [...r.err.matchAll(/silence_start:\s*([\d.]+)/g)].map(m => +m[1]);
  const dur = clip.duration;
  const issues = [];
  if (dur < 30) issues.push({ level: 'warn', text: `長度 ${dur.toFixed(1)} 秒，低於 30 秒` });
  if (dur > 60.5) issues.push({ level: 'warn', text: `長度 ${dur.toFixed(1)} 秒，超過 1 分鐘` });
  black.forEach(b => issues.push({ level: 'bad', text: `偵測到閃黑 ${b.a.toFixed(1)}–${b.b.toFixed(1)} 秒` }));
  silent.forEach(t => issues.push({ level: 'warn', text: `聲音中斷（${t.toFixed(1)} 秒起超過 1.2 秒無聲）` }));
  return { issues, ok: issues.length === 0 };
}

async function makeProxy(job, src) {
  const out = path.join(DATA, job.id, 'proxy.mp4');
  await run(['-y', '-i', src, '-vf', 'scale=-2:360', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', out]);
}

// ---------- 主流程 ----------
async function pipeline(job) {
  const src = path.join(DATA, job.id, job.srcName);
  try {
    setStep(job, 1, 'done', '已上傳 ' + job.originalName);
    setStep(job, 2, 'run', '解析聲音與節奏…');
    job.meta = await probe(src);
    if (!job.meta.duration) throw new Error('讀不到影片長度，檔案可能損毀或格式不支援');
    log(job, `影片 ${fmt(job.meta.duration)}，${job.meta.width}×${job.meta.height}`);
    const proxyP = makeProxy(job, src).then(() => emit(job, { type: 'proxy' }));
    const rms = await analyzeAudio(src);
    const maxR = percentile(rms, 0.995) || 1;
    const bars = 360, step = Math.max(1, Math.floor(rms.length / bars));
    job.wave = Array.from({ length: bars }, (_, i) => {
      const sl = rms.slice(i * step, (i + 1) * step);
      return +(Math.min(1, Math.max(...(sl.length ? sl : [0])) / maxR)).toFixed(3);
    });
    emit(job, { type: 'wave', wave: job.wave, duration: job.meta.duration });

    let transcript = null;
    if (HAS_WHISPER) {
      try { transcript = await transcribe(job, src); job.transcript = transcript; setStep(job, 2, 'done', `逐字稿 ${transcript.length} 段（Whisper）`); }
      catch (e) { log(job, '⚠ ' + e.message); setStep(job, 2, 'done', '逐字稿失敗，改用聲音分析'); }
    } else setStep(job, 2, 'done', '聲音節奏分析完成');

    setStep(job, 3, 'run', '尋找亮點…');
    let picks = null;
    if (transcript?.length && HAS_CLAUDE) {
      try {
        picks = (await claudePick(transcript, job.opts)).map(h => ({ ...h, segments: h.segments.map(s => ({ start: +s.start, end: +s.end })).filter(s => s.end > s.start) })).filter(h => h.segments.length);
        setStep(job, 3, 'done', `Claude 挑出 ${picks.length} 個亮點`);
      } catch (e) { log(job, '⚠ ' + e.message); }
    }
    if (!picks) {
      picks = heuristicHighlights(rms, job.meta.duration, job.opts);
      setStep(job, 3, 'done', `聲音能量挑出 ${picks.length} 個亮點`);
    }
    if (!picks.length) throw new Error('找不到符合長度的亮點，請調整長度範圍或換一支影片');

    job.clips = picks.map((h, i) => ({
      id: 'c' + (i + 1), title: h.title, reason: h.reason, risk: h.risk || '', segments: h.segments,
      mode: job.opts.mode, focus: 0.5, status: 'queued', version: 0, approved: false,
    }));
    emit(job, { type: 'clips', clips: job.clips });

    setStep(job, 4, 'run', `0 / ${job.clips.length}`);
    let done = 0;
    for (const c of job.clips) {
      c.status = 'rendering'; emit(job, { type: 'clip', clip: c });
      try { await renderClip(job, c); c.status = 'ready'; } catch (e) { c.status = 'error'; c.error = e.message; log(job, '⚠ ' + e.message); }
      done++;
      setStep(job, 4, 'run', `${done} / ${job.clips.length}`);
      emit(job, { type: 'clip', clip: c });
    }
    setStep(job, 4, 'done', `${job.clips.filter(c => c.status === 'ready').length} 支完成`);
    setStep(job, 5, 'done', '自動檢查完成，等你檢核');
    await proxyP;
    job.status = 'ready';
    setStep(job, 6, 'wait', '請逐支檢核後放行');
    emit(job, { type: 'ready' });
  } catch (e) {
    job.status = 'error'; job.error = e.message;
    emit(job, { type: 'error', message: e.message });
  }
  save(job);
}

// ---------- API ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, f, cb) => { req.jobId = crypto.randomBytes(5).toString('hex'); const d = path.join(DATA, req.jobId); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename: (req, f, cb) => cb(null, 'source' + path.extname(f.originalname).toLowerCase()),
  }),
  limits: { fileSize: 8 * 1024 ** 3 },
});

app.get('/api/status', (req, res) => res.json({ whisper: HAS_WHISPER, claude: HAS_CLAUDE, model: CLAUDE_MODEL }));

app.post('/api/upload', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '沒有收到檔案' });
  const b = req.body;
  const minLen = Math.max(10, +b.minLen || 30), maxLen = Math.max(minLen + 5, +b.maxLen || 60);
  const job = {
    id: req.jobId, srcName: req.file.filename, originalName: Buffer.from(req.file.originalname, 'latin1').toString('utf8'),
    opts: { count: Math.min(10, Math.max(1, +b.count || 4)), minLen, maxLen, mode: b.mode === 'blur' ? 'blur' : 'crop' },
    steps: {}, log: [], clips: [], status: 'running', created: Date.now(),
  };
  jobs.set(job.id, job);
  res.json({ id: job.id });
  pipeline(job);
});

app.get('/api/jobs/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify({ type: 'snapshot', job })}\n\n`);
  if (!listeners.has(job.id)) listeners.set(job.id, []);
  listeners.get(job.id).push(res);
  req.on('close', () => listeners.set(job.id, listeners.get(job.id).filter(r => r !== res)));
});

app.get('/media/:id/:file', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  const f = req.params.file;
  if (!/^(proxy|c\d+)\.mp4$/.test(f)) return res.status(404).end();
  if (req.query.download) {
    const c = job.clips.find(c => c.id + '.mp4' === f);
    if (!c?.approved) return res.status(403).send('尚未通過人工檢核，不能下載');
    return res.download(path.join(DATA, job.id, f), `${job.originalName.replace(/\.[^.]+$/, '')}_短影音_${c.id}.mp4`);
  }
  res.sendFile(path.join(DATA, job.id, f));
});

app.post('/api/jobs/:id/clips/:cid/render', async (req, res) => {
  const job = jobs.get(req.params.id);
  const c = job?.clips.find(c => c.id === req.params.cid);
  if (!c) return res.status(404).json({ error: 'not found' });
  const { segments, focus, mode } = req.body;
  if (Array.isArray(segments) && segments.length) {
    c.segments = segments.map(s => ({ start: Math.max(0, +s.start), end: Math.min(job.meta.duration, +s.end) })).filter(s => s.end - s.start >= 1);
  }
  if (typeof focus === 'number') c.focus = focus;
  if (mode === 'crop' || mode === 'blur') c.mode = mode;
  c.status = 'rendering'; emit(job, { type: 'clip', clip: c });
  res.json({ ok: true });
  try { await renderClip(job, c); c.status = 'ready'; } catch (e) { c.status = 'error'; c.error = e.message; }
  emit(job, { type: 'clip', clip: c });
  save(job);
});

// 人工檢核放行：7 項檢核表全勾 + 檢核人具名才算數
app.post('/api/jobs/:id/clips/:cid/approve', (req, res) => {
  const job = jobs.get(req.params.id);
  const c = job?.clips.find(c => c.id === req.params.cid);
  if (!c) return res.status(404).json({ error: 'not found' });
  if (c.status !== 'ready') return res.status(409).json({ error: '成片還在輸出，請等完成再檢核' });
  const { checks, reviewer, result } = req.body;
  if (result === 'reject') { c.approved = false; c.review = { reviewer, result: 'reject', at: new Date().toISOString() }; save(job); emit(job, { type: 'clip', clip: c }); return res.json({ ok: true }); }
  if (!reviewer?.trim() || !Array.isArray(checks) || checks.length !== 7 || !checks.every(Boolean)) return res.status(400).json({ error: '檢核表要全部勾選並簽名才能放行' });
  c.approved = true;
  c.review = { reviewer: reviewer.trim(), result: 'approve', checks, at: new Date().toISOString() };
  fs.appendFileSync(path.join(DATA, job.id, 'review-log.jsonl'), JSON.stringify({ clip: c.id, title: c.title, segments: c.segments, ...c.review }) + '\n');
  save(job);
  emit(job, { type: 'clip', clip: c });
  res.json({ ok: true });
});

// 重啟後載回舊作業（還沒跑完的標為中斷）
for (const d of fs.readdirSync(DATA)) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA, d, 'job.json'), 'utf8'));
    if (j.status === 'running') { j.status = 'error'; j.error = '伺服器重啟，作業中斷'; }
    jobs.set(j.id, j);
  } catch {}
}

const PORT = process.env.PORT || 3939;
app.listen(PORT, () => console.log(`\n  ✦ EMA Shorts Studio  →  http://localhost:${PORT}\n    Whisper: ${HAS_WHISPER ? 'ON' : 'off'}   Claude: ${HAS_CLAUDE ? 'ON' : 'off'}\n`));
