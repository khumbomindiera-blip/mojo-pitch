import crypto from 'crypto';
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

// --- Lightweight Traction & Audit Logger ---
const TRACTION_FILE = path.join(__dirname, 'traction-log.json');
const ADMIN_KEY = process.env.TRACTION_KEY || '';

function maskIp(rawIp) {
  if (!rawIp) return 'unknown';
  const ip = String(rawIp).split(',')[0].trim().replace(/^::ffff:/, '');
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.xxx.${parts[3]}`;
  }
  if (ip.includes(':')) {
    const parts = ip.split(':');
    return `${parts.slice(0, 2).join(':')}:xxxx:${parts[parts.length - 1] || ''}`;
  }
  return ip;
}

function makeClientId(rawIp, userAgent) {
  const hash = crypto
    .createHash('sha256')
    .update(`${rawIp || 'unknown'}|${userAgent || 'unknown'}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `CL-${hash}`;
}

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

function buildTractionSummary() {
  const { events } = loadTraction();
  const joins = events.filter((e) => e.event === 'room_join');
  const uniqueUsers = [
    ...new Set(joins.map((e) => (e.name || '').trim().toLowerCase()).filter(Boolean))
  ];
  const uniqueClients = [
    ...new Set(events.map((e) => e.clientId).filter(Boolean))
  ];
  const uniqueRooms = [
    ...new Set(joins.map((e) => e.room).filter(Boolean))
  ];

  return {
    generated_at: new Date().toISOString(),
    total_events: events.length,
    total_joins: joins.length,
    unique_users_count: uniqueUsers.length,
    unique_clients_count: uniqueClients.length,
    unique_rooms_count: uniqueRooms.length,
    feature_usage: {
      avatar_mode_toggles: events.filter((e) => e.event === 'avatar_mode').length,
      tts_speaks: events.filter((e) => e.event === 'avatar_speak').length,
      face_cue_syncs: events.filter((e) => e.event === 'cues_synced').length,
      screen_shares: events.filter((e) => e.event === 'screen_share').length
    },
    events: [...events].reverse()
  };
}

app.use(express.json({ limit: '15mb' }));
app.use(express.static(publicDir));

// JSON API endpoint
app.get('/api/traction', (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const summary = buildTractionSummary();
  res.json({
    total_events: summary.total_events,
    total_joins: summary.total_joins,
    unique_users_count: summary.unique_users_count,
    unique_clients_count: summary.unique_clients_count,
    unique_rooms_count: summary.unique_rooms_count,
    feature_usage: summary.feature_usage,
    recent_events: summary.events.slice(0, 100)
  });
});

// Official HTML Audit Dashboard with Print-to-PDF support
app.get('/traction', (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) {
    return res.status(401).send('Unauthorized. Append ?key=YOUR_KEY to the URL.');
  }
  const summary = buildTractionSummary();
  const esc = (v) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const rowsHtml = summary.events
    .map((e) => {
      let detail = '';
      if (e.event === 'room_join') detail = `Role: ${e.role || '—'}`;
      else if (e.event === 'cues_synced') detail = `Poses synced: ${e.poseCount ?? 0}`;
      else if (e.event === 'avatar_mode') detail = `Avatar mode: ${e.enabled ? 'Enabled' : 'Disabled'}`;
      else if (e.event === 'avatar_speak') detail = 'TTS / avatar speech triggered';
      else if (e.event === 'screen_share') detail = 'Screen share started';

      return `
        <tr>
          <td class="mono nowrap">${esc(e.ts.replace('T', ' ').replace('Z', ' UTC'))}</td>
          <td><span class="tag">${esc(e.event)}</span></td>
          <td>${esc(e.name || '—')}</td>
          <td class="mono">${esc(e.room || '—')}</td>
          <td class="mono">${esc(e.clientId || 'legacy')}</td>
          <td class="mono muted">${esc(e.maskedIp || '—')}</td>
          <td>${esc(detail)}</td>
        </tr>`;
    })
    .join('');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>MojoRoom — Official Activity &amp; Traction Report</title>
<style>
  :root {
    --bg: #f8f9fa;
    --surface: #ffffff;
    --border: #e2e6ea;
    --text: #111827;
    --muted: #5b6472;
    --accent: #0f172a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .container {
    max-width: 1120px;
    margin: 0 auto;
    padding: 32px 24px 56px;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    padding-bottom: 20px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 24px;
  }
  .brand {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--muted);
    margin-bottom: 4px;
  }
  h1 {
    margin: 0;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .meta {
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted);
  }
  .actions {
    display: flex;
    gap: 8px;
    flex-shrink: 0;
  }
  button, .btn-link {
    appearance: none;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #ffffff;
    font-size: 13px;
    font-weight: 500;
    padding: 8px 14px;
    border-radius: 6px;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .btn-secondary {
    background: var(--surface);
    color: var(--text);
    border-color: var(--border);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 20px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px;
  }
  .card-label {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin-bottom: 6px;
  }
  .card-value {
    font-size: 26px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .section {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    margin-bottom: 20px;
  }
  .section-head {
    padding: 14px 16px;
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .section-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
  }
  .usage-row {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    divide-x: 1px solid var(--border);
  }
  .usage-item {
    padding: 14px 16px;
    border-right: 1px solid var(--border);
  }
  .usage-item:last-child { border-right: none; }
  .usage-num {
    font-size: 18px;
    font-weight: 600;
    color: var(--text);
  }
  .usage-lbl {
    font-size: 12px;
    color: var(--muted);
    margin-top: 2px;
  }
  .table-wrap { overflow-x: auto; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  thead th {
    text-align: left;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    padding: 10px 14px;
    background: #fcfcfd;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  tbody td {
    padding: 10px 14px;
    border-bottom: 1px solid #eef0f2;
    vertical-align: top;
  }
  tbody tr:last-child td { border-bottom: none; }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
  }
  .nowrap { white-space: nowrap; }
  .muted { color: var(--muted); }
  .tag {
    display: inline-block;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    font-weight: 500;
    padding: 2px 7px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: #f8f9fa;
    color: #1f2937;
  }
  footer {
    margin-top: 16px;
    font-size: 11.5px;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  @media (max-width: 820px) {
    .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .usage-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    header { flex-direction: column; }
  }
  @media print {
    body { background: #ffffff; font-size: 11px; }
    .container { max-width: none; padding: 0; }
    .actions { display: none !important; }
    .card, .section { border-color: #d1d5db; break-inside: avoid; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
  }
</style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <div class="brand">MIND-ERA Innovations &middot; MojoRoom</div>
        <h1>Official Activity &amp; Traction Report</h1>
        <div class="meta">
          Service: mojo-pitch.onrender.com &middot; Generated: ${esc(summary.generated_at.replace('T', ' ').replace('Z', ' UTC'))}
        </div>
      </div>
      <div class="actions">
        <a class="btn-link btn-secondary" href="/api/traction?key=${esc(req.query.key)}" target="_blank">Raw JSON</a>
        <button onclick="window.print()">Download PDF Report</button>
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="card-label">Total Events</div>
        <div class="card-value">${summary.total_events}</div>
      </div>
      <div class="card">
        <div class="card-label">Room Joins</div>
        <div class="card-value">${summary.total_joins}</div>
      </div>
      <div class="card">
        <div class="card-label">Unique Users</div>
        <div class="card-value">${summary.unique_users_count}</div>
      </div>
      <div class="card">
        <div class="card-label">Unique Clients</div>
        <div class="card-value">${summary.unique_clients_count}</div>
      </div>
      <div class="card">
        <div class="card-label">Unique Rooms</div>
        <div class="card-value">${summary.unique_rooms_count}</div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">Feature Engagement Summary</span>
      </div>
      <div class="usage-row">
        <div class="usage-item">
          <div class="usage-num">${summary.feature_usage.face_cue_syncs}</div>
          <div class="usage-lbl">Face Cue Syncs</div>
        </div>
        <div class="usage-item">
          <div class="usage-num">${summary.feature_usage.avatar_mode_toggles}</div>
          <div class="usage-lbl">Avatar Mode Toggles</div>
        </div>
        <div class="usage-item">
          <div class="usage-num">${summary.feature_usage.tts_speaks}</div>
          <div class="usage-lbl">TTS / Avatar Speaks</div>
        </div>
        <div class="usage-item">
          <div class="usage-num">${summary.feature_usage.screen_shares}</div>
          <div class="usage-lbl">Screen Shares</div>
        </div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">Complete Activity Audit Log (${summary.events.length} records)</span>
        <span class="meta">Client IDs are SHA-256 hashes of IP + User-Agent; IPs are masked for privacy.</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Timestamp (UTC)</th>
              <th>Event</th>
              <th>User</th>
              <th>Room</th>
              <th>Client ID</th>
              <th>Masked IP</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || '<tr><td colspan="7" class="muted">No events recorded yet.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <footer>
      <span>MojoRoom Telemetry &amp; Audit Ledger</span>
      <span>Confidential &mdash; For investor / grant / judge verification</span>
    </footer>
  </div>
</body>
</html>`);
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

wss.on('connection', (ws, req) => {
  const id = String(nextId++);
  const rawIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '';
  const userAgent = req.headers['user-agent'] || '';
  const maskedIp = maskIp(rawIp);
  const clientId = makeClientId(rawIp, userAgent);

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
      logTraction('room_join', { role: 'host', name: userName, room: roomCode, clientId, maskedIp });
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
      logTraction('room_join', { role: 'guest', name: userName, room: roomCode, clientId, maskedIp });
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
        poseCount: Object.keys(sender.poses).length,
        clientId,
        maskedIp
      });

      ws.send(JSON.stringify({
        type: 'pack-ack',
        poseCount: Object.keys(sender.poses).length,
        clipCount: sender.clips.length
      }));

      // Cue packages must reach the host before a network failure occurs.
      // Do not rely only on active-speaker broadcasts: guests may recapture
      // cues after joining or after the host has already selected them.
      const packPayload = JSON.stringify({
        type: 'guest-upload-pack',
        from: id,
        fromName: sender.name,
        poses: sender.poses,
        clips: sender.clips
      });
      for (const [peerId, peer] of room.clients.entries()) {
        if (peerId !== id && (peer.role === 'host' || peer.admitted) && peer.ws.readyState === 1) {
          peer.ws.send(packPayload);
        }
      }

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
      logTraction('avatar_mode', {
        room: currentRoom,
        name: sender.name,
        enabled: sender.avatarMode,
        clientId,
        maskedIp
      });

      // Explicit event for the host-side renderer. A roster update alone
      // reports status but does not tell the host to replace the guest tile.
      const avatarPayload = JSON.stringify({
        type: 'avatar-mode-changed',
        from: id,
        fromName: sender.name,
        enabled: sender.avatarMode,
        reason: String(msg.reason || '')
      });
      for (const [peerId, peer] of room.clients.entries()) {
        if (peerId !== id && (peer.role === 'host' || peer.admitted) && peer.ws.readyState === 1) {
          peer.ws.send(avatarPayload);
        }
      }

      broadcastRoomRoster(currentRoom);
      return;
    }

    if (msg.type === 'screen-share-state') {
      sender.screenSharing = Boolean(msg.sharing);
      sender.screenStreamId = sender.screenSharing && msg.streamId ? String(msg.streamId) : null;
      if (sender.screenSharing) {
        logTraction('screen_share', { room: currentRoom, name: sender.name, clientId, maskedIp });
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
      logTraction('avatar_speak', {
        room: currentRoom,
        name: msg.speakerName || sender.name,
        clientId,
        maskedIp
      });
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