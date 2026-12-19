// Tests rapides des règles : node test/game.test.js
const assert = require('assert');
const { matches, buildOptions, points, norm } = require('../server/game');
const { cleanTitle } = require('../server/music');
const pool = require('../data/sample-playlist.json').tracks.map(t => ({ ...t, id: String(t.id) }));

let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

// réponses tapées
ok(matches('in the end', 'In the End'), 'exact');
ok(matches('linkin parc', 'Linkin Park'), 'une faute');
ok(matches('twenty one pilot', 'Twenty One Pilots'), 'pluriel oublié');
ok(matches('deviens genial', 'Deviens génial'), 'accents');
ok(matches('rem', 'R.E.M.'), 'ponctuation');
ok(matches('bitter sweet', 'Bitter Sweet Symphony'), 'début assez long');
ok(!matches('numb', 'In the End'), 'mauvaise réponse');
ok(!matches('the', 'The Judge'), 'trop court');
ok(!matches('abba', 'Boney M.'), 'autre artiste');

// nettoyage des titres
ok(cleanTitle('Zero (From the Original Motion Picture "Ralph Breaks The Internet")') === 'Zero', 'from');
ok(cleanTitle('Flower In A Hurricane (feat. Tame Impala, SZA) [From GTAVI: Original Score]') === 'Flower In A Hurricane', 'feat + from');
ok(cleanTitle('A Kind Of Magic (Remastered 2011)') === 'A Kind Of Magic', 'remaster');
ok(cleanTitle('Smells Like Funk - Album Version') === 'Smells Like Funk', 'version');
ok(cleanTitle('Numb') === 'Numb', 'intact');

// propositions
for (const mode of ['title', 'artist', 'both']) for (const k of [4, 6]) {
  const t = pool[3];
  const { options, right } = buildOptions(t, pool, mode, k);
  ok(options.length === k, `${k} propositions en mode ${mode}`);
  ok(options.includes(right), 'la bonne réponse est dedans');
  ok(new Set(options.map(norm)).size === k, 'pas de doublon');
}

// points
const p = (rank, players, ms, half) => points({ rank, players, elapsedMs: ms, half }).pts;
ok(p(1, 5, 5000) === 1000, '1er');
ok(p(5, 5, 5000) === 400, 'dernier');
ok(p(3, 5, 5000) === 700, 'milieu');
ok(p(1, 5, 1500) === 1200, 'bonus éclair');
ok(p(1, 1, 5000) === 1000, 'seul joueur');
ok(p(1, 4, 5000, true) === 500, 'moitié en mode titre + artiste');

console.log(`✓ ${n} vérifications OK`);
