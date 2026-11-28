const express = require('express');
const cors = require('cors');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());

const PORT = process.env.PORT || 8080;
const CACHE_DIR = path.join('/tmp', 'hls_cache');
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

const activeWorkers = new Map();

app.get('/', (req, res) => res.send('CCTV Bridge Cloud Aktif!'));

// 1. Jalur Proxy HLS (.m3u8 & .ts)
app.get('/proxy', async (req, res) => {
  const targetUrl = req.query.url;
  const refUrl = req.query.ref || 'https://cctvnusantara.com/';
  if (!targetUrl) return res.status(400).send('URL wajib diisi');

  try {
    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': refUrl,
        'Origin': new URL(refUrl).origin
      }
    });

    const contentType = response.headers.get('content-type') || '';
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (targetUrl.includes('.m3u8') || contentType.includes('mpegurl')) {
      let text = await response.text();
      const baseUrl = response.url;
      const proto = req.headers['x-forwarded-proto'] || req.protocol;
      const host = req.get('host');
      const proxyBase = `${proto}://${host}/proxy?ref=${encodeURIComponent(refUrl)}&url=`;

      text = text.split('\n').map(line => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          return trimmed.replace(/URI="([^"]+)"/g, (m, uri) => {
            const abs = new URL(uri, baseUrl).href;
            return `URI="${proxyBase}${encodeURIComponent(abs)}"`;
          });
        }
        const abs = new URL(trimmed, baseUrl).href;
        return `${proxyBase}${encodeURIComponent(abs)}`;
      }).join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(text);
    }

    res.setHeader('Content-Type', contentType || 'video/mp2t');
    const buffer = Buffer.from(await response.arrayBuffer());
    res.send(buffer);
  } catch (err) {
    res.status(502).send('Proxy Error: ' + err.message);
  }
});

// 2. Jalur Ringan /lite (FFmpeg Linux libx264 540p)
app.use('/hls-lite', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const parts = req.path.split('/').filter(Boolean);
  if (parts[0] && activeWorkers.has(parts[0])) {
    activeWorkers.get(parts[0]).lastAccess = Date.now();
  }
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

    const localProxyInput = `http://127.0.0.1:${PORT}/proxy?url=${encodeURIComponent(targetUrl)}&ref=${encodeURIComponent(refUrl)}`;
    console.log(`[HLS-LITE] Start ${camKey}`);

    const ff = spawn('ffmpeg', [
      '-loglevel', 'error',
      '-f', 'hls',
      '-extension_picky', '0',
      '-i', localProxyInput,
      '-vf', 'scale=-2:540,format=yuv420p',
      '-r', '15',
      '-g', '30',
      '-c:v', 'libx264',
      '-profile:v', 'baseline',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-crf', '29',
      '-an',
      '-f', 'hls',
      '-hls_time', '2',
      '-hls_list_size', '4',
      '-hls_flags', 'delete_segments+append_list',
      m3u8File
    ]);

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
      res.redirect(302, `/hls-lite/${camKey}/index.m3u8`);
    } else if (waited >= 10000) {
      clearInterval(timer);
      res.status(504).send('Timeout menunggu FFmpeg');
    }
  }, 300);
});

setInterval(() => {
  const now = Date.now();
  for (const [key, worker] of activeWorkers.entries()) {
    if (now - worker.lastAccess > 25000) {
      worker.ff.kill('SIGKILL');
      activeWorkers.delete(key);
    }
  }
}, 5000);

// 3. Jalur WebSocket go2rtc Kemenhub
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (clientWs, req) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
  let targetWsUrl = reqUrl.searchParams.get('target');
  if (!targetWsUrl && reqUrl.pathname.startsWith('/api/ws')) {
    targetWsUrl = `wss://cctv-stasiun.kemenhub.go.id${reqUrl.pathname}${reqUrl.search}`;
  }
  if (!targetWsUrl) return clientWs.close();

  const remoteWs = new WebSocket(targetWsUrl, {
    headers: {
      'Origin': new URL(targetWsUrl).origin.replace('wss://', 'https://'),
      'User-Agent': 'Mozilla/5.0'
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
  remoteWs.on('error', () => clientWs.close());
});

server.listen(PORT, '0.0.0.0', () => console.log(`Cloud CCTV Bridge jalan di port ${PORT}`));
