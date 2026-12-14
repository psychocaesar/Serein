// Teste la logique différée du minuteur libre — impossible à couvrir avant
// l'horloge contrôlable de harness.js, parce que les sandbox stubaient
// setTimeout/setInterval en no-op : tout ce qui devait se produire « plus
// tard » ne se produisait jamais en test.
//
// Les deux bugs gardés ici sont réels, trouvés à l'audit de septembre 2026 :
//  - un setInterval orphelin créé 1,5 s APRÈS la fermeture du player ;
//  - timerTotalSeconds jamais remis à zéro, qui faisait relancer un minuteur
//    au lieu de rejouer la séance guidée.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSandbox } = require('./harness');

const PWA_DIR = path.join(__dirname, '..', 'app', 'pwa');

// Le minuteur touche beaucoup d'éléments du DOM : le stub universel absorbe
// tout, seul le comportement temporel nous intéresse ici.
const { sandbox, clock } = createSandbox();

const SHIM = `
;globalThis.__timers = {
  startTimer: startTimer,
  closePlayer: closePlayer,
  togglePlay: togglePlay,
  launchPlayer: launchPlayer,
  state: function () {
    return {
      running: timerRunning,
      hasInterval: timerInterval !== null,
      hasPendingStart: timerStartTimeout !== null,
      totalSeconds: timerTotalSeconds,
      secondsLeft: timerSecondsLeft,
    };
  },
};`;

const src = fs.readFileSync(path.join(PWA_DIR, 'app.js'), 'utf8');
vm.createContext(sandbox);
vm.runInContext(src + '\n' + SHIM, sandbox, { filename: 'app.js' });

const T = sandbox.__timers;

test('le décompte démarre bien après le délai de lancement', () => {
  T.startTimer(5);
  assert.strictEqual(T.state().running, false, 'le décompte ne doit pas partir immédiatement');
  assert.strictEqual(T.state().hasPendingStart, true, 'un démarrage différé doit être armé');

  clock.tick(1500);
  const s = T.state();
  assert.strictEqual(s.running, true, 'le décompte doit tourner après le délai');
  assert.strictEqual(s.hasInterval, true, 'un intervalle de décompte doit être armé');

  T.closePlayer();
});

test('le décompte avance réellement avec le temps', () => {
  T.startTimer(5);
  clock.tick(1500);
  assert.strictEqual(T.state().secondsLeft, 300, '5 min = 300 s au démarrage');

  clock.tick(10000); // 10 s
  assert.strictEqual(T.state().secondsLeft, 290, 'après 10 s il doit rester 290 s');

  T.closePlayer();
});

test('fermer le player avant la fin du délai ne laisse pas de minuteur fantôme', () => {
  T.startTimer(5);
  assert.strictEqual(T.state().hasPendingStart, true);

  // Fermeture pendant les 1,5 s : le démarrage différé doit être annulé.
  T.closePlayer();
  assert.strictEqual(T.state().hasPendingStart, false, 'le démarrage différé doit être annulé à la fermeture');

  // Bien au-delà du délai : rien ne doit s'être créé après coup.
  clock.tick(5000);
  const s = T.state();
  assert.strictEqual(s.running, false, 'aucun décompte ne doit tourner après fermeture');
  assert.strictEqual(s.hasInterval, false, 'aucun intervalle orphelin ne doit avoir été créé');
});

test('lancer une séance guidée sort du mode minuteur (« Rejouer » ne relance pas le chrono)', () => {
  T.startTimer(10);
  clock.tick(1500);
  assert.strictEqual(T.state().totalSeconds, 600, 'le minuteur doit être actif');
  T.closePlayer();

  // replaySession() teste `timerTotalSeconds > 0` pour décider s'il relance un
  // minuteur ou rejoue la séance : lancer une séance guidée doit remettre ce
  // marqueur à zéro, sinon « Rejouer » relance un minuteur silencieux.
  T.launchPlayer('s1', 'Séance de test', 'Premiers pas', '5 min', 'x.mp3', 'masculine', null);
  assert.strictEqual(T.state().totalSeconds, 0, 'une séance guidée doit sortir du mode minuteur');

  T.closePlayer();
});

// ── Minuteur sur son MP3 : une seule cloche de fin, et pratique écourtée ──
// Les MP3 timer-Nmin.mp3 portent la cloche de fin ~6,2 s avant leur fin.
// L'app en jouait une deuxième ~8 s plus tard (écran encore à 0:08 à la
// première). Le décompte suit maintenant l'horloge du fichier.
function sandboxMinuteur(heure = 12) {
  const { createSandbox: cs, createStub, createFakeClock } = require('./harness');
  const clk = createFakeClock(new Date(2026, 10, 7, heure).getTime());
  const store = new Map();
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k), clear: () => store.clear() };
  const stub = createStub();
  const engine = { duration: 299.54, currentTime: 0, paused: true, src: '', load() {}, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
  const ecran = { removeAttribute() {}, setAttribute() {}, getAttribute() { return null; }, classList: { set: new Set(), toggle(c, v) { v ? this.set.add(c) : this.set.delete(c); }, add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, contains(c) { return this.set.has(c); } }, style: {}, dataset: {} };
  const voix = { src: '', currentTime: 0, paused: true, ended: false, lectures: 0, load() {}, pause() { this.paused = true; }, play() { this.lectures++; this.paused = false; return Promise.resolve(); }, addEventListener() {} };
  const elements = { 'timer-engine': engine, 'player-screen': ecran, 'timer-display': { style: {} }, 'audio-engine': voix };
  const document = new Proxy(stub, { get: (t, p) => (p === 'getElementById' ? id => elements[id] || stub : stub[p]) });
  // Sons créés par app.js (new Audio) : on note ceux qui sont joués.
  const joues = [];
  function Audio(src) {
    const objet = { src: src || '', currentTime: 0, play() { joues.push(this.src); return Promise.resolve(); } };
    return new Proxy(objet, { get: (t, p) => (p in t ? t[p] : stub[p]), set: (t, p, v) => { t[p] = v; return true; } });
  }
  const { sandbox: sb } = cs({ clock: clk, localStorage, document, Audio });
  vm.createContext(sb);
  vm.runInContext(src + '\n' + SHIM + `
;globalThis.__timers.stats = () => getStats();
globalThis.__timers.resolutionLente = () => { resolveAudioSrc = () => new Promise(r => { globalThis.__resoudre = r; }); };
globalThis.__timers.resoudre = src => globalThis.__resoudre(src);`, sb, { filename: 'app.js' });
  const cloches = () => joues.filter(u => /cloche\.mp3$/.test(u)).length;
  return { M: sb.__timers, clk, engine, store, ecran, cloches, voix };
}

test('minuteur : le décompte suit le MP3 et arrive à 0:00 sur sa cloche de fin', () => {
  const { M, clk, engine } = sandboxMinuteur();
  M.startTimer(5);
  clk.tick(1500);
  engine.currentTime = 1.5;
  clk.tick(1000);
  assert.strictEqual(M.state().secondsLeft, 299, 'affiche bien ~5:00 au départ');
  engine.currentTime = 299.54 - 6.2 - 0.5;   // une demi-seconde avant la cloche du fichier
  clk.tick(1000);
  assert.ok(M.state().secondsLeft >= 1, 'pas encore fini avant la cloche du fichier');
  engine.currentTime = 299.54 - 6.2;          // la cloche du fichier sonne
  clk.tick(1000);
  assert.strictEqual(M.state().secondsLeft, 0, '0:00 au moment de la cloche du fichier');
  assert.strictEqual(M.state().running, false);
  M.closePlayer();
});

test('minuteur : une seule cloche de fin (celle du MP3), pas de deuxième jouée par l\'app', () => {
  const { M, clk, engine, cloches } = sandboxMinuteur();
  const avant = cloches();
  M.startTimer(5);
  clk.tick(1500);
  engine.currentTime = 299.54 - 6.2;
  clk.tick(310 * 1000);                       // au-delà des 5 min à l'horloge murale aussi
  assert.strictEqual(cloches() - avant, 0, 'l\'app ne doit pas rejouer une cloche par-dessus celle du fichier');
  M.closePlayer();
});

test('minuteur arrêté avant la fin : les minutes faites comptent, sans compter une séance', () => {
  const { M, clk, engine } = sandboxMinuteur();
  M.startTimer(20);
  clk.tick(1500);
  engine.currentTime = 12 * 60 + 30;          // 12 min 30 de pratique
  M.closePlayer();
  const s = M.stats();
  assert.strictEqual(s.minutes, 12, 'les minutes réellement faites');
  assert.strictEqual(s.sessions || 0, 0, 'pas une séance terminée de plus');
  assert.ok(Array.isArray(s.jours) && s.jours.length === 1, 'le jour compte comme jour de pratique');
});

test('minuteur arrêté avant 2 minutes : rien n\'est compté', () => {
  const { M, clk, engine } = sandboxMinuteur();
  M.startTimer(10);
  clk.tick(1500);
  engine.currentTime = 90;
  M.closePlayer();
  assert.strictEqual(M.stats().minutes || 0, 0);
});

test('minuteur fini la nuit : fin de nuit, comme une séance guidée', () => {
  const { M, clk, engine, ecran } = sandboxMinuteur(23);
  M.startTimer(5);
  clk.tick(1500);
  engine.currentTime = 299.54 - 6.2;
  clk.tick(4000);
  assert.ok(ecran.classList.contains('fin-nuit'), 'écran de fin assombri à 23 h');
  M.closePlayer();
});

test('minuteur fermé pendant les 2,5 s de fin : pratique comptée une seule fois, pas d\'écran de fin fantôme', () => {
  const { M, clk, engine } = sandboxMinuteur();
  M.startTimer(5);
  clk.tick(1500);
  engine.currentTime = 299.54 - 6.2;
  clk.tick(1000);                              // la cloche du fichier : fin
  M.closePlayer();                             // fermé avant l'écran de fin
  clk.tick(5000);
  const s = M.stats();
  assert.strictEqual(s.minutes, 5, 'cinq minutes, pas dix');
  assert.strictEqual(s.sessions, 1, 'une séance, une seule fois');
});

test('toucher Lecture pendant le départ du minuteur : un seul décompte, rien ne survit à la fermeture', () => {
  const { M, clk } = sandboxMinuteur();
  const base = clk.pending();
  M.startTimer(5);
  clk.tick(500);
  M.togglePlay();                              // pendant la seconde et demie de départ
  clk.tick(3000);
  M.closePlayer();
  clk.tick(1000);                              // délais propres à la fermeture (historique)
  assert.strictEqual(clk.pending(), base, 'aucune minuterie orpheline après la fermeture');
});

// Une résolution audio lente (cache hors ligne) ne doit rien lancer si le
// lecteur a été fermé entre-temps : la voix démarrait derrière un lecteur fermé.
test('séance fermée avant la fin du chargement : aucune lecture ne démarre ensuite', async () => {
  const { M, voix } = sandboxMinuteur();
  M.resolutionLente();
  M.launchPlayer('s1', 'Séance', 'Premiers pas', '5 min', 'x.mp3', 'masculine', null);
  M.closePlayer();
  M.resoudre('https://audio.exemple/x.mp3');
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.strictEqual(voix.lectures, 0, 'aucun play() après la fermeture');
  assert.notStrictEqual(voix.src, 'https://audio.exemple/x.mp3');
});

test('deux lancements rapprochés : seule la dernière séance est jouée', async () => {
  const { M, voix } = sandboxMinuteur();
  M.resolutionLente();
  M.launchPlayer('s1', 'Première', 'Premiers pas', '5 min', 'a.mp3', 'masculine', null);
  const premiere = M.resoudre;
  M.launchPlayer('s2', 'Seconde', 'Premiers pas', '5 min', 'b.mp3', 'masculine', null);
  M.resoudre('https://audio.exemple/b.mp3');
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.strictEqual(voix.src, 'https://audio.exemple/b.mp3');
  M.closePlayer();
});
