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

app.use(express.json({ limit: '15mb' }));
app.use(express.static(publicDir));

const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});

function normalizeRoom(code) {
  const cleaned = String(code || 'MOJO-PITCH')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  return cleaned || 'MOJO-PITCH';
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
const wss = new WebSocketServer({ server, maxPayload: 15 * 1024 * 1024 });

let nextId = 1;
const rooms = new Map();

function getRoom(roomCode) {
  if (!rooms.has(roomCode)) {
    rooms.set(roomCode, {
      clients: new Map(),
      activeSpeakerId: null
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

function getParticipantSummary(id, c) {
  return {
    id,
    name: c.name,
    role: c.role,
    admitted: c.admitted,
    poseCount: Object.keys(c.poses || {}).length,
    clipCount: (c.clips || []).length
  };
}

function broadcastRoomRoster(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const roster = [];
  for (const [id, c] of room.clients.entries()) {
    if (c.role === 'guest') {
      roster.push(getParticipantSummary(id, c));
    }
  }

  for (const [, c] of room.clients.entries()) {
    if (c.ws.readyState === 1 && (c.role === 'host' || c.admitted)) {
      c.ws.send(
        JSON.stringify({
          type: 'room-roster',
          room: roomCode,
          roster,
          activeSpeakerId: room.activeSpeakerId
        })
      );
    }
  }
}

function broadcastActiveSpeaker(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const speaker = room.activeSpeakerId ? room.clients.get(room.activeSpeakerId) : null;
  const payload = speaker
    ? {
        type: 'active-speaker',
        room: roomCode,
        speaker: {
          id: room.activeSpeakerId,
          name: speaker.name,
          poses: speaker.poses || {},
          clips: speaker.clips || []
        }
      }
    : {
        type: 'active-speaker',
        room: roomCode,
        speaker: null
      };

  const encoded = JSON.stringify(payload);
  for (const [, c] of room.clients.entries()) {
    if (c.ws.readyState === 1 && (c.role === 'host' || c.admitted)) {
      c.ws.send(encoded);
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
      if (room.activeSpeakerId === id) {
        room.activeSpeakerId = null;
        broadcastActiveSpeaker(currentRoom);
      }
      broadcastRoomRoster(currentRoom);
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
        name: String(msg.name || '').trim() || 'Host',
        poses: {},
        clips: []
      });
      ws.send(JSON.stringify({ type: 'room-joined', id, room: roomCode, role: 'host' }));
      broadcastRoomRoster(roomCode);
      broadcastActiveSpeaker(roomCode);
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
        name: String(msg.name || '').trim() || `Pitcher #${id}`,
        poses: msg.poses && typeof msg.poses === 'object' ? msg.poses : {},
        clips: Array.isArray(msg.clips) ? msg.clips : []
      });
      ws.send(JSON.stringify({ type: 'room-joined', id, room: roomCode, role: 'guest', admitted: false }));
      broadcastRoomRoster(roomCode);
      return;
    }

    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const sender = room.clients.get(id);
    if (!sender) return;

    // Guest pre-uploads poses & voice cues even while waiting before admission
    if (msg.type === 'guest-upload-pack' && sender.role === 'guest') {
      if (msg.poses && typeof msg.poses === 'object') {
        sender.poses = msg.poses;
      }
      if (Array.isArray(msg.clips)) {
        sender.clips = msg.clips;
      }
      ws.send(
        JSON.stringify({
          type: 'pack-ack',
          poseCount: Object.keys(sender.poses).length,
          clipCount: sender.clips.length
        })
      );
      broadcastRoomRoster(currentRoom);
      if (room.activeSpeakerId === id) {
        broadcastActiveSpeaker(currentRoom);
      }
      return;
    }

    // Host admits guest and optionally puts them straight on stage
    if (msg.type === 'admit' && sender.role === 'host' && msg.targetId) {
      const targetId = String(msg.targetId);
      const target = room.clients.get(targetId);
      if (target && target.ws.readyState === 1) {
        target.admitted = true;
        target.ws.send(JSON.stringify({ type: 'admitted', room: currentRoom }));
        if (!room.activeSpeakerId || msg.makeSpeaker) {
          room.activeSpeakerId = targetId;
        }
      }
      broadcastRoomRoster(currentRoom);
      broadcastActiveSpeaker(currentRoom);
      return;
    }

    // Host switches who is currently speaking on the main stage
    if (msg.type === 'set-speaker' && sender.role === 'host') {
      const targetId = msg.targetId ? String(msg.targetId) : null;
      room.activeSpeakerId = targetId && room.clients.has(targetId) ? targetId : null;
      broadcastRoomRoster(currentRoom);
      broadcastActiveSpeaker(currentRoom);
      return;
    }

    // Broadcast live speech or cue playback to admitted participants + host
    if (sender.role === 'host' || sender.admitted) {
      for (const [peerId, c] of room.clients.entries()) {
        if (peerId !== id && (c.role === 'host' || c.admitted) && c.ws.readyState === 1) {
          c.ws.send(JSON.stringify({ ...msg, room: currentRoom, from: id, fromName: sender.name }));
        }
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
