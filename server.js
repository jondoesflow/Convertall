const express = require('express');
const multer = require('multer');
const ffmpegPath = require('ffmpeg-static');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TMP_DIR = path.join(__dirname, 'tmp');
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const JOB_TTL_MS = 30 * 60 * 1000;

fs.mkdirSync(TMP_DIR, { recursive: true });

const FORMATS = {
  mp4:  { ext: 'mp4',  kind: 'video', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'] },
  webm: { ext: 'webm', kind: 'video', args: ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-c:a', 'libopus'] },
  mkv:  { ext: 'mkv',  kind: 'video', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac'] },
  mov:  { ext: 'mov',  kind: 'video', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac'] },
  avi:  { ext: 'avi',  kind: 'video', args: ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'libmp3lame', '-q:a', '4'] },
  flv:  { ext: 'flv',  kind: 'video', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-ar', '44100'] },
  ogv:  { ext: 'ogv',  kind: 'video', args: ['-c:v', 'libtheora', '-q:v', '7', '-c:a', 'libvorbis', '-q:a', '4'] },
  wmv:  { ext: 'wmv',  kind: 'video', args: ['-c:v', 'wmv2', '-b:v', '1024k', '-c:a', 'wmav2'] },
  gif:  { ext: 'gif',  kind: 'video', args: ['-vf', 'fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse'] },
  mp3:  { ext: 'mp3',  kind: 'audio', args: ['-vn', '-c:a', 'libmp3lame', '-q:a', '2'] },
  wav:  { ext: 'wav',  kind: 'audio', args: ['-vn', '-c:a', 'pcm_s16le'] },
};

const jobs = new Map();

const safeUnlink = (p) => { if (p) fs.promises.unlink(p).catch(() => {}); };

function cleanupJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  safeUnlink(job.inputPath);
  safeUnlink(job.outputPath);
  jobs.delete(jobId);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) cleanupJob(id);
  }
}, 60 * 1000).unref();

const upload = multer({
  storage: multer.diskStorage({
    destination: TMP_DIR,
    filename: (_req, file, cb) => {
      const id = crypto.randomBytes(12).toString('hex');
      const ext = path.extname(file.originalname) || '';
      cb(null, `in_${id}${ext}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/upload', (req, res) => {
  upload.single('video')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? `File exceeds the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit.`
        : err.message || 'Upload failed.';
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    const jobId = crypto.randomBytes(12).toString('hex');
    jobs.set(jobId, {
      inputPath: req.file.path,
      originalName: req.file.originalname,
      createdAt: Date.now(),
      status: 'uploaded',
    });
    res.json({ jobId, originalName: req.file.originalname, size: req.file.size });
  });
});

function parseTimeToSeconds(hms) {
  const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(hms);
  if (!m) return 0;
  return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
}

app.get('/api/convert', (req, res) => {
  const { jobId, format } = req.query;
  const job = jobs.get(jobId);
  const fmt = FORMATS[format];

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  if (!job) { send('error', { message: 'Unknown job.' }); return res.end(); }
  if (!fmt) { send('error', { message: 'Unsupported target format.' }); return res.end(); }

  const baseName = path.parse(job.originalName).name.replace(/[^\w.-]+/g, '_') || 'output';
  const outputName = `${baseName}.${fmt.ext}`;
  const outputPath = path.join(TMP_DIR, `out_${jobId}.${fmt.ext}`);
  job.outputPath = outputPath;
  job.outputName = outputName;
  job.status = 'converting';

  const args = ['-y', '-i', job.inputPath, ...fmt.args, outputPath];
  const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  let durationSec = 0;
  let stderrTail = '';
  let lastPercent = -1;

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000);

    if (!durationSec) {
      const d = /Duration:\s+(\d+:\d+:\d+\.\d+)/.exec(chunk);
      if (d) durationSec = parseTimeToSeconds(d[1]);
    }
    const t = /time=(\d+:\d+:\d+\.\d+)/.exec(chunk);
    if (t && durationSec > 0) {
      const cur = parseTimeToSeconds(t[1]);
      const pct = Math.max(0, Math.min(99, Math.floor((cur / durationSec) * 100)));
      if (pct !== lastPercent) {
        lastPercent = pct;
        send('progress', { percent: pct });
      }
    }
  });

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);

  let clientClosed = false;
  req.on('close', () => {
    clientClosed = true;
    clearInterval(heartbeat);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  });

  proc.on('error', (err) => {
    clearInterval(heartbeat);
    if (clientClosed) return;
    job.status = 'error';
    send('error', { message: `Failed to start ffmpeg: ${err.message}` });
    res.end();
  });

  proc.on('close', (code) => {
    clearInterval(heartbeat);
    if (clientClosed) return;
    if (code === 0) {
      job.status = 'done';
      send('progress', { percent: 100 });
      send('done', { downloadUrl: `/api/download/${jobId}` });
    } else {
      job.status = 'error';
      const tail = stderrTail.split('\n').slice(-6).join('\n').trim();
      send('error', { message: `Conversion failed (exit ${code}).${tail ? ' ' + tail : ''}` });
      safeUnlink(outputPath);
    }
    res.end();
  });
});

app.get('/api/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'done' || !job.outputPath) {
    return res.status(404).send('Not found or not ready.');
  }
  res.download(job.outputPath, job.outputName, (err) => {
    if (!err) cleanupJob(req.params.jobId);
  });
});

function shutdown() {
  for (const id of [...jobs.keys()]) cleanupJob(id);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

app.listen(PORT, () => {
  console.log(`Convertall listening on http://localhost:${PORT}`);
  console.log(`ffmpeg binary: ${ffmpegPath}`);
});
