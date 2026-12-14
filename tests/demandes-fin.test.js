// Ce que l'app demande en fin de séance, une chose à la fois :
// - invitation au don : une seule fois, sur l'écran de fin de la séance qui
//   atteint le seuil, jamais à l'ouverture de l'app ;
// - avis sur le store : au retour à l'accueil, jamais par-dessus « Cette
//   séance était… », jamais liée à la réponse, jamais la même séance que le don.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSandbox, createFakeClock, createStub } = require('./harness');

const PWA_DIR = path.join(__dirname, '..', 'app', 'pwa');
const src = fs.readFileSync(path.join(PWA_DIR, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PWA_DIR, 'index.html'), 'utf8');

const SHIM = `
;donsDisponibles = () => true;
globalThis.__d = {
  afficherInvitationDon, preparerDemandeAvis, demanderAvisEnAttente,
  DON_INVITATION_SEUIL, STORE_REVIEW_SEUIL,
  finNocturne, maybeShowReminderPrompt, REMINDER_PROMPT_SEEN_KEY, REMINDER_REPORTE_KEY,
  seance: s => { currentSession = s; },
};`;

function charger(donnees = {}, quand = new Date(2026, 10, 7, 12)) {
  const store = new Map(Object.entries(donnees));
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
  };
  const stub = createStub();
  const elements = {
    'complete-don': { style: { display: 'none' } },
    'complete-don-text': { textContent: '' },
  };
  const document = new Proxy(stub, {
    get: (t, p) => (p === 'getElementById' ? id => elements[id] || stub : stub[p]),
  });
  const avis = { demandes: 0 };
  const Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: { InAppReview: { requestReview: () => { avis.demandes++; return Promise.resolve(); } } },
  };
  const clock = createFakeClock(quand.getTime());
  const { sandbox } = createSandbox({ clock, localStorage, document, Capacitor });
  vm.createContext(sandbox);
  vm.runInContext(src + '\n' + SHIM, sandbox, { filename: 'app.js' });
  return { D: sandbox.__d, store, elements, avis, clock };
}

test('invitation au don : sur l\'écran de fin, à partir du seuil, une seule fois', () => {
  const { D, store, elements } = charger();
  store.set('serein_seances_terminees', String(D.DON_INVITATION_SEUIL - 1));
  D.afficherInvitationDon();
  assert.strictEqual(elements['complete-don'].style.display, 'none', 'pas avant le seuil');

  store.set('serein_seances_terminees', String(D.DON_INVITATION_SEUIL));
  D.afficherInvitationDon();
  assert.strictEqual(elements['complete-don'].style.display, '', 'affichée au seuil');
  assert.match(elements['complete-don-text'].textContent, new RegExp(`${D.DON_INVITATION_SEUIL} séances`));
  assert.strictEqual(store.get('serein_invitation_don_vue'), 'true', 'comptée comme vue dès qu\'elle apparaît');

  store.set('serein_seances_terminees', String(D.DON_INVITATION_SEUIL + 1));
  D.afficherInvitationDon();
  assert.strictEqual(elements['complete-don'].style.display, 'none', 'jamais une deuxième fois');
});

test('invitation au don : plus rien sur l\'accueil, le bloc vit dans l\'écran de fin', () => {
  assert.ok(!/renderDonInvitation|don-invitation-block/.test(src + indexHtml), 'ancien bloc d\'accueil encore présent');
  const ecranFin = indexHtml.match(/<div class="complete-screen" id="complete-screen">[\s\S]*?<div class="complete-actions">/);
  assert.ok(ecranFin && ecranFin[0].includes('id="complete-don"'), 'l\'invitation doit être dans l\'écran de fin, avant les actions');
  assert.match(src, /showCompletionFeedback\(\);\s*\n\s*if \(currentSession[^\n]*afficherInvitationDon\(\)/, 'branchée après le retour de séance');
});

test('avis sur le store : ni sur l\'écran de fin ni au retour, seulement à l\'ouverture suivante', () => {
  const { D, store, avis, clock } = charger();
  store.set('serein-stats', JSON.stringify({ sessions: D.STORE_REVIEW_SEUIL }));
  D.preparerDemandeAvis();                 // fin de la séance : la demande est mise en attente
  clock.tick(10000);
  assert.strictEqual(avis.demandes, 0, 'rien juste après « Cette séance était… »');
  assert.strictEqual(store.get('serein-store-review-a-demander'), 'true');
  D.demanderAvisEnAttente();               // ouverture suivante de l'app
  clock.tick(5000);
  assert.strictEqual(avis.demandes, 1);
  assert.strictEqual(store.get('serein-store-review-demande'), 'true');
  assert.ok(!store.has('serein-store-review-a-demander'));
  D.preparerDemandeAvis();
  D.demanderAvisEnAttente();
  clock.tick(5000);
  assert.strictEqual(avis.demandes, 1, 'une seule fois, jamais relancée');
});

test('avis sur le store : pas la même séance que l\'invitation au don', () => {
  const { D, store, elements, avis, clock } = charger();
  store.set('serein-stats', JSON.stringify({ sessions: 12 }));
  elements['complete-don'].style.display = '';   // invitation affichée sur cet écran de fin
  D.preparerDemandeAvis();
  D.demanderAvisEnAttente();
  clock.tick(5000);
  assert.strictEqual(avis.demandes, 0);
  assert.ok(!store.has('serein-store-review-demande'), 'reportée, pas consommée');
  elements['complete-don'].style.display = 'none'; // séance suivante
  D.preparerDemandeAvis();
  D.demanderAvisEnAttente();
  clock.tick(5000);
  assert.strictEqual(avis.demandes, 1);
});

test('avis sur le store : branchements (fin → mise en attente, ouverture de l\'app → demande)', () => {
  const finDeSeance = src.match(/audio\.addEventListener\('ended', \(\) => \{[\s\S]*?\n\}\);/)[0];
  assert.ok(!/requestReview/.test(finDeSeance), 'la fenêtre ne doit pas partir de l\'écran de fin');
  assert.match(finDeSeance, /preparerDemandeAvis\(\)/);
  const fermeture = src.match(/function closePlayer\(\) \{[\s\S]*?\n\}/)[0];
  assert.ok(!/demanderAvis|requestReview/.test(fermeture), 'rien au retour juste après la séance');
  const demarrage = src.match(/document\.addEventListener\('DOMContentLoaded'[\s\S]*?\n\}\);/)[0];
  assert.match(demarrage, /demanderAvisEnAttente\(\)/);
  // Jamais déclenchée par la réponse au retour de séance (règle Google Play).
  const retour = src.match(/function showCompletionFeedback\(\) \{[\s\S]*?\n\}/)[0];
  assert.ok(!/demanderAvis|requestReview|preparerDemandeAvis/.test(retour));
});

// ── Fin de séance nocturne ──
// Après une séance du parcours Sommeil, ou entre 22 h et 6 h : aucune
// sollicitation sur l'écran de fin (chercher à dormir entretient l'insomnie ;
// une question ou une demande d'avis à 3 h du matin va dans le même sens).
const a = (h, parcours) => {
  const { D } = charger({}, new Date(2026, 10, 7, h, 30));
  D.seance({ id: 'x', title: 't', parcours });
  return D.finNocturne();
};

test('fin nocturne : parcours Sommeil à toute heure, les autres entre 22 h et 6 h', () => {
  assert.strictEqual(a(12, 'Sommeil'), true, 'une séance Sommeil en plein jour reste une fin calme');
  assert.strictEqual(a(12, 'Premiers pas'), false);
  assert.strictEqual(a(21, 'Anxiété'), false);
  assert.strictEqual(a(22, 'Anxiété'), true);
  assert.strictEqual(a(3, 'Concentration'), true);
  assert.strictEqual(a(5, 'Premiers pas'), true);
  assert.strictEqual(a(6, 'Premiers pas'), false);
});

test('fin nocturne : ni question, ni don, ni avis ; l\'ambiance s\'éteint seule', () => {
  const fin = src.slice(src.indexOf("audio.addEventListener('ended'"), src.indexOf('// ── FIN DE SÉANCE NOCTURNE'));
  assert.match(fin, /if \(nuit\) \{[\s\S]*?complete-don[\s\S]*?\} else \{[\s\S]*?showCompletionFeedback\(\)[\s\S]*?afficherInvitationDon\(\)[\s\S]*?\}/,
    'la question et l\'invitation au don ne passent que hors de la nuit');
  assert.match(fin, /if \(!nuit\) preparerDemandeAvis\(\)/, 'pas de demande d\'avis après une séance de nuit');
  assert.match(fin, /programmerExtinctionAmbiance\(nuit\)/, 'l\'ambiance doit s\'éteindre seule après une séance de nuit');
  assert.match(src, /function programmerExtinctionAmbiance\(nuit\) \{\s*if \(nuit && currentAmbiance[^\n]*\{\s*sleepTimerId = setTimeout\(sleepFadeOutAndStop, AMBIANCE_FIN_NUIT_MIN/);
});

test('rappel : reporté, pas perdu, quand la 2e séance se termine la nuit', () => {
  const { D, store } = charger({ 'serein-stats': JSON.stringify({ sessions: 2 }) });
  D.maybeShowReminderPrompt(true);
  assert.strictEqual(store.get(D.REMINDER_PROMPT_SEEN_KEY), undefined, 'rien de proposé la nuit');
  assert.strictEqual(store.get(D.REMINDER_REPORTE_KEY), 'true');
  store.set('serein-stats', JSON.stringify({ sessions: 4 }));
  D.maybeShowReminderPrompt(false);
  assert.strictEqual(store.get(D.REMINDER_PROMPT_SEEN_KEY), 'true', 'proposé à la séance de jour suivante');
  assert.strictEqual(store.get(D.REMINDER_REPORTE_KEY), undefined);
});

test('rappel : sans report, toujours seulement à la 2e ou 3e séance', () => {
  const { D, store } = charger({ 'serein-stats': JSON.stringify({ sessions: 5 }) });
  D.maybeShowReminderPrompt(false);
  assert.strictEqual(store.get(D.REMINDER_PROMPT_SEEN_KEY), undefined);
});

test('lecteur : écran noir et « Rester encore » présents et branchés', () => {
  assert.match(indexHtml, /<div class="ecran-noir" id="ecran-noir" hidden role="button"[^>]*onclick="desactiverEcranNoir\(\)"/);
  assert.match(indexHtml, /onclick="activerEcranNoir\(\)" aria-label="Écran noir/);
  const actions = indexHtml.match(/<div class="complete-actions">[\s\S]*?<\/div>/)[0];
  assert.match(actions, /id="complete-rester"[^>]*onclick="resterEncore\(\)"/, '« Rester encore » parmi les actions de fin, après le bouton principal');
  assert.match(src, /function closePlayer\(\) \{[\s\S]*?desactiverEcranNoir\(\);/, 'fermer le lecteur rallume l\'écran');
});

// « Soutenir Serein » depuis l'écran de fin : le formulaire (z-index 250)
// s'ouvrait sous le lecteur resté ouvert (260), donc invisible.
test('invitation au don : le lecteur est fermé avant d\'ouvrir le formulaire', () => {
  assert.match(src, /function supportFromInvitation\(\) \{[^}]*closePlayer\(\);\s*openDon\(\);/);
  const z = nom => Number(indexHtml.match(new RegExp('\\.' + nom + ' \\{[^}]*z-index: (\\d+)'))[1]);
  assert.ok(z('don-overlay') < z('player-screen'), 'si le don repasse au-dessus du lecteur, ce test peut être revu');
});
