import http from 'http';
import path from 'path';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';

const app = express();
const PORT = process.env.PORT || 3000;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY || '';
const DEEPGRAM_TTS_MODEL = process.env.DEEPGRAM_TTS_MODEL || 'aura-2-orion-en';
const DEEPGRAM_STT_MODEL = process.env.DEEPGRAM_STT_MODEL || 'nova-3';

const publicDir = path.join(process.cwd(), 'public');

app.use(express.json({ limit: '10mb' }));
app.use(express.static(publicDir));

const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});

function normalizeRoom(code) {
  const cleaned = String(code || 'MOJO-ROOM')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  return cleaned || 'MOJO-ROOM';
}

app.post('/api/tts', async (req, res) => {
  const text = req.body && req.body.text ? String(req.body.text).trim() : '';
  if (!text) return res.status(400).json({ error: 'Missing text' });

  if (!DEEPGRAM_API_KEY) {
    return res.json({ fallback: 'speechSynthesis', text });
  }

  try {
    const upstream = await fetch(
      `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(DEEPGRAM_TTS_MODEL)}&encoding=mp3`,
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

app.post('/api/transcribe', uploadAudio.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file received' });

  if (!DEEPGRAM_API_KEY) {
    return res.status(503).json({ error: 'DEEPGRAM_API_KEY not configured on server' });
  }

  try {
    const mimeType = req.file.mimetype || 'audio/webm';
    const upstream = await fetch(
      `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(DEEPGRAM_STT_MODEL)}&smart_format=true`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${DEEPGRAM_API_KEY}`,
          'Content-Type': mimeType
        },
        body: req.file.buffer
      }
    );

    if (!upstream.ok) {
      const errBody = await upstream.text();
      console.error('Deepgram STT error:', upstream.status, errBody);
      return res.status(502).json({ error: 'Deepgram transcription failed' });
    }

    const data = await upstream.json();
    const transcript =
      data?.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || '';
    res.json({ ok: true, transcript });
  } catch (err) {
    console.error('STT request failed:', err);
    res.status(500).json({ error: 'Transcription server error' });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let nextId = 1;
const rooms = new Map();

function getRoom(roomCode) {
  if (!rooms.has(roomCode)) {
    rooms.set(roomCode, {
      clients: new Map(),
      poses: {}
    });
  }
  return rooms.get(roomCode);
}

function cleanupEmptyRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (room && room.clients.size === 0) {
    rooms.delete(roomCode);
  }
}

function broadcastRoomState(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const waiting = [];
  for (const [id, c] of room.clients.entries()) {
    if (c.role === 'guest' && !c.admitted) {
      waiting.push({ id, name: c.name || `Guest #${id}` });
    }
  }

  for (const [, c] of room.clients.entries()) {
    if (c.role === 'host' && c.ws.readyState === 1) {
      c.ws.send(JSON.stringify({ type: 'waiting-list', room: roomCode, waiting }));
    }
  }
}

wss.on('connection', (ws) => {
  const id = String(nextId++);
  let currentRoom = null;

  function leaveCurrentRoom() {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (room) {
      room.clients.delete(id);
      broadcastRoomState(currentRoom);
      cleanupEmptyRoom(currentRoom);
    }
    currentRoom = null;
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'register-host') {
      leaveCurrentRoom();
      const roomCode = normalizeRoom(msg.room);
      currentRoom = roomCode;
      const room = getRoom(roomCode);
      room.clients.set(id, {
        ws,
        role: 'host',
        admitted: true,
        name: String(msg.name || '').trim() || 'Host'
      });
      ws.send(JSON.stringify({ type: 'room-joined', room: roomCode, role: 'host' }));
      broadcastRoomState(roomCode);
      return;
    }

    if (msg.type === 'join-guest') {
      leaveCurrentRoom();
      const roomCode = normalizeRoom(msg.room);
      currentRoom = roomCode;
      const room = getRoom(roomCode);
      room.clients.set(id, {
        ws,
        role: 'guest',
        admitted: false,
        name: String(msg.name || '').trim() || `Guest #${id}`
      });
      ws.send(JSON.stringify({ type: 'room-joined', room: roomCode, role: 'guest', admitted: false }));
      broadcastRoomState(roomCode);
      return;
    }

    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const sender = room.clients.get(id);
    if (!sender) return;

    if (msg.type === 'admit' && sender.role === 'host' && msg.targetId) {
      const target = room.clients.get(String(msg.targetId));
      if (target && target.ws.readyState === 1) {
        target.admitted = true;
        target.ws.send(
          JSON.stringify({
            type: 'admitted',
            room: currentRoom,
            poses: room.poses
          })
        );
      }
      broadcastRoomState(currentRoom);
      return;
    }

    if (msg.type === 'sync-poses' && sender.role === 'host' && msg.poses && typeof msg.poses === 'object') {
      room.poses = msg.poses;
      for (const [peerId, c] of room.clients.entries()) {
        if (peerId !== id && c.admitted && c.ws.readyState === 1) {
          c.ws.send(JSON.stringify({ type: 'sync-poses', poses: room.poses }));
        }
      }
      return;
    }

    for (const [peerId, c] of room.clients.entries()) {
      if (peerId !== id && c.admitted && c.ws.readyState === 1) {
        c.ws.send(JSON.stringify({ ...msg, room: currentRoom, from: id }));
      }
    }
  });

  ws.on('close', () => {
    leaveCurrentRoom();
  });
});

server.listen(PORT, () => {
  console.log(`Mojo pitch server running at http://localhost:${PORT}`);
});
