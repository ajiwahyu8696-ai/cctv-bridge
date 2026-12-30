const express = require('express');
const cors = require('cors');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'HEAD', 'OPTIONS'], allowedHeaders: '*' }));
app.options('*', cors());

const PORT = process.env.PORT || 8080;
const CACHE_DIR = path.join('/tmp', 'hls_cache');
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
const activeWorkers = new Map();

app.get('/', (req, res) => res.send('CCTV Bridge Cloud + WS Aktif!'));

// 1. Jalur Proxy HLS (.m3u8 & .ts)
app.get('/proxy', async (req, res) => {
  const targetUrl = req.query.url;
  const refUrl = req.query.ref || 'https://cctvnusantara.com/';
  if (!targetUrl) return res.status(400).send('URL wajib diisi');
  try {
    const response = await fetch(targetUrl, {
      rejectUnauthorized: false, headers: { 'Origin': 'https://cctv-stasiun.kemenhub.go.id', 'Referer': 'https://cctv-stasiun.kemenhub.go.id/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
    });
    const contentType = response.headers.get('content-type') || '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (targetUrl.includes('.m3u8') || contentType.includes('mpegurl')) {
      let text = await response.text();
      const baseUrl = response.url;
      const host = req.get('x-forwarded-host') || 'bug-free-giggle-9669vr76xwpw3p79x-8080.app.github.dev';
      const proto = (host.includes('127.0.0.1') || host.includes('localhost')) ? 'http' : 'https';
      const proxyBase = `${proto}://${host}/proxy?ref=${encodeURIComponent(refUrl)}&url=`;
      text = text.split('\n').map(line => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) {
          return t.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${proxyBase}${encodeURIComponent(new URL(uri, baseUrl).href)}"`);
        }
        return `${proxyBase}${encodeURIComponent(new URL(t, baseUrl).href)}`;
      }).join('\n');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(text);
    }
    res.setHeader('Content-Type', contentType || 'video/mp2t');
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    res.status(502).send('Proxy Error: ' + err.message);
  }
});

// 2. Jalur Ringan /lite (FFmpeg 540p)
app.use('/hls-lite', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const parts = req.path.split('/').filter(Boolean);
  if (parts[0] && activeWorkers.has(parts[0])) activeWorkers.get(parts[0]).lastAccess = Date.now();
  next();
}, express.static(CACHE_DIR));

app.get('/lite', (req, res) => {
  const targetUrl = req.query.url;
  const refUrl = req.query.ref || 'https://cctvnusantara.com/';
  if (!targetUrl) return res.status(400).send('URL wajib diisi');
  const camKey = 'cam_' + Buffer.from(targetUrl).toString('base64url').slice(-12);
  const camDir = path.join(CACHE_DIR, camKey);
  const m3u8File = path.join(camDir, 'index.m3u8');

  if (!activeWorkers.has(camKey)) {
    fs.rmSync(camDir, { recursive: true, force: true });
    fs.mkdirSync(camDir, { recursive: true });
    const inputUrl = `http://127.0.0.1:${PORT}/proxy?url=${encodeURIComponent(targetUrl)}&ref=${encodeURIComponent(refUrl)}`;
    const ff = spawn('ffmpeg', [
      '-loglevel', 'error', '-re', '-i', inputUrl,
      '-vf', 'scale=-2:540,format=yuv420p', '-r', '15', '-g', '30',
      '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '29',
      '-an', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '4', '-hls_flags', 'delete_segments+append_list',
      '-hls_segment_filename', path.join(camDir, 'seg_%03d.ts'), m3u8File
    ]);
    ff.stderr.on('data', d => console.error('[FFMPEG]', d.toString().trim()));
    ff.on('exit', () => activeWorkers.delete(camKey));
    activeWorkers.set(camKey, { ff, lastAccess: Date.now() });
  } else {
    activeWorkers.get(camKey).lastAccess = Date.now();
  }

  let waited = 0;
  const timer = setInterval(() => {
    waited += 300;
    if (fs.existsSync(m3u8File)) {
      clearInterval(timer);
      const host = req.get('x-forwarded-host') || 'bug-free-giggle-9669vr76xwpw3p79x-8080.app.github.dev';
      const proto = (host.includes('127.0.0.1') || host.includes('localhost')) ? 'http' : 'https';
      const m3u8 = fs.readFileSync(m3u8File, 'utf8').replace(/^(seg_.*\.ts)$/gm, `${proto}://${host}/hls-lite/${camKey}/$1`);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(m3u8);
    } else if (waited >= 12000) {
      clearInterval(timer);
      res.status(504).send('Timeout menunggu FFmpeg');
    }
  }, 300);
});

setInterval(() => {
  const now = Date.now();
  for (const [k, w] of activeWorkers.entries()) {
    if (now - w.lastAccess > 30000) { w.ff.kill('SIGKILL'); activeWorkers.delete(k); }
  }
}, 5000);


// 4. Jalur YouTube Live (/yt)
app.get('/yt', (req, res) => {
  const ytUrl = req.query.url;
  if (!ytUrl) return res.status(400).send('URL YouTube wajib diisi');
  const camKey = 'yt_' + Buffer.from(ytUrl).toString('base64url').slice(-12);
  const camDir = path.join(CACHE_DIR, camKey);
  const m3u8File = path.join(camDir, 'index.m3u8');

  if (!activeWorkers.has(camKey)) {
    fs.rmSync(camDir, { recursive: true, force: true });
    fs.mkdirSync(camDir, { recursive: true });
    const cmd = `./yt-dlp --cookies cookies.txt --no-warnings -f "best[height<=540]/best" -g "${ytUrl.replace(/"/g, '')}" | head -n 1 | xargs -I {} ffmpeg -loglevel error -re -i "{}" -vf "scale=-2:540,format=yuv420p" -r 15 -g 30 -c:v libx264 -profile:v baseline -preset ultrafast -tune zerolatency -crf 29 -an -f hls -hls_time 2 -hls_list_size 4 -hls_flags delete_segments+append_list -hls_segment_filename "${path.join(camDir, 'seg_%03d.ts')}" "${m3u8File}"`;
    const ff = spawn('bash', ['-c', cmd]);
    ff.stderr.on('data', d => console.error('[YT-ERR]', d.toString().trim()));
    ff.on('exit', () => activeWorkers.delete(camKey));
    activeWorkers.set(camKey, { ff, lastAccess: Date.now() });
  } else {
    activeWorkers.get(camKey).lastAccess = Date.now();
  }

  let waited = 0;
  const timer = setInterval(() => {
    waited += 300;
    if (fs.existsSync(m3u8File)) {
      clearInterval(timer);
      const host = req.get('x-forwarded-host') || 'bug-free-giggle-9669vr76xwpw3p79x-8080.app.github.dev';
      const proto = (host.includes('127.0.0.1') || host.includes('localhost')) ? 'http' : 'https';
      const m3u8 = fs.readFileSync(m3u8File, 'utf8').replace(/^(seg_.*\.ts)$/gm, `${proto}://${host}/hls-lite/${camKey}/$1`);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(m3u8);
    } else if (waited >= 15000) {
      clearInterval(timer);
      res.status(504).send('Timeout menunggu YouTube Live');
    }
  }, 300);
});

// 3. Jalur WebSocket go2rtc Kemenhub
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (clientWs, req) => {
  const reqUrl = new URL(req.url, 'http://localhost');
  const src = reqUrl.searchParams.get('src');
  let targetWsUrl = reqUrl.searchParams.get('target');
  if (!targetWsUrl && src) {
    targetWsUrl = 'wss://cctv-stasiun.kemenhub.go.id/api/ws?src=' + encodeURIComponent(src);
  }
  if (!targetWsUrl) return clientWs.close();

  const remoteWs = new WebSocket(targetWsUrl, {
    headers: {
      'Origin': 'https://cctv-stasiun.kemenhub.go.id',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  });

  remoteWs.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
  });
  clientWs.on('message', (data, isBinary) => {
    if (remoteWs.readyState === WebSocket.OPEN) remoteWs.send(data, { binary: isBinary });
  });
  remoteWs.on('close', () => clientWs.close());
  clientWs.on('close', () => remoteWs.close());
  remoteWs.on('error', (e) => { console.error('[WS-ERR]', e.message); clientWs.close(); });
  clientWs.on('error', () => remoteWs.close());
});

server.listen(PORT, '0.0.0.0', () => console.log(`Cloud CCTV Bridge + WS jalan di port ${PORT}`));
