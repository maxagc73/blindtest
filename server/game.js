// Règles du jeu : comparaison des réponses, propositions, calcul des points.

const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Normalise une réponse : minuscules, sans accents, sans ponctuation ni petits mots.
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ')
  .replace(/\b(le|la|les|l|the|a|an|de|du|des|d|en|n|and|et)\b/g, ' ')
  .replace(/\s+/g, ' ').trim();

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// Tolère les fautes (1 erreur pour 5 lettres) et les réponses partielles assez longues.
function matches(guess, answer) {
  const g = norm(guess), n = norm(answer);
  if (!g || !n) return false;
  if (g === n || g.replace(/ /g, '') === n.replace(/ /g, '')) return true;  // "rem" = "R.E.M."
  if (n.length >= 4 && lev(g, n) <= Math.floor(n.length / 5)) return true;
  if (g.length >= 4 && n.includes(g) && g.length >= n.length * 0.6) return true;
  // "linkin park" accepté pour "Linkin Park feat. X" etc.
  if (n.length > 6 && g.length >= 4 && n.startsWith(g + ' ')) return true;
  return false;
}

const label = (t, mode) => mode === 'title' ? t.title : mode === 'artist' ? t.artist : `${t.title} — ${t.artist}`;

// Propositions : la bonne réponse + des leurres pris dans la même playlist (plus crédibles).
function buildOptions(track, pool, mode, count) {
  const right = label(track, mode);
  const set = new Set([right]);
  // Pas de leurre "bon titre + mauvais artiste" : ça désignerait le bon titre.
  // Chaque proposition est un vrai morceau de la playlist, avec un titre différent de la bonne réponse.
  const candidates = shuffle(pool.filter(t => t.id !== track.id && norm(t.title) !== norm(track.title)).map(t => label(t, mode)));
  for (const c of candidates) {
    if (set.size >= count) break;
    if ([...set].some(x => norm(x) === norm(c))) continue;
    set.add(c);
  }
  return { options: shuffle([...set]), right };
}

// Points selon l'ordre : 1er = 1000, dernier = 400, + 200 si réponse en moins de 2 s.
// En mode "titre + artiste", chaque moitié vaut la moitié des points.
function points({ rank, players, elapsedMs, half }) {
  // 1000 pour le 1er, puis 100 de moins par place (400 minimum) : l'écart reste raisonnable à 2 joueurs
  let p = Math.max(400, 1000 - 100 * (rank - 1));
  const flash = elapsedMs < 2000;
  if (flash) p += 200;
  if (half) p /= 2;
  return { pts: Math.round(p / 10) * 10, flash };
}

module.exports = { shuffle, norm, lev, matches, label, buildOptions, points };
