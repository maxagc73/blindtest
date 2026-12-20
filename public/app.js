// Client du blind test : affiche l'état envoyé par le serveur et joue le son au bon moment.
(() => {
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get: k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

const socket = io({ transports: ['polling', 'websocket'], tryAllTransports: true });  // commence en HTTP puis passe en websocket si possible
let S = null;                       // dernier état reçu
let session = store.get('bt-session');
let offset = 0;                     // décalage d'horloge avec le serveur
const now = () => Date.now() + offset;
let ticker = null, roundKey = null, revealKey = null, endShowLobby = false, qrCode = null;
const TEAMS = ['Jaunes', 'Corail'];
const EMO = ['🔥', '😂', '😱', '👏', '🎉'];

// ---------- écrans ----------
const show = id => {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('on', s.id === 's-' + id));
  if (show.cur !== id) scrollTo({ top: 0 });
  show.cur = id;
};
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => show(b.dataset.go)));
const toast = msg => { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2200); };

// ---------- réglages (formulaire partagé création / salle d'attente) ----------
const GROUPS = [
  ['room', 'Où jouez-vous ?', [['same', 'Même pièce', 'Un seul écran diffuse le son'], ['online', 'En ligne', 'Le son sort chez chacun']]],
  ['mode', 'Il faut trouver…', [['title', 'Le titre'], ['artist', "L'artiste"], ['both', 'Les deux']]],
  ['answer', 'Façon de répondre', [['4', '4 choix', 'Un seul essai'], ['6', '6 choix', 'Un seul essai'], ['type', 'On tape', 'Essais illimités']]],
  ['teams', 'Équipes', [['false', 'Chacun pour soi'], ['true', '2 équipes']]],
  ['count', 'Morceaux', [['5', '5'], ['10', '10'], ['15', '15'], ['20', '20']]],
  ['dur', 'Temps par morceau', [['10', '10 s'], ['15', '15 s'], ['20', '20 s'], ['30', '30 s']]],
  ['start', 'Extrait', [['hook', 'Refrain', 'Le cœur du morceau'], ['begin', 'Début', 'Dès la 1re note']]],
];
const DEFAULTS = { room: 'same', mode: 'title', answer: '4', teams: false, count: 10, dur: 20, start: 'hook' };
function settingsForm(prefix, s) {
  return GROUPS.map(([k, label, opts]) => `<div class="field"><span>${label}</span><div class="seg">${opts.map(([v, t, sub]) =>
    `<label><input type="radio" name="${prefix}-${k}" value="${v}" ${String(s[k]) === v ? 'checked' : ''}>${t}${sub ? `<small>${sub}</small>` : ''}</label>`).join('')}</div></div>`).join('')
    + `<div class="rules"><b>Points :</b> le 1<sup>er</sup> à trouver gagne 1000 pts, chaque place suivante 100 de moins (400 minimum). Réponse en moins de 2 s : <b>bonus éclair +200</b>. Mauvaise réponse : 0.</div>`;
}
function readSettings(prefix) {
  const o = {};
  for (const [k] of GROUPS) { const el = document.querySelector(`input[name=${prefix}-${k}]:checked`); if (el) o[k] = el.value; }
  o.teams = o.teams === 'true'; o.count = +o.count; o.dur = +o.dur;
  return o;
}
const saved = { ...DEFAULTS, ...(store.get('bt-settings') || {}) };
$('#createSettings').innerHTML = settingsForm('c', saved);
$('#lobbySettings').innerHTML = settingsForm('l', DEFAULTS);
$('#lobbySettings').addEventListener('change', () => { const s = readSettings('l'); store.set('bt-settings', s); socket.emit('settings:update', s); });
const name0 = store.get('bt-name') || '';
$('#hostName').value = name0; $('#joinName').value = name0;

// ---------- son ----------
const audio = new Audio();
audio.preload = 'auto';
let actx = null, synthStop = null, audioTimer = null, ytPlayer = null, unlocked = false;
const SILENT = 'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';
const unlockAudio = new Audio();   // élément séparé : débloquer le son ne doit jamais couper la musique en cours
let wantPlaying = false;
// ---------- volume (réglé sur chaque appareil, gardé en mémoire) ----------
let vol = store.get('bt-vol'); if (typeof vol !== 'number') vol = 100;
let synthGain = null;
function applyVol() {
  try { audio.volume = vol / 100; } catch {}
  for (const p of [typeof bgPlayer !== 'undefined' && bgPlayer, typeof ytPlayer !== 'undefined' && ytPlayer]) if (p && p.setVolume) try { p.setVolume(vol); } catch {}
  if (synthGain) synthGain.gain.value = 0.2 * vol / 100;
  $('#volBtn').textContent = vol === 0 ? '🔇' : vol < 50 ? '🔉' : '🔊';
  $('#volVal').textContent = vol + ' %';
  $('#volRange').value = vol;
}
$('#volBtn').addEventListener('click', e => { e.stopPropagation(); const p = $('#volPop'); p.hidden = !p.hidden; $('#volBtn').setAttribute('aria-expanded', String(!p.hidden)); });
$('#volRange').addEventListener('input', e => { vol = +e.target.value; store.set('bt-vol', vol); applyVol(); });
document.addEventListener('click', e => { if (!e.target.closest('.vol')) $('#volPop').hidden = true; });
let bgPlayer = null, bgTimer = null;
setTimeout(applyVol, 0); // lecteur YouTube invisible du mode « début »           // la musique de la manche doit-elle être en train de jouer ?
function unlock() {
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state !== 'running') actx.resume(); } catch {}
  if (unlocked) return;
  unlocked = true;
  try { unlockAudio.src = SILENT; unlockAudio.play().catch(() => {}); } catch {}
  // si la musique devait jouer mais a été bloquée par le téléphone, ce toucher la relance
  if (wantPlaying && audio.paused && audio.src) audio.play().catch(() => {});
}
document.addEventListener('pointerdown', () => { unlock(); if (wantPlaying && audio.paused && audio.src) audio.play().catch(() => {}); }, { passive: true });
const audioHere = () => S && (S.settings.room === 'online' || S.hostId === S.meId);

let preKey = null, preReady = false, preFailed = false;   // clip préchargé : pour quel morceau, et prêt ou non
function stopAudio(keepClip) {
  wantPlaying = false;
  clearTimeout(audioTimer);
  stopBegin();
  $('#soundGate').hidden = true;
  try { audio.pause(); } catch {}
  if (synthStop) { synthStop(); synthStop = null; }
  if (!keepClip && ytPlayer) { try { ytPlayer.destroy(); } catch {} ytPlayer = null; preKey = null; preReady = false; }
}
// Précharge le clip pendant la manche : lecture muette dans l'écran de révélation (hors champ), puis pause dès qu'il tourne.
function prepareClip(key, clip) {
  if (preKey === key) return;
  if (ytPlayer) { try { ytPlayer.destroy(); } catch {} ytPlayer = null; }
  preKey = key; preReady = false; preFailed = false;
  $('#clipMedia').innerHTML = '<div id="yt"></div>';
  loadYT().then(YT => {
    if (!YT || preKey !== key) return;
    ytPlayer = new YT.Player('yt', {
      videoId: clip.videoId,
      playerVars: { start: clip.start, autoplay: 1, playsinline: 1, controls: 0, rel: 0, modestbranding: 1, mute: 1 },
      events: {
        onReady: e => { e.target.mute(); e.target.playVideo(); },
        onError: () => { if (preKey === key) { preFailed = true; if (show.cur === 'reveal') showCover(); } },
        onStateChange: e => {
          if (e.data === YT.PlayerState.PLAYING && !preReady && preKey === key && show.cur !== 'reveal') {
            preReady = true; e.target.pauseVideo(); e.target.seekTo(clip.start, true);
          }
        },
      },
    });
  });
}
// Mode « début » : la piste YouTube démarre à 0:00 pile au top départ (chargée en muet pendant le compte à rebours)
function stopBegin() {
  clearTimeout(bgTimer);
  if (bgPlayer) { try { bgPlayer.destroy(); } catch {} bgPlayer = null; }
}
function playBegin(videoId, startAt, fallback, base = 0) {
  stopBegin();
  $('#ytBegin').innerHTML = '<div id="ytb"></div>';
  let ready = false, started = false;
  const go = () => {
    if (started || !bgPlayer) return; started = true;
    try { bgPlayer.seekTo(base + Math.max(0, (now() - startAt) / 1000), true); bgPlayer.unMute(); bgPlayer.setVolume(vol); bgPlayer.playVideo(); } catch {}
    setTimeout(() => { try { if (bgPlayer && (bgPlayer.isMuted() || bgPlayer.getPlayerState() !== 1)) $('#soundGate').hidden = false; } catch {} }, 1500);
  };
  loadYT().then(YT => {
    if (!YT) return fallback();
    bgPlayer = new YT.Player('ytb', {
      videoId, width: 240, height: 240,
      playerVars: { autoplay: 1, mute: 1, start: Math.floor(base), playsinline: 1, controls: 0, rel: 0, disablekb: 1 },
      events: {
        onReady: e => { e.target.mute(); e.target.playVideo(); },
        onStateChange: e => {
          // YouTube charge le début en muet, puis on attend le top départ à 0:00
          if (e.data === 1 && !ready && !started) { ready = true; if (startAt - now() > 150) { e.target.pauseVideo(); e.target.seekTo(base, true); } }
        },
        onError: () => { stopBegin(); fallback(); },
      },
    });
    bgTimer = setTimeout(go, Math.max(0, startAt - now()));
  });
}

function playAt(preview, startAt, seed) {
  const go = () => {
    if (preview) {
      wantPlaying = true;
      audio.currentTime = Math.max(0, (now() - startAt) / 1000);
      audio.play().catch(() => { $('#soundGate').hidden = false; });
    } else synthStop = synth(seed);
  };
  if (preview) { audio.src = preview; audio.load(); audio.volume = vol / 100; }
  const d = startAt - now();
  if (d > 0) audioTimer = setTimeout(go, d); else go();
}
// Rappel « pas de son » : n'importe quel toucher (une réponse, le bouton…) relance le son et le fait disparaître
function retrySound() {
  if ($('#soundGate').hidden) return;
  $('#soundGate').hidden = true; unlock();
  if (wantPlaying && audio.src) audio.play().catch(() => {});
  if (bgPlayer) try { bgPlayer.unMute(); bgPlayer.setVolume(vol); bgPlayer.playVideo(); } catch {}
  if (ytPlayer && show.cur === 'reveal' && audioHere()) try { ytPlayer.unMute(); ytPlayer.setVolume(vol); ytPlayer.playVideo(); } catch {}
}
$('#soundBtn').addEventListener('click', retrySound);
document.addEventListener('pointerdown', retrySound, { passive: true });
audio.addEventListener('playing', () => { $('#soundGate').hidden = true; });

// petit synthé pour le mode démo (pas d'extrait Deezer)
function synth(seed) {
  if (!actx) return null;
  let x = [...String(seed)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 2147483647, 7) || 1;
  const rnd = () => (x = x * 16807 % 2147483647) / 2147483647;
  const scale = [261.6, 293.7, 329.6, 392, 440, 523.3, 587.3, 659.3, 784, 880];
  const notes = Array.from({ length: 14 }, () => [scale[rnd() * 10 | 0], [0.25, 0.5, 0.5, 0.75, 1][rnd() * 5 | 0]]);
  const master = actx.createGain(); synthGain = master; master.gain.value = 0.2 * vol / 100; master.connect(actx.destination);
  let stopped = false, loop;
  const once = () => {
    if (stopped) return;
    let t = actx.currentTime + 0.05;
    for (const [f, d] of notes) {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'triangle'; o.frequency.value = f;
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.9, t + 0.02); g.gain.exponentialRampToValueAtTime(0.001, t + d * 0.95);
      o.connect(g).connect(master); o.start(t); o.stop(t + d);
      t += d;
    }
    loop = setTimeout(once, (t - actx.currentTime) * 1000 + 400);
  };
  once();
  return () => { stopped = true; clearTimeout(loop); master.gain.setTargetAtTime(0, actx.currentTime, 0.05); setTimeout(() => master.disconnect(), 300); };
}

// YouTube : chargé seulement si besoin
let ytReady = null;
const loadYT = () => ytReady || (ytReady = new Promise(res => {
  window.onYouTubeIframeAPIReady = () => res(window.YT);
  const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
  setTimeout(() => res(window.YT || null), 8000);
}));
loadYT();   // le lecteur YouTube se charge dès l'ouverture du jeu

// ---------- connexion ----------
async function syncClock() {
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const st = await new Promise(r => socket.timeout(3000).emit('time', (err, v) => r(err ? null : v)));
    const t1 = Date.now();
    if (st && t1 - t0 < best) { best = t1 - t0; offset = st - (t0 + t1) / 2; }
  }
}
socket.on('connect', async () => {
  $('#offline').hidden = true;
  syncClock();
  if (session) socket.emit('room:rejoin', session, res => { if (res && res.error) { session = null; store.set('bt-session', null); S = null; show(pathCode() ? 'join' : 'home'); } });
});
socket.on('disconnect', () => { $('#offline').hidden = false; });
fetch('/api/info').then(r => r.json()).then(i => { $('#demoNote').hidden = !i.demo; }).catch(() => {});

const pathCode = () => (location.pathname.match(/^\/r\/([A-Za-z0-9]{4})/) || [])[1];
if (pathCode() && !session) { $('#joinCode').value = pathCode().toUpperCase(); show('join'); }

function onJoined(res, errEl) {
  if (!res || res.error) { $(errEl).textContent = (res && res.error) || 'Impossible de rejoindre.'; return; }
  $(errEl).textContent = '';
  session = res; store.set('bt-session', res);
  history.replaceState(null, '', '/r/' + res.code);
}
$('#createForm').addEventListener('submit', e => {
  e.preventDefault(); unlock();
  const name = $('#hostName').value.trim(); store.set('bt-name', name);
  const settings = readSettings('c'); store.set('bt-settings', settings);
  $('#createErr').textContent = socket.connected ? '' : 'Connexion au serveur… (le serveur gratuit peut mettre jusqu\'à une minute à se réveiller)';
  socket.timeout(60000).emit('room:create', { name, settings }, (err, res) => onJoined(err ? { error: 'Le serveur ne répond pas. Réessaie dans un instant.' } : res, '#createErr'));
});
$('#joinForm').addEventListener('submit', e => {
  e.preventDefault(); unlock();
  const name = $('#joinName').value.trim(); store.set('bt-name', name);
  $('#joinErr').textContent = socket.connected ? '' : 'Connexion au serveur…';
  socket.timeout(60000).emit('room:join', { code: $('#joinCode').value.trim().toUpperCase(), name }, (err, res) => onJoined(err ? { error: 'Le serveur ne répond pas. Réessaie dans un instant.' } : res, '#joinErr'));
});
function leave() {
  socket.emit('room:leave'); stopAudio();
  session = null; store.set('bt-session', null); S = null; endShowLobby = false;
  history.replaceState(null, '', '/'); $('#roomtag').hidden = true; show('home');
}
$('#leaveBtn').addEventListener('click', leave);

// ---------- rendu ----------
socket.on('state', st => { S = st; render(); });

const me = () => S.players.find(p => p.id === S.meId);
const isHost = () => S.hostId === S.meId;
const av = p => `<span class="av" style="background:${esc(p.color)}"${S.settings.teams ? ` data-team="${p.team}"` : ''}>${esc((p.name[0] || '?').toUpperCase())}</span>`;
const sortBy = k => [...S.players].sort((a, b) => b[k] - a[k]);
const ordinal = n => (n === 1 ? '1er' : n + 'e');
const secs = ms => (ms / 1000).toFixed(1).replace('.', ',') + ' s';
function teamsHtml(k) {
  if (!S.settings.teams) return '';
  const t = [0, 0]; S.players.forEach(p => (t[p.team] += p[k]));
  return TEAMS.map((n, i) => `<div><span>${n}</span><span>${t[i]}</span></div>`).join('');
}
function lbHtml(list, k, opt = {}) {
  return list.map((p, i) => `<li class="${p.id === S.meId ? 'me' : ''}"><span class="rk">${i + 1}</span>${av(p)}<span class="nm">${esc(p.name)}${p.id === S.meId ? '<em>toi</em>' : ''}${!p.connected ? '<em>absent</em>' : ''}${opt.status ? `<span class="st">${opt.status(p)}</span>` : ''}</span><span class="pt">${p[k]}${opt.plus && p.last ? `<span class="plus">+${p.last}${p.flash ? ' ⚡' : ''}</span>` : ''}</span></li>`).join('');
}

function render() {
  if (!S) return;
  $('#roomtag').hidden = false; $('#roomtag').textContent = 'Room ' + S.code;
  const st = S.state;
  if (st !== 'end') endShowLobby = false;
  if (st === 'lobby' || (st === 'end' && endShowLobby)) { stopTicker(); stopAudio(); roundKey = revealKey = null; renderLobby(); show('lobby'); }
  else if (st === 'loading' || st === 'round') { renderRound(); show('round'); }
  else if (st === 'reveal') { renderReveal(); show('reveal'); }
  else if (st === 'end') { stopTicker(); stopAudio(); roundKey = revealKey = null; renderEnd(); show('end'); }
}

// ---------- salle d'attente ----------
const modeTxt = { title: 'Trouver le titre', artist: "Trouver l'artiste", both: 'Titre + artiste' };
const ansTxt = { 4: '4 choix', 6: '6 choix', type: 'Réponse tapée' };
function renderLobby() {
  const s = S.settings, host = isHost();
  $('#codeBig').textContent = S.code;
  const link = location.origin + '/r/' + S.code;
  if (qrCode !== S.code) {
    qrCode = S.code; $('#qr').innerHTML = '';
    try { new QRCode($('#qr'), { text: link, width: 128, height: 128, colorDark: '#121433', colorLight: '#ffffff' }); } catch { $('#qr').hidden = true; }
  }
  $('#setChips').innerHTML = [s.room === 'same' ? 'Même pièce' : 'En ligne', modeTxt[s.mode], ansTxt[s.answer], s.teams ? '2 équipes' : 'Chacun pour soi', s.count + ' morceaux', s.dur + ' s', s.start === 'begin' ? 'Dès le début' : 'Refrain'].map(x => `<span>${esc(x)}</span>`).join('');
  $('#hostSettings').hidden = !host;
  if (host && !$('#lobbySettings').contains(document.activeElement)) {
    for (const [k] of GROUPS) { const el = document.querySelector(`input[name=l-${k}][value="${String(s[k])}"]`); if (el) el.checked = true; }
  }
  $('#plList').innerHTML = S.playlists.length
    ? S.playlists.map(pl => `<li><span class="av" style="background:#d9dcff">♪</span><span><b>${esc(pl.name)}</b><br><span class="hint">${pl.count} morceaux · ajoutée par ${esc(pl.by)}</span></span>${host || pl.by === me().name ? `<button class="x" data-rm="${esc(pl.id)}" aria-label="Retirer">✕</button>` : ''}</li>`).join('')
    : '<li class="hint" style="background:none;padding:0">Aucune playlist pour l\'instant. Colle un lien ci-dessous.</li>';
  if (S.demo) $('#plHelp').textContent = 'Mode démo : n\'importe quel lien charge la playlist d\'exemple.';
  $('#pcount').textContent = `(${S.players.length})`;
  $('#players').innerHTML = S.players.map(p => {
    const tags = [p.id === S.meId ? 'toi' : '', p.id === S.hostId ? 'hôte' : '', s.teams ? 'Équipe ' + TEAMS[p.team] : '', !p.connected ? 'déconnecté' : ''].filter(Boolean).join(' · ');
    return `<li class="${p.connected ? '' : 'off'}">${av(p)}<b>${esc(p.name)}</b><small>${esc(tags)}</small></li>`;
  }).join('');
  $('#teamSwitch').hidden = !s.teams;
  $('#startBtn').hidden = !host;
  $('#startBtn').disabled = !S.playlists.length;
  $('#startBtn').textContent = S.state === 'end' ? 'Lancer une nouvelle partie' : 'Lancer la partie';
  const hostName = (S.players.find(p => p.id === S.hostId) || {}).name || "l'hôte";
  $('#lobbyWait').textContent = host ? (S.playlists.length ? '' : 'Ajoute au moins une playlist pour lancer.') : `En attente que ${hostName} lance la partie…`;
  $('#lobbyErr').textContent = S.error || '';
}
$('#plList').addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (b) socket.emit('playlist:remove', { id: b.dataset.rm }); });
$('#plForm').addEventListener('submit', e => {
  e.preventDefault();
  const url = $('#plUrl').value.trim(); if (!url) return;
  $('#plBtn').disabled = true; $('#plBtn').textContent = 'Import…'; $('#plErr').textContent = '';
  socket.timeout(120000).emit('playlist:add', { url }, (err, res) => {
    $('#plBtn').disabled = false; $('#plBtn').textContent = 'Ajouter';
    if (err || !res || res.error) { $('#plErr').textContent = (res && res.error) || "L'import a pris trop de temps."; return; }
    $('#plUrl').value = ''; toast(`${res.count} morceaux ajoutés`);
  });
});
$('#teamSwitch').addEventListener('click', () => socket.emit('team:switch'));
$('#startBtn').addEventListener('click', () => { unlock(); socket.emit('game:start'); });
$('#copyLink').addEventListener('click', () => {
  const link = location.origin + '/r/' + S.code;
  (navigator.share ? navigator.share({ title: 'Blind test', text: `Rejoins ma room de blind test (code ${S.code})`, url: link }) : navigator.clipboard.writeText(link).then(() => toast('Lien copié')))
    .catch(() => {});
});

// ---------- manche ----------
function renderRound() {
  const r = S.round, s = S.settings, mine = S.mine || {};
  const hostName = (S.players.find(p => p.id === S.hostId) || {}).name || "l'hôte";
  $('#stopBtn').hidden = !isHost();
  if (S.state === 'loading' || !r) {
    $('#rndNo').textContent = S.progress ? `Morceau ${S.progress.i + 1} / ${S.progress.total}` : '';
    $('#ask').textContent = 'Chargement du morceau…';
    $('#opts').innerHTML = ''; $('#guessForm').hidden = true; $('#pass').hidden = true; $('#feedback').textContent = '';
    $('#foundChips').innerHTML = ''; $('#countdown').hidden = true; $('#vinyl').classList.remove('spin');
    renderLive(); return;
  }
  const key = r.seed + ':' + r.i;
  if (key !== roundKey) {
    roundKey = key; revealKey = null;
    stopAudio();
    if (audioHere()) {
      let begin = null; try { begin = r.begin ? atob(r.begin) : null; } catch {}
      if (begin) playBegin(begin, r.startAt, () => playAt(r.preview, r.startAt, r.seed), r.beginAt || 0);
      else playAt(r.preview, r.startAt, r.seed);
    }
    $('#feedback').textContent = '';
    $('#guess').value = '';
    $('#opts').className = 'opts';
    $('#opts').innerHTML = r.options ? r.options.map((o, i) => `<button type="button" data-k="${i}">${esc(o)}</button>`).join('') : '';
    startTicker();
  }
  if (r.pre) { try { prepareClip(key, JSON.parse(atob(r.pre))); } catch {} }
  $('#rndNo').textContent = `Morceau ${r.i + 1} / ${r.total}`;
  const sp = $('#speaker');
  sp.innerHTML = s.room === 'same'
    ? (isHost() ? '🔈 <b>Ton écran diffuse le son</b> pour toute la pièce : branche-le sur une enceinte.' : `🔈 Le son sort de <b>l'écran de ${esc(hostName)}</b>. Ton téléphone sert de manette.`)
    : '🎧 <b>En ligne</b> : le morceau démarre en même temps chez tout le monde.';
  if (s.start === 'begin' && !r.begin) sp.innerHTML += '<br><small>Début introuvable pour ce morceau : extrait Deezer à la place.</small>';
  $('#ask').textContent = s.mode === 'title' ? 'Quel est le titre ?' : s.mode === 'artist' ? "Qui est l'artiste ?" : 'Titre et artiste ?';
  const typed = !r.options;
  $('#opts').hidden = typed;
  $('#guessForm').hidden = !typed || mine.done || mine.spectator;
  $('#pass').hidden = !typed || mine.done || mine.spectator;
  if (r.options) {
    $('#opts').classList.toggle('locked', !!mine.done);
    $('#opts').querySelectorAll('button').forEach((b, i) => { b.disabled = !!mine.done || mine.spectator; b.classList.toggle('picked', mine.choice === i); });
  }
  const fb = $('#feedback');
  if (typed && mine.flash && zap.done !== roundKey) { zap.done = roundKey; zap($('#guessForm')); } // réponse tapée en moins de 2 s
  if (mine.spectator) { fb.textContent = 'Tu joueras dès le prochain morceau.'; fb.style.color = '#fff'; }
  else if (mine.done && mine.pts) { fb.textContent = `Bien joué, ${ordinal(mine.rank)} ! +${mine.pts} pts${mine.flash ? ' ⚡ éclair' : ''}`; fb.style.color = 'var(--sun)'; }
  else if (mine.done && r.options) { fb.textContent = 'Réponse enregistrée… verdict à la fin du morceau'; fb.style.color = '#fff'; }
  else if (mine.done) { fb.textContent = 'Tu as passé ce morceau'; fb.style.color = '#fff'; }
  else if (typed && (mine.ft || mine.fa)) { fb.textContent = `${mine.ft ? 'Titre' : 'Artiste'} trouvé ! +${mine.pts} pts. Il reste ${mine.ft ? "l'artiste" : 'le titre'}.`; fb.style.color = 'var(--sun)'; }
  $('#foundChips').innerHTML = S.players.filter(p => p.inRound).map(p => {
    const ok = typed ? p.found : p.answered;
    return `<span class="${ok ? 'ok' : ''}">${esc(p.name)}${ok ? (typed ? ' ✓' : ' a répondu') : ''}</span>`;
  }).join('');
  renderLive();
  tick();
}
function renderLive() {
  const hide = S.settings.answer !== 'type';
  const k = hide ? 'pre' : 'game';
  $('#liveTeams').innerHTML = teamsHtml(k);
  $('#liveBoard').innerHTML = lbHtml(sortBy(k), k, { status: p => !p.inRound ? 'Rejoint au prochain' : hide ? (p.answered ? 'A répondu' : 'Réfléchit…') : (p.found ? 'Trouvé' : p.answered ? 'A passé' : 'Cherche…') });
}
function tick() {
  if (!S) return;
  if (S.state === 'round' && S.round) {
    const r = S.round, t = now();
    if (wantPlaying && audio.paused && !audio.ended && audio.src && t < r.endAt - 300 && !tick.retry) {
      tick.retry = true;
      audio.play().catch(() => {}).finally(() => setTimeout(() => (tick.retry = false), 1000));
    }
    const before = r.startAt - t;
    $('#countdown').hidden = before <= 0;
    if (before > 0) $('#countdown').textContent = Math.ceil(before / 1000);
    $('#opts').style.visibility = before > 0 ? 'hidden' : '';
    $('#guessForm').style.visibility = before > 0 ? 'hidden' : '';
    $('#vinyl').classList.toggle('spin', before <= 0);
    const rem = Math.max(0, Math.min(r.endAt - t, r.dur * 1000));
    $('#timeBar').style.transform = `scaleX(${rem / (r.dur * 1000)})`;
    $('#rndTime').textContent = Math.ceil(rem / 1000) + ' s';
    if (before <= 0 && !$('#guessForm').hidden && document.activeElement !== $('#guess') && !tick.focused) { tick.focused = roundKey; $('#guess').focus({ preventScroll: true }); }
  }
  if (S.state === 'reveal' && S.reveal) {
    const left = Math.max(0, Math.ceil((S.reveal.nextAt - now()) / 1000));
    const hostName = (S.players.find(p => p.id === S.hostId) || {}).name || "l'hôte";
    $('#nextIn').textContent = isHost() ? `ou automatiquement dans ${left} s` : `Suite dans ${left} s (ou quand ${hostName} lance)`;
  }
}
function startTicker() { stopTicker(); tick.focused = null; ticker = setInterval(tick, 100); }
function stopTicker() { clearInterval(ticker); ticker = null; }
// ---------- effet « éclair » quand on répond en moins de 2 s ----------
function zap(el) {
  if (!el) return;
  el.classList.remove('zap'); void el.offsetWidth; el.classList.add('zap');
  setTimeout(() => el.classList.remove('zap'), 900);
  const layer = document.createElement('div');
  layer.className = 'sparks';
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  for (let i = 0; i < 14; i++) {
    const sp = document.createElement('i'), a = (i / 14) * Math.PI * 2 + Math.random() * 0.4, d = 60 + Math.random() * 70;
    sp.textContent = i % 3 ? '' : '⚡'; sp.className = i % 3 ? 'dot' : 'bolt';
    sp.style.setProperty('--x', Math.cos(a) * d + 'px'); sp.style.setProperty('--y', Math.sin(a) * d + 'px');
    sp.style.animationDelay = Math.random() * 80 + 'ms';
    layer.appendChild(sp);
  }
  const t = document.createElement('b'); t.textContent = '⚡ ÉCLAIR !'; layer.appendChild(t);
  el.appendChild(layer);
  setTimeout(() => layer.remove(), 1100);
}
const isFast = () => S && S.round && now() - S.round.startAt < 2000;

$('#opts').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  if (isFast()) zap(b);
  b.classList.add('picked'); $('#opts').classList.add('locked');
  $('#opts').querySelectorAll('button').forEach(x => (x.disabled = true));
  socket.emit('answer', { choice: +b.dataset.k });
});
$('#guessForm').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#guess').value.trim(); if (!text) return;
  const before = S.mine ? (S.mine.ft ? 1 : 0) + (S.mine.fa ? 1 : 0) : 0;
  socket.emit('answer', { text });
  $('#guess').value = '';
  // si l'état ne change pas, c'était faux
  setTimeout(() => {
    const after = S && S.mine ? (S.mine.ft ? 1 : 0) + (S.mine.fa ? 1 : 0) : 0;
    if (after === before && S && S.state === 'round') { const f = $('#guessForm'); f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake'); $('#feedback').textContent = 'Raté, essaie encore'; $('#feedback').style.color = '#fff'; }
  }, 400);
});
$('#pass').addEventListener('click', () => socket.emit('answer', { pass: true }));
$('#stopBtn').addEventListener('click', () => socket.emit('game:stop'));

// ---------- révélation ----------
function renderReveal() {
  const v = S.reveal; if (!v) return;
  const key = v.deezerId + ':' + (S.progress ? S.progress.i : 0);
  if (key !== revealKey) {
    revealKey = key;
    const preloaded = v.clip && ytPlayer && preKey === roundKey && !preFailed;
    const clipBroken = v.clip && preKey === roundKey && preFailed;
    roundKey = null;
    stopAudio(preloaded); startTicker();
    $('#floaters').innerHTML = '';
    const media = $('#clipMedia');
    if (preloaded) {
      try {
        ytPlayer.seekTo(v.clip.start, true);
        if (audioHere()) { ytPlayer.unMute(); ytPlayer.setVolume(vol); }
        ytPlayer.playVideo();
        if (audioHere()) setTimeout(() => { if (ytPlayer && ytPlayer.isMuted && ytPlayer.isMuted()) addUnmute(); }, 1200);
      } catch {}
    } else if (v.clip && !clipBroken) {
      media.innerHTML = '<div id="yt"></div>';
      loadYT().then(YT => {
        if (!YT || revealKey !== key) return;
        ytPlayer = new YT.Player('yt', {
          videoId: v.clip.videoId,
          playerVars: { start: v.clip.start, autoplay: 1, playsinline: 1, controls: 0, rel: 0, modestbranding: 1, mute: 1 },
          events: {
            onError: () => { if (revealKey === key) showCover(); },
            onReady: e => {
              e.target.playVideo();
              if (audioHere()) {
                e.target.unMute(); e.target.setVolume(vol);
                setTimeout(() => { if (ytPlayer && ytPlayer.isMuted && ytPlayer.isMuted()) addUnmute(); }, 1200);
              }
            },
          },
        });
      });
    } else showCover();
  }
  $('#ansT').textContent = v.title;
  $('#ansA').textContent = v.artist + (v.album ? ' · ' + v.album : '');
  $('#order').innerHTML = v.order.length ? v.order.map((o, i) => `<li><b>${ordinal(i + 1)}</b> ${esc(o.name)} · ${secs(o.ms)}${o.flash ? ' ⚡' : ''}</li>`).join('') : '<li>Personne n\'a trouvé</li>';
  $('#revTeams').innerHTML = teamsHtml('game');
  $('#revBoard').innerHTML = lbHtml(sortBy('game'), 'game', { plus: true });
  $('#nextBtn').hidden = !isHost();
  $('#nextBtn').textContent = v.last ? 'Voir le classement' : 'Morceau suivant';
  tick();
}
// Pas de clip (ou clip bloqué) : pochette floutée en fond + extrait Deezer rejoué
function showCover() {
  const v = S && S.reveal; if (!v) return;
  if (ytPlayer) { try { ytPlayer.destroy(); } catch {} ytPlayer = null; }
  const c = v.cover ? `url("${encodeURI(v.cover)}")` : 'none';
  $('#clipMedia').innerHTML = `<div class="cover" style="background-image:${c}"></div>${v.cover ? `<div class="coverimg" style="background-image:${c}"></div>` : ''}`;
  if (audioHere() && S.round) playAt(S.round.preview, now(), S.round.seed);
}
function addUnmute() {
  if ($('#clip .unmute')) return;
  const b = document.createElement('button'); b.className = 'btn-sun unmute'; b.textContent = '🔊 Activer le son';
  b.onclick = () => { try { ytPlayer.unMute(); ytPlayer.playVideo(); } catch {} b.remove(); };
  $('#clip').appendChild(b);
}
$('#nextBtn').addEventListener('click', () => socket.emit('next'));
$('#reacts').innerHTML = EMO.map(e => `<button type="button" aria-label="Réagir ${e}">${e}</button>`).join('');
$('#reacts').addEventListener('click', e => { const b = e.target.closest('button'); if (b) socket.emit('react', { emoji: b.textContent }); });
socket.on('react', ({ emoji, name }) => {
  if (show.cur !== 'reveal') return;
  const d = document.createElement('div'); d.className = 'fl'; d.style.left = (8 + Math.random() * 80) + '%';
  d.textContent = emoji; const sm = document.createElement('small'); sm.textContent = name; d.appendChild(sm);
  $('#floaters').appendChild(d); setTimeout(() => d.remove(), 2500);
});

// ---------- fin de partie ----------
function renderEnd() {
  const g = sortBy('game');
  let title = g[0] ? (g[0].id === S.meId ? 'Tu gagnes la partie !' : `${g[0].name} gagne la partie`) : 'Fin de la partie';
  if (S.settings.teams) { const t = [0, 0]; S.players.forEach(p => (t[p.team] += p.game)); title = t[0] === t[1] ? 'Égalité entre les équipes !' : `Les ${TEAMS[t[0] > t[1] ? 0 : 1]} gagnent la partie`; }
  $('#endTitle').textContent = title;
  $('#podium').innerHTML = [g[1], g[0], g[2]].map((p, i) => p ? `<div class="p${[2, 1, 3][i]}"><b>${esc(p.name)}</b><span>${p.game} pts</span></div>` : '<span></span>').join('');
  $('#endTeams').innerHTML = teamsHtml('game'); $('#roomTeams').innerHTML = teamsHtml('score');
  $('#gameBoard').innerHTML = lbHtml(g, 'game');
  $('#roomBoard').innerHTML = lbHtml(sortBy('score'), 'score');
  $('#gamesPlayed').textContent = `· ${S.games} partie${S.games > 1 ? 's' : ''}`;
  $('#recap').innerHTML = (S.history || []).map(h => {
    const q = encodeURIComponent(h.title + ' ' + h.artist);
    return `<li><div><b>${esc(h.title)} · ${esc(h.artist)}</b><span class="who">${h.first ? `Trouvé en premier par ${esc(h.first)} en ${secs(h.firstMs)} · ${h.found} bonne${h.found > 1 ? 's' : ''} réponse${h.found > 1 ? 's' : ''}` : "Personne n'a trouvé"}</span></div><div class="lnk">${String(h.deezerId).startsWith('yt:') ? `<a href="https://www.youtube.com/watch?v=${encodeURIComponent(String(h.deezerId).slice(3))}" target="_blank" rel="noopener">Vidéo</a>` : `<a href="https://www.deezer.com/track/${encodeURIComponent(h.deezerId)}" target="_blank" rel="noopener">Deezer</a>`}<a href="https://www.youtube.com/results?search_query=${q}" target="_blank" rel="noopener">YouTube</a></div></li>`;
  }).join('');
  const hostName = (S.players.find(p => p.id === S.hostId) || {}).name || "l'hôte";
  $('#endActions').innerHTML = isHost()
    ? '<button class="btn-sun big" id="againBtn">Rejouer avec les mêmes réglages</button><button class="btn-ghost" id="toLobby">Réglages et playlists</button><button class="btn-ghost" id="quitBtn">Quitter</button>'
    : `<p style="margin:0;width:100%;text-align:center">${esc(hostName)} va relancer une partie…</p><button class="btn-ghost" id="toLobby">Voir les playlists</button><button class="btn-ghost" id="quitBtn">Quitter la room</button>`;
  const again = $('#againBtn'); if (again) again.onclick = () => { unlock(); socket.emit('game:start'); };
  $('#toLobby').onclick = () => { endShowLobby = true; render(); };
  $('#quitBtn').onclick = leave;
}
})();
