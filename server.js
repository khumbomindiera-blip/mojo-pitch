import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';

const app = express();
const PORT = process.env.PORT || 3000;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY || '';
const DEEPGRAM_TTS_MODEL = process.env.DEEPGRAM_TTS_MODEL || 'aura-2-orion-en';
const DEEPGRAM_STT_MODEL = process.env.DEEPGRAM_STT_MODEL || 'nova-3';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const TURN_URL = process.env.TURN_URL || '';
const TURN_USERNAME = process.env.TURN_USERNAME || '';
const TURN_CREDENTIAL = process.env.TURN_CREDENTIAL || '';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(process.cwd(), 'public');

// --- Lightweight Traction Logger ---
const TRACTION_FILE = path.join(__dirname, 'traction-log.json');
const ADMIN_KEY = process.env.TRACTION_KEY || 'mojo-admin-2026';

function loadTraction() {
  try {
    if (fs.existsSync(TRACTION_FILE)) {
      return JSON.parse(fs.readFileSync(TRACTION_FILE, 'utf8'));
    }
  } catch {}
  return { events: [] };
}

function logTraction(event, data = {}) {
  const entry = {
    ts: new Date().toISOString(),
    event,
    ...data
  };
  console.log('[TRACTION]', JSON.stringify(entry));
  const store = loadTraction();
  store.events.push(entry);
  try {
    fs.writeFileSync(TRACTION_FILE, JSON.stringify(store, null, 2));
  } catch {}
}

app.use(express.json({ limit: '15mb' }));
app.use(express.static(publicDir));

app.get('/api/traction', (req, res) => {
  if (req.query.key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const { events } = loadTraction();
  const joins = events.filter((e) => e.event === 'room_join');
  const uniqueUsers = [...new Set(joins.map((e) => (e.name || '').trim().toLowerCase()).filter(Boolean))];
  const uniqueRooms = [...new Set(joins.map((e) => e.room).filter(Boolean))];

  res.json({
    total_events: events.length,
    total_joins: joins.length,
    unique_users_count: uniqueUsers.length,
    unique_rooms_count: uniqueRooms.length,
    feature_usage: {
      avatar_mode_toggles: events.filter((e) => e.event === 'avatar_mode').length,
      tts_speaks: events.filter((e) => e.event === 'avatar_speak').length,
      face_cue_syncs: events.filter((e) => e.event === 'cues_synced').length,
      screen_shares: events.filter((e) => e.event === 'screen_share').length
    },
    recent_events: events.slice(-50).reverse()
  });
});

const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});

function normalizeRoom(code) {
  const cleaned = String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  return cleaned || Math.random().toString(36).substring(2, 8).toUpperCase();
}

app.get('/api/config', (_req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  if (TURN_URL) {
    const turnUrls = TURN_URL.split(',').map((u) => u.trim()).filter(Boolean);
    for (const u of turnUrls) {
      const turnEntry = { urls: u };
      if (TURN_USERNAME) turnEntry.username = TURN_USERNAME;
      if (TURN_CREDENTIAL) turnEntry.credential = TURN_CREDENTIAL;
      iceServers.push(turnEntry);
    }
  }
  res.json({
    googleClientId: GOOGLE_CLIENT_ID,
    hasDeepgram: Boolean(DEEPGRAM_API_KEY),
    iceServers
  });
});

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

function broadcastRoomRoster(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const roster = [];
  for (const [id, c] of room.clients.entries()) {
    roster.push({
      id,
      name: c.name,
      role: c.role,
      admitted: c.admitted,
      avatarMode: Boolean(c.avatarMode),
      screenSharing: Boolean(c.screenSharing),
      screenStreamId: c.screenStreamId || null,
      poseCount: Object.keys(c.poses || {}).length,
      clipCount: (c.clips || []).length
    });
  }

  const payload = JSON.stringify({
    type: 'room-roster',
    room: roomCode,
    roster,
    activeSpeakerId: room.activeSpeakerId
  });

  for (const [, c] of room.clients.entries()) {
    if (c.ws.readyState === 1 && (c.role === 'host' || c.admitted)) {
      c.ws.send(payload);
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
      for (const [, c] of room.clients.entries()) {
        if (c.ws.readyState === 1) {
          c.ws.send(JSON.stringify({ type: 'peer-left', peerId: id }));
        }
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
      const userName = String(msg.name || '').trim() || 'Host';
      currentRoom = roomCode;
      const room = getRoom(roomCode);
      room.clients.set(id, {
        ws,
        role: 'host',
        admitted: true,
        avatarMode: false,
        screenSharing: false,
        screenStreamId: null,
        name: userName,
        poses: {},
        clips: []
      });
      logTraction('room_join', { role: 'host', name: userName, room: roomCode });
      ws.send(JSON.stringify({ type: 'room-joined', id, room: roomCode, role: 'host', admitted: true }));
      broadcastRoomRoster(roomCode);
      broadcastActiveSpeaker(roomCode);
      return;
    }

    if (msg.type === 'join-guest') {
      leaveCurrentRoom();
      const roomCode = normalizeRoom(msg.room);
      const userName = String(msg.name || '').trim() || `Pitcher #${id}`;
      currentRoom = roomCode;
      const room = getRoom(roomCode);
      room.clients.set(id, {
        ws,
        role: 'guest',
        admitted: false,
        avatarMode: false,
        screenSharing: false,
        screenStreamId: null,
        name: userName,
        poses: msg.poses && typeof msg.poses === 'object' ? msg.poses : {},
        clips: Array.isArray(msg.clips) ? msg.clips : []
      });
      logTraction('room_join', { role: 'guest', name: userName, room: roomCode });
      ws.send(JSON.stringify({ type: 'room-joined', id, room: roomCode, role: 'guest', admitted: false }));
      broadcastRoomRoster(roomCode);
      return;
    }

    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const sender = room.clients.get(id);
    if (!sender) return;

    if (msg.type === 'guest-upload-pack' || msg.type === 'host-sync-pack') {
      if (msg.poses && typeof msg.poses === 'object') sender.poses = msg.poses;
      if (Array.isArray(msg.clips)) sender.clips = msg.clips;
      logTraction('cues_synced', {
        room: currentRoom,
        name: sender.name,
        poseCount: Object.keys(sender.poses).length
      });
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

    if (msg.type === 'admit' && sender.role === 'host' && msg.targetId) {
      const targetId = String(msg.targetId);
      const target = room.clients.get(targetId);
      if (target && target.ws.readyState === 1) {
        target.admitted = true;
        target.ws.send(JSON.stringify({ type: 'admitted', room: currentRoom, hostId: id }));
        if (!room.activeSpeakerId || msg.makeSpeaker) {
          room.activeSpeakerId = targetId;
        }
      }
      broadcastRoomRoster(currentRoom);
      broadcastActiveSpeaker(currentRoom);
      return;
    }

    if (msg.type === 'set-speaker' && sender.role === 'host') {
      const targetId = msg.targetId ? String(msg.targetId) : null;
      room.activeSpeakerId = targetId && room.clients.has(targetId) ? targetId : null;
      broadcastRoomRoster(currentRoom);
      broadcastActiveSpeaker(currentRoom);
      return;
    }

    if (msg.type === 'toggle-avatar-mode') {
      sender.avatarMode = Boolean(msg.avatarMode);
      logTraction('avatar_mode', { room: currentRoom, name: sender.name, enabled: sender.avatarMode });
      broadcastRoomRoster(currentRoom);
      return;
    }

    if (msg.type === 'screen-share-state') {
      sender.screenSharing = Boolean(msg.sharing);
      sender.screenStreamId = sender.screenSharing && msg.streamId ? String(msg.streamId) : null;
      if (sender.screenSharing) {
        logTraction('screen_share', { room: currentRoom, name: sender.name });
      }
      broadcastRoomRoster(currentRoom);
      for (const [peerId, c] of room.clients.entries()) {
        if (peerId !== id && (c.role === 'host' || c.admitted) && c.ws.readyState === 1) {
          c.ws.send(
            JSON.stringify({
              type: 'screen-share-state',
              room: currentRoom,
              from: id,
              fromName: sender.name,
              sharing: sender.screenSharing,
              streamId: sender.screenStreamId
            })
          );
        }
      }
      return;
    }

    if (
      (msg.type === 'webrtc-offer' || msg.type === 'webrtc-answer' || msg.type === 'webrtc-ice') &&
      msg.targetId
    ) {
      const target = room.clients.get(String(msg.targetId));
      if (target && target.ws.readyState === 1 && (target.role === 'host' || target.admitted)) {
        target.ws.send(
          JSON.stringify({
            ...msg,
            from: id,
            fromName: sender.name
          })
        );
      }
      return;
    }

    if (msg.type === 'avatar-speak' && (sender.role === 'host' || sender.admitted)) {
      logTraction('avatar_speak', { room: currentRoom, name: msg.speakerName || sender.name });
    }

    if (sender.role === 'host' || sender.admitted) {
      for (const [peerId, c] of room.clients.entries()) {
        if (peerId !== id && (c.role === 'host' || c.admitted) && c.ws.readyState === 1) {
          c.ws.send(
            JSON.stringify({
              ...msg,
              room: currentRoom,
              from: id,
              fromName: sender.name,
              fromRole: sender.role
            })
          );
        }
      }
    }
  });

  ws.on('close', () => {
    leaveCurrentRoom();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Mojo pitch server running on port ${PORT}`);
});