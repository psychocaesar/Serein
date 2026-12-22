// Constats de l'audit de décembre 2026 corrigés pour la 1.6 : jour de
// programme qui suit sa séance, conversations du guide étanches, restauration
// de sauvegarde vérifiée, rappel fidèle au téléphone, notification Android,
// téléchargements, dons relancés après une coupure.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSandbox, createFakeClock, createStub } = require('./harness');

const PWA_DIR = path.join(__dirname, '..', 'app', 'pwa');
const src = fs.readFileSync(path.join(PWA_DIR, 'app.js'), 'utf8');
const catalogue = JSON.parse(fs.readFileSync(path.join(PWA_DIR, 'assets', 'sessions.json'), 'utf8'));
const souffler = () => new Promise(r => setImmediate(r));

const SHIM = `
;globalThis.__a = {
  catalogue: c => { CATALOG = c; },
  jour: () => programDayInProgress,
  poserJour: j => { programDayInProgress = j; },
  sauverPoint: () => { lastResumeSave = 0; saveResumePoint(); },
  observerGuide: journal => {
    addBotBubble = t => journal.push(t);
    addUserBubble = () => {};
    clearChoices = () => {};
    addChoices = (c, cb) => { journal.choix = c; journal.repondre = cb; };
  },
  contexteGuide: () => guideContext,
  volumeAmbiance: () => ambianceGain ? ambianceGain.gain.value : ambianceAudio.volume,
  ambiance: () => currentAmbiance,
};`;

function element() {
  const classes = new Set(), ecouteurs = {}, attributs = {};
  return {
    classes, attributs, style: {}, dataset: {}, textContent: '', innerHTML: '', checked: false, value: '',
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c), toggle(c, v = !classes.has(c)) { v ? classes.add(c) : classes.delete(c); return v; } },
    setAttribute(k, v) { attributs[k] = v; }, getAttribute: k => attributs[k] ?? null, removeAttribute(k) { delete attributs[k]; },
    addEventListener(n, f) { (ecouteurs[n] ||= []).push(f); }, removeEventListener() {},
    emettre(n) { (ecouteurs[n] || []).forEach(f => f({})); },
  };
}
function lecteur() {
  return Object.assign(element(), {
    src: '', currentTime: 0, duration: 0, paused: true, ended: false, volume: 1, playbackRate: 1, load() {},
    play() { this.paused = false; this.ended = false; this.emettre('play'); return Promise.resolve(); },
    pause() { if (!this.paused) { this.paused = true; this.emettre('pause'); } },
  });
}

function lancerApp({ store = new Map(), plugins = {}, caches, heure = 14 } = {}) {
  const clock = createFakeClock(new Date(2026, 11, 22, heure).getTime());
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k), clear: () => store.clear() };
  const session = new Map();
  const sessionStorage = { getItem: k => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)), removeItem: k => session.delete(k) };
  const stub = createStub();
  const elements = {
    'audio-engine': lecteur(), 'ambiance-engine': lecteur(), 'timer-engine': lecteur(),
    'player-screen': element(), 'complete-screen': element(), 'timer-display': element(), 'resume-block': element(), 'resume-card': element(),
    'toolbar-offline-btn': element(), 'reminder-toggle': element(), 'reminder-time-btn': element(), 'reminder-time-input': element(),
    'ambiance-volume-slider': Object.assign(element(), { value: '0.5' }),
  };
  const document = new Proxy(stub, { get: (t, p) => (p === 'getElementById' ? id => elements[id] || stub : stub[p]) });
  const alertes = [];
  const extra = { clock, localStorage, sessionStorage, document, alert: t => alertes.push(t) };
  if (caches) extra.caches = caches;
  const { sandbox } = createSandbox(extra);
  vm.createContext(sandbox);
  vm.runInContext(src + '\n' + SHIM, sandbox, { filename: 'app.js' });
  sandbox.window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: plugins };
  sandbox.__a.catalogue(catalogue);
  return { app: sandbox, A: sandbox.__a, clock, store, elements, alertes };
}

const programme = catalogue.programs[0];
const toutes = catalogue.groups.flatMap(g => (g.subgroups ? g.subgroups.flatMap(x => x.sessions) : g.sessions).map(s => ({ s, g })));
const { s: S1, g: G1 } = toutes.find(x => x.s.id === programme.days[0].sessionId);
const { s: S2 } = toutes.find(x => x.s.id !== S1.id);
const jourUn = () => ({ programId: programme.id, day: 0, sessionId: S1.id });

// ── I4 ──
test('programme : séance fermée puis reprise, le jour est toujours en cours', () => {
  const { app, A, store, elements } = lancerApp();
  A.poserJour(jourUn());
  app.launchPlayer(S1.id, S1.title, G1.name, S1.duration + ' min', S1.file, 'masculine', null);
  Object.assign(elements['audio-engine'], { duration: 600, currentTime: 200 });
  A.sauverPoint();
  app.closePlayer();
  assert.strictEqual(A.jour(), null, 'lecteur fermé avant la fin : jour pas validé');
  assert.ok(store.has('serein-resume'));
  app.renderResumeCard();
  elements['resume-card'].onclick();
  assert.deepStrictEqual({ ...A.jour() }, jourUn(), 'la reprise retrouve son jour');
});

test('programme : une autre séance ne valide pas le jour en attente', () => {
  const { app, A } = lancerApp();
  A.poserJour(jourUn());
  app.launchPlayer(S2.id, S2.title, 'x', '5 min', S2.file, 'masculine', null);
  assert.strictEqual(A.jour(), null);
});

test('programme : renoncer au choix de voix abandonne le jour', () => {
  const store = new Map([['serein-program', JSON.stringify({ programId: programme.id, doneCount: 0, lastDate: null })]]);
  const { app, A } = lancerApp({ store });
  A.poserJour(jourUn());
  app.openVoiceOverlay(S1.id, S1.title, G1.name, S1.duration + ' min', S1.file, S1.fileFem || 'fem.mp3', null);
  app.closeVoiceOverlay();
  assert.strictEqual(A.jour(), null);
});

// ── I8 ──
test('guide : une conversation remplacée n\'écrit plus rien dans la nouvelle', async () => {
  const { app, A, clock } = lancerApp();
  const journal = [];
  A.observerGuide(journal);
  app.initGuide();
  clock.tick(200); await souffler();          // « Comment tu te sens ? »
  app.restartGuide();                          // recommence avant les choix
  clock.tick(200); await souffler();
  clock.tick(5000); await souffler();
  assert.strictEqual(journal.filter(t => /Comment tu te sens/.test(t)).length, 2, 'une salutation par conversation');
  journal.length = 0;
  app.onMoodChoice('stress');                  // réponse en attente…
  app.restartGuide();                          // …et on recommence
  for (let i = 0; i < 10; i++) { clock.tick(500); await souffler(); }
  assert.strictEqual(journal.length, 1, 'seule la nouvelle conversation parle : ' + journal.join(' | '));
});

test('guide : reprise avant la question de contexte, elle est reposée', async () => {
  const { app, A, clock } = lancerApp();
  const journal = [];
  A.observerGuide(journal);
  const avancer = async () => { for (let i = 0; i < 6; i++) { clock.tick(500); await souffler(); } };
  app.initGuide(); await avancer();
  app.onMoodChoice('stress'); await avancer(); // question posée, pas de réponse
  app.closePlayer();                           // remet le guide à zéro
  app.initGuide(); await avancer();
  journal.repondre('resume'); await avancer();
  assert.ok(/Où tu le ressens/.test(journal.at(-1)), 'dernière question : ' + journal.at(-1));
  journal.repondre('corps'); await avancer();
  assert.strictEqual(A.contexteGuide(), 'corps');
  assert.ok(/Combien de temps/.test(journal.at(-1)));
});

test('guide : la fiche s\'ouvre encore après avoir écouté la séance', () => {
  assert.doesNotMatch(src, /openArticle\(GUIDE_FICHES\[guideMood\]\)/, 'guideMood est effacé à la fermeture du lecteur');
});

// ── I17 / I19 ──
const sauvegarde = data => ({ app: 'serein', version: 1, data });

test('restauration : « Remplacer » efface ce que la sauvegarde ne contient pas, copie native comprise', () => {
  const retires = [], ecrits = [];
  const Preferences = { set: async ({ key }) => { ecrits.push(key); }, remove: async ({ key }) => { retires.push(key); }, get: async () => ({ value: null }) };
  const store = new Map([['serein-favoris', JSON.stringify([S1.id])], ['serein-history', '[]'], ['serein-reminder-prompt-vue', 'true']]);
  const { app } = lancerApp({ store, plugins: { Preferences } });
  app.appliquerSauvegarde(app.lireSauvegarde(sauvegarde({ 'serein-stats': JSON.stringify({ sessions: 3, minutes: 30, jours: ['2026-12-01'] }) })));
  assert.strictEqual(JSON.parse(store.get('serein-stats')).sessions, 3);
  assert.ok(!store.has('serein-favoris') && !store.has('serein-history'));
  assert.ok(retires.includes('serein-favoris') && retires.includes('serein-history'));
  assert.ok(ecrits.includes('serein-stats'));
  assert.strictEqual(store.get('serein-reminder-prompt-vue'), 'true', 'déjà proposé : pas de nouvelle sollicitation');
});

test('restauration : un fichier abîmé est refusé sans rien changer', () => {
  const { app } = lancerApp();
  assert.doesNotThrow(() => app.lireSauvegarde(sauvegarde({ 'serein-stats': '{"sessions":1}' })), 'une vraie sauvegarde passe');
  for (const mauvais of [null, {}, { app: 'autre', data: {} }, sauvegarde([]), sauvegarde({ 'serein-stats': '[1,2]' }), sauvegarde({ 'serein-stats': 'pas du json' }), sauvegarde({ 'serein-history': '{}' }), sauvegarde({ 'serein-favoris': 5 })]) {
    assert.throws(() => app.lireSauvegarde(mauvais), undefined, JSON.stringify(mauvais));
  }
});

test('restauration : valeurs inconnues écartées, séance en cours relue dans le catalogue', () => {
  const { app } = lancerApp();
  const lu = app.lireSauvegarde(sauvegarde({
    'serein-theme': 'fluo', 'serein-speed': '9', 'serein-reminder-time': '25:99', 'serein-volume': '0.4',
    'serein-program': JSON.stringify({ programId: 'inconnu', doneCount: 1 }),
    'serein-history': JSON.stringify([{ title: 'ok', ts: 1 }, { title: 5 }, null]),
    'serein-resume': JSON.stringify({ session: { id: S1.id, title: '<b>x</b>', filename: '../../ailleurs.mp3', voice: 'masculine' }, time: 60, total: 600, ts: 5 }),
  }));
  for (const k of ['serein-theme', 'serein-speed', 'serein-reminder-time', 'serein-program']) assert.strictEqual(lu[k], null, k);
  assert.strictEqual(lu['serein-volume'], '0.4');
  assert.strictEqual(JSON.parse(lu['serein-history']).length, 1);
  const reprise = JSON.parse(lu['serein-resume']).session;
  assert.strictEqual(reprise.filename, S1.file);
  assert.strictEqual(reprise.title, S1.title);
});

test('restauration : chaque donnée exportée sait être relue', () => {
  const cles = /const DATA_KEYS = \[([\s\S]*?)\];/.exec(src)[1].replace(/\/\/.*$/gm, '').match(/'[^']+'/g).map(k => k.slice(1, -1));
  const lecteurs = /const LECTEURS_SAUVEGARDE = \{([\s\S]*?)\n\};/.exec(src)[1];
  for (const k of cles) assert.ok(lecteurs.includes(`'${k}':`), k + ' : aucune règle de lecture');
});

function fauxRappels({ accorde = true, echoue = false } = {}) {
  const etat = { programme: { hour: 21, minute: 0 } };
  etat.plugin = {
    requestPermissions: async () => ({ display: accorde ? 'granted' : 'denied' }),
    cancel: async () => { etat.programme = null; },
    schedule: async ({ notifications: [n] }) => { if (echoue) throw new Error('refus'); etat.programme = n.schedule.on; },
  };
  return etat;
}

test('rappel : un changement d\'heure refusé garde l\'ancien rappel et l\'ancienne heure', async () => {
  const r = fauxRappels({ echoue: true });
  const store = new Map([['serein-reminder-enabled', 'true'], ['serein-reminder-time', '21:00']]);
  const { app, elements, alertes } = lancerApp({ store, plugins: { LocalNotifications: r.plugin } });
  await app.onReminderTimeChange('08:30');
  assert.deepStrictEqual(r.programme, { hour: 21, minute: 0 }, 'l\'ancien rappel est toujours programmé');
  assert.strictEqual(store.get('serein-reminder-time'), '21:00');
  assert.match(elements['reminder-time-btn'].textContent, /^21:00/);
  assert.strictEqual(alertes.length, 1);
});

test('rappel : après une restauration, le téléphone et le réglage disent la même chose', async () => {
  const ok = fauxRappels();
  const store = new Map([['serein-reminder-enabled', 'true'], ['serein-reminder-time', '07:15']]);
  await lancerApp({ store, plugins: { LocalNotifications: ok.plugin } }).app.synchroniserRappel();
  assert.strictEqual(ok.programme.hour, 7); assert.strictEqual(ok.programme.minute, 15);

  await lancerApp({ store: new Map(), plugins: { LocalNotifications: ok.plugin } }).app.synchroniserRappel();
  assert.strictEqual(ok.programme, null, 'rappel absent de la sauvegarde : annulé');

  const refuse = fauxRappels({ accorde: false });
  await lancerApp({ store, plugins: { LocalNotifications: refuse.plugin } }).app.synchroniserRappel();
  assert.strictEqual(store.get('serein-reminder-enabled'), 'false');
});

// ── I20 ──
test('notification Android : elle s\'arrête quand le MP3 du minuteur ou l\'ambiance s\'arrête', () => {
  const etats = [];
  const { elements } = lancerApp({ plugins: { PlaybackState: { setPlaying: ({ playing }) => etats.push(playing) } } });
  const mp3 = elements['timer-engine'];
  mp3.src = 'timer-5min.mp3';
  mp3.play();
  assert.strictEqual(etats.at(-1), true);
  mp3.paused = true; mp3.ended = true; mp3.emettre('ended');
  assert.strictEqual(etats.at(-1), false);
});

// ── I6 ──
function fauxCache({ echoue = false } = {}) {
  const contenu = new Set();
  let finir;
  const cache = {
    contenu, ajouts: 0,
    match: async u => (contenu.has(u) ? {} : undefined),
    delete: async u => contenu.delete(u),
    add(u) { cache.ajouts++; return new Promise((ok, ko) => { finir = () => { if (echoue) ko(new Error('Quota')); else { contenu.add(u); ok(); } }; }); },
    keys: async () => [...contenu].map(url => ({ url })),
  };
  return { cache, api: { open: async () => cache }, finir: () => finir() };
}

test('téléchargement depuis le lecteur : deux touchers, une seule opération, et l\'échec est dit', async () => {
  for (const echoue of [false, true]) {
    const c = fauxCache({ echoue });
    const { app, elements, alertes } = lancerApp({ caches: c.api });
    app.window.caches = c.api;
    app.launchPlayer(S1.id, S1.title, G1.name, '5 min', S1.file, 'masculine', null);
    await souffler();
    const p1 = app.toolbarOffline();
    await souffler();
    const p2 = app.toolbarOffline();
    await souffler();
    const btn = elements['toolbar-offline-btn'];
    assert.ok(btn.classes.has('loading'), 'le bouton montre que ça télécharge');
    c.finir();
    await Promise.all([p1, p2]); await souffler();
    assert.strictEqual(c.cache.ajouts, 1);
    assert.ok(!btn.classes.has('loading'));
    assert.strictEqual(btn.classes.has('active'), !echoue);
    assert.strictEqual(alertes.length, echoue ? 1 : 0);
  }
});

test('hors ligne : l\'app ne promet que les séances téléchargées', () => {
  const html = fs.readFileSync(path.join(PWA_DIR, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /écoutes ou télécharges/);
});

// ── I12 ──
test('don relancé après une coupure : même clé ; don différent, abouti ou ancien : nouvelle clé', () => {
  const { app, clock } = lancerApp();
  let n = 0;
  app.nouvelleCleIdempotence = () => 'cle-' + (++n);
  const cle = (montant = 500) => app.cleDeTentative('ponctuel', montant, 'a@exemple.fr');
  assert.strictEqual(cle(), cle());
  const premiere = cle();
  assert.notStrictEqual(cle(1000), premiere);
  const avant = cle();
  app.traiterResultatDon('paymentSheetCanceled', 'ponctuel', { montant: 500 });
  assert.strictEqual(cle(), avant, 'feuille refermée : même paiement en attente');
  app.traiterResultatDon('paymentSheetCompleted', 'ponctuel', { montant: 500 });
  const suivante = cle();
  assert.notStrictEqual(suivante, avant, 'un deuxième don est un nouveau don');
  clock.tick(16 * 60 * 1000);
  assert.notStrictEqual(cle(), suivante);
});

// ── Mineurs ──
test('ambiance par défaut : jouée au lancement, sans écraser un choix fait dans le lecteur', () => {
  const store = new Map([['serein-ambiance-default', 'pluie.mp3']]);
  const { app, A } = lancerApp({ store });
  const lancer = () => app.launchPlayer(S1.id, S1.title, G1.name, '5 min', S1.file, 'masculine', null);
  lancer();
  assert.strictEqual(A.ambiance(), 'pluie.mp3');
  app.setAmbiance(null);
  app.closePlayer(); lancer();
  assert.strictEqual(A.ambiance(), null, '« Aucun » choisi dans le lecteur est respecté');
});

test('fondu interrompu : la séance suivante retrouve son volume', () => {
  const { app, clock, elements } = lancerApp();
  const voix = elements['audio-engine'];
  voix.volume = 0.8;
  app.sleepFadeOutAndStop();
  clock.tick(10000);
  assert.ok(voix.volume < 0.5, 'fondu en cours');
  app.closePlayer();
  assert.strictEqual(voix.volume, 0.8);
});
