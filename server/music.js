// Récupération des morceaux : Deezer (principal), YouTube et Spotify (optionnels).
// Tout passe par le serveur, car l'API Deezer n'autorise pas les appels directs depuis un navigateur (CORS).
const fs = require('fs');
const path = require('path');

const DEMO = process.env.DEMO_MUSIC === '1';
const YT_KEY = process.env.YOUTUBE_API_KEY || '';
const YT_REGION = process.env.YOUTUBE_REGION || 'FR';   // clips visibles dans ce pays
const SP_ID = process.env.SPOTIFY_CLIENT_ID || '';
const SP_SECRET = process.env.SPOTIFY_CLIENT_SECRET || '';
const DZ = 'https://api.deezer.com';

// ---------- utilitaires ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { 'Accept-Language': 'fr', ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${new URL(url).host}`);
  const data = await res.json();
  if (data && data.error) {
    // Deezer limite à ~50 requêtes / 5 s : on attend et on réessaie une fois
    if (data.error.code === 4 && !opts._retried) { await sleep(5000); return getJSON(url, { ...opts, _retried: true }); }
    throw new Error(data.error.message || 'Erreur Deezer');
  }
  return data;
}

// Nettoie un titre pour le jeu : enlève (feat. …), [From …], - Remastered, (Radio Edit)…
function cleanTitle(t) {
  return String(t || '')
    .replace(/\s*[([][^)\]]*(feat\.?|ft\.?|with |from |remaster|version|edit|mix|live|bonus|deluxe|original motion picture|soundtrack)[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+.*(remaster|version|edit|mix|live|mono|stereo).*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function fromDeezer(t) {
  return {
    id: String(t.id),
    title: cleanTitle(t.title_short || t.title),
    artist: (t.artist && t.artist.name) || '',
    album: (t.album && t.album.title) || '',
    cover: (t.album && (t.album.cover_big || t.album.cover_medium)) || '',
    duration: t.duration || 0,
    hasPreview: !!t.preview,
  };
}

// ---------- détection du type de lien ----------
async function resolveUrl(raw) {
  let url = String(raw || '').trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  let u;
  try { u = new URL(url); } catch { throw new Error("Ce lien n'est pas valide."); }
  // liens courts Deezer (link.deezer.com/s/…, deezer.page.link) : on suit la redirection
  if (/^(link\.deezer\.com|deezer\.page\.link|dzr\.page\.link)$/i.test(u.hostname)) {
    const res = await fetch(url, { redirect: 'follow' });
    u = new URL(res.url);
    if (!/deezer\.com$/i.test(u.hostname)) {
      const html = await res.text();
      const m = html.match(/deezer\.com\/(?:[a-z]{2}\/)?(playlist|album)\/(\d+)/i);
      if (m) return { source: 'deezer', kind: m[1], id: m[2] };
    }
  }
  if (/deezer\.com$/i.test(u.hostname)) {
    const m = u.pathname.match(/\/(playlist|album)\/(\d+)/i);
    if (m) return { source: 'deezer', kind: m[1].toLowerCase(), id: m[2] };
  }
  if (/(youtube\.com|youtu\.be)$/i.test(u.hostname)) {
    const list = u.searchParams.get('list');
    if (list) return { source: 'youtube', kind: 'playlist', id: list };
  }
  if (/spotify\.com$/i.test(u.hostname)) {
    const m = u.pathname.match(/\/playlist\/([A-Za-z0-9]+)/);
    if (m) return { source: 'spotify', kind: 'playlist', id: m[1] };
  }
  throw new Error('Lien non reconnu : colle un lien de playlist Deezer, YouTube ou Spotify.');
}

// ---------- Deezer ----------
async function deezerPlaylist(kind, id) {
  const meta = await getJSON(`${DZ}/${kind}/${id}`);
  const tracks = [];
  let next = `${DZ}/${kind}/${id}/tracks?limit=100&index=0`;
  while (next && tracks.length < 2000) {
    const page = await getJSON(next);
    for (const t of page.data || []) if (t.id > 0 && t.readable !== false) tracks.push(fromDeezer(t));
    next = page.next || null;
  }
  return { name: meta.title || 'Playlist Deezer', tracks };
}

// L'URL de l'extrait expire au bout de ~15 min : on la redemande juste avant chaque manche.
async function freshPreview(trackId) {
  if (DEMO) return null;
  const t = await getJSON(`${DZ}/track/${trackId}`);
  return t.preview || null;
}

async function deezerSearch(q) {
  const r = await getJSON(`${DZ}/search?limit=1&q=${encodeURIComponent(q)}`);
  return r.data && r.data[0] ? fromDeezer(r.data[0]) : null;
}

// ---------- YouTube (optionnel, clé API requise) ----------
function parseIsoDuration(iso) {
  const m = String(iso).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

const clipCache = new Map();
let ytPausedUntil = 0;   // quota dépassé : on n'interroge plus YouTube jusqu'à la remise à zéro
function nextQuotaReset() {
  // YouTube remet le quota à zéro à minuit, heure du Pacifique (≈ 8 h ou 9 h UTC) : on attend 9 h UTC
  const d = new Date(); d.setUTCHours(9, 5, 0, 0);
  if (d <= new Date()) d.setUTCDate(d.getUTCDate() + 1);
  return d.getTime();
}
// Trouve le clip et un point de départ proche du refrain (heuristique : ~35 % de la durée).
async function findClip(track) {
  if (!YT_KEY || DEMO || Date.now() < ytPausedUntil) return null;
  if (clipCache.has(track.id)) return clipCache.get(track.id);
  try {
    const q = `${track.artist} ${track.title} official video`;
    const s = await getJSON(`https://www.googleapis.com/youtube/v3/search?part=id&type=video&videoEmbeddable=true&videoSyndicated=true&regionCode=${YT_REGION}&maxResults=1&q=${encodeURIComponent(q)}&key=${YT_KEY}`);
    const vid = s.items && s.items[0] && s.items[0].id.videoId;
    if (!vid) { clipCache.set(track.id, null); return null; }
    const v = await getJSON(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${vid}&key=${YT_KEY}`);
    const dur = parseIsoDuration(v.items && v.items[0] && v.items[0].contentDetails.duration);
    const clip = { videoId: vid, start: dur ? Math.max(20, Math.round(dur * 0.35)) : 45 };
    clipCache.set(track.id, clip);
    return clip;
  } catch (e) {
    console.warn('YouTube :', e.message);
    if (/HTTP 403|quota/i.test(e.message)) { ytPausedUntil = nextQuotaReset(); console.warn('Quota YouTube atteint : clips en pause jusqu\'à', new Date(ytPausedUntil).toISOString()); }
    return null;
  }
}

async function youtubePlaylist(id) {
  if (!YT_KEY) throw new Error("Les playlists YouTube demandent une clé API YouTube (voir le README).");
  const items = [];
  let token = '';
  do {
    const r = await getJSON(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${id}&pageToken=${token}&key=${YT_KEY}`);
    items.push(...(r.items || []));
    token = r.nextPageToken || '';
  } while (token && items.length < 200);
  const tracks = [];
  for (const it of items) {
    const raw = it.snippet.title.replace(/\s*[([].*?(official|clip|video|audio|lyrics|hd|4k).*?[)\]]/gi, '');
    const t = await deezerSearch(raw).catch(() => null);
    if (t) tracks.push(t);
    await sleep(120);
  }
  return { name: 'Playlist YouTube', tracks };
}

// ---------- Spotify (optionnel, expérimental) ----------
let spToken = { value: '', exp: 0 };
async function spotifyToken() {
  if (spToken.exp > Date.now()) return spToken.value;
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${SP_ID}:${SP_SECRET}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const d = await res.json();
  if (!d.access_token) throw new Error('Connexion à Spotify impossible (identifiants ?).');
  spToken = { value: d.access_token, exp: Date.now() + (d.expires_in - 60) * 1000 };
  return spToken.value;
}

async function spotifyPlaylist(id) {
  if (!SP_ID || !SP_SECRET) throw new Error('Les playlists Spotify demandent des identifiants Spotify (voir le README).');
  const tok = await spotifyToken();
  const meta = await getJSON(`https://api.spotify.com/v1/playlists/${id}?fields=name`, { headers: { Authorization: 'Bearer ' + tok } });
  const tracks = [];
  let next = `https://api.spotify.com/v1/playlists/${id}/tracks?limit=100&fields=next,items(track(name,artists(name),external_ids(isrc)))`;
  while (next && tracks.length < 300) {
    const r = await getJSON(next, { headers: { Authorization: 'Bearer ' + tok } });
    for (const it of r.items || []) {
      const t = it.track; if (!t) continue;
      let found = null;
      if (t.external_ids && t.external_ids.isrc) found = await getJSON(`${DZ}/track/isrc:${t.external_ids.isrc}`).then(fromDeezer).catch(() => null);
      if (!found) found = await deezerSearch(`${t.artists[0] && t.artists[0].name} ${t.name}`).catch(() => null);
      if (found) tracks.push(found);
      await sleep(120);
    }
    next = r.next;
  }
  return { name: meta.name || 'Playlist Spotify', tracks };
}

// ---------- point d'entrée ----------
function demoPlaylist() {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'sample-playlist.json'), 'utf8'));
  return { name: d.name + ' · mode démo', tracks: d.tracks.map(t => ({ ...t, id: String(t.id), cover: '', hasPreview: true })) };
}

async function importPlaylist(url) {
  if (DEMO) return demoPlaylist();
  const r = await resolveUrl(url);
  let pl;
  if (r.source === 'deezer') pl = await deezerPlaylist(r.kind, r.id);
  else if (r.source === 'youtube') pl = await youtubePlaylist(r.id);
  else pl = await spotifyPlaylist(r.id);
  // on ne garde que les titres qui ont un extrait écoutable
  pl.tracks = pl.tracks.filter(t => t.hasPreview && t.title && t.artist);
  if (!pl.tracks.length) throw new Error('Aucun morceau écoutable trouvé dans cette playlist.');
  pl.source = r.source;
  return pl;
}

module.exports = { importPlaylist, freshPreview, findClip, cleanTitle, resolveUrl, DEMO, hasYouTube: () => !!YT_KEY && Date.now() >= ytPausedUntil };
