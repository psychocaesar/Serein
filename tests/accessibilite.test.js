// Accessibilité des fenêtres et des transitions (audit de décembre 2026,
// I21 et I22). Le comportement réel du focus est vérifié dans un navigateur
// par verifierFocus() (scripts/captures.mjs, lancé par le harnais).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PWA = path.join(__dirname, '..', 'app', 'pwa');
const html = fs.readFileSync(path.join(PWA, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(PWA, 'app.js'), 'utf8');
const fenetres = /const FENETRES = \[([\s\S]*?)\];/.exec(app)[1].replace(/\/\/.*$/gm, '').match(/'[^']+'/g).map(x => x.slice(1, -1));

test('chaque fenêtre est connue du gestionnaire de focus, et a un nom', () => {
  const dialogues = [...html.matchAll(/<div[^>]*role="dialog"[^>]*>/g)].map(m => m[0]);
  assert.ok(dialogues.length >= 12, 'dialogues trouvés : ' + dialogues.length);
  for (const d of dialogues) {
    const id = /id="([^"]+)"/.exec(d)[1];
    assert.ok(fenetres.includes(id), `#${id} : à ajouter à FENETRES (app.js), sinon le focus reste derrière`);
    const titre = /aria-labelledby="([^"]+)"/.exec(d);
    assert.ok(titre || /aria-label="[^"]+"/.test(d), `#${id} : fenêtre sans nom`);
    if (titre) assert.ok(html.includes(`id="${titre[1]}"`), `#${id} : titre #${titre[1]} introuvable`);
  }
});

test('tout calque plein écran qui s\'ouvre est déclaré comme fenêtre', () => {
  const calques = [...html.matchAll(/<div class="[^"]*(?:overlay|backdrop|player-screen)(?:-backdrop)?"[^>]*id="([^"]+)"/g)].map(m => m[1]).filter(id => id !== 'player-bg-overlay');
  assert.ok(calques.length >= 10, 'calques trouvés : ' + calques.length);
  for (const id of calques) assert.ok(fenetres.includes(id), `#${id} absent de FENETRES`);
});

test('fenêtres : l\'ordre déclaré suit l\'empilement voulu', () => {
  const rang = id => fenetres.indexOf(id);
  assert.ok(rang('don-overlay') < rang('player-screen'));
  assert.ok(rang('player-screen') < rang('voice-overlay'));
  assert.ok(rang('report-sheet-backdrop') < rang('onboarding-overlay'));
});

test('le décompte n\'est jamais annoncé chaque seconde', () => {
  for (const id of ['breathInfo', 'breathCountdown', 'timer-countdown', 'time-current']) {
    const balise = new RegExp(`<[^>]*id="${id}"[^>]*>`).exec(html)[0];
    assert.doesNotMatch(balise, /aria-live/, id);
  }
});
