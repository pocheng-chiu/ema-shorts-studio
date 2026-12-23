// 瀏覽器端剪輯引擎：ffmpeg.wasm（單執行緒版，GitHub Pages 不需特殊標頭）
// 影片只在你的電腦裡處理，不會上傳到任何伺服器。
import { FFmpeg } from './vendor/ffmpeg/index.js';

const FR = 0.25; // 聲音分析視窗（秒）
const fmt = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const percentile = (arr, p) => { const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))] ?? 0; };

/* ---------- 亮點分析（純計算）---------- */
function findPauses(rms) {
  const thr = Math.max(percentile(rms, 0.2) * 1.6, 0.004);
  const pauses = []; let st = -1;
  rms.forEach((v, i) => {
    if (v < thr) { if (st < 0) st = i; }
    else if (st >= 0) { if ((i - st) * FR >= 0.35) pauses.push({ a: st * FR, b: i * FR }); st = -1; }
  });
  return { thr, pauses };
}

function pickHighlights(rms, duration, { count, minLen, maxLen }) {
  const { thr, pauses } = findPauses(rms);
  const cuts = [0, ...pauses.map(p => (p.a + p.b) / 2), duration];
  const maxR = percentile(rms, 0.98) || 1;
  const norm = v => Math.min(1, v / maxR);
  const target = (minLen + maxLen) / 2;
  const cands = [];
  for (const s of cuts) {
    let best = null;
    for (const e of cuts) {
      const L = e - s;
      if (L < minLen || L > maxLen) continue;
      if (best == null || Math.abs(L - target) < Math.abs(best - s - target)) best = e;
    }
    if (best == null) continue;
    const i0 = Math.floor(s / FR), i1 = Math.floor(best / FR);
    const seg = rms.slice(i0, i1);
    if (seg.length < 4) continue;
    const mean = seg.reduce((a, b) => a + b, 0) / seg.length;
    const sd = Math.sqrt(seg.reduce((a, b) => a + (b - mean) ** 2, 0) / seg.length);
    const speech = seg.filter(v => v > thr).length / seg.length;
    const h = rms.slice(i0, i0 + 12);
    const hook = h.reduce((a, b) => a + b, 0) / Math.max(1, h.length);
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
    };
  });
}

/* ---------- 引擎 ---------- */
export class Engine {
  constructor(emit) { this.emit = emit; this.ff = null; this.logs = []; this.chain = Promise.resolve(); this.job = null; }

  async load() {
    if (this.ff) return;
    const ff = new FFmpeg();
    ff.on('log', ({ message }) => this.logs.push(message));
    ff.on('progress', ({ progress }) => this.onProgress?.(progress));
    const base = new URL('./vendor/core/', location.href).href;
    await ff.load({ coreURL: base + 'ffmpeg-core.js', wasmURL: base + 'ffmpeg-core.wasm' });
    this.ff = ff;
  }
  async exec(args) { this.logs = []; const code = await this.ff.exec(args); return { code, log: this.logs.join('\n') }; }
  queue(fn) { const p = this.chain.then(fn); this.chain = p.catch(() => { }); return p; }
  step(n, status, detail = '') { this.emit({ type: 'step', step: n, status, detail }); }
  say(text) { this.emit({ type: 'log', text }); }

  async run(file, opts) {
    return this.queue(() => this._run(file, opts));
  }

  async _run(file, opts) {
    const job = this.job = {
      originalName: file.name, opts, steps: {}, clips: [], status: 'running',
      srcUrl: URL.createObjectURL(file),
    };
    try {
      this.step(1, 'done', file.name);
      this.step(2, 'run', '載入剪輯引擎…（首次約 35MB）');
      this.say('載入 ffmpeg.wasm 剪輯引擎，之後會被瀏覽器快取');
      await this.load();

      // 以掛載方式讀檔，不把整支影片複製進記憶體
      const ext = (file.name.match(/\.[a-z0-9]+$/i) || ['.mp4'])[0].toLowerCase();
      const name = 'source' + ext;
      this.inPath = '/in/' + name;
      try { await this.ff.unmount('/in'); } catch { }
      await this.ff.createDir('/in').catch(() => { });
      await this.ff.mount('WORKERFS', { files: [new File([file], name)] }, '/in');

      this.step(2, 'run', '讀取影片資訊…');
      const { log } = await this.exec(['-i', this.inPath]);
      const d = log.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
      const v = log.match(/Stream #.*Video:.*?,\s*(\d{2,5})x(\d{2,5})/);
      job.meta = {
        duration: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0,
        width: v ? +v[1] : 0, height: v ? +v[2] : 0,
        hasAudio: /Stream #.*Audio:/.test(log),
      };
      if (!job.meta.duration || !job.meta.width) throw new Error('讀不到影片資訊，檔案可能損毀或格式不支援');
      this.say(`影片 ${fmt(job.meta.duration)}，${job.meta.width}×${job.meta.height}`);
      if (!job.meta.hasAudio) throw new Error('這支影片沒有聲音，無法分析亮點');

      this.step(2, 'run', '解析聲音與節奏…');
      this.onProgress = p => this.step(2, 'run', `解析聲音 ${Math.round(Math.min(1, p) * 100)}%`);
      await this.exec(['-i', this.inPath, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '/a.raw']);
      this.onProgress = null;
      const raw = await this.ff.readFile('/a.raw'); await this.ff.deleteFile('/a.raw');
      const pcm = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength - (raw.byteLength % 2)));
      const per = Math.floor(8000 * FR), rms = [];
      for (let i = 0; i + per <= pcm.length; i += per) {
        let s = 0; for (let j = 0; j < per; j++) { const x = pcm[i + j] / 32768; s += x * x; }
        rms.push(Math.sqrt(s / per));
      }
      const maxR = percentile(rms, 0.995) || 1, bars = 360, stp = Math.max(1, Math.floor(rms.length / bars));
      job.wave = Array.from({ length: bars }, (_, i) => {
        const sl = rms.slice(i * stp, (i + 1) * stp);
        return +(Math.min(1, Math.max(0, ...sl) / maxR)).toFixed(3);
      });
      this.emit({ type: 'wave', wave: job.wave, duration: job.meta.duration });
      this.step(2, 'done', '聲音節奏分析完成');

      this.step(3, 'run', '尋找亮點…');
      const picks = pickHighlights(rms, job.meta.duration, opts);
      if (!picks.length) throw new Error('找不到符合長度的亮點，請調整長度範圍或換一支影片');
      this.step(3, 'done', `聲音能量挑出 ${picks.length} 個亮點`);
      job.clips = picks.map((h, i) => ({
        id: 'c' + (i + 1), ...h, mode: opts.mode, focus: 0.5, status: 'queued', version: 0, approved: false,
      }));
      this.emit({ type: 'clips', clips: job.clips });

      this.step(4, 'run', `0 / ${job.clips.length}`);
      let n = 0;
      for (const c of job.clips) {
        c.status = 'rendering'; this.emit({ type: 'clip', clip: c });
        this.onProgress = p => this.step(4, 'run', `${n} / ${job.clips.length}　目前這支 ${Math.round(Math.min(1, p) * 100)}%`);
        try { await this._render(c); c.status = 'ready'; } catch (e) { c.status = 'error'; c.error = e.message; this.say('⚠ ' + e.message); }
        this.onProgress = null; n++;
        this.step(4, 'run', `${n} / ${job.clips.length}`);
        this.emit({ type: 'clip', clip: c });
      }
      this.step(4, 'done', `${job.clips.filter(c => c.status === 'ready').length} 支完成`);
      this.step(5, 'done', '自動檢查完成，等你檢核');
      job.status = 'ready';
      this.step(6, 'wait', '請逐支檢核後放行');
      this.emit({ type: 'ready', job });
    } catch (e) {
      console.error(e);
      job.status = 'error';
      this.emit({ type: 'error', message: e.message || String(e) });
    }
  }

  // 重新輸出一支（給調整後使用）
  render(clip) { return this.queue(async () => { try { await this._render(clip); clip.status = 'ready'; } catch (e) { clip.status = 'error'; clip.error = e.message; } this.emit({ type: 'clip', clip }); }); }

  async _render(clip) {
    const job = this.job, { hasAudio } = job.meta;
    const [W, H] = job.opts.res === 1080 ? [1080, 1920] : [720, 1280];
    const segs = clip.segments, f = Math.min(1, Math.max(0, clip.focus));
    const parts = [];
    segs.forEach((s, i) => {
      const d = s.end - s.start;
      let v = `[${i}:v]setpts=PTS-STARTPTS`;
      if (clip.mode === 'blur') {
        v += `,split[bg${i}][fg${i}];[bg${i}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=30:5,eq=brightness=-0.08[b${i}];` +
          `[fg${i}]scale=${W}:-2:force_original_aspect_ratio=decrease[f${i}];[b${i}][f${i}]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30[v${i}]`;
      } else {
        v += `,crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*${f}':y='(ih-oh)/2',scale=${W}:${H},setsar=1,fps=30[v${i}]`;
      }
      parts.push(v);
      if (hasAudio) parts.push(`[${i}:a]asetpts=PTS-STARTPTS,afade=t=in:d=0.04,afade=t=out:st=${Math.max(0, d - 0.06).toFixed(3)}:d=0.06[a${i}]`);
    });
    parts.push(segs.map((_, i) => `[v${i}]` + (hasAudio ? `[a${i}]` : '')).join('') + `concat=n=${segs.length}:v=1:a=${hasAudio ? 1 : 0}[v]${hasAudio ? '[a]' : ''}`);

    const out = `/${clip.id}.mp4`;
    // -ss/-t 放在 -i 前面：直接跳到片段，只解碼需要的部分，速度快很多
    const args = ['-y', ...segs.flatMap(s => ['-ss', String(s.start), '-t', String(s.end - s.start), '-i', this.inPath]),
      '-filter_complex', parts.join(';'), '-map', '[v]'];
    if (hasAudio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '128k');
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
    const r = await this.exec(args);
    if (r.code !== 0) throw new Error('轉檔失敗：' + r.log.slice(-200));

    clip.duration = segs.reduce((a, s) => a + (s.end - s.start), 0);
    const data = await this.ff.readFile(out);
    if (clip.url) URL.revokeObjectURL(clip.url);
    clip.url = URL.createObjectURL(new Blob([data.buffer], { type: 'video/mp4' }));
    clip.version = (clip.version || 0) + 1;
    clip.approved = false; clip.review = null;
    clip.qa = await this._qa(out, clip);
    await this.ff.deleteFile(out);
  }

  // 自動檢查：閃黑、聲音中斷、長度
  async _qa(file, clip) {
    const r = await this.exec(['-i', file, '-vf', 'scale=160:-2,blackdetect=d=0.12:pix_th=0.08', '-af', 'silencedetect=n=-48dB:d=1.2', '-f', 'null', '-']);
    const black = [...r.log.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)].map(m => ({ a: +m[1], b: +m[2] }));
    const silent = [...r.log.matchAll(/silence_start:\s*([\d.]+)/g)].map(m => +m[1]);
    const dur = clip.duration, issues = [];
    if (dur < 30) issues.push({ level: 'warn', text: `長度 ${dur.toFixed(1)} 秒，低於 30 秒` });
    if (dur > 60.5) issues.push({ level: 'warn', text: `長度 ${dur.toFixed(1)} 秒，超過 1 分鐘` });
    black.forEach(b => issues.push({ level: 'bad', text: `偵測到閃黑 ${b.a.toFixed(1)}–${b.b.toFixed(1)} 秒` }));
    silent.forEach(t => issues.push({ level: 'warn', text: `聲音中斷（${t.toFixed(1)} 秒起超過 1.2 秒無聲）` }));
    return { issues, ok: issues.length === 0 };
  }
}
