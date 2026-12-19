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
  if (DEMO || String(trackId).startsWith('yt:')) return null;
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
// ---------- choix du clip YouTube ----------
const fold = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
// mots qui signalent une autre version que l'originale
const BAD = ['live', 'concert', 'cover', 'remix', 'karaoke', 'instrumental', 'lyrics', 'lyric', 'paroles', 'letra',
  'reaction', 'acoustic', 'acoustique', 'sped up', 'slowed', 'nightcore', '8d', 'tutorial', 'piano', 'guitar',
  'extended', 'medley', 'tribute', 'parody', 'parodie', 'mashup', 'bass boosted', 'reverb', 'unplugged', 'session',
  'version longue', 'tiktok', 'fan made', 'fanmade', 'teaser', 'trailer', 'interview', 'making of', 'behind the scenes', 'shorts',
  'amv', 'gmv', 'mmd', 'edit', 'animation', 'animated', 'fortnite', 'minecraft', 'roblox', 'sonic', 'anime', 'meme', 'dance', 'choreography', 'choregraphie', 'just dance'];

// Note un résultat YouTube : plus c'est haut, plus c'est probablement le bon clip (vidéo, pas image fixe)
function songMatch(track, v) {
  const title = fold(v.title), song = fold(track.title);
  if (song && title.includes(song)) return 1;
  const w = song.split(' ').filter(x => x.length > 2);
  return w.length ? w.filter(x => title.includes(x)).length / w.length : 0;
}
// La chaîne est-elle celle de l'artiste ? (« Black Eyed Peas », « BlackEyedPeasVEVO », « Angèle Officiel »…)
const squash = x => fold(x).replace(/\bthe\b/g, '').replace(/ /g, '');
function officialChannel(track, v) {
  const chan = fold(v.channel);
  if (/ topic$/.test(chan)) return false; // chaîne auto-générée, image fixe
  const c = squash(v.channel).replace(/(vevo|officiel|official|offical|music|musique|tv|channel|chaine)/g, '');
  const artists = [track.artist, ...String(track.artist).split(/\s*(?:,|&| feat\.? | ft\.? | x | and | et )\s*/i)].map(squash).filter(x => x.length >= 3);
  return !!c && artists.some(a => c === a || (c.length >= 4 && (c.includes(a) || a.includes(c))));
}
// chaînes de maisons de disques : leurs clips sont les officiels même si la chaîne n'a pas le nom de l'artiste
const LABELS = /(fueled by ramen|warner|atlantic|interscope|columbia|rca records|sony music|universal music|island records|def jam|capitol|parlophone|republic records|epic records|elektra|because music|ed banger|polydor|virgin|emi|mercury|xl recordings|domino|sub pop|roadrunner|spinnin|armada|monstercat|ultra music|big beat|nettwerk|believe|wagram|play two|tf1 musique|barclay|caroline|motown|geffen|astralwerks|ninja tune|warp records|rhino|legacy recordings|top dawg|young money|cash money|aftermath|mom\+pop|300 entertainment|asylum|nuclear blast|epitaph|fearless|rise records|hopeless|kitsune|record makers|pias|naive)/;
function scoreVideo(track, v) {
  const title = fold(v.title), chan = fold(v.channel), desc = fold(v.desc), artist = fold(track.artist);
  const own = fold(track.title + ' ' + track.album); // mots déjà présents dans le vrai titre (ex. un morceau « Live »)
  let sc = 0;
  const m = songMatch(track, v);
  sc += m === 1 ? 40 : 30 * m - 20;
  v.official = officialChannel(track, v);
  if (v.official) sc += 80; // priorité : la chaîne officielle de l'artiste
  else if (LABELS.test(chan)) { v.official = true; sc += 60; }
  else {
    sc -= 30; // vidéo d'un inconnu : seulement si rien d'officiel
    const mainArtist = artist.split(/ (?:feat|ft|and|x|with) /)[0];
    if (mainArtist && title.includes(mainArtist)) sc += 10; else sc -= 30;
  }
  if (/official (music )?video|clip officiel|official clip|music video|video officielle|videoclip/.test(title)) sc += 30;
  // image fixe : chaînes « Topic » auto-générées, « Official Audio », visualizer…
  if (/ topic$/.test(chan) || /provided to youtube by|auto generated/.test(desc)) sc -= 40;
  if (/\b(official )?audio\b|visuali[sz]er|audio officiel|static|cover art/.test(title)) sc -= 30;
  // autre version (live, remix, paroles, fan…) : rédhibitoire, même sur la chaîne officielle
  for (const b of BAD) if (new RegExp('\\b' + b + '\\b').test(title) && !new RegExp('\\b' + b + '\\b').test(own)) sc -= 100;
  if (/\bx\b/.test(title) && !/\bx\b/.test(own + ' ' + artist)) sc -= 100; // mashup « A x B »
  // mots en trop avant le titre (« Fergie - TOO MUCH x London Bridge ») : probablement un autre morceau
  const song = fold(track.title), at = title.indexOf(song);
  if (song && at > 0) {
    let before = ' ' + title.slice(0, at) + ' ';
    for (const a of [artist, ...artist.split(/ (?:feat|ft|and|x|with|et) /), 'the', 'official', 'video', 'clip']) if (a) before = before.split(' ' + a + ' ').join(' ');
    const extra = before.trim().split(' ').filter(w => w.length > 1 && !/^\d+k$|^hd$/.test(w)).length;
    sc -= 40 * Math.min(extra, 3);
  }
  if (v.dur && track.duration) {
    const d = v.dur - track.duration; // un clip a souvent une intro ou une fin plus longue : on tolère large
    if (d < -40 || d > 300) sc -= 25;
    if (v.dur > 900) sc -= 40; // concert entier, compilation…
  }
  return sc;
}

// journal des derniers choix de clip (diagnostic, aucune requête YouTube en plus)
const clipLog = [];
function logClip(track, entry) {
  clipLog.unshift({ at: new Date().toISOString(), track: `${track.artist} - ${track.title}`, album: track.album, dur: track.duration, ...entry });
  clipLog.length = Math.min(clipLog.length, 60);
}
async function findClip(track) {
  // morceau venant d'une playlist YouTube : la vidéo est déjà choisie, aucune requête
  if (track.yt) return { videoId: track.yt.id, start: track.yt.dur ? Math.max(20, Math.round(track.yt.dur * 0.35)) : 45, begin: track.yt.id };
  if (!YT_KEY || DEMO) return null;
  if (Date.now() < ytPausedUntil) { logClip(track, { result: 'quota épuisé, en pause' }); return null; }
  if (clipCache.has(track.id)) return clipCache.get(track.id);
  try {
    const q = `${track.artist} ${track.title} official video`;
    // même coût de quota pour 1 ou 10 résultats : on en prend 10 et on choisit le meilleur
    const s = await getJSON(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&videoSyndicated=true&regionCode=${YT_REGION}&maxResults=10&q=${encodeURIComponent(q)}&key=${YT_KEY}`);
    const cands = (s.items || []).map(it => ({ id: it.id.videoId, title: decodeHtml(it.snippet.title), channel: decodeHtml(it.snippet.channelTitle), desc: decodeHtml(it.snippet.description) })).filter(c => c.id);
    if (!cands.length) { logClip(track, { result: 'aucun résultat' }); clipCache.set(track.id, null); return null; }
    const v = await getJSON(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${cands.map(c => c.id).join(',')}&key=${YT_KEY}`);
    const durs = new Map((v.items || []).map(it => [it.id, parseIsoDuration(it.contentDetails.duration)]));
    cands.forEach((c, i) => { c.dur = durs.get(c.id) || 0; c.score = scoreVideo(track, c) + (10 - i); }); // petit bonus pour l'ordre de YouTube
    cands.sort((a, b) => b.score - a.score);
    const best = cands.find(c => songMatch(track, c) >= 0.5) || cands[0]; // le meilleur qui est bien le bon morceau
    // on refuse seulement ce qui n'est clairement pas le bon morceau (sinon mieux vaut un clip qu'une pochette)
    // une vidéo non officielle n'est gardée que si elle est vraiment propre ; sinon la pochette
    const reject = songMatch(track, best) < 0.5 || (!best.official && best.score < 25) || best.score < -10;
    logClip(track, { result: reject ? 'pochette' : best.id, cands: cands.map(c => ({ id: c.id, score: c.score, off: c.official, dur: c.dur, title: c.title, channel: c.channel })) });
    const clip = { videoId: best.id, start: best.dur ? Math.max(20, Math.round(best.dur * 0.35)) : 45 };
    // mode « début » : il faut l'enregistrement studio exact (même durée), qui démarre à la 1re note
    const own = fold(track.title + ' ' + track.album);
    const exact = cands.filter(c => c.dur && track.duration && Math.abs(c.dur - track.duration) <= 12 && songMatch(track, c) >= 0.5
      && !BAD.some(b => new RegExp('\\b' + b + '\\b').test(fold(c.title)) && !new RegExp('\\b' + b + '\\b').test(own)))
      .map(c => ({ c, k: (/ topic$/.test(fold(c.channel)) ? 40 : 0) + (c.official ? 20 : 0) + (/\baudio\b/.test(fold(c.title)) ? 15 : 0) - Math.abs(c.dur - track.duration) }))
      .sort((a, b) => b.k - a.k);
    if (exact.length) clip.begin = exact[0].c.id;
    if (reject) { clip.videoId = null; } // pas de clip fiable : pochette, mais la piste « début » reste utilisable
    if (!clip.videoId && !clip.begin) { clipCache.set(track.id, null); return null; }
    clipCache.set(track.id, clip);
    return clip;
  } catch (e) {
    console.warn('YouTube :', e.message);
    logClip(track, { result: 'erreur : ' + e.message.slice(0, 200) });
    if (/HTTP 429/.test(e.message)) ytPausedUntil = Date.now() + 10 * 60 * 1000; // quota ou limite : on réessaie dans 10 min
    else if (/HTTP 403|quota/i.test(e.message)) { ytPausedUntil = nextQuotaReset(); console.warn('Quota YouTube atteint : clips en pause jusqu\'à', new Date(ytPausedUntil).toISOString()); }
    return null;
  }
}

function decodeHtml(x) {
  return String(x || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

// ---------- playlist YouTube : chaque vidéo de la playlist EST le clip (aucune recherche, presque pas de quota) ----------
// Coût : 1 unité pour 50 vidéos (liste) + 1 unité pour 50 vidéos (durées). Une playlist de 400 titres ≈ 16 unités.
function parseVideoTitle(title, channel) {
  let t = String(title || '')
    .replace(/\s*[([][^)\]]*(official|officiel|clip|video|vidéo|audio|lyrics?|paroles|hd|4k|remaster|visuali[sz]er|explicit|music)[^)\]]*[)\]]/gi, '')
    .replace(/\s*\|.*$/, '').replace(/\s{2,}/g, ' ').trim();
  const chan = String(channel || '').replace(/\s*-\s*topic$/i, '').replace(/vevo$/i, '').trim();
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m) return { artist: m[1].trim(), title: m[2].replace(/["“”]/g, '').trim() };
  return { artist: chan, title: t.replace(/["“”]/g, '').trim() }; // chaînes « Topic » : le titre seul, l'artiste = la chaîne
}
async function youtubePlaylist(id) {
  if (!YT_KEY) throw new Error("Les playlists YouTube demandent une clé API YouTube (voir le README).");
  if (Date.now() < ytPausedUntil) throw new Error('Quota YouTube du jour atteint : réessaie demain (vers 9 h).');
  const items = [];
  let token = '', name = 'Playlist YouTube';
  try {
    const meta = await getJSON(`https://www.googleapis.com/youtube/v3/playlists?part=snippet&id=${id}&key=${YT_KEY}`);
    if (meta.items && meta.items[0]) name = meta.items[0].snippet.title;
    do {
      const r = await getJSON(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${id}&pageToken=${token}&key=${YT_KEY}`);
      items.push(...(r.items || []));
      token = r.nextPageToken || '';
    } while (token && items.length < 500);
  } catch (e) {
    if (/HTTP 404/.test(e.message)) throw new Error('Playlist YouTube introuvable : vérifie qu\'elle est publique ou « non répertoriée ».');
    if (/HTTP 403|HTTP 429/.test(e.message)) throw new Error('Quota YouTube du jour atteint : réessaie demain (vers 9 h).');
    throw e;
  }
  const vids = items.map(it => ({ id: it.snippet.resourceId && it.snippet.resourceId.videoId, title: decodeHtml(it.snippet.title), channel: decodeHtml(it.snippet.videoOwnerChannelTitle || ''),
    thumb: it.snippet.thumbnails && ((it.snippet.thumbnails.high || it.snippet.thumbnails.medium || it.snippet.thumbnails.default || {}).url) }))
    .filter(v => v.id && !/^(private|deleted) video$/i.test(v.title));
  // durées et vidéos lisibles hors de YouTube (1 unité pour 50)
  const info = new Map();
  for (let i = 0; i < vids.length; i += 50) {
    const r = await getJSON(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails,status&id=${vids.slice(i, i + 50).map(v => v.id).join(',')}&key=${YT_KEY}`).catch(() => ({ items: [] }));
    for (const it of r.items || []) info.set(it.id, { dur: parseIsoDuration(it.contentDetails.duration), ok: it.status.embeddable !== false && it.status.privacyStatus !== 'private' });
  }
  const tracks = [];
  for (const v of vids) {
    const inf = info.get(v.id);
    if (!inf || !inf.ok) continue;
    const parsed = parseVideoTitle(v.title, v.channel);
    let t = null;
    // on cherche le même morceau sur Deezer (gratuit) pour avoir des titres propres et l'extrait « refrain »
    const d = await deezerSearch(`${parsed.artist} ${parsed.title}`).catch(() => null);
    if (d && (fold(v.title).includes(fold(d.title)) || fold(d.title).includes(fold(parsed.title))) && (fold(v.title + ' ' + v.channel).includes(fold(d.artist).split(' ').sort((x, y) => y.length - x.length)[0]))) t = d;
    if (!t) t = { id: 'yt:' + v.id, title: cleanTitle(parsed.title), artist: parsed.artist, album: '', cover: v.thumb || '', duration: inf.dur, hasPreview: false };
    t.yt = { id: v.id, dur: inf.dur };
    if (t.title && t.artist) tracks.push(t);
    await sleep(110); // Deezer : max ~50 requêtes / 5 s
  }
  return { name, tracks };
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
  pl.tracks = pl.tracks.filter(t => (t.hasPreview || t.yt) && t.title && t.artist);
  if (!pl.tracks.length) throw new Error('Aucun morceau écoutable trouvé dans cette playlist.');
  pl.source = r.source;
  return pl;
}

module.exports = { clipLog, importPlaylist, freshPreview, findClip, scoreVideo, cleanTitle, resolveUrl, DEMO, hasYouTube: () => !!YT_KEY && Date.now() >= ytPausedUntil };
