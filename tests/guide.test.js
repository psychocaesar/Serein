// Teste la logique du guide telle qu'elle tourne réellement dans app.js :
// on charge le fichier dans un sandbox vm avec un DOM stub, puis on appelle
// resolveEntry/resolveRec sur le vrai catalogue. Complète sessions.test.js
// (qui vérifie l'existence des ids) en validant tout le pipeline de résolution.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSandbox } = require('./harness');

const PWA_DIR = path.join(__dirname, '..', 'app', 'pwa');
const catalog = JSON.parse(fs.readFileSync(path.join(PWA_DIR, 'assets', 'sessions.json'), 'utf8'));

// localStorage doit renvoyer null (pas le stub) : app.js fait
// JSON.parse(localStorage.getItem(k) || '{}').
const storage = new Map();
const localStorageStub = {
  getItem: k => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: k => storage.delete(k),
  clear: () => storage.clear(),
};

const { sandbox } = createSandbox({ localStorage: localStorageStub });

// Shim ajouté en fin de fichier : expose les fonctions/données du guide
// (closures sur le scope module de app.js) et permet d'injecter le catalogue.
const SHIM = `
;globalThis.__guide = {
  setCatalog: function (c) { CATALOG = c; },
  resolveEntry: resolveEntry,
  resolveRec: resolveRec,
  findSessionById: findSessionById,
  GUIDE_MAP: GUIDE_MAP,
  MOOD_PARCOURS: MOOD_PARCOURS,
  recordGuidePlay: recordGuidePlay,
  getRecentHistory: getRecentHistory,
  getListenedTitles: getListenedTitles,
  getIntensityBias: getIntensityBias,
  applyFeedbackToEntry: applyFeedbackToEntry,
  SEANCES_EXIGEANTES: SEANCES_EXIGEANTES,
  MOOD_VALIDATIONS: MOOD_VALIDATIONS,
  GUIDE_FICHES: GUIDE_FICHES,
  applyCatalogVariety: applyCatalogVariety,
  ARTICLES: ARTICLES,
  CONTEXT_QUESTIONS: CONTEXT_QUESTIONS,
  FILET_SECURITE: FILET_SECURITE,
  HISTORY_KEY: HISTORY_KEY,
  FEEDBACK_KEY: FEEDBACK_KEY,
  TITRES_RENOMMES: TITRES_RENOMMES,
  migrerTitresRenommes: migrerTitresRenommes,
};`;

const src = fs.readFileSync(path.join(PWA_DIR, 'app.js'), 'utf8');
vm.createContext(sandbox);
vm.runInContext(src + '\n' + SHIM, sandbox, { filename: 'app.js' });

const G = sandbox.__guide;
G.setCatalog(catalog);

function leaves(map) {
  const out = [];
  for (const mood of Object.keys(map))
    for (const dur of Object.keys(map[mood]))
      for (const ctx of Object.keys(map[mood][dur]))
        out.push({ at: `${mood}/${dur}/${ctx}`, entry: map[mood][dur][ctx] });
  return out;
}

test('chaque entrée GUIDE_MAP produit une fiche complète', () => {
  const all = leaves(G.GUIDE_MAP);
  assert.ok(all.length >= 20, `trop peu d'entrées GUIDE_MAP (${all.length})`);
  for (const { at, entry } of all) {
    const rec = G.resolveEntry(entry);
    assert.ok(rec, `resolveEntry renvoie null pour ${at}`);
    assert.ok(typeof rec.main.title === 'string' && rec.main.title.length, `titre manquant (${at})`);
    assert.match(rec.main.duration, /^\d+ min$/, `durée mal formée (${at}) : ${rec.main.duration}`);
    assert.ok(rec.main.file.endsWith('.mp3'), `fichier invalide (${at}) : ${rec.main.file}`);
    assert.ok(rec.main.parcours, `parcours manquant (${at})`);
    assert.ok(rec.main.reason && rec.main.reason.length, `raison manquante (${at})`);
    assert.ok(Array.isArray(rec.alts), `alts non-array (${at})`);
    for (const alt of rec.alts) {
      assert.ok(alt.title && alt.reason, `alternative incomplète (${at})`);
    }
  }
});

test('resolveRec renvoie null pour un id absent du catalogue', () => {
  assert.strictEqual(G.resolveRec({ id: 's_inexistant', reason: 'x' }), null);
});

// ── Historique d'écoute ──
// Bug de septembre 2026 : recordGuidePlay() réécrivait dans le stockage le
// tableau déjà filtré à 15 jours par getRecentHistory(). Chaque séance
// terminée supprimait donc définitivement tout l'historique plus ancien — et
// comme il est partagé avec getListenedTitles(), les coches « déjà écoutée »
// et les compteurs de progression des parcours régressaient tout seuls.
const JOUR = 24 * 60 * 60 * 1000;

test('terminer une séance ne supprime pas l\'historique de plus de 15 jours', () => {
  storage.clear();
  storage.set(G.HISTORY_KEY, JSON.stringify([
    { title: 'Séance ancienne', ts: Date.now() - 40 * JOUR },
    { title: 'Séance récente', ts: Date.now() - 1000 },
  ]));

  G.recordGuidePlay('Nouvelle séance');

  const titres = JSON.parse(storage.get(G.HISTORY_KEY)).map(e => e.title);
  assert.deepStrictEqual(titres, ['Séance ancienne', 'Séance récente', 'Nouvelle séance'],
    'l\'entrée de 40 jours doit survivre');
  assert.ok(G.getListenedTitles().has('Séance ancienne'),
    'les coches « déjà écoutée » doivent encore voir la séance ancienne');
});

test('le guide ne considère que les 15 derniers jours, sans toucher au stockage', () => {
  storage.clear();
  storage.set(G.HISTORY_KEY, JSON.stringify([
    { title: 'Séance ancienne', ts: Date.now() - 40 * JOUR },
    { title: 'Séance récente', ts: Date.now() - 1000 },
  ]));

  // Array.from : le tableau vient du realm du sandbox vm, et deepStrictEqual
  // compare aussi les prototypes — sans ça la comparaison échoue alors que le
  // contenu est identique.
  const vus = Array.from(G.getRecentHistory().map(e => e.title));
  assert.deepStrictEqual(vus, ['Séance récente'], 'la fenêtre du guide reste à 15 jours');
  assert.strictEqual(JSON.parse(storage.get(G.HISTORY_KEY)).length, 2,
    'lire la fenêtre ne doit rien supprimer du stockage');
});

// ── Biais d'intensité ──
// Seuils resserrés (septembre 2026) : avant, 2 retours et 50 % suffisaient,
// donc un seul « trop intense » accompagné d'un « bien » basculait déjà toute
// la recommandation — trop réactif pour un signal aussi bruité.
function biaisPour(ratings) {
  storage.set(G.FEEDBACK_KEY, JSON.stringify(ratings.map(rating => ({
    mood: 'stress', duration: 'court', context: 'corps', title: 't', rating, ts: Date.now(),
  }))));
  return G.getIntensityBias('stress', 'court', 'corps');
}

test('le biais d\'intensité ne se déclenche qu\'à partir de 3 retours concordants', () => {
  storage.clear();
  assert.strictEqual(biaisPour(['intense', 'ok']), null,
    'deux retours ne suffisent plus à infléchir la recommandation');
  assert.strictEqual(biaisPour(['intense', 'ok', 'ok']), null,
    'un seul signal minoritaire ne doit rien déclencher');
  assert.strictEqual(biaisPour(['intense', 'intense', 'ok']), 'softer',
    'deux « trop intense » sur trois retours doivent adoucir');
  assert.strictEqual(biaisPour(['doux', 'doux', 'ok']), 'harder',
    'deux « trop doux » sur trois retours doivent approfondir');
});

test('des retours contradictoires à égalité ne tranchent pas', () => {
  storage.clear();
  assert.strictEqual(biaisPour(['intense', 'intense', 'doux', 'doux']), null);
});

test('MOOD_PARCOURS pointe vers des parcours/sous-parcours réels', () => {
  for (const [mood, ref] of Object.entries(G.MOOD_PARCOURS)) {
    const group = catalog.groups.find(g => g.name === ref.group);
    assert.ok(group, `MOOD_PARCOURS.${mood} : groupe inconnu "${ref.group}"`);
    if (ref.sub) {
      assert.ok((group.subgroups || []).some(s => s.name === ref.sub),
        `MOOD_PARCOURS.${mood} : sous-groupe "${ref.sub}" absent de "${ref.group}"`);
    }
  }
});

test('chaque recommandation respecte la durée choisie', () => {
  // « 5 minutes » tolère 6 min ; « 5 à 10 minutes » = 5 à 10 min.
  const tranche = { court: d => d <= 6, moyen: d => d >= 5 && d <= 10 };
  for (const { at, entry } of leaves(G.GUIDE_MAP)) {
    const dur = at.split('/')[1];
    assert.ok(tranche[dur], `durée inconnue (${at}) : remettre le choix dans askDuration avant de l'utiliser`);
    const rec = G.resolveEntry(entry);
    for (const r of [rec.main, ...rec.alts]) {
      assert.ok(tranche[dur](parseInt(r.duration, 10)), `${at} : « ${r.title} » dure ${r.duration}`);
    }
  }
});

test('le guide Sommeil ne promet pas l\'endormissement', () => {
  // Chercher à dormir entretient l'insomnie (voir CLAUDE.md, convention Sommeil).
  for (const { at, entry } of leaves({ sommeil: G.GUIDE_MAP.sommeil })) {
    for (const r of [entry.main, ...entry.alts]) {
      // « sans chercher à t'endormir » est justement le bon cadrage : seule la
      // promesse est refusée.
      assert.doesNotMatch(r.reason, /(?<!sans chercher à (?:te |t'))\b(?:r?endorm)|glisser vers le sommeil/i, `${at} : « ${r.reason} »`);
    }
  }
});

// ── Une piste audio = un identifiant ──
// s6 et s9 pointaient vers le même enregistrement sous deux titres : le guide
// pouvait recommander deux fois la même séance, et l'historique (par titre)
// ne voyait pas qu'elle venait d'être écoutée.
test('le guide n\'utilise qu\'un identifiant par piste audio', () => {
  const idParFichier = new Map();
  for (const { at, entry } of leaves(G.GUIDE_MAP)) {
    for (const r of [entry.main, ...entry.alts]) {
      const { session } = G.findSessionById(r.id);
      const deja = idParFichier.get(session.file);
      assert.ok(!deja || deja === r.id, `${at} : ${r.id} et ${deja} sont la même piste (« ${session.file} »)`);
      idParFichier.set(session.file, r.id);
    }
  }
});

// ── Décrire, ne pas promettre ──
// Les raisons et les messages d'accueil décrivent la séance ou le moment ;
// ils n'affirment pas d'effet non étayé (règle de rigueur du projet).
const PROMESSES = /y voir (?:plus )?clair|recharger|revenir au calme|sortir du (?:mode|flou|flot)|clarifier|gagner du temps|mieux vaut|se dissipe|c'est déjà|reprendre (?:un peu )?(?:de )?prise|bonnes conditions|cherche (?:surtout )?à être entendue|idéal/i;

test('les raisons du guide décrivent sans promettre d\'effet', () => {
  for (const { at, entry } of leaves(G.GUIDE_MAP)) {
    for (const r of [entry.main, ...entry.alts]) {
      assert.doesNotMatch(r.reason, PROMESSES, `${at} : « ${r.reason} »`);
    }
  }
});

test('les messages d\'accueil du guide n\'affirment pas d\'effet', () => {
  for (const [humeur, phrases] of Object.entries(G.MOOD_VALIDATIONS)) {
    for (const p of phrases) assert.doesNotMatch(p, PROMESSES, `${humeur} : « ${p} »`);
  }
});

// ── « Trop intense » : un appui plutôt qu'une pratique exigeante ──
// Avant, « plus doux » voulait seulement dire « plus court », alors que cinq
// minutes face aux sensations de la peur sont plus intenses qu'un scan de dix.
function avecBiais(ratings, main, alts) {
  storage.set(G.FEEDBACK_KEY, JSON.stringify(ratings.map(rating => ({
    mood: 'anxiete', duration: 'moyen', context: 'soudaine', title: 't', rating, ts: Date.now(),
  }))));
  const entry = { main: G.resolveRec({ id: main, reason: 'r' }), alts: alts.map(id => G.resolveRec({ id, reason: 'r' })) };
  return G.applyFeedbackToEntry(entry, 'anxiete', 'moyen', 'soudaine');
}

test('« trop intense » remplace une pratique exigeante par un appui', () => {
  storage.clear();
  const r = avecBiais(['intense', 'intense', 'ok'], 's24', ['s12', 's25']);
  assert.strictEqual(r.main.id, 's25', 's24 (exposition) doit céder la place au 5-4-3-2-1, pas à s12 (exigeante aussi)');
  assert.ok(r.alts.some(a => a.id === 's24'), 'la séance d\'origine reste proposée en alternative');
});

test('« trop doux » propose une pratique plus soutenue', () => {
  storage.clear();
  const r = avecBiais(['doux', 'doux', 'ok'], 's25', ['s11', 's24']);
  assert.strictEqual(r.main.id, 's24');
});

test('les séances dites exigeantes existent dans le catalogue', () => {
  for (const id of G.SEANCES_EXIGEANTES) assert.ok(G.findSessionById(id), `${id} absent du catalogue`);
});

test('chaque fiche proposée par le guide existe', () => {
  for (const [humeur, slug] of Object.entries(G.GUIDE_FICHES)) {
    assert.ok(G.ARTICLES[slug], `${humeur} : fiche « ${slug} » introuvable dans ARTICLES`);
    assert.ok(G.GUIDE_MAP[humeur], `${humeur} : humeur inconnue du guide`);
  }
});

test('chaque réponse aux questions de contexte mène à une recommandation dédiée', () => {
  for (const [humeur, q] of Object.entries(G.CONTEXT_QUESTIONS)) {
    for (const { value } of q.choices) {
      for (const duree of Object.keys(G.GUIDE_MAP[humeur])) {
        assert.ok(G.GUIDE_MAP[humeur][duree][value], `${humeur}/${duree} : pas d'entrée pour « ${value} » (retomberait sur default)`);
      }
    }
  }
});

test('le filet de sécurité couvre la tristesse et l\'anxiété', () => {
  assert.deepStrictEqual(Object.keys(G.FILET_SECURITE).sort(), ['anxiete', 'tristesse']);
});

// Variété : quand tout a été écouté, le guide pioche une autre séance du
// thème. Il retirait alors la limite de durée (« 5 minutes » → 10 min).
test('la variété ne dépasse jamais la durée choisie, même quand tout a été écouté', () => {
  const sommeil = catalog.groups.find(g => g.name === 'Sommeil').sessions;
  const tranche = { court: d => d <= 6, moyen: d => d >= 5 && d <= 10 };
  for (const duree of ['court', 'moyen']) {
    storage.clear();
    // Toutes les séances de la tranche déjà écoutées : seule une séance hors tranche resterait « neuve ».
    sommeil.filter(x => tranche[duree](x.duration)).forEach(x => G.recordGuidePlay(x.title));
    for (const ctx of Object.keys(G.GUIDE_MAP.sommeil[duree])) {
      const rec = G.applyCatalogVariety(G.resolveEntry(G.GUIDE_MAP.sommeil[duree][ctx]), 'sommeil', duree);
      for (const r of [rec.main, ...rec.alts]) {
        assert.ok(tranche[duree](parseInt(r.duration, 10)), `sommeil/${duree}/${ctx} : « ${r.title} » dure ${r.duration}`);
      }
    }
  }
  storage.clear();
});

test('le guide affiche en permanence le numéro de prévention du suicide', () => {
  const html = fs.readFileSync(path.join(PWA_DIR, 'index.html'), 'utf8');
  assert.match(html, /class="guide-aide"[^>]*>[^<]*<a href="tel:3114">3114<\/a>/);
});

test('séance renommée : l\'historique suit le nouveau titre, rien n\'est perdu', () => {
  storage.clear();
  const titres = new Set(catalog.groups.flatMap(g => g.sessions || (g.subgroups || []).flatMap(s => s.sessions)).map(s => s.title));
  for (const [ancien, nouveau] of Object.entries(G.TITRES_RENOMMES)) {
    assert.ok(titres.has(nouveau), `nouveau titre absent du catalogue : « ${nouveau} »`);
    assert.ok(!titres.has(ancien), `l'ancien titre est encore au catalogue : « ${ancien} »`);
    storage.set(G.HISTORY_KEY, JSON.stringify([{ title: ancien, ts: Date.now() }]));
    storage.set(G.FEEDBACK_KEY, JSON.stringify([{ title: ancien, rating: 'ok', ts: Date.now() }]));
    G.migrerTitresRenommes();
    assert.ok(G.getListenedTitles().has(nouveau), 'la coche « déjà écoutée » doit suivre le renommage');
    assert.strictEqual(JSON.parse(storage.get(G.FEEDBACK_KEY))[0].title, nouveau);
  }
});
