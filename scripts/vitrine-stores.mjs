// Captures de la vitrine des stores (App Store, Play Store, F-Droid) générées
// depuis l'app elle-même : chaque visuel = un titre + un vrai écran de l'app
// dans un cadre de téléphone ou de tablette.
//   npm run vitrine                 → vitrine/ (aperçu, non versionné)
//   npm run vitrine -- --ecrire     → remplace aussi les captures de fastlane/
// Le nombre de séances et de parcours est relu dans sessions.json : à refaire
// après chaque ajout de séances ou de parcours, sans rien retoucher à la main.
// Prérequis, une fois par machine : npx playwright install webkit chromium
import { readFile, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit, chromium } from 'playwright';
import { demarrerServeur } from './captures.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SORTIE = join(ROOT, 'vitrine');

// ── Chiffres du catalogue ──
const catalogue = JSON.parse(await readFile(join(ROOT, 'app/pwa/assets/sessions.json'), 'utf8'));
const compter = g => (g.sessions || []).length + (g.subgroups || []).reduce((n, s) => n + compter(s), 0);
const NB_SEANCES = catalogue.groups.reduce((n, g) => n + compter(g), 0);
const NB_PARCOURS = catalogue.groups.length;

// ── Formats exigés par les stores ──
// `ecran` : l'appareil simulé pour capturer l'app ; `fichier` : où va le visuel dans fastlane/.
const FORMATS = [
  { id: 'ios-6.9', largeur: 1320, hauteur: 2868, moteur: webkit, ecran: { largeur: 440, hauteur: 956, dpr: 3 },
    fichier: n => `fastlane/screenshots/fr-FR/ios-6.9-${n}.png` },
  { id: 'ios-6.1', largeur: 1179, hauteur: 2556, moteur: webkit, ecran: { largeur: 393, hauteur: 852, dpr: 3 },
    fichier: n => `fastlane/screenshots/fr-FR/ios-6.1-${n}.png` },
  // iPad 13" : l'app est déclarée iPad, App Review la regarde sur iPad.
  { id: 'ipad-13', largeur: 2064, hauteur: 2752, moteur: webkit, tablette: true, ecran: { largeur: 820, hauteur: 1180, dpr: 2.5 }, // écran d'iPad 11" : texte plus lisible dans le cadre
    fichier: n => `fastlane/screenshots/fr-FR/ipad-13-${n}.png` },
  { id: 'android', largeur: 1080, hauteur: 1920, moteur: chromium, android: true, ecran: { largeur: 412, hauteur: 915, dpr: 2.625 },
    fichier: (n, i) => `fastlane/metadata/android/fr-FR/images/phoneScreenshots/${i + 1}.png` },
];

// ── Les cinq visuels ──
// `titre` : lignes du titre, la partie entre [crochets] passe en vert.
const VISUELS = [
  { id: '01-accueil', titre: ['Respirer.', 'Méditer.', '[Se sentir]', '[mieux.]'], titreAndroid: ['Respirer.', 'Méditer.', '[Se sentir mieux.]'],
    pastilles: [`✓ ${NB_SEANCES} séances`, '✓ Hors ligne', '✓ Gratuit', '✓ Conçu par un psychologue'],
    action: `showScreen('home')` },
  { id: '02-explorer', titre: [`${NB_SEANCES} séances.`, `${NB_PARCOURS} parcours.`, '[0 compte.]'],
    sous: 'Méditation, émotions, sommeil, anxiété – tout ce qu\'il te faut, selon ton humeur.',
    // Défile jusqu'à la grille des parcours (au-dessus : les programmes).
    action: `(() => { showScreen('explore'); const g = document.getElementById('explore-parcours-grid'); g.closest('.screen, main, section')?.scrollTo?.(0, 0); g.scrollIntoView({ block: 'start' }); scrollBy(0, -16); })()` },
  { id: '03-finder', titre: ['Comment', 'tu te sens ?', '[On s\'adapte.]'],
    sous: 'Quelques questions, et on te propose la séance qui correspond à ce que tu ressens.',
    action: `(() => { showScreen('guide'); showGuideView('chat'); })()`, attente: 2500 },
  { id: '04-apprendre', titre: ['La pleine', 'conscience,', '[à ton rythme.]'],
    sous: 'De courtes lectures pour comprendre et approfondir ta pratique de pleine conscience.',
    action: `showScreen('guide')` },
  { id: '05-credibilite', titre: ['Hors ligne.', 'Sans', 'compte.', '[Créé par un]', '[psy.]'], titreAndroid: ['Hors ligne.', 'Sans compte.', '[Créé par un psy.]'],
    sous: 'Fondé sur les pratiques de pleine conscience.', logo: true },
];

// ── 1. Capture des écrans de l'app ──
async function capturerEcrans(base) {
  const ecrans = {};
  for (const f of FORMATS) {
    const navigateur = await f.moteur.launch();
    for (const v of VISUELS.filter(v => v.action)) {
      const contexte = await navigateur.newContext({
        // Écran plus haut que l'appareil : la barre d'onglets tombe sous le bas du visuel, comme sur les captures d'origine.
        viewport: { width: f.ecran.largeur, height: Math.round(f.ecran.hauteur * 1.3) }, deviceScaleFactor: f.ecran.dpr,
        isMobile: true, hasTouch: true, colorScheme: 'dark', serviceWorkers: 'block',
      });
      // Même état qu'un·e habitué·e que dans le harnais : onboarding vu, quelques séances.
      await contexte.addInitScript(() => {
        try {
          localStorage.setItem('serein-onboarding-vu', '1');
          localStorage.setItem('serein-stats', JSON.stringify({ sessions: 2, minutes: 11 }));
        } catch (e) {}
      });
      const page = await contexte.newPage();
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForFunction(() => typeof CATALOG !== 'undefined' && CATALOG, null, { timeout: 10000 }).catch(() => {});
      await page.evaluate(v.action);
      await page.waitForTimeout(v.attente || 900);
      ecrans[`${f.id}/${v.id}`] = (await page.screenshot()).toString('base64');
      await contexte.close();
    }
    await navigateur.close();
  }
  return ecrans;
}

// ── 2. Mise en page de chaque visuel ──
const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const titreHTML = lignes => lignes.map(l => l.startsWith('[') ? `<span class="ligne vert">${esc(l.slice(1, -1))}</span>` : `<span class="ligne">${esc(l)}</span>`).join('');

async function page(f, v, ecran, polices, icone) {
  // Dimensions pensées sur l'iPhone 6,9" (1320 px de large), puis mises à l'échelle.
  const k = f.tablette ? 1.25 : f.largeur / 1320;
  const marge = f.tablette ? 230 : 123 * k;
  const taille = (f.android ? 150 : 225) * k;
  const cadre = f.tablette ? f.largeur * 0.8 : f.largeur * 0.714;
  const ecranHTML = ecran ? `<div class="cadre"><img src="data:image/png;base64,${ecran}"></div>` : '';
  const logoHTML = v.logo ? `
    <div class="logo"><img src="data:image/png;base64,${icone}"><p class="nom">Serein.</p><p class="devise">Méditation guidée · Pleine conscience</p>
    ${f.android ? `<ul class="liste">${['Fonctionne hors ligne', 'Aucune inscription requise', 'Zéro publicité, zéro tracking', 'Créé par un psychologue'].map(t => `<li><span>✓</span>${t}</li>`).join('')}</ul>
    <div class="bouton">Commencer gratuitement</div>` : ''}</div>` : '';
  return `<!doctype html><meta charset="utf-8"><style>
${polices}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: ${f.largeur}px; height: ${f.hauteur}px; overflow: hidden; }
body { background: radial-gradient(ellipse 120% 70% at 50% 0%, #142a1f 0%, #0d1b14 55%, #08110c 100%); color: #eee9e2;
  font-family: 'Hanken Grotesk', sans-serif; position: relative; padding: ${(f.android ? 120 : 75) * k}px ${marge}px 0; }
.anneau { position: absolute; left: 50%; top: ${f.hauteur * 0.56}px; width: ${f.largeur * 0.95}px; height: ${f.largeur * 0.95}px;
  transform: translate(-50%, -50%); border-radius: 50%; border: ${2 * k}px solid rgba(62, 221, 160, .05);
  background: radial-gradient(circle, rgba(62, 221, 160, .045), transparent 65%); }
h1 .ligne { display: block; white-space: nowrap; width: max-content; }
h1 { font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800; font-size: ${taille}px; line-height: .97; letter-spacing: -.035em; position: relative; }
.vert { color: #3edda0; }
.sous { font-size: ${(f.tablette ? 34 : 44) * k}px; line-height: 1.55; color: #8d9891; margin-top: ${40 * k}px; max-width: ${f.tablette ? '70%' : '100%'}; position: relative; }
.pastilles { display: flex; flex-wrap: wrap; gap: ${22 * k}px; margin-top: ${70 * k}px; position: relative; }
.pastilles span { font-size: ${37 * k}px; padding: ${20 * k}px ${38 * k}px; border-radius: 999px; color: #d6e2d9;
  background: rgba(62, 221, 160, .07); border: ${2 * k}px solid rgba(62, 221, 160, .22); }
.cadre { position: absolute; left: 50%; transform: translateX(-50%); width: ${cadre}px; top: var(--haut); bottom: ${-120 * k}px;
  border-radius: ${(f.tablette ? 70 : 102) * k}px; overflow: hidden; border: ${3 * k}px solid rgba(255, 255, 255, .10);
  background: #0e1a14; box-shadow: 0 ${40 * k}px ${120 * k}px rgba(0, 0, 0, .55); }
.cadre img { width: 100%; display: block; }
.logo { position: absolute; left: 0; right: 0; top: var(--haut); text-align: center; }
.logo img { width: ${f.largeur * (f.android ? 0.27 : f.tablette ? 0.3 : 0.49)}px; border-radius: 22%; box-shadow: 0 0 ${160 * k}px rgba(62, 221, 160, .12); }
.nom { font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800; font-size: ${(f.android ? 90 : 100) * k}px; margin-top: ${(f.android ? 45 : 70) * k}px; letter-spacing: -.02em; }
.devise { font-size: ${44 * k}px; color: #7f8a83; margin: ${20 * k}px auto 0; max-width: ${f.android ? '100%' : '50%'}; line-height: 1.4; }
.liste { list-style: none; text-align: left; margin: ${45 * k}px ${marge}px 0; background: #18291f; border-radius: ${44 * k}px; padding: ${20 * k}px ${50 * k}px; }
.liste li { font-size: ${46 * k}px; color: #dfe7e1; padding: ${34 * k}px 0; border-bottom: ${2 * k}px solid rgba(255, 255, 255, .06); display: flex; align-items: center; gap: ${40 * k}px; }
.liste span { width: ${80 * k}px; height: ${80 * k}px; border-radius: 50%; background: #1f4a37; color: #3edda0; display: grid; place-items: center; font-size: ${38 * k}px; flex: none; }
.bouton { margin: ${36 * k}px ${marge}px 0; background: #3edda0; color: #0b1a12; border-radius: ${44 * k}px; padding: ${58 * k}px 0; font-size: ${50 * k}px; font-weight: 700; }
</style>
<div class="anneau"></div>
<h1>${titreHTML(f.android && v.titreAndroid ? v.titreAndroid : v.titre)}</h1>
${v.pastilles ? `<div class="pastilles">${v.pastilles.map(p => `<span>${esc(p)}</span>`).join('')}</div>` : ''}
${v.sous ? `<p class="sous">${esc(v.sous)}</p>` : ''}
<div id="bas" data-ecart="${(v.logo ? 110 : 100) * k}">${ecranHTML}${logoHTML}</div>`;
}

// ── 3. Rendu ──
const ecrire = process.argv.includes('--ecrire');
const serveur = await demarrerServeur();
const base = `http://127.0.0.1:${serveur.address().port}/`;
const ecrans = await capturerEcrans(base);
serveur.close();

const woff = async n => (await readFile(join(ROOT, 'app/pwa/assets/fonts', n))).toString('base64');
// Titres en graisse 800, comme les visuels d'origine : Bricolage complète via Google Fonts,
// à défaut la version de l'app (jusqu'à 700).
let bricolage800 = '';
try {
  const css = await (await fetch('https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@800&display=block', { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15' } })).text();
  bricolage800 = css;
} catch { console.warn('Google Fonts injoignable : titres en graisse 700.'); }
const polices = `${bricolage800}
@font-face { font-family: 'Bricolage Grotesque'; font-weight: 400 700; src: url(data:font/woff2;base64,${await woff('bricolage-grotesque-latin.woff2')}) format('woff2'); }
@font-face { font-family: 'Hanken Grotesk'; font-weight: 400 700; src: url(data:font/woff2;base64,${await woff('hanken-grotesk-latin.woff2')}) format('woff2'); }`;
const icone = (await readFile(join(ROOT, 'app/ios/App/App/Assets.xcassets/AppIcon.appiconset/Icon-1024.png'))).toString('base64');

await rm(SORTIE, { recursive: true, force: true });
await mkdir(SORTIE, { recursive: true });
const navigateur = await chromium.launch();
const vignettes = [];
for (const f of FORMATS) {
  const p = await navigateur.newPage({ viewport: { width: f.largeur, height: f.hauteur }, deviceScaleFactor: 1 });
  for (const [i, v] of VISUELS.entries()) {
    await p.setContent(await page(f, v, ecrans[`${f.id}/${v.id}`], polices, icone), { waitUntil: 'networkidle' });
    await p.evaluate(() => document.fonts.ready);
    // Une fois les polices chargées : le titre prend la plus grande taille qui tient dans
    // la largeur (sans dépasser sa taille de base), puis le cadre se place juste dessous.
    await p.evaluate(() => {
      const h1 = document.querySelector('h1');
      const dispo = document.body.clientWidth - parseFloat(getComputedStyle(document.body).paddingLeft) * 2;
      const large = Math.max(...[...h1.querySelectorAll('.ligne')].map(l => l.getBoundingClientRect().width));
      if (large > dispo) h1.style.fontSize = parseFloat(getComputedStyle(h1).fontSize) * dispo / large + 'px';
      const bas = document.getElementById('bas');
      const texte = Math.max(...[...document.querySelectorAll('h1, .pastilles, .sous')].map(e => e.getBoundingClientRect().bottom));
      bas.style.setProperty('--haut', texte + Number(bas.dataset.ecart) + 'px');
    });
    const nom = `${f.id}-${v.id}.png`;
    await p.screenshot({ path: join(SORTIE, nom) });
    vignettes.push({ nom, f });
    if (ecrire) {
      await mkdir(dirname(join(ROOT, f.fichier(v.id, i))), { recursive: true });
      await copyFile(join(SORTIE, nom), join(ROOT, f.fichier(v.id, i)));
    }
  }
  await p.close();
}
await navigateur.close();

// Planche d'aperçu : un format par ligne.
await writeFile(join(SORTIE, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Vitrine des stores</title>
<style>body{margin:0;padding:24px;background:#101814;color:#cfd8d3;font:14px system-ui}section{display:flex;gap:12px;margin:8px 0 28px;overflow-x:auto}img{height:520px;border-radius:12px}</style>
<h1>Vitrine des stores · ${NB_SEANCES} séances, ${NB_PARCOURS} parcours</h1>
${FORMATS.map(f => `<h2>${f.id} (${f.largeur} × ${f.hauteur})</h2><section>${vignettes.filter(x => x.f === f).map(x => `<img src="${x.nom}">`).join('')}</section>`).join('')}`);
console.log(`${vignettes.length} visuels → vitrine/index.html${ecrire ? ' (fastlane/ mis à jour)' : ''}`);
