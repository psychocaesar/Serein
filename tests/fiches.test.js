// Rigueur des fiches de psychoéducation (ARTICLES d'app.js, mêmes textes que
// sereinapp.fr/comprendre) : aucune affirmation de fait sans source. Chaque
// fiche porte une section « Sources » ; chaque renvoi [n] du texte existe dans
// la liste, et chaque source listée est citée. Les formulations retirées en
// novembre 2026 parce qu'aucune source ne les étaie (ou qu'une source les
// contredit) ne doivent pas revenir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSandbox } = require('./harness');

const PWA_DIR = path.join(__dirname, '..', 'app', 'pwa');
const { sandbox } = createSandbox();
vm.createContext(sandbox);
const src = fs.readFileSync(path.join(PWA_DIR, 'app.js'), 'utf8');
vm.runInContext(src + '\n;globalThis.__f = { ARTICLES, PARCOURS_ARTICLES, mdToHTML };', sandbox, { filename: 'app.js' });
const { ARTICLES, PARCOURS_ARTICLES, mdToHTML } = sandbox.__f;

const FICHES = [...new Set(Object.values(PARCOURS_ARTICLES))];

function analyser(md) {
  const [texte, sources = ''] = md.split('\n### Sources\n');
  const listees = [...sources.matchAll(/^(\d+)\. (.+)$/gm)].map(m => Number(m[1]));
  const citees = new Set();
  for (const m of texte.matchAll(/\[(\d+(?:,\s*\d+)*)\]/g)) m[1].split(',').forEach(n => citees.add(Number(n)));
  return { texte, sources, listees, citees };
}

test('chaque fiche de parcours a une section Sources', () => {
  assert.ok(FICHES.length >= 8, 'fiches de parcours introuvables');
  for (const slug of FICHES) {
    const { listees } = analyser(ARTICLES[slug].md);
    assert.ok(listees.length >= 2, `${slug} : section « Sources » absente ou trop maigre`);
  }
});

// Tout article qui cite une source (fiches de parcours et articles généraux).
const SOURCES = Object.keys(ARTICLES).filter(s => /\[\d+\]/.test(ARTICLES[s].md));

test('chaque renvoi pointe vers une source, chaque source est citée', () => {
  assert.ok(SOURCES.length >= 12, 'articles sourcés introuvables');
  for (const slug of SOURCES) {
    const { listees, citees } = analyser(ARTICLES[slug].md);
    const liste = new Set(listees);
    listees.forEach((n, i) => assert.strictEqual(n, i + 1, `${slug} : sources mal numérotées`));
    for (const n of citees) assert.ok(liste.has(n), `${slug} : renvoi [${n}] sans source`);
    for (const n of liste) assert.ok(citees.has(n), `${slug} : source ${n} jamais citée`);
  }
});

test('chaque source est identifiable (DOI, recommandation ou ouvrage paginé)', () => {
  for (const slug of SOURCES) {
    const { sources } = analyser(ARTICLES[slug].md);
    for (const ligne of sources.split('\n').filter(l => /^\d+\. /.test(l))) {
      assert.match(ligne, /doi\.org\/|nice\.org\.uk|has-sante\.fr|p\. \d+/, `${slug} : source sans référence vérifiable : ${ligne}`);
    }
  }
});

test('les renvois s\'affichent en exposant, les DOI en liens', () => {
  const html = mdToHTML(ARTICLES['coherence-cardiaque'] ? ARTICLES['coherence-cardiaque'].md : ARTICLES['respiration-regulateur'].md);
  assert.match(html, /<sup class="ref">\d/);
  assert.match(html, /<ol class="article-sources">/);
  assert.match(html, /<a href="https:\/\/doi\.org\/10\./);
  assert.doesNotMatch(html, /\[\d+\]/, 'un renvoi [n] est resté en texte brut');
});

test('aucune formulation retirée faute de source ne revient', () => {
  const RETIREES = [
    /synchronis/i,                          // « synchronise cœur et cerveau »
    /télécommande/i,
    /forcer l'activation/i,                 // 4-7-8
    /dioxyde de carbone/i,                  // « en trois minutes, le CO2 se rééquilibre »
    /dissiper (la sensation d')?l'angoisse/i,
    /chass\w+ (la sensation de )?panique/i,
    /comme un muscle/i,
    /tu muscles/i,
    /surcharge attentionnelle/i,
    /presque toujours/i,                    // colère : contredit par Kuppens 2003
    /finit (souvent )?par exploser/i,       // modèle de la cocotte-minute
    /inévitablement/i,                      // l'anxiété « redescend inévitablement »
    /véritable apaisement/i,
    /systématiquement associé/i,
  ];
  const textes = Object.keys(ARTICLES).map(s => [s, ARTICLES[s].md]);
  for (const [slug, md] of textes) {
    for (const re of RETIREES) assert.doesNotMatch(md, re, `${slug} : formulation retirée faute de source (${re})`);
  }
});

test('descriptions de séances : ni promesse de rendormir, ni « technique reconnue » non sourcée', () => {
  const cat = fs.readFileSync(path.join(PWA_DIR, 'assets', 'sessions.json'), 'utf8');
  const descs = [...cat.matchAll(/"desc": "([^"]*)"/g)].map(m => m[1]);
  for (const d of descs) {
    assert.doesNotMatch(d, /\b(te |se |vous )?rendormir\b/i, `promesse d'endormissement : « ${d} »`);
    assert.doesNotMatch(d, /technique reconnue/i, `allégation non sourcée : « ${d} »`);
  }
});

test('textes courts (guide, descriptions, FAQ, stores) : pas d\'effet promis sans source', () => {
  const app = fs.readFileSync(path.join(PWA_DIR, 'app.js'), 'utf8');
  const raisons = [...app.matchAll(/reason: (["'])(.*?)\1/g)].map(m => m[2]);
  const cat = fs.readFileSync(path.join(PWA_DIR, 'assets', 'sessions.json'), 'utf8');
  const descs = [...cat.matchAll(/"(?:desc|intro|note)": "([^"]*)"/g)].map(m => m[1]);
  const html = fs.readFileSync(path.join(PWA_DIR, 'index.html'), 'utf8');
  const META = path.join(__dirname, '..', 'fastlane', 'metadata');
  const stores = ['fr-FR/description.txt', 'fr-FR/promotional_text.txt', 'android/fr-FR/full_description.txt', 'android/fr-FR/short_description.txt']
    .map(f => fs.readFileSync(path.join(META, f), 'utf8'));
  const INTERDITS = [
    [/régul\w* le système nerveux/i, 'effet non démontré en « quelques respirations »'],
    [/couper (la montée de )?(le )?(stress|mental|tension)/i, 'promesse de « couper » le stress (comportement de sécurité)'],
    [/décharg/i, 'se « décharger » entretient la colère (Bushman 2002)'],
    [/immédia|instantan/i, 'effet immédiat promis'],
    [/synchronis/i, 'synchronisation non démontrée'],
    [/immersion totale|concentration profonde/i, 'promesse non sourcée'],
    [/glisser vers le sommeil|te rendormir quand/i, "promesse d'endormissement"],
    [/plus efficace qu'une longue séance/i, 'comparaison non sourcée'],
  ];
  for (const t of [...raisons, ...descs]) {
    for (const [re, pourquoi] of INTERDITS) assert.doesNotMatch(t, re, `« ${t} » : ${pourquoi}`);
  }
  assert.doesNotMatch(html, /plus efficace qu'une longue séance/i, 'FAQ : comparaison non sourcée');
  // Titre professionnel : celui qui est documenté partout ailleurs (formé aux TCC)
  for (const t of [html, ...stores]) assert.doesNotMatch(t, /psychologue spécialisé/i, '« spécialisé » : écrire « formé aux TCC »');
  // Les dons collectent un e-mail : « sans collecte de données » est faux
  for (const t of stores) assert.doesNotMatch(t, /sans collecte de données/i, 'les dons collectent un e-mail');
  // Mon soutien psy : on paie la séance puis on est remboursé (tiers payant seulement dans certains cas)
  assert.doesNotMatch(cat, /sans avance de frais/i, 'Mon soutien psy : avance de frais dans le cas général (ameli.fr)');
});
