import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';

const app = express();
const PORT = process.env.PORT || 3000;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY || '8c5ef179651ef63e3f77d683b7885fc5847e26df';
const DEEPGRAM_MODEL = process.env.DEEPGRAM_MODEL || 'aura-2-orion-en';

const publicDir = path.join(process.cwd(), 'public');
const avatarDir = path.join(publicDir, 'avatar');
const audioDir = path.join(publicDir, 'audio');
fs.mkdirSync(avatarDir, { recursive: true });
fs.mkdirSync(audioDir, { recursive: true });

app.use(express.json());
app.use(express.static(publicDir));

const avatarStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, avatarDir),
  filename: (_req, file, cb) => {
    const safeName = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '');
    cb(null, safeName);
  }
});

const audioStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, audioDir),
  filename: (_req, file, cb) => {
    const safeName = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '');
    cb(null, safeName || `clip-${Date.now()}.webm`);
  }
});

const uploadAvatar = multer({ storage: avatarStorage });
const uploadAudio = multer({ storage: audioStorage });

function rebuildAvatarManifest() {
  const files = fs
    .readdirSync(avatarDir)
    .filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
    .sort();

  const manifest = {
    version: Date.now().toString(),
    assets: files.map((f) => `/avatar/${f}`)
  };

  fs.writeFileSync(
    path.join(avatarDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2)
  );
  return manifest;
}

function getAudioClips() {
  return fs
    .readdirSync(audioDir)
    .filter((f) => /\.(webm|mp3|wav|ogg)$/i.test(f))
    .sort()
    .map((f) => ({
      name: f.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' '),
      url: `/audio/${f}`
    }));
}

app.get('/api/audio/list', (_req, res) => {
  res.json({ clips: getAudioClips() });
});

app.post('/api/avatar/upload', uploadAvatar.single('frame'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image received' });
  const manifest = rebuildAvatarManifest();
  res.json({ ok: true, file: `/avatar/${req.file.filename}`, manifest });
});

app.post('/api/audio/upload', uploadAudio.single('clip'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio received' });
  res.json({ ok: true, file: `/audio/${req.file.filename}`, clips: getAudioClips() });
});

app.post('/api/tts', async (req, res) => {
  const text = (req.body && req.body.text ? String(req.body.text) : '').trim();
  if (!text) return res.status(400).json({ error: 'Missing text' });

  if (!DEEPGRAM_API_KEY) {
    return res.json({ fallback: 'speechSynthesis', text });
  }

  try {
    const upstream = await fetch(
      `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(DEEPGRAM_MODEL)}&encoding=mp3`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${DEEPGRAM_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ text })
      }
    );

    if (!upstream.ok) {
      const errBody = await upstream.text();
      console.error('Deepgram TTS error:', upstream.status, errBody);
      return res.status(502).json({ error: 'Deepgram TTS failed' });
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buffer);
  } catch (err) {
    console.error('TTS request failed:', err);
    res.status(500).json({ error: 'TTS server error' });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let nextId = 1;
const clients = new Map();

function broadcastHostState() {
  const waiting = [];
  for (const [id, c] of clients.entries()) {
    if (c.role === 'guest' && !c.admitted) waiting.push(id);
  }
  for (const [, c] of clients.entries()) {
    if (c.role === 'host' && c.ws.readyState === 1) {
      c.ws.send(JSON.stringify({ type: 'waiting-list', waiting }));
    }
  }
}

wss.on('connection', (ws) => {
  const id = String(nextId++);
  clients.set(id, { ws, role: 'guest', admitted: false });
  ws.send(JSON.stringify({ type: 'welcome', id }));

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'register-host') {
      clients.set(id, { ws, role: 'host', admitted: true });
      broadcastHostState();
      return;
    }

    if (msg.type === 'admit' && msg.targetId) {
      const target = clients.get(String(msg.targetId));
      if (target && target.ws.readyState === 1) {
        target.admitted = true;
        target.ws.send(JSON.stringify({
          type: 'admitted',
          manifestUrl: '/avatar/manifest.json'
        }));
      }
      broadcastHostState();
      return;
    }

    for (const [peerId, c] of clients.entries()) {
      if (peerId !== id && c.admitted && c.ws.readyState === 1) {
        c.ws.send(JSON.stringify({ ...msg, from: id }));
      }
    }
  });

  ws.on('close', () => {
    clients.delete(id);
    broadcastHostState();
  });
});

server.listen(PORT, () => {
  console.log(`Mojo pitch server running at http://localhost:${PORT}`);
});
