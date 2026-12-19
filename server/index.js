// Serveur du blind test : sert le site, gère les rooms en temps réel (Socket.io) et appelle Deezer/YouTube.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const music = require('./music');
const { shuffle, matches, buildOptions, points } = require('./game');

const PORT = process.env.PORT || 3000;
const PRELOAD_MS = 3000;      // délai laissé aux appareils pour charger l'extrait avant le départ commun
const REVEAL_MS = 15000;      // durée de la révélation avant le morceau suivant automatique
const COLORS = ['#ffd23f', '#ff5d73', '#7fd6ff', '#9be15d', '#c8b6ff', '#ffa94d', '#63e6be', '#f783ac', '#ffffff', '#a5d8ff'];
const EMOJIS = ['🔥', '😂', '😱', '👏', '🎉'];

const app = express();
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/api/info', (req, res) => res.json({ demo: music.DEMO, youtube: music.hasYouTube() }));
app.get('/api/debug/clips', (req, res) => res.json(music.clipLog));
app.get('/r/:code', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000 });

/** @type {Map<string, any>} */
const rooms = new Map();
const newCode = () => { let c; do { c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join(''); } while (rooms.has(c)); return c; };
const newId = () => crypto.randomBytes(8).toString('hex');
const clean = (s, n = 16) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

function sanitizeSettings(s = {}, prev = {}) {
  const pick = (v, list, d) => (list.includes(v) ? v : d);
  return {
    room: pick(s.room, ['same', 'online'], prev.room || 'same'),
    mode: pick(s.mode, ['title', 'artist', 'both'], prev.mode || 'title'),
    answer: pick(String(s.answer), ['4', '6', 'type'], prev.answer || '4'),
    teams: typeof s.teams === 'boolean' ? s.teams : !!prev.teams,
    count: pick(Number(s.count), [5, 10, 15, 20], prev.count || 10),
    dur: pick(Number(s.dur), [10, 15, 20, 30], prev.dur || 20),
    start: pick(s.start, ['hook', 'begin'], prev.start || 'hook'),
  };
}

function addPlayer(room, name) {
  let n = clean(name) || 'Joueur', base = n, k = 2;
  while ([...room.players.values()].some(p => p.name.toLowerCase() === n.toLowerCase())) n = `${base} ${k++}`;
  const id = newId();
  const counts = [0, 0]; room.players.forEach(p => counts[p.team]++);
  const p = { id, token: newId(), name: n, color: COLORS[room.players.size % COLORS.length], team: counts[0] <= counts[1] ? 0 : 1, score: 0, game: 0, pre: 0, last: 0, connected: true, sockets: new Set() };
  room.players.set(id, p);
  return p;
}

// ---------- état envoyé à chaque joueur (personnalisé) ----------
function viewFor(room, me) {
  const r = room.round;
  const inRound = room.state === 'round' || room.state === 'loading';
  const players = [...room.players.values()].map(p => {
    const a = r && r.answers.get(p.id);
    return {
      id: p.id, name: p.name, color: p.color, team: p.team, connected: p.connected,
      score: p.score, game: p.game, pre: p.pre,
      last: room.state === 'reveal' ? p.last : 0,
      flash: room.state === 'reveal' && a ? a.flash : false,
      inRound: !!(r && r.participants.has(p.id)),
      answered: !!(a && a.done),
      // en mode "on tape", on montre qui a trouvé pendant la manche ; en mode choix, on garde le secret
      found: !!(a && room.settings.answer === 'type' && (a.ft || a.fa) && !needsMore(room, a)),
    };
  });
  const v = {
    code: room.code, meId: me.id, hostId: room.hostId, state: room.state, settings: room.settings,
    players, games: room.games, demo: music.DEMO, youtube: music.hasYouTube(),
    playlists: room.playlists.map(pl => ({ id: pl.id, by: pl.by, name: pl.name, count: pl.tracks.length, source: pl.source })),
    error: room.error || null,
  };
  if (room.game) v.progress = { i: room.game.i, total: room.game.queue.length };
  if (r && (inRound || room.state === 'reveal')) {
    v.round = { i: room.game.i, total: room.game.queue.length, startAt: r.startAt, endAt: r.endAt, dur: room.settings.dur, preview: r.preview, begin: r.begin ? Buffer.from(r.begin).toString('base64') : null, beginAt: r.beginAt || 0, options: r.options, seed: r.track.id,
      pre: r.clip ? Buffer.from(JSON.stringify(r.clip)).toString('base64') : null };
    const a = r.answers.get(me.id);
    v.mine = a ? { done: a.done, ft: a.ft, fa: a.fa, pts: a.pts, flash: a.flash, choice: a.choice, rank: a.rank, wrong: a.wrong } : { done: false, spectator: !r.participants.has(me.id) };
  }
  if (room.state === 'reveal' && room.reveal) v.reveal = room.reveal;
  if (room.state === 'end' && room.game) v.history = room.game.history;
  return v;
}

function broadcast(room) {
  room.lastActive = Date.now();
  for (const p of room.players.values()) for (const sid of p.sockets) io.to(sid).emit('state', viewFor(room, p));
}

// ---------- déroulé d'une partie ----------
const needsMore = (room, a) => room.settings.mode === 'both' ? !(a.ft && a.fa) : room.settings.mode === 'title' ? !a.ft : !a.fa;

function gamePool(room) {
  const byId = new Map();
  room.playlists.forEach(pl => pl.tracks.forEach(t => byId.set(t.id, t)));
  return [...byId.values()];
}

async function startGame(room) {
  const pool = gamePool(room);
  const minPool = Math.max(+room.settings.answer || 4, 4);
  if (pool.length < minPool) { room.error = `Il faut au moins ${minPool} morceaux : ajoute une playlist.`; return broadcast(room); }
  room.error = null;
  let fresh = pool.filter(t => !room.played.has(t.id));
  if (fresh.length < room.settings.count) { room.played.clear(); fresh = pool; }
  room.game = { queue: shuffle(fresh).slice(0, room.settings.count), i: -1, history: [], pool };
  room.players.forEach(p => { p.game = 0; p.pre = 0; p.last = 0; });
  await nextRound(room);
}

async function nextRound(room) {
  clearTimeout(room.timer);
  const g = room.game;
  g.i++;
  if (g.i >= g.queue.length) return endGame(room);
  room.state = 'loading';
  room.round = null;
  broadcast(room);
  // l'extrait doit être frais (les liens Deezer expirent) ; si un titre n'en a plus, on le remplace
  let track = g.queue[g.i], preview = null;
  for (let tries = 0; tries < 4; tries++) {
    try { preview = await music.freshPreview(track.id); } catch (e) { console.warn('Extrait :', e.message); }
    if (preview || music.DEMO || track.yt) break; // un morceau YouTube se joue même sans extrait Deezer
    const spare = g.pool.find(t => !g.queue.includes(t) && !room.played.has(t.id));
    if (!spare) break;
    track = g.queue[g.i] = spare;
  }
  // mode « début » : on attend la piste YouTube exacte (déjà préchargée le plus souvent)
  // son YouTube pendant la manche : mode « début » (0:00), ou morceau YouTube sans extrait Deezer (au refrain)
  let begin = null, beginAt = 0;
  if (room.settings.start === 'begin' && !music.DEMO) {
    const c = await Promise.race([music.findClip(track).catch(() => null), new Promise(res => setTimeout(() => res(null), 6000))]);
    begin = c && c.begin || null;
  } else if (!preview && track.yt) {
    const c = await music.findClip(track);
    begin = c.videoId; beginAt = c.start;
  }
  if (!rooms.has(room.code) || room.state !== 'loading') return;
  room.played.add(track.id);
  // on prépare déjà le clip du morceau suivant pour gagner du temps
  const nxt = g.queue[g.i + 1];
  if (nxt) setTimeout(() => music.findClip(nxt).catch(() => null), 4000);
  const answerCount = room.settings.answer === 'type' ? 0 : +room.settings.answer;
  const { options, right } = answerCount ? buildOptions(track, g.pool, room.settings.mode, answerCount) : { options: null, right: null };
  const startAt = Date.now() + PRELOAD_MS;
  const participants = new Set([...room.players.values()].filter(p => p.connected).map(p => p.id));
  room.players.forEach(p => { p.pre = p.game; p.last = 0; });
  room.round = { track, preview, begin, beginAt, options, right, startAt, endAt: startAt + room.settings.dur * 1000, ranks: { t: 0, a: 0 }, answers: new Map(), participants, order: [] };
  room.state = 'round';
  room.timer = setTimeout(() => endRound(room), room.round.endAt - Date.now() + 300);
  broadcast(room);
  // on cherche le clip pendant la manche pour que les téléphones puissent le précharger
  const round = room.round;
  round.clipP = music.findClip(track).then(clip => {
    round.clip = clip && clip.videoId ? clip : null;
    if (clip && room.round === round && room.state === 'round') broadcast(room);
    return clip;
  }).catch(() => null);
}

function score(room, p, key, elapsed) {
  const r = room.round, a = r.answers.get(p.id);
  if (key === 't' ? a.ft : a.fa) return 0;
  if (key === 't') a.ft = true; else a.fa = true;
  const { pts, flash } = points({ rank: ++r.ranks[key], players: r.participants.size, elapsedMs: elapsed, half: room.settings.mode === 'both' });
  a.pts += pts; a.flash = a.flash || flash;
  p.game += pts; p.score += pts; p.last += pts;
  if (!needsMore(room, a)) { a.done = true; a.elapsed = elapsed; r.order.push(p.id); a.rank = r.order.length; }
  return pts;
}

function handleAnswer(room, p, msg) {
  const r = room.round;
  if (room.state !== 'round' || !r || !r.participants.has(p.id)) return;
  const now = Date.now(), elapsed = now - r.startAt;
  if (elapsed < 0 || now > r.endAt + 500) return;
  if (!r.answers.has(p.id)) r.answers.set(p.id, { ft: false, fa: false, done: false, pts: 0, flash: false, choice: null, rank: 0, wrong: 0 });
  const a = r.answers.get(p.id);
  if (a.done) return;
  const mode = room.settings.mode, t = r.track;
  if (msg && msg.pass) { a.done = true; }
  else if (r.options) {
    const idx = Number(msg && msg.choice);
    if (!(idx >= 0 && idx < r.options.length)) return;
    a.choice = idx;
    if (r.options[idx] === r.right) { if (mode !== 'artist') score(room, p, 't', elapsed); if (mode !== 'title') score(room, p, 'a', elapsed); }
    a.done = true;
  } else {
    const text = clean(msg && msg.text, 80);
    if (!text) return;
    let got = 0;
    if (mode !== 'artist' && !a.ft && matches(text, t.title)) got += score(room, p, 't', elapsed);
    if (mode !== 'title' && !a.fa && matches(text, t.artist)) got += score(room, p, 'a', elapsed);
    if (!got) a.wrong++;
  }
  broadcast(room);
  const everyone = [...r.participants].every(id => { const pl = room.players.get(id); const x = r.answers.get(id); return !pl || !pl.connected || (x && x.done); });
  if (everyone) { clearTimeout(room.timer); room.timer = setTimeout(() => endRound(room), 800); }
}

async function endRound(room) {
  if (room.state !== 'round') return;
  clearTimeout(room.timer);
  room.state = 'reveal';
  const r = room.round, t = r.track;
  let clip = r.clip !== undefined ? r.clip : await Promise.race([r.clipP || music.findClip(t), new Promise(res => setTimeout(() => res(null), 3000))]);
  if (clip && !clip.videoId) clip = null;
  const order = r.order.map(id => { const a = r.answers.get(id); const p = room.players.get(id); return { id, name: p ? p.name : '?', ms: a.elapsed, flash: a.flash, pts: a.pts }; });
  room.reveal = { title: t.title, artist: t.artist, album: t.album, cover: t.cover, deezerId: t.id, clip, order, right: r.right, last: room.game.i === room.game.queue.length - 1, nextAt: Date.now() + REVEAL_MS };
  room.game.history.push({ title: t.title, artist: t.artist, deezerId: t.id, first: order[0] ? order[0].name : null, firstMs: order[0] ? order[0].ms : null, found: order.length });
  broadcast(room);
  room.timer = setTimeout(() => advance(room), REVEAL_MS);
}

function advance(room) {
  if (room.state !== 'reveal') return;
  nextRound(room).catch(e => console.error(e));
}

function endGame(room) {
  clearTimeout(room.timer);
  room.state = 'end';
  room.round = null;
  room.games++;
  room.players.forEach(p => { p.last = 0; });
  broadcast(room);
}

function transferHostIfNeeded(room) {
  const host = room.players.get(room.hostId);
  if (host && host.connected) return;
  const next = [...room.players.values()].find(p => p.connected);
  if (next) { room.hostId = next.id; broadcast(room); }
}

// ---------- connexions ----------
io.on('connection', socket => {
  let room = null, me = null;
  let lastReact = 0;

  const attach = (r, p) => {
    room = r; me = p;
    p.sockets.add(socket.id); p.connected = true;
    socket.join(r.code);
  };
  const isHost = () => room && me && room.hostId === me.id;
  const guard = fn => async (...args) => { try { await fn(...args); } catch (e) { console.error(e); const cb = args.find(a => typeof a === 'function'); if (cb) cb({ error: 'Erreur serveur : ' + e.message }); } };

  socket.on('time', cb => typeof cb === 'function' && cb(Date.now()));

  socket.on('room:create', guard(({ name, settings } = {}, cb) => {
    const r = { code: newCode(), hostId: null, settings: sanitizeSettings(settings), players: new Map(), playlists: [], state: 'lobby', games: 0, played: new Set(), game: null, round: null, lastActive: Date.now() };
    rooms.set(r.code, r);
    const p = addPlayer(r, name);
    r.hostId = p.id;
    attach(r, p);
    cb && cb({ code: r.code, id: p.id, token: p.token });
    broadcast(r);
  }));

  socket.on('room:join', guard(({ code, name } = {}, cb) => {
    const r = rooms.get(String(code || '').toUpperCase().trim());
    if (!r) return cb && cb({ error: "Cette room n'existe pas (ou plus). Vérifie le code." });
    if (r.players.size >= 30) return cb && cb({ error: 'La room est pleine.' });
    const p = addPlayer(r, name);
    attach(r, p);
    cb && cb({ code: r.code, id: p.id, token: p.token });
    broadcast(r);
  }));

  socket.on('room:rejoin', guard(({ code, id, token } = {}, cb) => {
    const r = rooms.get(String(code || '').toUpperCase());
    const p = r && r.players.get(id);
    if (!p || p.token !== token) return cb && cb({ error: 'expired' });
    attach(r, p);
    cb && cb({ code: r.code, id: p.id, token: p.token });
    broadcast(r);
  }));

  socket.on('room:leave', guard(() => {
    if (!room) return;
    me.sockets.delete(socket.id);
    room.players.delete(me.id);
    socket.leave(room.code);
    if (!room.players.size) { clearTimeout(room.timer); rooms.delete(room.code); }
    else { transferHostIfNeeded(room); broadcast(room); }
    room = null; me = null;
  }));

  socket.on('settings:update', guard(s => {
    if (!isHost() || !['lobby', 'end'].includes(room.state)) return;
    room.settings = sanitizeSettings(s, room.settings);
    broadcast(room);
  }));

  socket.on('playlist:add', guard(async ({ url } = {}, cb) => {
    if (!room || !['lobby', 'end'].includes(room.state)) return cb && cb({ error: 'On ne peut ajouter une playlist qu\'entre deux parties.' });
    if (room.playlists.length >= 6) return cb && cb({ error: 'Maximum 6 playlists par room.' });
    const pl = await music.importPlaylist(url).catch(e => ({ error: e.message }));
    if (pl.error) return cb && cb({ error: pl.error });
    room.playlists.push({ id: newId(), by: me.name, name: clean(pl.name, 60), source: pl.source || 'deezer', tracks: pl.tracks });
    cb && cb({ ok: true, count: pl.tracks.length });
    room.error = null;
    broadcast(room);
  }));

  socket.on('playlist:remove', guard(({ id } = {}) => {
    if (!room || !['lobby', 'end'].includes(room.state)) return;
    const pl = room.playlists.find(x => x.id === id);
    if (pl && (isHost() || pl.by === me.name)) { room.playlists = room.playlists.filter(x => x !== pl); broadcast(room); }
  }));

  socket.on('team:switch', guard(() => {
    if (!room || !['lobby', 'end'].includes(room.state)) return;
    me.team = me.team ? 0 : 1; broadcast(room);
  }));

  socket.on('game:start', guard(async () => {
    if (!isHost() || !['lobby', 'end'].includes(room.state)) return;
    await startGame(room);
  }));

  socket.on('answer', guard(msg => { if (room) handleAnswer(room, me, msg); }));

  socket.on('next', guard(() => { if (isHost() && room.state === 'reveal') { clearTimeout(room.timer); advance(room); } }));

  socket.on('game:stop', guard(() => { if (isHost() && ['round', 'reveal', 'loading'].includes(room.state)) endGame(room); }));

  socket.on('react', guard(({ emoji } = {}) => {
    if (!room || !EMOJIS.includes(emoji) || Date.now() - lastReact < 400) return;
    lastReact = Date.now();
    io.to(room.code).emit('react', { emoji, name: me.name, color: me.color });
  }));

  socket.on('disconnect', () => {
    if (!room || !me) return;
    me.sockets.delete(socket.id);
    if (me.sockets.size) return;
    me.connected = false;
    const r = room, p = me;
    broadcast(r);
    if (r.state === 'round') handleRoundDrop(r);
    setTimeout(() => { if (!p.connected && rooms.has(r.code)) transferHostIfNeeded(r); }, 30000);
  });
});

// si quelqu'un se déconnecte pendant une manche, on n'attend pas sa réponse
function handleRoundDrop(room) {
  const r = room.round; if (!r) return;
  const everyone = [...r.participants].every(id => { const pl = room.players.get(id); const x = r.answers.get(id); return !pl || !pl.connected || (x && x.done); });
  if (everyone) { clearTimeout(room.timer); room.timer = setTimeout(() => endRound(room), 800); }
}

// ménage : les rooms inactives depuis 3 h sont supprimées
setInterval(() => {
  const limit = Date.now() - 3 * 3600 * 1000;
  for (const [code, r] of rooms) if (r.lastActive < limit && ![...r.players.values()].some(p => p.connected)) { clearTimeout(r.timer); rooms.delete(code); }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`Blind test prêt sur http://localhost:${PORT}${music.DEMO ? '  (mode démo : playlist d\'exemple, sans son Deezer)' : ''}`);
});

module.exports = { server, rooms };
