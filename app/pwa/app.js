// ── CONFIG ──
const AUDIO_BASE_URL = (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform())
  ? 'https://audio.sereinapp.fr/'
  : 'assets/audio/';

// ── JOURNAL D'ERREURS LOCAL (diagnostic) ──
// Pas de crash reporting/télémétrie réseau (choix vie privée) : les erreurs
// sont juste gardées en local, incluses dans le bouton "Copier les infos de
// diagnostic" des Réglages si l'utilisateur veut les coller dans un mail.
const ERROR_LOG_KEY = 'serein-error-log';
const ERROR_LOG_MAX = 10;

function logErrorLocally(message) {
  try {
    const log = JSON.parse(localStorage.getItem(ERROR_LOG_KEY) || '[]');
    log.push({ t: new Date().toISOString(), message: String(message).slice(0, 300) });
    while (log.length > ERROR_LOG_MAX) log.shift();
    localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(log));
  } catch(e) {}
}

window.addEventListener('error', e => {
  logErrorLocally((e.message || 'Erreur') + ' — ' + (e.filename || '') + ':' + (e.lineno || ''));
});
window.addEventListener('unhandledrejection', e => {
  logErrorLocally('Promise rejetée — ' + (e.reason && e.reason.message ? e.reason.message : e.reason));
});

// ── GLOBALS ──
let timerInterval = null;
// Démarrage différé du décompte (le MP3 du minuteur commence par une cloche) :
// gardé pour pouvoir l'annuler si le player est fermé avant qu'il ne parte.
let timerStartTimeout = null;
let timerSecondsLeft = 0;
let timerTotalSeconds = 0;
let timerRunning = false;
let currentAmbiance = null;
let currentAudioBlobUrl = null; // révoqué/remplacé à chaque nouvelle lecture (voir launchPlayer)
let lectureEnCours = 0;         // change à chaque lancement et à chaque fermeture du lecteur
let timerAudioCtx = null;
let timerStartTimestamp = 0;
let timerElapsedBeforePause = 0;

function startSilentSession() {
  try {
    timerAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const buf = timerAudioCtx.createBuffer(1, timerAudioCtx.sampleRate, timerAudioCtx.sampleRate);
    const src = timerAudioCtx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(timerAudioCtx.destination);
    src.start(0);
    if (timerAudioCtx.state === 'suspended') timerAudioCtx.resume();
  } catch(e) {}
}

function stopSilentSession() {
  if (timerAudioCtx) { timerAudioCtx.close().catch(() => {}); timerAudioCtx = null; }
}

// ── NAVIGATION ──
const SCREENS = ['home','explore','guide','settings'];

// Pile d'overlays adossée à l'historique du navigateur : le bouton retour
// (Android, navigateur) ferme l'élément du dessus au lieu de quitter l'app.
const overlayStack = [];
let suppressPop = 0;
// Enchaînement sheet → player : on réutilise l'entrée d'historique de la sheet
// pour le player (un back() suivi d'un pushState immédiat se court-circuitent).
let reuseOverlayEntry = false;

function registerOverlay(name, closeFn) {
  if (reuseOverlayEntry) {
    reuseOverlayEntry = false;
    overlayStack.push({ name, closeFn });
    return;
  }
  overlayStack.push({ name, closeFn });
  try { history.pushState({ serein: name }, ''); } catch(e) {}
}

// Ferme visuellement une sheet et marque son entrée d'historique comme
// réutilisable par l'overlay qui s'ouvre juste après (ex : player).
function handOverOverlay(name) {
  const top = overlayStack[overlayStack.length - 1];
  if (top && top.name === name) {
    overlayStack.pop();
    reuseOverlayEntry = true;
  }
}

// Recule d'une entrée d'historique en "consommant" le popstate qui devrait
// suivre (suppressPop), pour que le handler principal ne referme pas un 2e
// élément par-dessus une fermeture déjà faite côté JS. history.back() n'a
// ici qu'un rôle de tenue à jour de l'historique du navigateur — jamais de
// déclencheur d'action UI (voir goBack/releaseOverlay, seuls appelants).
// Si ce history.back() précis ne déclenche aucun popstate (vécu en vrai sur
// WebView iOS : plus rien vers quoi reculer dans l'historique réel), aucun
// popstate n'arrive pour décrémenter suppressPop — sans filet, ce compteur
// resterait bloqué au-dessus de 0 et avalerait silencieusement le PROCHAIN
// popstate légitime. Le setTimeout(revert) est ce filet.
function suppressedHistoryBack() {
  suppressPop++;
  let consumed = false;
  const onPop = () => { consumed = true; window.removeEventListener('popstate', onPop); };
  window.addEventListener('popstate', onPop);
  const revert = () => {
    window.removeEventListener('popstate', onPop);
    if (!consumed) suppressPop = Math.max(0, suppressPop - 1);
  };
  try {
    history.back();
    setTimeout(revert, 400);
  } catch(e) { revert(); }
}

// Fermeture déclenchée par l'UI (bouton ✕, Annuler…) : on retire l'entrée
// d'historique correspondante sans redéclencher la fermeture au popstate.
function releaseOverlay(name) {
  const idx = overlayStack.map(o => o.name).lastIndexOf(name);
  if (idx === -1) return;
  overlayStack.splice(idx, 1);
  suppressedHistoryBack();
}

// Point d'entrée unique pour "revenir en arrière" (bouton back Android,
// edge-swipe, gestes internes comme l'article). Ferme l'écran du dessus
// IMMÉDIATEMENT ici plutôt que d'attendre le popstate déclenché par
// history.back() : goBack() est TOUJOURS appelé directement par notre
// propre code (jamais par une navigation navigateur externe — vérifié :
// bouton Android, swipe, boutons UI passent tous par ici), donc rien ne
// dépend d'un popstate "organique". Sur WebView iOS, ce popstate peut ne
// jamais arriver (plus rien vers quoi reculer dans l'historique réel) —
// avec l'ancienne version qui attendait ce popstate pour fermer, le swipe
// semblait alors ne rien faire, sans la moindre erreur JS.
function goBack() {
  if (overlayStack.length === 0) return; // déjà à la racine, rien à fermer
  const top = overlayStack.pop();
  if (top) top.closeFn();
  else {
    const home = document.getElementById('home');
    if (home && !home.classList.contains('active')) showScreen('home');
  }
  suppressedHistoryBack();
}

// Bouton retour matériel Android : sans écouteur explicite, Capacitor quitte
// l'app au lieu de suivre notre navigation (pushState/popstate maison). On le
// branche donc sur goBack() : ferme sheet/overlay/écran secondaire du dessus,
// et quitte seulement quand il n'y a plus rien à fermer (comportement standard
// Android : back sur l'accueil = sortie).
function setupAndroidBackButton() {
  const App = window.Capacitor?.Plugins?.App;
  if (!App || !App.addListener) return;
  App.addListener('backButton', () => {
    if (overlayStack.length > 0) goBack();
    else App.exitApp();
  });
}

// ── LIENS PROFONDS ──
// serein://respirer, serein://seance/<id>, serein://programme[/<id>],
// serein://parcours/<nom>, serein://explorer, serein://accueil — et la même
// chose sous https://sereinapp.fr/ouvrir/… (liens universels, à venir).
// Utilisés par les widgets et tout objet qui ouvre l'app sur une séance.
// Navigation seulement : un lien ne modifie jamais de donnée, et tout
// identifiant est vérifié contre le catalogue (n'importe quelle app ou page
// web peut ouvrir un lien serein://).
const LIEN_ROUTES = ['accueil', 'explorer', 'respirer', 'seance', 'programme', 'parcours'];
let lienEnAttente = null;
let dernierLien = { url: '', t: 0 };

function analyserLienProfond(url) {
  if (typeof url !== 'string') return null;
  let chemin = null;
  const m = url.match(/^serein:\/\/+(.*)$/i) || url.match(/^https:\/\/(?:www\.)?sereinapp\.fr\/ouvrir(?:\/(.*))?$/i);
  if (!m) return null;
  chemin = (m[1] || '').split(/[?#]/)[0].replace(/\/+$/, '');
  const [route, ...reste] = chemin.split('/');
  const nom = (route || 'accueil').toLowerCase();
  if (!LIEN_ROUTES.includes(nom)) return null;
  let param = null;
  try { param = reste.length ? decodeURIComponent(reste.join('/')) : null; } catch(e) { return null; }
  if ((nom === 'seance' || nom === 'parcours') && !param) return null;
  return { route: nom, param };
}

function trouverParcoursParNom(nom) {
  if (!CATALOG || !nom) return null;
  const cle = stripAccents(nom).toLowerCase().replace(/[-_]+/g, ' ').trim();
  return CATALOG.groups.find(g => stripAccents(g.name).toLowerCase() === cle) || null;
}

function ouvrirLienProfond(url) {
  const lien = analyserLienProfond(url);
  if (!lien) return false;
  // Même lien reçu deux fois (getLaunchUrl + appUrlOpen au démarrage) : une fois.
  const maintenant = Date.now();
  if (url === dernierLien.url && maintenant - dernierLien.t < 2000) return true;
  dernierLien = { url, t: maintenant };
  // Premier lancement ou catalogue pas encore chargé : on attend.
  if (document.documentElement.classList.contains('needs-onboarding') || !CATALOG) {
    lienEnAttente = url;
    return true;
  }
  executerLien(lien);
  return true;
}

function executerLien({ route, param }) {
  // Destination vérifiée AVANT de toucher à l'écran : un identifiant inconnu
  // ne ferme rien (il fermait le lecteur en cours avant d'être rejeté).
  const seance = route === 'seance' ? findSessionById(param) : null;
  const parcours = route === 'parcours' ? trouverParcoursParNom(param) : null;
  if ((route === 'seance' && !seance) || (route === 'parcours' && !parcours)) return;
  if (route === 'programme' && param && !findProgram(param)) return;
  // Repartir d'un état propre : toutes les surcouches fermées (fiche parcours,
  // respiration, player…), puis l'accueil. Sans ça, la destination s'ouvrait
  // sous ce qui était déjà affiché.
  let garde = 20;
  while (overlayStack.length && garde--) goBack();
  const player = document.getElementById('player-screen');
  if (player && player.classList.contains('open')) closePlayer();
  if (route === 'explorer') { showScreen('explore'); return; }
  showScreen('home');
  if (route === 'respirer') { openBreathing(); return; }
  // Navigation seulement : une séance ou un jour de programme ne démarre
  // qu'après un « Lancer » explicite (n'importe quelle app peut ouvrir un lien
  // serein://, et une séance terminée écrit l'historique et la progression).
  if (route === 'seance') {
    const f = seance;
    confirmerLancementDepuisLien(`« ${f.session.title} » · ${f.session.duration} min`,
      () => openVoiceOverlay(f.session.id, f.session.title, f.group.name, f.session.duration + ' min', f.session.file, f.session.fileFem || false, f.group.artwork));
    return;
  }
  if (route === 'parcours') { openParcoursOverlay(parcours.name); return; }
  if (route === 'programme') {
    if (param) { openProgramOverlay(param); return; }
    const state = getProgramState();
    if (!state) { showScreen('explore'); return; }
    const p = findProgram(state.programId);
    if (p && state.doneCount < p.days.length && isProgramDayAvailable(state)) {
      const jour = p.days[state.doneCount];
      const f = jour && findSessionById(jour.sessionId);
      confirmerLancementDepuisLien(`Jour ${state.doneCount + 1}${f ? ' · ' + f.session.title : ''}`, () => launchProgramDay());
    }
    else openProgramOverlay(state.programId); // jour fait, ou programme terminé : sa fiche
  }
}

function confirmerLancementDepuisLien(texte, lancer) {
  showActionToast('lien-lancement-toast', texte, [
    { label: '▶\uFE0E Lancer', onClick: toast => { toast.remove(); lancer(); } },
    { label: 'Plus tard', ghost: true, onClick: toast => toast.remove() },
  ]);
}

function executerLienEnAttente() {
  if (!lienEnAttente || document.documentElement.classList.contains('needs-onboarding') || !CATALOG) return;
  const url = lienEnAttente;
  lienEnAttente = null;
  const lien = analyserLienProfond(url);
  if (lien) executerLien(lien);
}

function initialiserLiensProfonds() {
  const App = window.Capacitor?.Plugins?.App;
  if (!App || !App.addListener) return;
  App.addListener('appUrlOpen', e => { if (e && e.url) ouvrirLienProfond(e.url); });
  if (App.getLaunchUrl) {
    App.getLaunchUrl().then(r => { if (r && r.url) ouvrirLienProfond(r.url); }).catch(() => {});
  }
}

// ── ONBOARDING PREMIÈRE OUVERTURE ──
// Carousel de 3 cartes affiché une seule fois (classe html.needs-onboarding
// posée par le script anti-flash du <head>). À la fin, on lève le flag et on
// retire la classe → l'app apparaît. La séquence normale (choix de voix au 1er
// lancement d'une séance) reste intacte, elle vient plus tard.
let onboardingIndex = 0;
const ONBOARDING_TOTAL = 3;

function renderOnboarding() {
  const track = document.getElementById('ob-track');
  if (track) {
    track.style.transform = 'translateX(-' + (onboardingIndex * 100) + '%)';
    // Une carte à la fois, pour le lecteur d'écran aussi.
    [...track.children].forEach((carte, k) => { carte.inert = k !== onboardingIndex; });
  }
  const dots = document.getElementById('ob-dots');
  if (dots) [...dots.children].forEach((d, k) => d.classList.toggle('on', k === onboardingIndex));
  const next = document.getElementById('ob-next');
  if (next) next.textContent = onboardingIndex === ONBOARDING_TOTAL - 1 ? 'Commencer' : 'Suivant';
}
function onboardingNext() {
  if (onboardingIndex < ONBOARDING_TOTAL - 1) {
    onboardingIndex++;
    renderOnboarding();
    if (fenetreActive) focaliser(cibleFenetre(fenetreActive));
  } else finishOnboarding();
}
function finishOnboarding() {
  try { localStorage.setItem('serein-onboarding-vu', 'true'); } catch(_) {}
  const root = document.documentElement;
  root.classList.add('onboarding-leaving');
  setTimeout(() => {
    root.classList.remove('needs-onboarding', 'onboarding-leaving');
    executerLienEnAttente(); // lien reçu pendant le premier lancement
  }, 320);
}
function setupOnboarding() {
  if (!document.documentElement.classList.contains('needs-onboarding')) return;
  renderOnboarding();
  const track = document.getElementById('ob-track');
  if (!track) return;
  let x0 = null;
  track.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  track.addEventListener('touchend', e => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (dx < -45 && onboardingIndex < ONBOARDING_TOTAL - 1) { onboardingIndex++; renderOnboarding(); }
    else if (dx > 45 && onboardingIndex > 0) { onboardingIndex--; renderOnboarding(); }
    x0 = null;
  }, { passive: true });
}

// goBack()/releaseOverlay() ferment déjà tout de façon synchrone et posent
// suppressPop avant d'appeler history.back() — ce handler ne sert plus qu'à
// consommer l'écho de ce history.back(), jamais à fermer quoi que ce soit
// lui-même (tout passe par goBack(), jamais par une navigation navigateur
// externe). Sans ce garde-fou, un popstate qui arrive après coup rejouerait
// un pop sur un overlayStack déjà à jour, fermant potentiellement autre
// chose que prévu.
window.addEventListener('popstate', () => {
  if (suppressPop > 0) suppressPop--;
});

function showScreen(id) {
  const wasHome = document.getElementById('home').classList.contains('active');
  SCREENS.forEach(s => {
    document.getElementById(s).classList.toggle('active', s === id);
    const btn = document.getElementById('nav-' + s);
    if (btn) {
      btn.classList.toggle('active', s === id);
      if (s === id) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  });
  window.scrollTo(0, 0);
  if (id === 'guide') showGuideView('comprendre');
  // Garde d'historique : retour depuis un écran secondaire ramène à l'accueil.
  if (id !== 'guide') {
    let g;
    while ((g = overlayStack.find(o => o.name.startsWith('guide-')))) releaseOverlay(g.name);
  }
  if (id === 'home') {
    releaseOverlay('screen');
    renderProgramHomeCard();
    renderResumeCard();
    renderDailySuggestion();
    updateMoodChips();
  } else if (id === 'settings') {
    updateOfflineCount();
    renderDownloadsManager();
  }
  if (id !== 'home' && wasHome && !overlayStack.some(o => o.name === 'screen')) {
    registerOverlay('screen', () => showScreen('home'));
  }
}

let activeThemeFilter = 'Toutes';
let activeDurationFilter = 'all';

function applyFilters() {
  document.querySelectorAll('.session-list .session-card').forEach(card => {
    const p = card.dataset.parcours || '';
    const d = card.dataset.duration || '';
    const themeMatch = (activeThemeFilter === 'Toutes' || p === activeThemeFilter);
    const durationMatch = (activeDurationFilter === 'all' || d === activeDurationFilter);
    card.style.display = (themeMatch && durationMatch) ? '' : 'none';
  });
  const showEmotionSubs = (activeThemeFilter === 'Émotions');
  document.querySelectorAll('#session-list .emotion-subgroup').forEach(el => {
    el.style.display = showEmotionSubs ? 'block' : 'none';
  });
  document.querySelectorAll('#session-list .emotion-disclaimer, #session-list .emotion-top-disclaimer, #session-list .emotion-ressources').forEach(el => {
    el.style.display = showEmotionSubs ? 'block' : 'none';
  });
  // Note éditoriale : seulement sur le catalogue complet, pas sur une liste filtrée
  const footer = document.getElementById('catalog-footer');
  if (footer) footer.style.display = (activeThemeFilter === 'Toutes' && activeDurationFilter === 'all') ? '' : 'none';
  updateFilterCount();
}

function filterDuration(btn) {
  document.querySelectorAll('.filter-tabs.duration .tab').forEach(t => t.classList.remove('active'));
  btn.classList.add('active');
  activeDurationFilter = btn.dataset.duration;
  applyFilters();
}

function updateFilterCount() {
  let count = 0;
  document.querySelectorAll('.session-list .session-card').forEach(card => {
    if (card.style.display !== 'none') count++;
  });
  const el = document.getElementById('filter-count');
  if (el) el.textContent = count === 0 ? '' : count + ' séance' + (count > 1 ? 's' : '');
  const empty = document.getElementById('filter-empty');
  if (empty) empty.style.display = count === 0 ? '' : 'none';
}

function resetFilters() {
  const allBtn = document.querySelector('.filter-tabs.duration .tab[data-duration="all"]');
  if (allBtn) {
    document.querySelectorAll('.filter-tabs.duration .tab').forEach(t => t.classList.remove('active'));
    allBtn.classList.add('active');
    activeDurationFilter = 'all';
  }
  setExploreParcours(null);
}

// Les cartes parcours d'Explorer servent de filtre : une carte sélectionnée
// filtre la liste, la retaper (ou « Tout voir ») revient à toutes les séances.
function setExploreParcours(label) {
  activeThemeFilter = label || 'Toutes';
  document.querySelectorAll('.explore-parcours .path-card').forEach(card => {
    const h3 = card.querySelector('h3');
    card.classList.toggle('selected', !!label && h3 && h3.textContent === label);
  });
  applyFilters();
}

function filterParcours(label) {
  showScreen('explore');
  setExploreParcours(label);
}

// ── CATALOGUE (assets/sessions.json) ──
// Les cartes de l'écran Explorer sont générées depuis le catalogue JSON :
// ajouter une séance = ajouter une entrée dans assets/sessions.json.

function durationClass(min) {
  return min <= 5 ? 'short' : (min <= 10 ? 'medium' : 'long');
}

function makeGroupHeader(name) {
  const h = document.createElement('h2');
  h.className = 'group-header';
  h.dataset.parcours = name;
  const dot = document.createElement('span');
  dot.className = 'group-dot';
  dot.setAttribute('aria-hidden', 'true');
  h.appendChild(dot);
  h.appendChild(document.createTextNode(name));
  return h;
}

function getFavoris() {
  try { return new Set(JSON.parse(localStorage.getItem("serein-favoris") || "[]")); }
  catch(e) { return new Set(); }
}

function isFavori(sessionId) {
  return getFavoris().has(sessionId);
}

function toggleFavoris(sessionId, btn) {
  const favs = getFavoris();
  if (favs.has(sessionId)) { favs.delete(sessionId); }
  else { favs.add(sessionId); }
  try { localStorage.setItem("serein-favoris", JSON.stringify([...favs])); mirrorToNative('serein-favoris'); } catch(e) {}
  const active = favs.has(sessionId);
  btn.classList.toggle("is-fav", active);
  btn.setAttribute("aria-label", active ? "Retirer des favoris" : "Ajouter aux favoris");
  renderFavorisSection();
}

function renderFavorisSection() {
  const section = document.getElementById("favoris-section");
  if (!section || !CATALOG) return;
  const favs = getFavoris();
  if (favs.size === 0) { section.style.display = "none"; return; }
  const list = section.querySelector(".favoris-list");
  list.innerHTML = "";
  CATALOG.groups.forEach(function(group) {
    const sessions = group.sessions
      || (group.subgroups ? group.subgroups.flatMap(function(sg) { return sg.sessions; }) : []);
    sessions.forEach(function(s) {
      if (favs.has(s.id)) list.appendChild(makeSessionCard(s, group, null));
    });
  });
  section.style.display = "";
  updateSessionChecks();
}

// options.dansParcours : la carte est affichée dans la fiche de son parcours,
// dont le nom est déjà en titre — seule la durée reste utile.
function makeSessionCard(s, group, subgroupName, options = {}) {
  const durationLabel = s.duration + ' min';
  const card = document.createElement('article');
  card.className = 'card session-card';
  card.dataset.parcours = group.name;
  card.dataset.duration = durationClass(s.duration);
  card.dataset.durationMin = s.duration;
  card.dataset.title = s.title;

  const lancer = () => openVoiceOverlay(s.id, s.title, group.name, durationLabel, s.file, s.fileFem || false, group.artwork);

  // Le rond est le vrai bouton (clavier, lecteur d'écran) ; toute la carte
  // réagit au toucher, sauf ses deux actions secondaires.
  const play = document.createElement('button');
  play.className = 'session-play';
  play.type = 'button';
  play.setAttribute('aria-label', 'Lancer la séance ' + s.title + ', ' + group.name + ', ' + durationLabel);
  play.innerHTML = '<svg class="icone" aria-hidden="true"><use href="#i-lecture"/></svg>';
  card.addEventListener('click', e => {
    if (e.target.closest && e.target.closest('.session-actions')) return;
    lancer();
  });

  const info = document.createElement('div');
  info.className = 'session-info';
  const h3 = document.createElement('h3');
  h3.textContent = s.title;
  info.appendChild(h3);
  if (s.desc) {
    const desc = document.createElement('p');
    desc.className = 'session-desc';
    desc.textContent = s.desc;
    info.appendChild(desc);
  }

  const pied = document.createElement('div');
  pied.className = 'session-pied';
  const meta = document.createElement('span');
  meta.className = 'session-meta';
  meta.textContent = options.dansParcours ? durationLabel
    : subgroupName ? group.name + ' · ' + subgroupName + ' · ' + durationLabel
    : group.name + ' · ' + durationLabel;
  pied.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'session-actions';
  const fav = document.createElement("button");
  fav.className = "btn-fav" + (isFavori(s.id) ? " is-fav" : "");
  fav.setAttribute("aria-label", isFavori(s.id) ? "Retirer des favoris" : "Ajouter aux favoris");
  fav.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
  fav.addEventListener("click", function() { toggleFavoris(s.id, fav); });
  // Les DEUX fichiers sont portés par le bouton ; la voix est résolue au
  // moment de l'action (offlineTargetFor), jamais ici. La liste des séances
  // n'est rendue qu'au démarrage de l'app : figer la voix au rendu mettait en
  // cache la mauvaise dès qu'on la changeait ensuite dans les Réglages — le
  // fichier joué n'était alors pas celui téléchargé, et la lecture hors ligne
  // échouait sur « Fichier audio introuvable ».
  const dl = document.createElement('button');
  dl.className = 'btn-offline';
  dl.dataset.title = s.title;
  dl.dataset.fileMasc = s.file;
  if (s.fileFem) dl.dataset.fileFem = s.fileFem;
  marquerHorsLigne(dl, false);
  dl.addEventListener('click', () => toggleOfflineCache(dl));
  actions.appendChild(fav);
  actions.appendChild(dl);
  pied.appendChild(actions);
  info.appendChild(pied);

  card.appendChild(play);
  card.appendChild(info);
  return card;
}

function makeResourcesBlock(resources) {
  const wrap = document.createElement('div');
  wrap.className = 'emotion-ressources card';
  const title = document.createElement('p');
  title.className = 'emotion-ressources-title';
  title.textContent = 'Ressources utiles';
  wrap.appendChild(title);
  resources.forEach(r => {
    const a = document.createElement('a');
    a.className = 'emotion-ressource-link';
    a.href = r.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const name = document.createElement('span');
    name.className = 'ressource-name';
    name.textContent = r.name;
    const desc = document.createElement('span');
    desc.className = 'ressource-desc';
    desc.textContent = r.desc;
    a.appendChild(name);
    a.appendChild(desc);
    wrap.appendChild(a);
  });
  return wrap;
}

let CATALOG = null; // catalogue chargé — réutilisé par la suggestion du moment et les compteurs

// Titres des séances déjà écoutées (historique partagé avec le guide)
function getListenedTitles() {
  try {
    return new Set((JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')).map(e => e.title));
  } catch(e) { return new Set(); }
}

// Coche ✓ sur les séances déjà écoutées
function updateSessionChecks() {
  const listened = getListenedTitles();
  // Toutes les cartes, y compris celles de la fiche d'un parcours (elles
  // étaient oubliées : Explorer affichait « 2/7 » sans dire lesquelles).
  document.querySelectorAll('.session-card').forEach(card => {
    const h3 = card.querySelector('h3');
    if (!h3) return;
    const done = listened.has(card.dataset.title);
    let check = h3.querySelector('.session-done-check');
    if (done && !check) {
      check = document.createElement('span');
      check.className = 'session-done-check';
      check.textContent = '✓';
      check.setAttribute('role', 'img'); // sans rôle, un span ignore son aria-label
      check.setAttribute('aria-label', 'Séance déjà écoutée');
      h3.appendChild(check);
    } else if (!done && check) {
      check.remove();
    }
  });
}

// Compteurs des cartes parcours : "7 séances" ou "3/7 séances" (calculés, plus de valeurs codées en dur)
function updatePathCardCounts() {
  if (!CATALOG) return;
  const listened = getListenedTitles();
  CATALOG.groups.forEach(group => {
    const sessions = group.subgroups ? group.subgroups.flatMap(sub => sub.sessions) : group.sessions;
    const done = sessions.filter(s => listened.has(s.title)).length;
    document.querySelectorAll('.path-card').forEach(card => {
      const h3 = card.querySelector('h3');
      const meta = card.querySelector('.meta');
      if (!h3 || !meta || h3.textContent !== group.name) return;
      meta.textContent = done > 0
        ? done + '/' + sessions.length + ' séances'
        : sessions.length + ' séances';
    });
  });
}

async function renderSessionList() {
  const list = document.getElementById('session-list');
  if (!list) return;
  try {
    const res = await fetch('assets/sessions.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const catalog = await res.json();
    CATALOG = catalog;
    list.textContent = '';
    catalog.groups.forEach(group => {
      list.appendChild(makeGroupHeader(group.name));
      if (group.disclaimer) {
        const d = document.createElement('p');
        d.className = 'emotion-top-disclaimer';
        d.textContent = group.disclaimer;
        list.appendChild(d);
      }
      if (group.subgroups) {
        group.subgroups.forEach(sub => {
          const label = document.createElement('div');
          label.className = 'emotion-subgroup';
          label.textContent = sub.label;
          list.appendChild(label);
          sub.sessions.forEach(s => list.appendChild(makeSessionCard(s, group, sub.name)));
        });
      } else {
        group.sessions.forEach(s => list.appendChild(makeSessionCard(s, group, null)));
      }
      if (group.resources) list.appendChild(makeResourcesBlock(group.resources));
    });
    renderExploreGrid();
    renderProgramsSection();
    renderProgramHomeCard();
    applyFilters();
    updateSessionChecks();
    updatePathCardCounts();
    renderDailySuggestion();
    renderFavorisSection();
  } catch(e) {
    console.warn('[Serein catalogue]', e);
    const msg = document.createElement('p');
    msg.style.cssText = 'text-align:center;color:var(--color-muted);padding:2rem 1rem;';
    msg.textContent = 'Impossible de charger le catalogue. Vérifie ta connexion puis relance l’app.';
    list.appendChild(msg);
  }
}

// ── VOICE OVERLAY ──
// Le choix de voix est mémorisé : l'overlay ne s'affiche qu'au tout premier
// lancement d'une séance à deux voix, puis se change dans les Réglages.
const VOICE_KEY = 'serein-voice';
let pendingSession = null;
let selectedVoice = 'masculine';
let voiceOverlayMode = 'launch'; // 'launch' | 'settings'

function getSavedVoice() {
  const v = localStorage.getItem(VOICE_KEY);
  return v === 'masculine' || v === 'feminine' ? v : null;
}

function voiceLabel(voice) {
  return voice === 'feminine' ? 'Voix féminine · Daïdrée' : 'Voix masculine · César';
}

function updateVoiceSettingLabel() {
  const el = document.getElementById('voice-default-label');
  if (!el) return;
  const saved = getSavedVoice();
  el.textContent = (saved ? (saved === 'feminine' ? 'Daïdrée' : 'César') : 'Au 1er lancement') + ' ›';
}

function openVoiceOverlay(id, title, parcours, duration, filenameMasc, filenameFem, artwork) {
  pendingSession = { id, title, parcours, duration, filenameMasc, filenameFem, artwork };
  if (!filenameFem) {
    launchPlayer(id, title, parcours, duration, filenameMasc, 'masculine', artwork);
    return;
  }
  const saved = getSavedVoice();
  if (saved) {
    const filename = saved === 'feminine' ? filenameFem : filenameMasc;
    launchPlayer(id, title, parcours, duration, filename, saved, artwork);
    return;
  }
  voiceOverlayMode = 'launch';
  selectedVoice = 'masculine';
  document.getElementById('voice-sheet-hint').style.display = '';
  const lancer = document.getElementById('voice-sheet-launch');
  lancer.textContent = '▶\uFE0E Lancer la séance';
  lancer.setAttribute('aria-label', 'Lancer la séance'); // sans le ▶ lu à voix haute
  document.querySelectorAll('.voice-option').forEach(o => o.classList.remove('selected'));
  document.getElementById('vopt-masculine').classList.add('selected');
  document.getElementById('voice-overlay').classList.add('open');
  registerOverlay('voice', annulerChoixVoix);
}

// Choix de voix abandonné (bouton, fond ou retour) : la séance ne part pas,
// le jour de programme qui l'avait demandée non plus.
function annulerChoixVoix() {
  document.getElementById('voice-overlay').classList.remove('open');
  if (voiceOverlayMode !== 'launch') return; // réglage ouvert depuis le lecteur : lecture en cours intacte
  programDayInProgress = null;
  pendingSession = null;
}

// Depuis les Réglages : même sheet, mais on enregistre sans lancer de séance.
function openVoiceSettings() {
  voiceOverlayMode = 'settings';
  pendingSession = null;
  selectedVoice = getSavedVoice() || 'masculine';
  document.getElementById('voice-sheet-hint').style.display = 'none';
  const enregistrer = document.getElementById('voice-sheet-launch');
  enregistrer.textContent = 'Enregistrer';
  enregistrer.removeAttribute('aria-label');
  document.querySelectorAll('.voice-option').forEach(o => o.classList.remove('selected'));
  document.getElementById('vopt-' + selectedVoice).classList.add('selected');
  document.getElementById('voice-overlay').classList.add('open');
  registerOverlay('voice', () => document.getElementById('voice-overlay').classList.remove('open'));
}

function selectVoiceOption(voice) {
  selectedVoice = voice;
  document.querySelectorAll('.voice-option').forEach(o => o.classList.remove('selected'));
  document.getElementById('vopt-' + voice).classList.add('selected');
}

function closeVoiceOverlay() {
  annulerChoixVoix();
  releaseOverlay('voice');
}

function confirmVoiceAndLaunch() {
  try { localStorage.setItem(VOICE_KEY, selectedVoice); } catch(e) {}
  updateVoiceSettingLabel();
  haptic('light');
  if (voiceOverlayMode === 'settings' || !pendingSession) {
    // Les ✓ de l'Explorer portent sur une voix précise : ils doivent refléter
    // la nouvelle sélection tout de suite, sans attendre un redémarrage.
    restoreOfflineButtons();
    closeVoiceOverlay();
    return;
  }
  // Mode lancement : fermeture visuelle + l'entrée d'historique passe au player
  document.getElementById('voice-overlay').classList.remove('open');
  handOverOverlay('voice');
  const s = pendingSession;
  const filename = selectedVoice === 'feminine' && s.filenameFem ? s.filenameFem : s.filenameMasc;
  launchPlayer(s.id, s.title, s.parcours, s.duration, filename, selectedVoice, s.artwork);
  pendingSession = null;
}

// ── PLAYER IMMERSIF ──
let currentSession = null;
const audio = document.getElementById('audio-engine');
const ambianceAudio = document.getElementById('ambiance-engine');
// crossOrigin doit être posé AVANT toute src : sans lui, router un flux
// cross-origin (CDN) dans un MediaElementSource Web Audio sort du silence
// (média « tainted »). Le CDN renvoie bien les en-têtes CORS pour
// capacitor://localhost (iOS) et https://localhost (Android).
ambianceAudio.crossOrigin = 'anonymous';
let currentOfflineFilename = null;

// ── MEDIA SESSION (écran de verrouillage, écouteurs, notification Android) ──
function setupMediaSession(title, subtitle, artwork) {
  if (!('mediaSession' in navigator)) return;
  try {
    const ext = (artwork || '').split('.').pop().toLowerCase();
    const mime = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg' }[ext] || 'image/jpeg';
    navigator.mediaSession.metadata = new MediaMetadata({
      title: title,
      artist: 'Serein',
      album: subtitle || 'Méditation guidée',
      artwork: artwork ? [{ src: artwork, sizes: '512x512', type: mime }] : []
    });
    // togglePlay route correctement entre séance guidée, ambiance seule et minuteur
    navigator.mediaSession.setActionHandler('play', () => togglePlay());
    navigator.mediaSession.setActionHandler('pause', () => togglePlay());
    navigator.mediaSession.setActionHandler('seekbackward', () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
    navigator.mediaSession.setActionHandler('seekforward', () => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 15); });
    navigator.mediaSession.setActionHandler('seekto', d => {
      if (d.seekTime != null && audio.duration) audio.currentTime = d.seekTime;
    });
    navigator.mediaSession.setActionHandler('stop', () => closePlayer());
  } catch(e) { console.warn('[Serein mediaSession]', e); }
}

function setMediaPlaybackState(state) {
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = state; } catch(e) {}
  }
}

function clearMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
  } catch(e) {}
}

function openPlayerScreen() {
  const el = document.getElementById('player-screen');
  const wasOpen = el.classList.contains('open');
  el.classList.add('open');
  document.body.style.overflow = 'hidden';
  if (!wasOpen) registerOverlay('player', closePlayer);
  else reuseOverlayEntry = false; // replay : déjà enregistré, rien à réutiliser
}

function closePlayer() {
  // Capturer avant effacement : si session guidée interrompue manuellement, proposer feedback
  const interrupted = guideMood && currentSession && !audio.ended && audio.currentTime > 5;
  const interruptedSnapshot = interrupted
    ? { mood: guideMood, duration: guideDuration, context: guideContext, title: currentSession.title }
    : null;

  // Stop all audio
  audio.pause();
  ambianceAudio.pause();
  clearMediaSession();

  // Séance de programme quittée sans aller au bout : ne pas valider le jour.
  if (!audio.ended) programDayInProgress = null;
  oublierFinEnAttente();

  clearSleepTimer(); // annule toute minuterie d'extinction en cours
  lectureEnCours++;  // une résolution audio encore en cours ne lancera rien
  appliquerFinNocturne(false);
  desactiverEcranNoir();

  // Minuteur arrêté avant la fin : les minutes réellement faites comptent
  // (à partir de 2), comme un jour de pratique — sans compter une séance de
  // plus. Un jour manqué ne fait rien perdre ; un minuteur écourté non plus.
  if (timerTotalSeconds > 0 && !timerComptabilise) {
    const minutes = Math.floor(minuteurEcoule() / 60);
    if (minutes >= MINUTEUR_MINUTES_COMPTEES) {
      timerComptabilise = true;
      try { enregistrerPratique(minutes, new Date(), { seance: false }); } catch(e) {}
    }
  }

  // Clean up timer if active. Le setTimeout de démarrage doit être annulé lui
  // aussi : fermer le player dans la seconde et demie suivant le lancement
  // laissait sinon ce timeout créer un setInterval APRÈS le nettoyage —
  // minuteur fantôme qui continuait de tourner, puis sonnait la cloche et
  // affichait l'écran de fin alors que l'utilisateur était ailleurs.
  if (timerStartTimeout) { clearTimeout(timerStartTimeout); timerStartTimeout = null; }
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
  if (timerFinTimeout) { clearTimeout(timerFinTimeout); timerFinTimeout = null; }
  timerRunning = false;
  const timerEngine = document.getElementById('timer-engine');
  if (timerEngine) { timerEngine.pause(); timerEngine.src = ''; }
  stopSilentSession();
  notifyNativePlayback();

  // Always restore guided player UI
  const artworkWrap = document.getElementById('player-artwork-wrap');
  const timerDisplay = document.getElementById('timer-display');
  const progress = document.getElementById('player-progress');
  const voiceTag = document.getElementById('player-voice-tag');
  const playerMain = document.getElementById('player-main');

  if (artworkWrap) artworkWrap.style.display = '';
  if (timerDisplay) timerDisplay.style.display = 'none';
  if (progress) progress.style.display = '';
  if (voiceTag) voiceTag.style.display = '';
  if (playerMain) { playerMain.style.display = 'flex'; playerMain.classList.remove('hidden'); }
  document.getElementById('complete-screen').classList.remove('visible');

  // Close overlays
  document.getElementById('options-sheet').classList.remove('open');
  document.getElementById('player-screen').classList.remove('open');
  document.body.style.overflow = '';

  guideInitialized = false;
  guideMood = null;
  guideDuration = null;
  guideContext = null;

  releaseOverlay('options');
  releaseOverlay('player');
  renderResumeCard();
  renderDailySuggestion();

  if (interruptedSnapshot) showInterruptedFeedbackToast(interruptedSnapshot);
}

// Toast d'action générique (bas d'écran, fermé automatiquement après 12 s),
// partagé par le feedback de séance interrompue et la proposition de rappel.
// buttons : [{ label, ghost?, onClick(toast) }] — le onClick décide lui-même
// de fermer le toast (toast.remove()).
// Libellé pour le lecteur d'écran : sans l'emoji de tête, que VoiceOver lirait
// (« visage avec la bouche ouverte, Trop intense »). Bouton fait d'un seul
// symbole (✕) : libellé de repli.
function libelleLisible(texte, repli) {
  const t = texte.replace(/^[^\p{L}\p{N}]+/u, '').trim();
  return t || repli || texte;
}

function showActionToast(id, labelText, buttons) {
  const existing = document.getElementById(id);
  if (existing) existing.remove();

  // Le décalage bas dépend du contexte : au-dessus du player en plein écran
  // il n'y a pas de barre de navigation à dégager, alors que sur les écrans
  // normaux si (~80 px). Le 80 px fixe d'avant posait donc le toast à 26 px
  // sous les boutons de l'écran de fin — il ressemblait à un bloc de la mise
  // en page, pas à une notification flottante. env(safe-area-inset-bottom)
  // évite en plus de passer sous la barre d'accueil iPhone.
  const playerOpen = document.getElementById('player-screen').classList.contains('open');
  const bottomOffset = playerOpen ? 24 : 80;

  const toast = document.createElement('div');
  toast.id = id;
  toast.setAttribute('role', 'status'); // annoncé par le lecteur d'écran
  toast.style.cssText = [
    'position:fixed',
    'bottom:calc(env(safe-area-inset-bottom, 0px) + ' + bottomOffset + 'px)',
    'left:50%', 'transform:translateX(-50%)',
    'background:var(--color-surface-2)', 'border:1px solid var(--color-border)',
    'border-radius:16px', 'padding:.85rem 1.1rem', 'z-index:9999',
    'display:flex', 'flex-direction:column', 'align-items:center', 'gap:.55rem',
    'box-shadow:0 8px 32px rgba(0,0,0,.35)', 'max-width:320px', 'width:90%',
    'animation:fadeInUp .25s ease'
  ].join(';');

  const label = document.createElement('p');
  label.textContent = labelText;
  label.style.cssText = 'font-size:.78rem;color:var(--color-muted);margin:0;text-align:center;';
  toast.appendChild(label);

  const btns = document.createElement('div');
  btns.style.cssText = 'display:flex;gap:.5rem;flex-wrap:wrap;justify-content:center;';
  buttons.forEach(b => {
    const btn = document.createElement('button');
    btn.textContent = b.label;
    const lisible = libelleLisible(b.label, 'Fermer');
    if (lisible !== b.label) btn.setAttribute('aria-label', lisible);
    btn.style.cssText = [
      b.ghost ? 'background:transparent' : 'background:var(--color-primary-light)',
      'border:1px solid var(--color-border)', 'border-radius:999px',
      b.ghost ? 'color:var(--color-muted)' : 'color:var(--color-text)',
      'padding:.4rem .85rem', 'font-size:.75rem', 'cursor:pointer'
    ].join(';');
    btn.addEventListener('click', () => b.onClick(toast));
    btns.appendChild(btn);
  });
  toast.appendChild(btns);
  document.body.appendChild(toast);
  setTimeout(() => { if (toast.parentNode) toast.remove(); }, 12000);
}

function showInterruptedFeedbackToast(snap) {
  const answer = value => toast => {
    if (value !== 'dismiss') {
      saveFeedback(snap.mood, snap.duration, snap.context, snap.title, value);
      recordGuidePlay(snap.title);
    }
    toast.remove();
  };
  showActionToast('interrupted-feedback-toast', 'Comment était cette séance ?', [
    { label: 'Trop intense', onClick: answer('intense') },
    { label: 'Bien', onClick: answer('ok') },
    { label: 'Trop doux', onClick: answer('doux') },
    { label: '✕', onClick: answer('dismiss') },
  ]);
}

function toggleOptionsSheet() {
  const sheet = document.getElementById('options-sheet');
  const opening = !sheet.classList.contains('open');
  sheet.classList.toggle('open');
  if (opening) registerOverlay('options', () => sheet.classList.remove('open'));
  else releaseOverlay('options');
}

// Sert l'audio depuis le Cache Storage s'il a été téléchargé, sinon depuis le
// réseau. Ne dépend PAS du service worker (audioResponse dans sw.js) : sur
// iOS, WKWebView + le scheme custom de Capacitor ne fait pas tourner le SW,
// donc audio.src pointant vers le CDN échoue en mode avion même si le fichier
// est bien dans le cache (constaté : téléchargement OK, lecture offline KO).
async function resolveAudioSrc(voice, filename) {
  const url = AUDIO_BASE_URL + voiceFolder(voice) + '/' + encodeURIComponent(filename);
  if (!('caches' in window)) return url;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const cached = await cache.match(url);
    if (cached) return URL.createObjectURL(await cached.blob());
  } catch (e) { console.warn('[Serein cache]', e); }
  return url;
}

function launchPlayer(id, title, parcours, duration, filename, voice, artwork, resumeAt, jourDeProgramme) {
  // Le jour de programme suit la lecture qui l'a lancé : repris depuis la
  // carte « Reprendre » (jourDeProgramme), sinon oublié dès qu'une autre
  // séance que la sienne démarre.
  if (jourDeProgramme !== undefined) programDayInProgress = jourDeProgramme;
  else if (programDayInProgress && programDayInProgress.sessionId !== id) programDayInProgress = null;
  currentSession = { id, title, parcours, duration, filename, voice, artwork };
  finEnAttenteNotee = false;
  currentOfflineFilename = filename;
  pendingResumeTime = (typeof resumeAt === 'number' && resumeAt > 0) ? resumeAt : null;
  resetSleepTimer(); // nouvelle séance : repart sur « Illimité »
  appliquerFinNocturne(false);
  appliquerAmbianceParDefaut();
  // Sort du mode minuteur libre : sans ça, timerTotalSeconds gardait la durée
  // du dernier minuteur pour toute la session, et « Rejouer » sur une séance
  // guidée relançait un minuteur silencieux au lieu de la séance.
  timerTotalSeconds = 0;

  // Artwork (le fond du player utilise un dégradé CSS par parcours, pas cette image — voir plus bas)
  const img = artwork || 'assets/logo-serein.png';
  document.getElementById('player-artwork-img').src = img;

  // Infos
  document.getElementById('player-title').textContent = title;
  document.getElementById('player-meta').textContent = parcours + ' · ' + duration;
  document.getElementById('player-voice-tag').textContent = voice === 'feminine' ? 'Voix féminine · Daïdrée' : 'Voix masculine · César';

  // Contrôles écran de verrouillage
  setupMediaSession(title, parcours + ' · ' + duration, img);

  // Reset UI
  document.getElementById('complete-screen').classList.remove('visible');
  document.getElementById('player-main').classList.remove('hidden');
  document.getElementById('player-main').style.display = 'flex';
  document.getElementById('progress-fill').style.width = '0%';
  document.getElementById('progress-thumb').style.left = '0%';
  document.getElementById('time-current').textContent = '0:00';
  document.getElementById('time-total').textContent = '--:--';
  document.getElementById('audio-loading').textContent = 'Chargement…';
  document.getElementById('options-sheet').classList.remove('open');

  // Restore offline button state
  updateOfflineBtnState();

  // Set background color per parcours
  const parcoursMap = {
    'Premiers pas': 'premiers-pas',
    'Sommeil': 'sommeil',
    'Respirer': 'respirer',
    'Anxiété': 'anxiete',
    'Concentration': 'concentration',
    'Émotions': 'emotions'
  };
  const playerEl = document.getElementById('player-screen');
  playerEl.removeAttribute('data-parcours');
  const pKey = parcoursMap[parcours] || 'premiers-pas';
  playerEl.setAttribute('data-parcours', pKey);
  // Background is handled by CSS gradients per parcours — clear any leftover image
  document.getElementById('player-bg').style.backgroundImage = '';

  openPlayerScreen();

  const staleBlobUrl = currentAudioBlobUrl;
  currentAudioBlobUrl = null;
  // La résolution (cache hors ligne) peut prendre du temps : si le lecteur a
  // été fermé ou une autre séance lancée entre-temps, son résultat est ignoré
  // (sinon le son démarrait derrière un lecteur fermé, ou sous un autre titre).
  const lecture = ++lectureEnCours;
  resolveAudioSrc(voice, filename).then(src => {
    if (lecture !== lectureEnCours) {
      if (src.startsWith('blob:')) URL.revokeObjectURL(src);
      return;
    }
    if (src.startsWith('blob:')) currentAudioBlobUrl = src;
    // Révoquer l'ancien blob seulement après que le nouveau src soit prêt
    // (évite de couper une lecture/replay en cours si l'utilisateur relance vite).
    if (staleBlobUrl) URL.revokeObjectURL(staleBlobUrl);
    audio.src = src;
    audio.load();
    audio.play().then(() => {
      document.getElementById('audio-loading').textContent = '';
      updatePlayIcon(true);
      if (!pendingResumeTime) playBell();
    }).catch(() => {
      document.getElementById('audio-loading').textContent = 'Appuie sur ▶\uFE0E pour démarrer';
      updatePlayIcon(false);
    });
  });
}

function togglePlay() {
  // Timer mode
  const timerDisplay = document.getElementById('timer-display');
  if (timerDisplay && timerDisplay.style.display === 'flex') {
    const timerEngine = document.getElementById('timer-engine');
    if (timerRunning) {
      timerRunning = false;
      clearInterval(timerInterval);
      timerElapsedBeforePause += Date.now() - timerStartTimestamp;
      timerEngine.pause();
      if (timerAudioCtx) timerAudioCtx.suspend().catch(() => {});
      updatePlayIcon(false);
      setMediaPlaybackState('paused');
    } else {
      // Toucher pendant la seconde et demie de départ : on démarre tout de
      // suite et le départ différé est annulé (sinon deux décomptes en
      // parallèle, dont un orphelin que la fermeture n'arrêtait pas).
      if (timerStartTimeout) { clearTimeout(timerStartTimeout); timerStartTimeout = null; }
      if (timerInterval) clearInterval(timerInterval);
      timerRunning = true;
      timerStartTimestamp = Date.now();
      timerEngine.play().catch(() => {});
      if (timerAudioCtx) timerAudioCtx.resume().catch(() => {});
      timerInterval = setInterval(timerTick, 1000);
      updatePlayIcon(true);
      setMediaPlaybackState('playing');
    }
    return;
  }
  // Guided session mode
  if (!audio.src || audio.src === window.location.href) {
    if (!currentAmbiance) return;
    if (ambianceAudio.paused) { resumeAmbianceCtx(); ambianceAudio.play().catch(() => {}); updatePlayIcon(true); }
    else { ambianceAudio.pause(); updatePlayIcon(false); }
    return;
  }
  if (audio.paused) {
    audio.play();
    if (currentAmbiance) { resumeAmbianceCtx(); ambianceAudio.play().catch(() => {}); }
    updatePlayIcon(true);
  } else {
    audio.pause();
    ambianceAudio.pause();
    updatePlayIcon(false);
  }
  haptic('light');
}

function updatePlayIcon(playing) {
  document.getElementById('icon-play').style.display = playing ? 'none' : '';
  document.getElementById('icon-pause').style.display = playing ? '' : 'none';
  document.getElementById('play-btn').setAttribute('aria-label', playing ? 'Mettre en pause' : 'Lire');
  notifyNativePlayback();
}

const SPEEDS = [0.7, 0.8, 0.9, 1.0];

function setSpeed(s) {
  audio.playbackRate = s;
  const label = s === 1.0 ? '1×' : s + '×';
  const sd = document.getElementById('speed-display');
  if (sd) sd.textContent = label;
  document.querySelectorAll('.speed-btn').forEach(b => {
    b.classList.toggle('active', parseFloat(b.textContent.replace('×','')) === s);
  });
  try { localStorage.setItem('serein-speed', String(s)); } catch(e) {}
}

function loadSpeed() {
  try {
    const saved = parseFloat(localStorage.getItem('serein-speed'));
    if (SPEEDS.includes(saved)) setSpeed(saved);
  } catch(e) {}
}

// En minuteur libre, ces boutons sont masqués : ils agiraient sur la séance précédente.
document.getElementById('btn-rewind').onclick = () => { if (timerTotalSeconds > 0) return; audio.currentTime = Math.max(0, audio.currentTime - 15); };
document.getElementById('btn-forward').onclick = () => { if (timerTotalSeconds > 0) return; audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 15); };

audio.addEventListener('timeupdate', () => {
  if (!audio.duration) return;
  const pct = (audio.currentTime / audio.duration) * 100;
  document.getElementById('progress-fill').style.width = pct + '%';
  document.getElementById('progress-thumb').style.left = pct + '%';
  document.getElementById('time-current').textContent = fmt(audio.currentTime);
  const piste = document.getElementById('progress-track');
  if (piste.getAttribute('aria-valuenow') !== String(Math.round(pct))) {
    piste.setAttribute('aria-valuenow', Math.round(pct));
    piste.setAttribute('aria-valuetext', fmt(audio.currentTime) + ' sur ' + fmt(audio.duration));
  }
  saveResumePoint();
  if (!audio.ended) suivreFinEnAttente(audio.currentTime, audio.duration);
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate,
        position: Math.min(audio.currentTime, audio.duration)
      });
    } catch(e) {}
  }
});

audio.addEventListener('loadedmetadata', () => {
  document.getElementById('time-total').textContent = fmt(audio.duration);
  document.getElementById('audio-loading').textContent = '';
  if (pendingResumeTime && pendingResumeTime < audio.duration - 5) {
    audio.currentTime = pendingResumeTime;
  }
  pendingResumeTime = null;
});

audio.addEventListener('ended', () => {
  oublierFinEnAttente(); // la fin est enregistrée ici, normalement
  updatePlayIcon(false);
  playBell();
  haptic('success');
  clearResumePoint();
  document.getElementById('player-main').style.display = 'none';
  document.getElementById('player-main').classList.add('hidden');
  document.getElementById('complete-screen').classList.add('visible');
  if (currentSession) document.getElementById('complete-title').textContent = currentSession.title;
  recordCompletion();
  const nuit = finNocturne();
  appliquerFinNocturne(nuit);
  const ordinaire = currentSession && currentSession.id !== 'observation' && currentSession.id !== 'intro';
  // La nuit, aucune sollicitation : ni question, ni invitation, ni demande
  // d'avis. Le don et l'avis reviennent d'eux-mêmes à une séance de jour
  // (seuils en « au moins »), le rappel est reporté (maybeShowReminderPrompt).
  if (nuit) {
    const don = document.getElementById('complete-don');
    if (don) don.style.display = 'none';
  } else {
    // Feedback de fin pour toutes les séances (sauf la mini-séance d'observation
    // du guide, qui enchaîne sur sa propre conversation).
    if (currentSession && currentSession.id !== 'observation') showCompletionFeedback();
    if (currentSession && ordinaire) afficherInvitationDon();
  }
  const rester = document.getElementById('complete-rester');
  if (rester) rester.hidden = !ordinaire;
  const jourDeProgramme = programDayInProgress;
  if (programDayInProgress) { completeProgramDay(); programDayInProgress = null; }
  preparerSuiteFin(jourDeProgramme);
  maybeShowReminderPrompt(nuit);
  if (!nuit) preparerDemandeAvis(); // la fenêtre s'ouvrira au retour à l'accueil (closePlayer)
  // L'ambiance accompagne l'écran de fin ; après une séance de nuit, elle
  // s'éteint d'elle-même en fondu au lieu de tourner jusqu'au matin
  // (sauf si une minuterie « S'arrêter après » a été choisie : elle prime).
  programmerExtinctionAmbiance(nuit);
});

// ── FIN DE SÉANCE NOCTURNE ──
// Après une séance du parcours Sommeil, ou toute séance finie entre 22 h et
// 6 h : écran sombre, aucune sollicitation, ambiance qui s'éteint seule.
// Chercher à dormir entretient l'insomnie (voir CLAUDE.md) ; un écran qui
// pose une question ou demande un avis à 3 h du matin va dans le même sens.
const AMBIANCE_FIN_NUIT_MIN = 20;

function heureDeNuit() {
  const h = getCurrentHour();
  return h >= 22 || h < 6;
}

function finNocturne() {
  if (currentSession && currentSession.parcours === 'Sommeil') return true;
  return heureDeNuit();
}

// L'ambiance qui accompagne l'écran de fin s'éteint seule après une fin de
// nuit (sauf si une minuterie « S'arrêter après » a été choisie : elle prime).
function programmerExtinctionAmbiance(nuit) {
  if (nuit && currentAmbiance && !ambianceAudio.paused && !sleepTimerId) {
    sleepTimerId = setTimeout(sleepFadeOutAndStop, AMBIANCE_FIN_NUIT_MIN * 60 * 1000);
  }
}

function appliquerFinNocturne(nuit) {
  const ecran = document.getElementById('player-screen');
  if (ecran) ecran.classList.toggle('fin-nuit', nuit);
  const sous = document.querySelector('#complete-screen .complete-subtitle');
  if (sous) sous.textContent = nuit ? 'Reste là autant que tu veux. Rien d\'autre à faire.' : 'Prends un instant avant de continuer.';
}

// ── RESTER ENCORE UN MOMENT ──
// Prolonge la pratique en silence (l'ambiance continue si elle était
// active), avec la cloche du minuteur libre au début et à la fin.
const RESTER_ENCORE_MIN = 5;

function resterEncore() {
  haptic('light');
  // L'ambiance a pu s'éteindre en fondu entre-temps (fin de nuit) : elle
  // reprend, puisqu'elle est toujours sélectionnée.
  if (currentAmbiance && ambianceAudio.paused) { resumeAmbianceCtx(); ambianceAudio.play().catch(() => {}); }
  const nuit = finNocturne();
  startTimer(RESTER_ENCORE_MIN);
  minuteurNuit = nuit; // la fin de ce prolongement reste une fin de nuit
}

// ── REPRISE DE LECTURE ──
// La position est sauvegardée pendant l'écoute ; une carte « Reprendre »
// sur l'accueil permet de relancer la séance là où elle s'était arrêtée.
const RESUME_KEY = 'serein-resume';
let pendingResumeTime = null;
let lastResumeSave = 0;

function saveResumePoint() {
  if (!currentSession || !audio.duration || currentSession.id === 'intro' || currentSession.id === 'observation') return;
  const now = Date.now();
  if (now - lastResumeSave < 5000) return; // throttle 5 s
  lastResumeSave = now;
  // Trop tôt ou presque fini : rien à reprendre
  if (audio.currentTime < 30 || audio.currentTime > audio.duration * 0.95) return;
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify({
      session: currentSession,
      time: Math.floor(audio.currentTime),
      total: Math.floor(audio.duration),
      programDay: programDayInProgress, // « Reprendre » valide encore le jour
      ts: now
    }));
  } catch(e) {}
}

// ── SÉANCE FERMÉE DANS SES DERNIÈRES SECONDES ──
// Si l'app est fermée (balayée, tuée par le système) pendant le silence
// final, l'événement « ended » ne part jamais : la séance n'était ni comptée
// ni validée pour le programme, et l'accueil proposait « Reprendre · 20 s
// restantes ». Passé 95 % d'écoute, on note la séance ; au lancement suivant,
// une note restée là est comptée comme terminée, à sa date. Une fermeture
// volontaire du player (closePlayer) efface la note : c'est un choix.
const FIN_EN_ATTENTE_KEY = 'serein-fin-en-attente';
const FIN_EN_ATTENTE_SEUIL = 0.95;
let finEnAttenteNotee = false;

function suivreFinEnAttente(position, duree) {
  if (!currentSession || !duree) return;
  const auBout = position >= duree * FIN_EN_ATTENTE_SEUIL;
  if (auBout && !finEnAttenteNotee) {
    finEnAttenteNotee = true;
    try {
      localStorage.setItem(FIN_EN_ATTENTE_KEY, JSON.stringify({
        session: currentSession,
        minutes: minutesDeSeance(currentSession),
        programDay: programDayInProgress,
        ts: Date.now()
      }));
    } catch(e) {}
  } else if (!auBout && finEnAttenteNotee) {
    oublierFinEnAttente(); // retour en arrière : la séance n'est plus au bout
  }
}

function oublierFinEnAttente() {
  finEnAttenteNotee = false;
  try { localStorage.removeItem(FIN_EN_ATTENTE_KEY); } catch(e) {}
}

function rattraperFinEnAttente() {
  let note = null;
  try { note = JSON.parse(localStorage.getItem(FIN_EN_ATTENTE_KEY) || 'null'); } catch(e) {}
  oublierFinEnAttente();
  if (!note || !note.session || !note.ts) return false;
  if (Date.now() - note.ts > 14 * 24 * 3600 * 1000) return false; // trop ancienne
  const quand = new Date(note.ts);
  recordCompletion(note.session, quand, note.minutes);
  if (note.programDay) completeProgramDay(note.programDay, quand.toLocaleDateString('fr-CA'));
  clearResumePoint();
  return true;
}

function clearResumePoint() {
  try { localStorage.removeItem(RESUME_KEY); } catch(e) {}
  renderResumeCard();
}

function getResumePoint() {
  try {
    const r = JSON.parse(localStorage.getItem(RESUME_KEY) || 'null');
    if (!r || !r.session || !r.time) return null;
    if (Date.now() - (r.ts || 0) > 14 * 24 * 3600 * 1000) return null; // expiré (14 j)
    return r;
  } catch(e) { return null; }
}

function renderResumeCard() {
  const block = document.getElementById('resume-block');
  if (!block) return;
  const r = getResumePoint();
  const playerOpen = document.getElementById('player-screen').classList.contains('open');
  if (!r || playerOpen) { block.style.display = 'none'; return; }
  document.getElementById('resume-title').textContent = r.session.title;
  const remaining = Math.max(0, r.total - r.time);
  document.getElementById('resume-meta').textContent =
    r.session.parcours + ' · ' + fmt(remaining) + ' restantes';
  const card = document.getElementById('resume-card');
  card.setAttribute('aria-label', 'Reprendre ' + r.session.title + ' à ' + fmt(r.time));
  card.onclick = () => {
    const s = r.session;
    launchPlayer(s.id, s.title, s.parcours, s.duration, s.filename, s.voice, s.artwork, r.time, r.programDay || null);
  };
  block.style.display = '';
  // Une seule carte contextuelle à la fois : Reprendre prime sur la suggestion
  const sugg = document.getElementById('suggestion-block');
  if (sugg) sugg.style.display = 'none';
}

// ── SUGGESTION DU MOMENT ──
// Pour les utilisateurs réguliers : une séance adaptée à l'heure, à un tap.
const SUGGESTION_ICONS = {
  lune:   '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>',
  vent:   '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M9.59 4.59A2 2 0 1111 8H2m10.59 11.41A2 2 0 1014 16H2m15.73-8.27A2.5 2.5 0 1119.5 12H2"/></svg>',
  cible:  '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></svg>',
  soleil: '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>'
};

// Séances candidates à la « séance du jour » : celles pas encore écoutées,
// ou toutes. Partagé avec le widget d'écran d'accueil, qui refait le même
// tirage (jour UTC modulo la taille) sans ouvrir l'app.
function poolSeanceDuJour() {
  if (!CATALOG) return [];
  const allSessions = [];
  CATALOG.groups.forEach(function(group) {
    const sessions = group.sessions
      || (group.subgroups ? group.subgroups.flatMap(function(sg) { return sg.sessions; }) : []);
    sessions.forEach(function(s) { allSessions.push({ session: s, group: group }); });
  });
  const listened = getListenedTitles();
  const fresh = allSessions.filter(function(e) { return !listened.has(e.session.title); });
  return fresh.length ? fresh : allSessions;
}

function pickSuggestion() {
  const pool = poolSeanceDuJour();
  if (!pool.length) return null;
  const dayIdx = Math.floor(Date.now() / 86400000) % pool.length;
  const pick = pool[dayIdx];
  return { session: pick.session, group: pick.group, icon: "soleil", label: "Séance du jour" };
}

function renderDailySuggestion() {
  const block = document.getElementById('suggestion-block');
  if (!block) return;
  const hasResume = !!getResumePoint();
  if (hasResume) { block.style.display = 'none'; return; }
  const sugg = pickSuggestion();
  if (!sugg) { block.style.display = 'none'; return; }
  const s = sugg.session;
  document.getElementById('suggestion-emoji').innerHTML = SUGGESTION_ICONS[sugg.icon] || SUGGESTION_ICONS.vent;
  document.getElementById('suggestion-label').textContent = sugg.label;
  document.getElementById('suggestion-title').textContent = s.title;
  document.getElementById('suggestion-meta').textContent = sugg.group.name + ' · ' + s.duration + ' min';
  const card = document.getElementById('suggestion-card');
  card.setAttribute('aria-label', 'Lancer la séance suggérée : ' + s.title + ', ' + s.duration + ' minutes');
  card.onclick = () => openVoiceOverlay(s.id, s.title, sugg.group.name, s.duration + ' min', s.file, s.fileFem || false, sugg.group.artwork);
  block.style.display = '';
}

audio.addEventListener('play', () => {
  updatePlayIcon(true);
  if (currentAmbiance && ambianceAudio.paused) ambianceAudio.play().catch(() => {});
  setMediaPlaybackState('playing');
});
audio.addEventListener('pause', () => {
  updatePlayIcon(false);
  // Interruption système (appel, autre app) : suspendre aussi l'ambiance.
  // En fin naturelle de séance (ended), l'ambiance continue pour accompagner l'écran de fin.
  if (!audio.ended && currentAmbiance && !ambianceAudio.paused) ambianceAudio.pause();
  setMediaPlaybackState('paused');
});
audio.addEventListener('error', () => {
  document.getElementById('audio-loading').textContent = 'Fichier audio introuvable ou non chargé.';
  updatePlayIcon(false);
});

// Notification de lecture Android : suivre les événements des trois lecteurs
// (voix, ambiance, MP3 du minuteur) plutôt que les gestes. Le MP3 du minuteur
// se termine ~6 s après 0:00, et l'ambiance s'arrête juste après la voix :
// l'état restait à « en lecture » et la notification pouvait rester affichée.
[audio, ambianceAudio, document.getElementById('timer-engine')].forEach(lecteur => {
  if (!lecteur || !lecteur.addEventListener) return;
  ['play', 'pause', 'ended'].forEach(evt => lecteur.addEventListener(evt, () => notifyNativePlayback()));
});

const track = document.getElementById('progress-track');
function seekFromEvent(e) {
  const rect = track.getBoundingClientRect();
  const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
  const pct = Math.max(0, Math.min(1, x / rect.width));
  if (audio.duration) audio.currentTime = pct * audio.duration;
}
let seeking = false;
track.addEventListener('mousedown', e => { seeking = true; seekFromEvent(e); });
document.addEventListener('mousemove', e => { if (seeking) seekFromEvent(e); });
document.addEventListener('mouseup', () => { seeking = false; });
track.addEventListener('touchstart', e => { seeking = true; seekFromEvent(e); }, { passive: true });
track.addEventListener('touchmove', e => { if (seeking) seekFromEvent(e); }, { passive: true });
track.addEventListener('touchend', () => { seeking = false; });

document.getElementById('volume-slider').addEventListener('input', e => {
  audio.volume = e.target.value;
  try { localStorage.setItem('serein-volume', e.target.value); } catch(_) {}
});

function fmt(s) {
  if (!s || isNaN(s)) return '0:00';
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}

// ── ÉCRAN NOIR ──
// Noir complet par-dessus le lecteur (la lecture continue) : la nuit, ou
// quand on ne doit pas regarder le téléphone (marche, yeux fermés). Toucher
// l'écran le rallume.
function activerEcranNoir() {
  const noir = document.getElementById('ecran-noir');
  if (!noir) return;
  noir.hidden = false;
  haptic('light');
}

function desactiverEcranNoir() {
  const noir = document.getElementById('ecran-noir');
  if (noir) noir.hidden = true;
}

function replaySession() {
  // Mode timer libre : relancer le chronomètre avec la même durée
  if (timerTotalSeconds > 0) {
    startTimer(timerTotalSeconds / 60);
    return;
  }
  // Mode session guidée
  document.getElementById('complete-screen').classList.remove('visible');
  document.getElementById('player-main').classList.remove('hidden');
  document.getElementById('player-main').style.display = 'flex';
  audio.currentTime = 0;
  audio.play();
  if (currentAmbiance) ambianceAudio.play().catch(() => {});
}

// ── OFFLINE depuis le player ──
const AUDIO_CACHE = 'serein-audio';

function voiceFolder(voice) {
  return voice === 'feminine' ? 'feminin' : 'masculin';
}

function currentAudioFolder() {
  return voiceFolder(currentSession && currentSession.voice);
}

// Télécharge ou retire un fichier du cache, d'après son état RÉEL (pas celui
// du bouton). Un seul passage à la fois par fichier : deux touchers rapides
// lançaient deux opérations contraires.
// Renvoie 'telecharge', 'retire', 'occupe', 'bloque' (Wi-Fi seul) ou 'echec'.
const cacheEnCours = new Set();

async function basculerCacheAudio(url) {
  if (cacheEnCours.has(url)) return 'occupe';
  cacheEnCours.add(url);
  try {
    const cache = await caches.open(AUDIO_CACHE);
    if (await cache.match(url)) {
      await cache.delete(url);
      return 'retire';
    }
    if (await blockedByWifiOnly()) return 'bloque';
    await cache.add(url);
    return 'telecharge';
  } catch(e) {
    console.warn('[Serein cache]', e);
    alert("Le téléchargement n'a pas abouti. Vérifie ta connexion et l'espace libre sur ton téléphone.");
    return 'echec';
  } finally {
    cacheEnCours.delete(url);
  }
}

function urlHorsLigneLecteur() {
  return AUDIO_BASE_URL + currentAudioFolder() + '/' + encodeURIComponent(currentOfflineFilename);
}

async function toolbarOffline() {
  // Minuteur libre (y compris « Rester encore ») : rien à télécharger, et
  // currentOfflineFilename désignerait la séance précédente.
  if (timerTotalSeconds > 0 || !currentOfflineFilename) return;
  if (!('caches' in window)) { alert('Cache non disponible sur ce navigateur.'); return; }
  const operation = basculerCacheAudio(urlHorsLigneLecteur());
  updateOfflineBtnState();
  await operation;
  await updateOfflineBtnState(); // relit le cache : la séance a pu changer entre-temps
  updateOfflineCount();
}

async function updateOfflineBtnState() {
  if (!currentOfflineFilename || !('caches' in window)) return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const url = urlHorsLigneLecteur();
    const existing = !!(await cache.match(url));
    if (url !== urlHorsLigneLecteur()) return;
    const occupe = cacheEnCours.has(url);
    const btn = document.getElementById('toolbar-offline-btn');
    btn.classList.toggle('active', existing);
    btn.classList.toggle('loading', occupe);
    btn.setAttribute('aria-label', occupe ? 'Téléchargement en cours'
      : existing ? 'Séance téléchargée, toucher pour la retirer'
      : 'Télécharger pour écoute hors ligne');
  } catch(e) { console.warn('[Serein cache]', e); }
}

// ── AMBIANCE ──
// iOS (Safari/WKWebView) ignore HTMLMediaElement.volume : le seul moyen de
// régler le volume d'un son en JS y est la Web Audio API. On route donc
// l'ambiance (element → gain → destination) et on pilote le GainNode.
let ambianceCtx = null, ambianceGain = null, ambianceGraphBuilt = false;

function ensureAmbianceGraph() {
  if (ambianceGraphBuilt) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return; // pas de Web Audio → on garde element.volume en repli
  try {
    ambianceCtx = new Ctx();
    const src = ambianceCtx.createMediaElementSource(ambianceAudio);
    ambianceGain = ambianceCtx.createGain();
    src.connect(ambianceGain).connect(ambianceCtx.destination);
    ambianceGraphBuilt = true;
  } catch (e) {
    console.warn('[Serein ambiance webaudio]', e);
    ambianceCtx = null; ambianceGain = null;
  }
}

// iOS suspend l'AudioContext hors geste utilisateur → le relancer à la lecture.
function resumeAmbianceCtx() {
  if (ambianceCtx && ambianceCtx.state === 'suspended') ambianceCtx.resume().catch(() => {});
}

function setAmbianceVolume(v) {
  const vol = Math.max(0, Math.min(1, parseFloat(v) || 0));
  if (ambianceGain) ambianceGain.gain.value = vol; // chemin Web Audio (iOS inclus)
  else ambianceAudio.volume = vol;                 // repli si Web Audio indisponible
}

// Ambiance choisie dans le lecteur : elle prime sur celle des Réglages
// jusqu'au prochain démarrage de l'app (ou un nouveau choix dans les Réglages).
let ambianceChoisie = false;

// « Son d'ambiance par défaut » était mémorisé et affiché, mais jamais joué.
function appliquerAmbianceParDefaut() {
  if (ambianceChoisie) return;
  const defaut = localStorage.getItem('serein-ambiance-default') || '';
  if (!(defaut in AMBIANCE_LABELS) || defaut === (currentAmbiance || '')) return;
  setAmbiance(defaut || null, true);
}

function setAmbiance(file, parDefaut = false) {
  ambianceChoisie = !parDefaut;
  document.querySelectorAll('.ambiance-btn').forEach(b => b.classList.remove('active'));
  if (!file) {
    ambianceAudio.pause(); ambianceAudio.src = '';
    document.getElementById('amb-off').classList.add('active');
    document.getElementById('ambiance-volume-wrap').style.display = 'none';
    currentAmbiance = null;
    updateAmbianceTag('Aucun');
    notifyNativePlayback();
    return;
  }
  currentAmbiance = file;
  ambianceAudio.src = AUDIO_BASE_URL + 'ambiance/' + file;
  ensureAmbianceGraph();
  resumeAmbianceCtx();
  setAmbianceVolume(document.getElementById('ambiance-volume-slider').value);
  ambianceAudio.play().catch(() => {});
  const id = 'amb-' + file.replace('.mp3','').replace('bruit-blanc','blanc').toLowerCase();
  const btn = document.getElementById(id);
  if (btn) btn.classList.add('active');
  document.getElementById('ambiance-volume-wrap').style.display = 'flex';
  const label = file.replace('.mp3','').replace('bruit-blanc','Bruit blanc');
  updateAmbianceTag(label);
  notifyNativePlayback();
}

document.getElementById('ambiance-volume-slider').addEventListener('input', e => {
  setAmbianceVolume(e.target.value);
  try { localStorage.setItem('serein-ambiance-volume', e.target.value); } catch(_) {}
});

// ── MINUTERIE D'EXTINCTION (sommeil) ──
// Arrête voix + ambiance après X minutes, avec un fondu de ~20 s. Sinon le fond
// sonore boucle toute la nuit (la voix, elle, se termine seule mais l'ambiance
// continue). Non persisté : réinitialisé à chaque nouvelle séance.
let sleepTimerId = null;
let sleepFadeId = null;
let rendreVolumes = null; // volumes d'avant le fondu en cours

function clearSleepTimer() {
  if (sleepTimerId) { clearTimeout(sleepTimerId); sleepTimerId = null; }
  if (sleepFadeId) { clearInterval(sleepFadeId); sleepFadeId = null; }
  // Fondu terminé ou interrompu (lecteur fermé au milieu) : sans ça, la
  // séance suivante démarrait presque muette.
  if (rendreVolumes) { rendreVolumes(); rendreVolumes = null; }
}

// Remet l'UI sur « Illimité » et annule tout timer en cours (appelé à
// l'ouverture/fermeture d'une séance).
function resetSleepTimer() {
  clearSleepTimer();
  const wrap = document.getElementById('sleep-timer-wrap');
  if (wrap) {
    wrap.querySelectorAll('.speed-btn').forEach(b => b.classList.remove('active'));
    wrap.firstElementChild && wrap.firstElementChild.classList.add('active');
  }
}

function setSleepTimer(minutes, btn) {
  clearSleepTimer();
  if (btn) {
    document.querySelectorAll('#sleep-timer-wrap .speed-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  if (minutes > 0) sleepTimerId = setTimeout(sleepFadeOutAndStop, minutes * 60 * 1000);
}

function sleepFadeOutAndStop() {
  clearTimeout(sleepTimerId); sleepTimerId = null;
  const STEP = 500, STEPS = 40; // ~20 s
  const startGain = ambianceGain ? ambianceGain.gain.value : ambianceAudio.volume;
  const startVol = audio.volume;
  rendreVolumes = () => {
    if (ambianceGain) ambianceGain.gain.value = startGain; else ambianceAudio.volume = startGain;
    audio.volume = startVol;
  };
  let i = 0;
  sleepFadeId = setInterval(() => {
    i++;
    const k = Math.max(0, 1 - i / STEPS);
    if (ambianceGain) ambianceGain.gain.value = startGain * k; else ambianceAudio.volume = startGain * k;
    audio.volume = startVol * k; // ignoré sur iOS (volume WebView), inoffensif
    if (i >= STEPS) {
      clearInterval(sleepFadeId); sleepFadeId = null;
      audio.pause();
      ambianceAudio.pause();
      updatePlayIcon(false);
      setMediaPlaybackState('paused');
      notifyNativePlayback();
      resetSleepTimer(); // rend aussi les volumes, pour une reprise éventuelle
    }
  }, STEP);
}

function updateAmbianceTag(label) {
  const tag = document.getElementById('ambiance-settings-tag');
  if (tag) tag.textContent = label.charAt(0).toUpperCase() + label.slice(1);
}

// ── OFFLINE CACHE (liste explore) ──
// @capacitor/network en natif (fiable, iOS inclus) ; navigator.connection en
// repli sur le web (Network Information API — supporté sur Android/Chrome,
// absent sur Safari desktop/macOS, mais la PWA web n'est de toute façon pas
// la cible principale de ce réglage pensé pour la consommation de data mobile).
async function isOnCellular() {
  try {
    const Net = window.Capacitor?.Plugins?.Network;
    if (Net && window.Capacitor?.isNativePlatform?.()) {
      const status = await Net.getStatus();
      return status.connectionType === 'cellular';
    }
  } catch(e) {}
  const c = navigator.connection || navigator.webkitConnection || navigator.mozConnection;
  if (!c) return false;
  if (c.type) return c.type === 'cellular';
  return c.effectiveType === '2g' || c.effectiveType === '3g' || c.effectiveType === '4g';
}

async function blockedByWifiOnly() {
  if (localStorage.getItem('serein-wifi-only') !== 'true') return false;
  if (!(await isOnCellular())) return false;
  alert('« Télécharger en Wi-Fi uniquement » est activé dans les Réglages — connecte-toi au Wi-Fi pour télécharger cette séance.');
  return true;
}

// Résout la voix à CHAQUE action plutôt qu'au rendu de la carte : changer de
// voix dans les Réglages ne re-rend pas la liste des séances, donc toute
// valeur figée au rendu devient fausse dès ce changement.
function offlineTargetFor(btn) {
  const fem = btn.dataset.fileFem;
  const voice = (getSavedVoice() === 'feminine' && fem) ? 'feminine' : 'masculine';
  return { voice, filename: voice === 'feminine' ? fem : btn.dataset.fileMasc };
}

function offlineUrlFor(btn) {
  const { voice, filename } = offlineTargetFor(btn);
  return AUDIO_BASE_URL + voiceFolder(voice) + '/' + encodeURIComponent(filename);
}

// Le symbole (⬇ / ✓) ne dit rien au lecteur d'écran : le libellé suit l'état.
function marquerHorsLigne(btn, enCache) {
  btn.classList.toggle('cached', enCache);
  btn.textContent = enCache ? '✓' : '⬇';
  const titre = btn.dataset.title || 'la séance';
  btn.setAttribute('aria-label', enCache
    ? titre + ' : téléchargée, toucher pour la retirer'
    : 'Télécharger ' + titre + ' pour écoute hors ligne');
}

async function toggleOfflineCache(btn) {
  if (!('caches' in window)) { alert('Cache non disponible sur ce navigateur.'); return; }
  const url = offlineUrlFor(btn); // figée au départ : la voix peut changer pendant l'opération
  if (cacheEnCours.has(url)) return;
  btn.classList.add('loading');
  await basculerCacheAudio(url);
  btn.classList.remove('loading');
  await restoreOfflineButtons();
  updateOfflineCount();
}

async function updateOfflineCount() {
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    const tag = document.getElementById('offline-count-tag');
    if (tag) tag.textContent = keys.length + ' séance' + (keys.length > 1 ? 's' : '');
  } catch(e) { console.warn('[Serein cache]', e); }
}

// ── GESTIONNAIRE DE TÉLÉCHARGEMENTS (Réglages) ──
function flattenSessions() {
  if (!CATALOG) return [];
  const out = [];
  for (const group of CATALOG.groups) {
    const sessions = group.subgroups
      ? group.subgroups.flatMap(sub => sub.sessions || [])
      : (group.sessions || []);
    for (const s of sessions) out.push(s);
  }
  return out;
}

// Décrit une clé de cache (URL audio) → titre lisible + voix
function describeCachedUrl(url) {
  const parts = url.split('/');
  const file = decodeURIComponent(parts.pop() || '');
  const folder = parts.pop() || '';
  const voiceLabel = folder === 'feminin' ? 'Voix féminine' : (folder === 'masculin' ? 'Voix masculine' : '');
  const match = flattenSessions().find(s => s.file === file || s.fileFem === file);
  const title = match ? match.title : file.replace(/\.mp3$/i, '');
  return { url, title, voiceLabel };
}

async function renderDownloadsManager() {
  const listEl = document.getElementById('downloads-list');
  const emptyEl = document.getElementById('downloads-empty');
  const purgeRow = document.getElementById('downloads-purge-row');
  if (!listEl || !('caches' in window)) return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    listEl.textContent = '';
    const items = keys
      .map(req => describeCachedUrl(req.url))
      .sort((a, b) => a.title.localeCompare(b.title, 'fr'));
    items.forEach(item => {
      const row = document.createElement('div');
      row.className = 'download-row';
      const info = document.createElement('div');
      info.className = 'download-info';
      const t = document.createElement('span');
      t.className = 'download-title';
      t.textContent = item.title;
      info.appendChild(t);
      if (item.voiceLabel) {
        const v = document.createElement('span');
        v.className = 'download-voice';
        v.textContent = item.voiceLabel;
        info.appendChild(v);
      }
      const del = document.createElement('button');
      del.className = 'download-del';
      del.setAttribute('aria-label', 'Supprimer ' + item.title);
      del.textContent = '✕';
      del.addEventListener('click', () => deleteDownload(item.url));
      row.appendChild(info);
      row.appendChild(del);
      listEl.appendChild(row);
    });
    if (emptyEl) emptyEl.style.display = items.length ? 'none' : '';
    if (purgeRow) purgeRow.style.display = items.length ? '' : 'none';
  } catch(e) { console.warn('[Serein downloads]', e); }
}

async function deleteDownload(url) {
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    await cache.delete(url);
    haptic('light');
    await refreshDownloadsUI();
  } catch(e) { console.warn('[Serein downloads]', e); }
}

async function purgeAllDownloads() {
  if (!confirm('Supprimer toutes les séances en cache ?\n\nTu pourras les retélécharger à tout moment.')) return;
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    await Promise.all(keys.map(req => cache.delete(req)));
    haptic('light');
    await refreshDownloadsUI();
  } catch(e) { console.warn('[Serein downloads]', e); }
}

// Resynchronise toute l'UI liée au cache après une suppression
async function refreshDownloadsUI() {
  await renderDownloadsManager();
  await updateOfflineCount();
  // Réinitialise les coches ✓ de l'écran Explorer puis ré-applique l'état réel
  document.querySelectorAll('.btn-offline.cached').forEach(b => marquerHorsLigne(b, false));
  await restoreOfflineButtons();
}

async function restoreOfflineButtons() {
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const btns = Array.from(document.querySelectorAll('.btn-offline[data-file-masc]'));
    await Promise.all(btns.map(async btn => {
      const match = await cache.match(offlineUrlFor(btn));
      // toggle plutôt qu'add : après un changement de voix, un bouton marqué ✓
      // pour la voix précédente doit repasser en ⬇ si l'autre n'est pas en cache.
      marquerHorsLigne(btn, !!match);
    }));
  } catch(e) { console.warn('[Serein cache]', e); }
}

// ── STATS ──
// Des jours de pratique plutôt qu'une série de jours d'affilée : un jour
// manqué ne fait rien perdre. Une série qui retombe à zéro culpabilise, et
// c'est souvent le jour où elle casse qu'on abandonne — l'inverse de
// l'auto-compassion que les séances enseignent. Choix de César (sept. 2026).
const JOURS_CONSERVES = 62; // de quoi couvrir le mois en cours et le précédent

function dateLocale(d) { return d.toLocaleDateString('fr-CA'); } // AAAA-MM-JJ

function getStats() {
  try {
    return JSON.parse(localStorage.getItem('serein-stats') || '{}');
  } catch(e) { return {}; }
}

function loadStats() {
  const s = getStats();
  const hasSession = (s.sessions || 0) > 0;
  const welcomeBlock = document.getElementById('welcome-block');
  if (welcomeBlock) welcomeBlock.style.display = hasSession ? 'none' : 'block';
  const pratiqueBtn = document.getElementById('pratique-btn');
  if (pratiqueBtn) pratiqueBtn.hidden = !hasSession;
  const salut = document.getElementById('home-salut');
  if (salut) salut.textContent = salutationAccueil();
}

// Titre de l'accueil une fois le premier lancement passé (le slogan reste
// celui de l'onboarding et du tout premier écran).
function salutationAccueil(heure = getCurrentHour()) {
  return heure >= 5 && heure < 18 ? 'Bonjour.' : 'Bonsoir.';
}

// Point d'entrée commun des séances guidées, du minuteur et de la respiration.
// `seance: false` : du temps de pratique (minutes et jour), sans compter une
// séance terminée de plus (minuteur arrêté avant la fin).
function enregistrerPratique(minutes, quand = new Date(), { seance = true } = {}) {
  const s = getStats();
  if (seance) s.sessions = (s.sessions || 0) + 1;
  s.minutes = (s.minutes || 0) + (minutes || 0);
  const jour = dateLocale(quand);
  const jours = Array.isArray(s.jours) ? s.jours : [];
  if (!jours.includes(jour)) jours.push(jour);
  s.jours = jours.sort().slice(-JOURS_CONSERVES);
  if (!s.lastDate || jour > s.lastDate) s.lastDate = jour;
  localStorage.setItem('serein-stats', JSON.stringify(s));
  mirrorToNative('serein-stats');
  loadStats();
}

function joursDePratiqueCeMois() {
  const mois = dateLocale(new Date()).slice(0, 7);
  const s = getStats();
  const jours = new Set((Array.isArray(s.jours) ? s.jours : []).filter(j => j.startsWith(mois)));
  if (s.lastDate && s.lastDate.startsWith(mois)) jours.add(s.lastDate);
  // Séances terminées avant l'apparition de s.jours : l'historique les date.
  try {
    JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]').forEach(e => {
      const j = dateLocale(new Date(e.ts));
      if (j.startsWith(mois)) jours.add(j);
    });
  } catch(e) {}
  return jours.size;
}

function minutesDeSeance(session) {
  return session ? (parseFloat(session.duration) || Math.round((audio.duration || 0) / 60)) : 0;
}

function recordCompletion(session = currentSession, quand = new Date(), minutes = minutesDeSeance(session)) {
  try {
    enregistrerPratique(minutes, quand);
    // Historique partagé : alimente les coches « déjà écoutée », la progression
    // des parcours et les recommandations du guide.
    if (session && session.id !== 'intro' && session.id !== 'observation') {
      recordGuidePlay(session.title, quand);
      publierEtatWidget();
      updateSessionChecks();
      updatePathCardCounts();
      incrementDonCounter();
    }
  } catch(e) { console.warn('[Serein stats]', e); }
}

// ── TA PRATIQUE ──
// Ouverte depuis le bouton rond de l'accueil : les chiffres ne s'affichent
// que si on vient les chercher. L'historique permet de relancer une séance.
const PRATIQUE_HISTORIQUE_MAX = 10;

function findSessionByTitle(title) {
  if (!CATALOG) return null;
  for (const group of CATALOG.groups) {
    const sessions = group.subgroups
      ? group.subgroups.flatMap(sub => sub.sessions || [])
      : (group.sessions || []);
    const session = sessions.find(s => s.title === title);
    if (session) return { session, group };
  }
  return null;
}

function formatDureePratique(minutes) {
  if (minutes < 60) return minutes + ' min';
  const m = minutes % 60;
  return Math.floor(minutes / 60) + ' h' + (m ? ' ' + String(m).padStart(2, '0') : '');
}

function formatJourRelatif(ts) {
  const jour = dateLocale(new Date(ts));
  const maintenant = new Date();
  if (jour === dateLocale(maintenant)) return 'Aujourd’hui';
  const hier = new Date(maintenant);
  hier.setDate(hier.getDate() - 1);
  if (jour === dateLocale(hier)) return 'Hier';
  return new Date(ts).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
}

// Les séances distinctes les plus récentes (une séance réécoutée remonte).
function dernieresSeances() {
  let all = [];
  try { all = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch(e) {}
  const vues = new Set();
  const out = [];
  for (let i = all.length - 1; i >= 0 && out.length < PRATIQUE_HISTORIQUE_MAX; i--) {
    const e = all[i];
    if (!e || !e.title || vues.has(e.title)) continue;
    vues.add(e.title);
    out.push(e);
  }
  return out;
}

function renderPratique() {
  const s = getStats();
  document.getElementById('stat-jours-mois').textContent = joursDePratiqueCeMois();
  document.getElementById('stat-sessions').textContent = s.sessions || 0;
  document.getElementById('stat-sessions-label').innerHTML = (s.sessions || 0) > 1 ? 'Séances<br>terminées' : 'Séance<br>terminée';
  document.getElementById('stat-time').textContent = formatDureePratique(s.minutes || 0);

  const liste = document.getElementById('pratique-historique');
  liste.textContent = '';
  const entrees = dernieresSeances();
  document.getElementById('pratique-historique-vide').hidden = entrees.length > 0;
  entrees.forEach(e => {
    // Une séance retirée du catalogue reste listée, mais sans relance.
    const trouve = findSessionByTitle(e.title);
    const ligne = document.createElement(trouve ? 'button' : 'div');
    ligne.className = 'pratique-seance';
    const info = document.createElement('span');
    info.className = 'pratique-seance-info';
    const titre = document.createElement('span');
    titre.className = 'pratique-seance-titre';
    titre.textContent = e.title;
    const meta = document.createElement('span');
    meta.className = 'pratique-seance-meta';
    meta.textContent = formatJourRelatif(e.ts) + (trouve ? ' · ' + trouve.group.name : '');
    info.appendChild(titre);
    info.appendChild(meta);
    ligne.appendChild(info);
    if (trouve) {
      ligne.type = 'button';
      ligne.setAttribute('aria-label', 'Relancer ' + e.title);
      const play = document.createElement('span');
      play.className = 'pratique-seance-play';
      play.setAttribute('aria-hidden', 'true');
      play.innerHTML = '<svg class="icon-svg" viewBox="0 0 24 24"><polygon points="7 4 20 12 7 20 7 4"/></svg>';
      ligne.appendChild(play);
      ligne.addEventListener('click', () => relancerDepuisPratique(trouve));
    }
    const li = document.createElement('li');
    li.appendChild(ligne);
    liste.appendChild(li);
  });
}

function openPratique() {
  renderPratique();
  const ov = document.getElementById('pratique-overlay');
  ov.classList.add('open');
  ov.scrollTop = 0;
  document.body.style.overflow = 'hidden';
  registerOverlay('pratique', closePratiqueOverlay);
}

function closePratiqueOverlay() {
  document.getElementById('pratique-overlay').classList.remove('open');
  document.body.style.overflow = '';
}

// Même passage de relais que la sheet de voix → player : l'entrée
// d'historique de « Ta pratique » sert à ce qui s'ouvre ensuite.
function relancerDepuisPratique({ session: s, group }) {
  closePratiqueOverlay();
  handOverOverlay('pratique');
  openVoiceOverlay(s.id, s.title, group.name, s.duration + ' min', s.file, s.fileFem || false, group.artwork);
}

// ── TIROIRS DES RÉGLAGES ──
// Hors ligne et Avancé : repliés par défaut, pour un écran calme.
function toggleTiroir(btn) {
  const ouvert = btn.getAttribute('aria-expanded') === 'true';
  btn.setAttribute('aria-expanded', String(!ouvert));
  document.getElementById(btn.getAttribute('aria-controls')).hidden = ouvert;
}

// ── INVITATION AU DON ──
// Déclenchée par l'usage local (aucun réseau, aucun tracker) : après SEUIL
// séances guidées terminées, une carte discrète apparaît UNE SEULE FOIS, sur
// l'écran de fin de séance (jamais à l'ouverture de l'app), et ouvre l'écran
// de don (openDon).
// RÉACTIVÉE le 2026-09-23 : l'association est validée par Benevity (exigée
// par Apple) ET par Goodstack (exigée par Google Play), ce qui lève la raison
// de la pause de juillet 2026. N'apparaît que si le don est réellement
// disponible (donsDisponibles : serveur configuré, Apple Pay sur iOS).
// Les utilisateurs déjà au-dessus du seuil qui ne l'ont jamais vue la
// verront à la fin de leur prochaine séance.
const DON_INVITATION_ACTIVE = true;
const DON_INVITATION_SEUIL = 7;            // ← seuil facile à modifier
const DON_COUNT_KEY = 'serein_seances_terminees';
const DON_SEEN_KEY = 'serein_invitation_don_vue';

function incrementDonCounter() {
  try {
    const n = (parseInt(localStorage.getItem(DON_COUNT_KEY), 10) || 0) + 1;
    localStorage.setItem(DON_COUNT_KEY, String(n));
  } catch(e) {}
}

// Affichée sur l'écran de fin, au moment où la séance vient de se terminer,
// plutôt qu'à l'ouverture de l'app, quand on vient pour méditer. Comptée comme
// vue dès qu'elle apparaît : elle ne revient jamais.
function invitationDonDue() {
  if (!DON_INVITATION_ACTIVE || !donsDisponibles()) return false;
  try {
    const n = parseInt(localStorage.getItem(DON_COUNT_KEY), 10) || 0;
    return n >= DON_INVITATION_SEUIL && localStorage.getItem(DON_SEEN_KEY) !== 'true';
  } catch(e) { return false; }
}

function afficherInvitationDon() {
  const block = document.getElementById('complete-don');
  if (!block) return;
  const ecran = document.getElementById('complete-screen');
  const due = invitationDonDue();
  if (ecran && ecran.classList) ecran.classList.toggle('avec-don', due); // version compacte sur petit écran
  if (!due) { block.style.display = 'none'; return; }
  // Une demande à la fois : ce jour-là, l'invitation remplace « Cette séance
  // était… » (les deux à la suite, plus les boutons, faisaient trois sollicitations).
  const retour = document.getElementById('guide-feedback-wrap');
  if (retour && retour.remove) retour.remove();
  const n = parseInt(localStorage.getItem(DON_COUNT_KEY), 10) || 0;
  // Apostrophes françaises → template literal obligatoire (quotes simples = crash).
  document.getElementById('complete-don-text').textContent = `Serein t'a accompagné·e sur ${n} séances. C'est gratuit et sans pub parce que d'autres soutiennent le projet. Tu peux faire pareil.`;
  block.style.display = '';
  markDonInvitationSeen(false);
}

// ── SUITE APRÈS LA FIN ──
// Le bouton principal de l'écran de fin dit ce qui vient ensuite. Après un
// jour de programme : où on en est et quand vient le suivant (le jour suivant
// s'ouvre le lendemain, voir isProgramDayAvailable). Sinon : « Terminer », qui
// ramène là d'où la séance a été lancée (l'ancien « Explorer les séances »
// n'y menait pas).
let programmeApresFin = null;

function texteSuiteProgramme(fait, total) {
  if (fait >= total) return `Programme terminé : tu as traversé les ${total} jours.`;
  return `Jour ${fait} sur ${total} terminé. Le jour ${fait + 1} t'attend demain.`;
}

function preparerSuiteFin(jour) {
  const bouton = document.getElementById('complete-suite');
  const note = document.getElementById('complete-programme');
  if (!bouton || !note) return;
  const state = jour ? getProgramState() : null;
  const p = state && state.programId === jour.programId ? findProgram(state.programId) : null;
  // Le jour n'a été validé que si la progression a bien avancé d'un cran.
  if (!p || state.doneCount !== jour.day + 1) {
    programmeApresFin = null;
    note.hidden = true;
    bouton.textContent = 'Terminer';
    return;
  }
  programmeApresFin = p.id;
  note.textContent = texteSuiteProgramme(state.doneCount, p.days.length);
  note.hidden = false;
  bouton.textContent = 'Revenir au programme';
}

function suiteApresFin() {
  const programme = programmeApresFin;
  programmeApresFin = null;
  closePlayer();
  if (programme) openProgramOverlay(programme);
}

// Marque l'invitation comme vue : elle ne réapparaîtra plus jamais.
function markDonInvitationSeen(masquer = true) {
  try { localStorage.setItem(DON_SEEN_KEY, 'true'); } catch(e) {}
  const block = document.getElementById('complete-don');
  if (block && masquer) block.style.display = 'none';
}

function dismissDonInvitation() {
  markDonInvitationSeen();
}

function supportFromInvitation() {
  markDonInvitationSeen();
  // Le formulaire (z-index 250) s'ouvrait sous le lecteur (260), resté ouvert :
  // invisible, alors que l'invitation était déjà comptée comme vue. Même
  // enchaînement que « Terminer » vers un programme (suiteApresFin).
  closePlayer();
  openDon();
}


// ── THÈME ──
// Trois modes : light / dark / auto (par défaut, suit prefers-color-scheme).
// Le script anti-flash du <head> applique le même calcul avant le premier rendu.
const lightSchemeQuery = window.matchMedia('(prefers-color-scheme: light)');

function getThemeMode() {
  const t = localStorage.getItem('serein-theme');
  return (t === 'light' || t === 'dark') ? t : 'auto';
}

function setThemeMode(mode) {
  localStorage.setItem('serein-theme', mode);
  applyTheme();
}

function updateThemeSegButtons() {
  const mode = getThemeMode();
  ['light', 'auto', 'dark'].forEach(m => {
    const btn = document.getElementById('seg-' + m);
    if (btn) btn.classList.toggle('active', m === mode);
  });
}

function applyTheme() {
  const mode = getThemeMode();
  const light = mode === 'light' || (mode === 'auto' && lightSchemeQuery.matches);
  if (light) document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  updateThemeSegButtons();
}

// Le système change de thème pendant que l'app est ouverte (ex. bascule auto au coucher du soleil)
lightSchemeQuery.addEventListener('change', () => { if (getThemeMode() === 'auto') applyTheme(); });

// ── TAILLE DU TEXTE ──
// Une WebView ne suit pas le réglage système "Taille d'affichage" (Dynamic
// Type iOS / échelle de police Android) : ce réglage in-app le remplace.
// Toute l'app est en rem, donc changer le font-size racine suffit à tout
// mettre à l'échelle. Le script anti-flash du <head> applique la même valeur
// avant le premier rendu.
function getTextSize() {
  const t = localStorage.getItem('serein-text-size');
  return (t === 'large' || t === 'xlarge') ? t : 'normal';
}

function setTextSize(size) {
  localStorage.setItem('serein-text-size', size);
  applyTextSize();
}

function updateTextSizeSegButtons() {
  const size = getTextSize();
  ['normal', 'large', 'xlarge'].forEach(s => {
    const btn = document.getElementById('seg-textsize-' + s);
    if (btn) btn.classList.toggle('active', s === size);
  });
}

function applyTextSize() {
  const size = getTextSize();
  if (size === 'normal') document.documentElement.removeAttribute('data-text-size');
  else document.documentElement.setAttribute('data-text-size', size);
  updateTextSizeSegButtons();
}

const AMBIANCE_LABELS = { '': 'Aucun', 'pluie.mp3': 'Pluie', 'foret.mp3': 'Forêt', 'vagues.mp3': 'Vagues', 'feu.mp3': 'Feu', 'bruit-blanc.mp3': 'Blanc' };

function openAmbianceSettings() {
  const saved = localStorage.getItem('serein-ambiance-default') || '';
  document.querySelectorAll('.ambiance-settings-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.value === saved);
  });
  document.getElementById('ambiance-settings-backdrop').classList.add('open');
  registerOverlay('ambiance-settings', () => document.getElementById('ambiance-settings-backdrop').classList.remove('open'));
}

function closeAmbianceSettings() {
  document.getElementById('ambiance-settings-backdrop').classList.remove('open');
  releaseOverlay('ambiance-settings');
}

function selectAmbianceDefault(btn) {
  document.querySelectorAll('.ambiance-settings-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  const val = btn.dataset.value;
  localStorage.setItem('serein-ambiance-default', val);
  ambianceChoisie = false;
  const label = document.getElementById('ambiance-default-label');
  if (label) label.textContent = (AMBIANCE_LABELS[val] || 'Aucun') + ' ›';
  haptic('light');
  setTimeout(closeAmbianceSettings, 300);
}

function savePref(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch(e) {}
}

function loadPrefs() {
  try {
    const bells = document.getElementById('bells-toggle');
    if (bells) bells.checked = localStorage.getItem('serein-bells') === 'true';
    const wifi = document.getElementById('wifi-toggle');
    if (wifi) wifi.checked = localStorage.getItem('serein-wifi-only') === 'true';
    const ambianceVal = localStorage.getItem('serein-ambiance-default') || '';
    const ambianceLabel = document.getElementById('ambiance-default-label');
    if (ambianceLabel) ambianceLabel.textContent = (AMBIANCE_LABELS[ambianceVal] || 'Aucun') + ' ›';
    const ambVol = localStorage.getItem('serein-ambiance-volume');
    const ambVolSlider = document.getElementById('ambiance-volume-slider');
    if (ambVol !== null && ambVolSlider) ambVolSlider.value = ambVol;
    // Volume principal : sans effet sur iOS (audio.volume y est ignoré, voir
    // hideMainVolumeSliderOnIos) mais persisté normalement sur Android/web.
    const vol = localStorage.getItem('serein-volume');
    const volSlider = document.getElementById('volume-slider');
    if (vol !== null) {
      if (volSlider) volSlider.value = vol;
      audio.volume = parseFloat(vol);
    }
    loadReminderPrefs();
  } catch(e) {}
}

// ── RAPPEL QUOTIDIEN ──

const REMINDER_MESSAGES = [
  'C\'est le moment de ta pause méditation 🌿',
  'Une minute pour toi. Serein t\'attend.',
  'Prends une grande inspiration. C\'est l\'heure de méditer.',
  'Ta pratique quotidienne t\'attend 🌙',
  'Un instant de calme, rien que pour toi.',
];

function loadReminderPrefs() {
  const enabled = localStorage.getItem('serein-reminder-enabled') === 'true';
  const time = localStorage.getItem('serein-reminder-time') || '21:00';
  const toggle = document.getElementById('reminder-toggle');
  const btn = document.getElementById('reminder-time-btn');
  const input = document.getElementById('reminder-time-input');
  if (toggle) toggle.checked = enabled;
  if (btn) { btn.textContent = time + ' ›'; btn.style.display = enabled ? '' : 'none'; }
  if (input) input.value = time;
}

function openReminderTimePicker() {
  const input = document.getElementById('reminder-time-input');
  if (!input) return;
  input.style.pointerEvents = 'auto';
  input.focus();
  input.click();
  setTimeout(() => { input.style.pointerEvents = 'none'; }, 500);
}

// L'heure affichée est toujours celle du rappel réellement programmé : elle
// n'est enregistrée qu'une fois le nouveau rappel accepté par le téléphone.
async function onReminderTimeChange(val) {
  if (!val) return;
  const [h, m] = val.split(':').map(Number);
  if (await scheduleReminder(h, m)) localStorage.setItem('serein-reminder-time', val);
  else alert("L'heure du rappel n'a pas pu être changée. Vérifie que les notifications de Serein sont autorisées.");
  loadReminderPrefs();
}

// Après une restauration : le téléphone suit le réglage restauré, ou le
// réglage repasse sur « désactivé » si le rappel ne peut pas être programmé.
async function synchroniserRappel() {
  if (localStorage.getItem('serein-reminder-enabled') !== 'true') { await cancelReminder(); return; }
  const [h, m] = (localStorage.getItem('serein-reminder-time') || '21:00').split(':').map(Number);
  if (!(await scheduleReminder(h, m))) localStorage.setItem('serein-reminder-enabled', 'false');
}

async function onReminderToggle(enabled) {
  localStorage.setItem('serein-reminder-enabled', enabled);
  const btn = document.getElementById('reminder-time-btn');
  if (btn) btn.style.display = enabled ? '' : 'none';
  if (enabled) {
    const time = localStorage.getItem('serein-reminder-time') || '21:00';
    const [h, m] = time.split(':').map(Number);
    const ok = await scheduleReminder(h, m);
    if (!ok) {
      // Permission refusée — on remet le toggle à off
      localStorage.setItem('serein-reminder-enabled', 'false');
      const toggle = document.getElementById('reminder-toggle');
      if (toggle) toggle.checked = false;
      if (btn) btn.style.display = 'none';
    }
  } else {
    cancelReminder();
  }
}

async function scheduleReminder(hour, minute) {
  try {
    const LC = window.Capacitor?.Plugins?.LocalNotifications;
    if (!LC) return false;

    const perm = await LC.requestPermissions();
    if (perm.display !== 'granted') return false;

    // Pas d'annulation préalable : le même identifiant remplace l'ancien
    // rappel. L'annuler d'abord le perdait si le nouveau échouait.
    const msg = REMINDER_MESSAGES[Math.floor(Math.random() * REMINDER_MESSAGES.length)];
    await LC.schedule({
      notifications: [{
        id: 1001,
        title: 'Serein',
        body: msg,
        schedule: { on: { hour, minute }, repeats: true },
        smallIcon: 'ic_notification',
        iconColor: '#2e7d52',
      }]
    });
    return true;
  } catch(e) {
    return false;
  }
}

async function cancelReminder() {
  try {
    const LC = window.Capacitor?.Plugins?.LocalNotifications;
    if (!LC) return;
    await LC.cancel({ notifications: [{ id: 1001 }] });
  } catch(e) {}
}

// Propose le rappel quotidien au bon moment (fin de la 2e ou 3e séance guidée),
// plutôt que de le laisser dormir dans les Réglages où seuls les utilisateurs
// déjà convaincus le trouveraient. Une seule fois, quelle que soit la réponse.
const REMINDER_PROMPT_SEEN_KEY = 'serein-reminder-prompt-vue';
const REMINDER_REPORTE_KEY = 'serein-reminder-prompt-reporte';

function maybeShowReminderPrompt(nuit = false) {
  try {
    if (localStorage.getItem('serein-reminder-enabled') === 'true') return; // déjà activé
    if (localStorage.getItem(REMINDER_PROMPT_SEEN_KEY)) return; // déjà proposé une fois
    if (!(typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform())) return; // notifications natives seulement
    const s = getStats();
    const reporte = localStorage.getItem(REMINDER_REPORTE_KEY) === 'true';
    if (s.sessions !== 2 && s.sessions !== 3 && !reporte) return;
    // 2e ou 3e séance finie la nuit : la proposition attend la prochaine séance de jour.
    if (nuit) { localStorage.setItem(REMINDER_REPORTE_KEY, 'true'); return; }
    localStorage.removeItem(REMINDER_REPORTE_KEY);
    localStorage.setItem(REMINDER_PROMPT_SEEN_KEY, 'true'); // qu'on accepte ou refuse, on ne redemande plus
    setTimeout(showReminderPromptToast, 2500); // laisse respirer l'écran de fin avant de proposer
  } catch(e) {}
}

function showReminderPromptToast() {
  showActionToast('reminder-prompt-toast', "Tu veux qu'on se retrouve demain ?", [
    { label: 'Oui, me le rappeler', onClick: async (toast) => {
      toast.remove();
      const time = localStorage.getItem('serein-reminder-time') || '21:00';
      const [h, m] = time.split(':').map(Number);
      const ok = await scheduleReminder(h, m);
      if (ok) {
        localStorage.setItem('serein-reminder-enabled', 'true');
        const toggle = document.getElementById('reminder-toggle');
        const btn = document.getElementById('reminder-time-btn');
        if (toggle) toggle.checked = true;
        if (btn) btn.style.display = '';
      }
    } },
    { label: 'Non merci', ghost: true, onClick: toast => toast.remove() },
  ]);
}

// Sollicite une note sur le store, une seule fois, après quelques séances
// terminées (assez pour juger l'app, avant que la motivation du 1er lancement
// ne retombe). Plugin natif in-app review (pas de redirection vers le store) :
// Apple/Google gèrent eux-mêmes leurs propres quotas d'affichage, notre seul
// rôle est de ne pas re-solliciter une fois que c'est fait.
// Moment : à l'OUVERTURE suivante de l'app (demanderAvisEnAttente), jamais
// sur l'écran de fin ni au retour juste après : la question « Cette séance
// était… » venait d'être posée, et Google déconseille une question d'opinion
// juste avant la fenêtre d'avis. Jamais liée à la réponse donnée. Pas la même séance que l'invitation au don (une demande à
// la fois) : elle attend alors la séance suivante.
const STORE_REVIEW_SEUIL = 5;
const STORE_REVIEW_SEEN_KEY = 'serein-store-review-demande';
// Google Play déconseille de demander un avis juste après une question
// d'opinion (« Cette séance était… ») : le seuil atteint, la demande attend
// la prochaine ouverture de l'app.
const STORE_REVIEW_A_DEMANDER_KEY = 'serein-store-review-a-demander';

function preparerDemandeAvis() {
  try {
    if (localStorage.getItem(STORE_REVIEW_SEEN_KEY)) return; // une seule fois, jamais relancée
    if (!(typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform())) return;
    if (!window.Capacitor?.Plugins?.InAppReview) return; // build pas encore synchronisé : no-op
    if ((getStats().sessions || 0) < STORE_REVIEW_SEUIL) return;
    const don = document.getElementById('complete-don');
    if (don && don.style.display !== 'none') return; // invitation au don affichée : séance suivante
    localStorage.setItem(STORE_REVIEW_A_DEMANDER_KEY, 'true');
  } catch(e) {}
}

// À l'ouverture de l'app, une fois l'accueil affiché : loin de toute question.
function demanderAvisEnAttente() {
  try {
    if (localStorage.getItem(STORE_REVIEW_A_DEMANDER_KEY) !== 'true') return;
    if (localStorage.getItem(STORE_REVIEW_SEEN_KEY)) { localStorage.removeItem(STORE_REVIEW_A_DEMANDER_KEY); return; }
    const plugin = window.Capacitor?.Plugins?.InAppReview;
    if (!plugin) return;
    localStorage.removeItem(STORE_REVIEW_A_DEMANDER_KEY);
    localStorage.setItem(STORE_REVIEW_SEEN_KEY, 'true');
    setTimeout(() => { plugin.requestReview().catch(() => {}); }, 3000);
  } catch(e) {}
}

// « Comprendre » (articles + FAQ) est la racine de l'onglet Apprendre ;
// le chat et le lecteur d'article sont des sous-vues (retour → comprendre).
const GUIDE_DEPTH = { comprendre: 0, chat: 1, article: 1 };
let currentGuideView = 'comprendre';
// Profondeur réelle : une fiche ouverte depuis la conversation du guide est
// un niveau sous la conversation (2), pour que Retour y ramène au lieu de
// renvoyer à l'accueil d'Apprendre et de perdre la recommandation affichée.
let currentGuideDepth = 0;

function showGuideView(view) {
  const comprendre = document.getElementById('guide-comprendre');
  const chat = document.getElementById('guide-chat');
  const article = document.getElementById('guide-article');
  if (!comprendre) return;
  const from = currentGuideView;
  currentGuideView = view;
  comprendre.style.display = view === 'comprendre' ? '' : 'none';
  chat.style.display = view === 'chat' ? '' : 'none';
  if (article) article.style.display = view === 'article' ? '' : 'none';
  if (view === 'chat') initGuide();
  const resultat = document.getElementById('guide-result');
  if (view === 'chat' && from === 'article' && resultat && resultat.style.display !== 'none') resultat.scrollIntoView({ block: 'start' });
  else window.scrollTo(0, 0);
  // Article ouvert dans l'onglet Apprendre : le focus va à son titre, puis
  // revient au lien (par-dessus une fiche parcours : voir FENETRES).
  if (article && !article.classList.contains('article-peek-parcours')) {
    if (view === 'article') {
      declencheurs.set(article, dernierActive);
      focaliser(document.getElementById('article-title'));
    } else if (from === 'article' && !fenetreActive) rendreFocus(article);
  }
  // Bouton retour : chaque niveau de profondeur du guide est une entrée d'historique
  const dFrom = currentGuideDepth;
  const dTo = view === 'article' && from === 'chat' ? 2 : (GUIDE_DEPTH[view] || 0);
  currentGuideDepth = dTo;
  if (dTo > dFrom) {
    for (let d = dFrom + 1; d <= dTo; d++) {
      registerOverlay('guide-' + d, d === 2 ? () => showGuideView('chat') : () => showGuideView('comprendre'));
    }
  } else if (dTo < dFrom) {
    for (let d = dFrom; d > dTo; d--) releaseOverlay('guide-' + d);
  }
}

// ── ARTICLES ──
// Renvois aux sources des fiches : « [2] » ou « [2, 3] » → exposant ; les
// DOI et les deux recommandations citées (NICE, HAS) deviennent des liens.
const REF_RE = /\s?\[(\d+(?:,\s*\d+)*)\]/g;
const LIEN_EXT = 'target="_blank" rel="noopener noreferrer"';
function mdInline(t) {
  return t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(REF_RE, '<sup class="ref">$1</sup>')
    .replace(/doi\.org\/(\S+?)(?=\.?(?:\s|$))/g, `<a href="https://doi.org/$1" ${LIEN_EXT}>doi.org/$1</a>`)
    .replace('nice.org.uk/guidance/cg113', `<a href="https://www.nice.org.uk/guidance/cg113" ${LIEN_EXT}>nice.org.uk/guidance/cg113</a>`)
    .replace('fiche mémo. has-sante.fr', `fiche mémo. <a href="https://www.has-sante.fr/jcms/c_2769318/fr/reperage-et-prise-en-charge-cliniques-du-syndrome-d-epuisement-professionnel-ou-burnout" ${LIEN_EXT}>has-sante.fr</a>`);
}

function mdToHTML(md) {
  const lines = md.split('\n');
  let html = '', inUl = false, inOl = false, sources = false;
  const closeList = () => {
    if (inUl) { html += '</ul>'; inUl = false; }
    if (inOl) { html += '</ol>'; inOl = false; }
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) {
      // blank line inside a list: peek ahead to continue list if next non-empty line is still a list item
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const next = lines[j] ? lines[j].trim() : '';
      if ((inUl && next.startsWith('- ')) || (inOl && /^\d+\./.test(next))) { i = j - 1; continue; }
      closeList(); continue;
    }
    if (line.startsWith('### ')) {
      closeList();
      sources = line.slice(4) === 'Sources';
      html += `<h3>${mdInline(line.slice(4))}</h3>`;
    } else if (line.startsWith('- ')) {
      if (inOl) { html += '</ol>'; inOl = false; }
      if (!inUl) { html += '<ul>'; inUl = true; }
      html += `<li>${mdInline(line.slice(2))}</li>`;
    } else if (/^\d+\.\s/.test(line)) {
      if (inUl) { html += '</ul>'; inUl = false; }
      if (!inOl) { html += sources ? '<ol class="article-sources">' : '<ol>'; inOl = true; }
      html += `<li>${mdInline(line.replace(/^\d+\.\s+/, ''))}</li>`;
    } else {
      closeList();
      html += `<p>${mdInline(line)}</p>`;
    }
  }
  closeList();
  return html;
}

const ARTICLES = {
  'pleine-conscience': {
    title: 'La pleine conscience, en quelques respirations',
    meta: 'Les bases · 4 min de lecture',
    md: `La pleine conscience n'est ni une évasion, ni une technique de relaxation mystique. En psychologie, on la définit comme le fait de porter son attention sur l'instant présent, de manière intentionnelle, avec une attitude de curiosité et d'ouverture plutôt que de jugement [1].

Notre esprit passe près de la moitié du temps à penser à autre chose qu'à ce que l'on fait : il anticipe demain ou revient sur hier [2]. La pleine conscience propose de remarquer ces moments et de ramener l'attention ici et maintenant.

### Comment ça fonctionne ?

Méditer est un entraînement de l'attention : on choisit un point d'ancrage, comme la respiration, et on y dirige volontairement son attention [3].

Le processus se déroule toujours en trois étapes :

1. **L'ancrage :** l'attention est posée sur le souffle.
2. **La distraction :** naturellement, l'esprit s'évade vers une pensée, un souvenir ou un son.
3. **Le retour :** on remarque cette distraction et on choisit, délibérément, de ramener l'attention sur l'ancrage.

C'est ce mouvement de retour qui constitue l'exercice. Sur des tests objectifs de l'attention, les études trouvent des effets faibles mais réels de cet entraînement, d'autant plus nets que les séances sont nombreuses [4].

### L'exercice de base

Pour commencer, pas besoin de t'isoler pendant des heures : une minute suffit pour essayer. Laisse ta respiration suivre son rythme naturel. Observe l'air entrer et sortir. Si une pensée surgit, note simplement sa présence, puis reviens à la sensation de l'air. C'est un premier pas.

### Sources
1. Bishop, S. R. et al. (2004). Mindfulness: a proposed operational definition. Clinical Psychology: Science and Practice. doi.org/10.1093/clipsy.bph077
2. Killingsworth, M. A. & Gilbert, D. T. (2010). A wandering mind is an unhappy mind. Science. doi.org/10.1126/science.1192439
3. Lutz, A. et al. (2008). Attention regulation and monitoring in meditation. Trends in Cognitive Sciences. doi.org/10.1016/j.tics.2008.01.005
4. Verhaeghen, P. (2021). Mindfulness as attention training: meta-analyses on the links between attention performance and mindfulness interventions, long-term meditation practice, and trait mindfulness. Mindfulness. doi.org/10.1007/s12671-020-01532-1`
  },

  'pourquoi-mediter': {
    title: 'Pourquoi méditer ?',
    meta: 'L\'essentiel en 3 minutes',
    md: `La méditation de pleine conscience est étudiée en psychologie depuis le début des années 1980 [1]. Ses effets sont réels, mais modérés : ce n'est pas une solution miracle qui effacerait les problèmes [2].

### Prendre du recul sur ses réactions

Face à un événement stressant, on réagit souvent de façon automatique. La pleine conscience vise à laisser un espace pour remarquer ce qui se passe avant d'y répondre, et pouvoir choisir une action qui compte pour toi plutôt que de subir une réaction automatique. C'est ce que l'ACT appelle la flexibilité psychologique [3].

### Réduire la rumination

La rumination, le fait de tourner en boucle sur ses difficultés, prédit l'apparition d'épisodes dépressifs et de symptômes anxieux [4]. Méditer entraîne à observer ces pensées comme des événements mentaux passagers, plutôt que comme des vérités [3]. Dans la dépression, les interventions fondées sur la pleine conscience réduisent la rumination de façon modérée [5].

### Ce que montrent les études

- **Anxiété et humeur :** les programmes de pleine conscience ont un effet modéré sur l'anxiété et la dépression [2], et la MBCT réduit d'environ 30 % le risque de rechute dépressive [6].
- **Stress :** les preuves d'un effet sur le stress ressenti sont plus faibles [2].
- **Attention :** les effets sont faibles mais réels sur certaines composantes, comme le contrôle exécutif et l'attention soutenue [7, 8].

Ces programmes ne se sont pas montrés supérieurs aux autres traitements actifs [2] : la méditation est un appui, pas un substitut à un accompagnement quand on va mal.

Méditer, c'est s'exercer sur un coussin à ce que l'on voudrait pouvoir faire au quotidien : remarquer, puis choisir sa réponse.

### Sources
1. Kabat-Zinn, J. (1982). An outpatient program in behavioral medicine for chronic pain patients based on the practice of mindfulness meditation. General Hospital Psychiatry. doi.org/10.1016/0163-8343(82)90026-3
2. Goyal, M. et al. (2014). Meditation programs for psychological stress and well-being: a systematic review and meta-analysis. JAMA Internal Medicine. doi.org/10.1001/jamainternmed.2013.13018
3. Hayes, S. C. et al. (2006). Acceptance and Commitment Therapy: model, processes and outcomes. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2005.06.006
4. Nolen-Hoeksema, S. (2000). The role of rumination in depressive disorders and mixed anxiety/depressive symptoms. Journal of Abnormal Psychology. doi.org/10.1037/0021-843x.109.3.504
5. Perestelo-Pérez, L. et al. (2017). Mindfulness-based interventions for the treatment of depressive rumination: systematic review and meta-analysis. International Journal of Clinical and Health Psychology. doi.org/10.1016/j.ijchp.2017.07.004
6. Kuyken, W. et al. (2016). Efficacy of mindfulness-based cognitive therapy in prevention of depressive relapse: an individual patient data meta-analysis. JAMA Psychiatry. doi.org/10.1001/jamapsychiatry.2016.0076
7. Verhaeghen, P. (2021). Mindfulness as attention training: meta-analyses on the links between attention performance and mindfulness interventions, long-term meditation practice, and trait mindfulness. Mindfulness. doi.org/10.1007/s12671-020-01532-1
8. Sumantry, D. & Stewart, K. E. (2021). Meditation, mindfulness, and attention: a meta-analysis. Mindfulness. doi.org/10.1007/s12671-021-01593-w`
  },

  'posture': {
    title: 'Trouver sa posture',
    meta: 'Assis, allongé, en marchant · 2 min de lecture',
    md: `L'image de la personne méditant en position du lotus, d'une souplesse absolue, n'a rien d'une obligation. La posture sert un seul objectif : te permettre de rester attentif sans être gêné par ton corps.

### Le principe : l'équilibre entre détente et vigilance

Une bonne posture cherche un équilibre. Si tu remarques que tu t'assoupis allongé, essaie plutôt assis. À l'inverse, une posture trop rigide finit par tirer, et la gêne devient une distraction.

L'objectif est de trouver une position droite et alerte, sans effort excessif.

### Les points de repère pour s'installer

Que tu choisisses une chaise, un coussin ou un banc de méditation, quelques repères aident :

- **L'ancrage :** les pieds bien à plat sur le sol (ou les genoux posés sur le coussin), pour une base stable.
- **Le dos droit :** la colonne s'érige naturellement, en respectant sa courbure. Imagine un fil invisible qui tire doucement le sommet du crâne vers le plafond.
- **Les épaules relâchées :** elles s'abaissent, loin des oreilles.
- **Les mains au repos :** simplement posées sur les cuisses ou réunies au centre.

L'immobilité n'est pas une règle absolue. Si une douleur apparaît, ajuster ta posture, en le faisant en pleine conscience, fait partie de la pratique.`
  },

  'pensees': {
    title: 'Que faire des pensées ?',
    meta: 'Les laisser passer · 3 min de lecture',
    md: `« Je n'arrive pas à méditer, je n'arrive pas à faire le vide dans ma tête. » Si tu t'es déjà dit ça, tu n'es pas en échec : faire le vide n'est pas l'objectif.

L'esprit vagabonde près de la moitié du temps [1], et chercher à chasser une pensée la fait souvent revenir davantage [2]. L'objectif de la pleine conscience n'est pas de supprimer les pensées, mais de changer la relation que l'on entretient avec elles [3].

### La défusion cognitive : tu n'es pas tes pensées

En ACT (thérapie d'acceptation et d'engagement), on parle de défusion cognitive [3]. D'habitude, nous sommes « fusionnés » avec nos pensées : si l'esprit dit « je n'y arriverai pas », on le croit aussitôt.

La méditation permet de faire un pas de recul : regarder **nos** pensées, plutôt que de regarder le monde **à travers** elles. Une pensée devient un événement mental, comme un son ou une sensation. Dans des études expérimentales, une technique de défusion a réduit l'inconfort et la crédibilité de pensées négatives [4].

### La technique de l'étiquetage

Quand une pensée surgit pendant la pratique et détourne ton attention :

1. **L'accueillir :** ne lutte pas contre la distraction. Remarque simplement que l'esprit s'est égaré.
2. **L'étiqueter :** pose un mot neutre sur ce qui t'a distrait (« pensée », « souvenir », « planification »). Le but est de remarquer ce qui se passe, sans t'y perdre.
3. **Laisser passer :** ramène doucement ton attention vers ton point d'ancrage (la respiration ou le corps).

Le succès de la méditation ne se mesure pas à l'absence de pensées, mais au fait de s'en rendre compte pour revenir à l'instant présent.

### Sources
1. Killingsworth, M. A. & Gilbert, D. T. (2010). A wandering mind is an unhappy mind. Science. doi.org/10.1126/science.1192439
2. Wegner, D. M. et al. (1987). Paradoxical effects of thought suppression. Journal of Personality and Social Psychology. doi.org/10.1037/0022-3514.53.1.5
3. Hayes, S. C. et al. (2006). Acceptance and Commitment Therapy: model, processes and outcomes. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2005.06.006
4. Masuda, A. et al. (2004). Cognitive defusion and self-relevant negative thoughts. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2003.10.008`
  },

  'quotidien': {
    title: 'Méditer au quotidien',
    meta: 'Créer une habitude douce · 2 min de lecture',
    md: `Intégrer la méditation dans une vie déjà bien remplie peut sembler compliqué. Pour installer une habitude, mieux vaut miser sur la répétition que sur la durée : un comportement répété chaque jour dans un même contexte devient peu à peu automatique [1]. En méditation, les effets mesurés sur l'attention augmentent d'ailleurs avec le nombre de séances [2].

### Créer une micro-habitude

L'astuce consiste à associer la méditation à un moment qui existe déjà dans ta journée, toujours le même [1]. Décider à l'avance quand et où tu vas pratiquer aide aussi à passer à l'action [3] :

- Méditer 3 minutes juste après t'être brossé les dents.
- Lancer une séance courte une fois installé·e dans les transports.
- T'accorder 5 minutes de respiration avant d'allumer l'ordinateur au travail.

Cela prend du temps, de quelques semaines à plusieurs mois selon les personnes. Et si tu rates un jour, ce n'est pas grave : manquer une occasion ne compromet pas l'installation de l'habitude [1].

### La pratique informelle

La pleine conscience ne se limite pas aux séances formelles, les yeux fermés. La pratique informelle consiste à porter toute ton attention à une action habituelle :

- **Prendre une douche :** la température de l'eau, le bruit des gouttes, l'odeur du savon, au lieu de planifier ta journée.
- **Marcher :** le contact des pieds avec le sol à chaque pas.
- **Écouter :** être pleinement présent·e dans une conversation, sans préparer ta prochaine réponse.

Chaque instant de la journée offre une occasion de t'entraîner. Même un jour sans motivation, t'asseoir et prendre trois respirations conscientes, c'est déjà pratiquer.

### Sources
1. Lally, P. et al. (2010). How are habits formed: modelling habit formation in the real world. European Journal of Social Psychology. doi.org/10.1002/ejsp.674
2. Verhaeghen, P. (2021). Mindfulness as attention training: meta-analyses on the links between attention performance and mindfulness interventions, long-term meditation practice, and trait mindfulness. Mindfulness. doi.org/10.1007/s12671-020-01532-1
3. Gollwitzer, P. M. & Sheeran, P. (2006). Implementation intentions and goal achievement: a meta-analysis of effects and processes. Advances in Experimental Social Psychology. doi.org/10.1016/s0065-2601(06)38002-1`
  },

  // ── Fiches de psychoéducation, une par parcours (voir PARCOURS_ARTICLES) ──
  'anxiete-tcc': {
    title: "Comprendre et traverser l'anxiété avec la TCC",
    meta: 'Thérapie cognitivo-comportementale · 4 min de lecture',
    md: `On peut se représenter l'anxiété comme un système d'alarme : il aide le corps à repérer une menace et à réagir vite. Quand il se déclenche trop souvent, trop fort ou au mauvais moment, il peut devenir envahissant.

Dans la vie quotidienne, l'anxiété prend souvent la forme d'un cercle qui s'auto-entretient : une situation, une pensée ou une sensation déclenche l'alerte, le corps s'active, puis l'esprit interprète cette activation comme un signe de danger, ce qui augmente encore la peur [1].

Par exemple, si tu te dis « je vais perdre le contrôle », ton attention peut se fixer sur ton cœur qui bat plus vite ou ta respiration plus courte. Plus tu surveilles ces signaux, plus ils peuvent sembler inquiétants, et plus l'envie d'éviter la situation augmente.

### Le rôle de l'évitement
Sur le moment, l'évitement soulage. À long terme, il entretient la peur : il empêche de découvrir par l'expérience que la situation est supportable, ou moins menaçante que prévu [2, 3].

L'évitement peut prendre plusieurs formes : annuler une sortie, vérifier constamment que tout va bien, demander beaucoup de réassurance, préparer excessivement une situation. Ces comportements ne sont pas des « erreurs » : ce sont des tentatives sincères de se protéger. Mais plus ils prennent de place, plus ils réduisent ta liberté d'action.

### Les comportements de sécurité
Dans la TCC, on parle de comportements de sécurité : des gestes ou des stratégies qui donnent l'impression de contrôler l'anxiété, comme garder son téléphone à la main pendant tout un trajet ou relire dix fois un message. Ils soulagent sur le moment, mais ils empêchent de constater que ce que l'on redoute ne se produit pas, ce qui contribue à maintenir l'anxiété [2].

L'idée n'est pas de les supprimer brutalement, mais de les repérer, de comprendre à quoi ils servent, puis de voir lesquels entretiennent surtout la peur.

### L'exposition graduelle
L'exposition graduelle consiste à revenir progressivement vers ce qui est évité, en commençant par des situations inconfortables mais encore supportables. En répétant ces expositions, le cerveau apprend que ce qu'il redoutait ne se produit pas, ou que la montée d'anxiété est supportable [3, 4].

Ce qui compte n'est pas de voir la peur baisser pendant l'exercice : l'apprentissage peut avoir lieu même quand elle reste présente [3]. L'exposition aide surtout à pouvoir rester dans une situation sans devoir la fuir.

Face à un placebo, la TCC est modérément efficace dans les troubles anxieux ; les approches centrées sur l'exposition y ont montré des effets un peu plus grands, sans que la différence soit significative [5].

### Que faire quand l'anxiété monte
Tu peux revenir à des repères simples : sentir tes pieds au sol, relâcher les épaules, allonger l'expiration, nommer ce qui se passe. Deux d'entre eux sont étudiés : dans un essai de 2023, cinq minutes quotidiennes d'une respiration qui allonge l'expiration ont amélioré l'humeur et ralenti la respiration [6] ; et mettre des mots sur une émotion en atténue la réactivité [7].

L'objectif n'est pas de te convaincre que tout va bien, mais de réduire la lutte, puis de choisir la prochaine petite action utile.

Les thérapies fondées sur la pleine conscience, qui apprennent à observer les sensations sans les juger, ont un effet modéré sur l'anxiété [8].

### Retrouver du mouvement
Quand l'anxiété a pris beaucoup de place, les journées peuvent se rétrécir. La question n'est pas « comment ne plus jamais ressentir d'anxiété ? » mais « quelle petite action me rapproche de ce qui compte, malgré l'inconfort ? ». C'est la logique de l'action engagée en ACT [9] : un message à envoyer, une tâche lancée pendant deux minutes, une sortie très courte. Le but n'est pas la performance, mais la reprise de liberté.

### Ce qui aide au quotidien
Chez les personnes ayant un trouble anxieux, l'activité physique réduit les symptômes avec un effet modéré, d'après une méta-analyse d'essais contrôlés [10].

Tu peux aussi remarquer tes pensées anxieuses sans les traiter comme des faits : « j'ai la pensée que… ». Cette prise de distance, appelée défusion en ACT, a réduit l'inconfort et la crédibilité des pensées négatives dans des études expérimentales [9, 11].

Écrire ce qui se passe, ou distinguer ce qui relève d'un danger réel et d'une inquiétude anticipée, sont d'autres pistes que tu peux essayer.

### En pratique
La démarche TCC se résume souvent ainsi : comprendre le cercle anxieux, repérer ce qui l'entretient, puis reprendre petit à petit de l'espace dans les situations évitées.

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Clark, D. M. (1986). A cognitive approach to panic. Behaviour Research and Therapy. doi.org/10.1016/0005-7967(86)90011-2
2. Salkovskis, P. M. (1991). The importance of behaviour in the maintenance of anxiety and panic: a cognitive account. Behavioural Psychotherapy. doi.org/10.1017/s0141347300011472
3. Craske, M. G. et al. (2008). Optimizing inhibitory learning during exposure therapy. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2007.10.003
4. Craske, M. G. et al. (2014). Maximizing exposure therapy: an inhibitory learning approach. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2014.04.006
5. Carpenter, J. K. et al. (2018). Cognitive behavioral therapy for anxiety and related disorders: a meta-analysis of randomized placebo-controlled trials. Depression and Anxiety. doi.org/10.1002/da.22728
6. Balban, M. Y. et al. (2023). Brief structured respiration practices enhance mood and reduce physiological arousal. Cell Reports Medicine. doi.org/10.1016/j.xcrm.2022.100895
7. Torre, J. B. & Lieberman, M. D. (2018). Putting feelings into words: affect labeling as implicit emotion regulation. Emotion Review. doi.org/10.1177/1754073917742706
8. Hofmann, S. G. et al. (2010). The effect of mindfulness-based therapy on anxiety and depression: a meta-analytic review. Journal of Consulting and Clinical Psychology. doi.org/10.1037/a0018555
9. Hayes, S. C. et al. (2006). Acceptance and Commitment Therapy: model, processes and outcomes. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2005.06.006
10. Stubbs, B. et al. (2017). An examination of the anxiolytic effects of exercise for people with anxiety and stress-related disorders: a meta-analysis. Psychiatry Research. doi.org/10.1016/j.psychres.2016.12.020
11. Masuda, A. et al. (2004). Cognitive defusion and self-relevant negative thoughts. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2003.10.008`
  },

  'stress-mecanisme': {
    title: 'Le stress : mécanisme et régulation',
    meta: 'Mécanisme et régulation · 2 min de lecture',
    md: `Le stress est une réaction naturelle de ton corps, qui t'aide à faire face aux défis [1]. Ponctuel, il te mobilise ; installé dans la durée, il peut devenir pesant et épuisant [1].

### Utile ou épuisant : la mécanique du stress
Face à une menace, ton système nerveux déclenche des réponses de défense : se battre, fuir, ou se figer [2]. En une fraction de seconde, ton cœur s'accélère, ta respiration change et tes muscles se tendent. Ces réponses aiguës sont protectrices [1].

Quand cette activation se prolonge ou se répète sans phase de récupération, le coût pour l'organisme s'accumule : c'est ce que McEwen appelle la charge allostatique [1]. Selye décrivait déjà, chez l'animal, un syndrome en trois stades : une réaction d'alarme, une phase de résistance, puis l'épuisement [3].

Dans l'épuisement professionnel, la HAS décrit des manifestations d'installation progressive, parfois insidieuse : tensions musculaires, fatigue, troubles du sommeil, troubles digestifs, irritabilité [4]. Les repérer tôt permet d'en parler, à ton médecin ou à un psychologue.

### Leviers de régulation
L'ancrage consiste à ramener ton attention dans le moment présent : sentir le contact de tes pieds sur le sol, redresser le dos, observer ce qui t'entoure. Il s'inspire de la pleine conscience, dont les programmes ont un effet modéré sur l'anxiété ; leur effet sur le stress est moins bien établi [5].

La cohérence cardiaque consiste à respirer lentement, environ cinq secondes à l'inspiration et cinq à l'expiration. Respirer lentement augmente l'activité du nerf vague mesurée par la variabilité cardiaque, pendant la séance comme après un entraînement de plusieurs semaines [6]. Pratiqué avec un biofeedback, cet entraînement s'accompagne d'une nette baisse du stress et de l'anxiété rapportés [7].

Tu peux glisser ces courtes pauses dans ta journée, comme des moments de récupération.

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. McEwen, B. S. (1998). Protective and damaging effects of stress mediators. New England Journal of Medicine. doi.org/10.1056/nejm199801153380307
2. Roelofs, K. (2017). Freeze for action: neurobiological mechanisms in animal and human freezing. Philosophical Transactions of the Royal Society B. doi.org/10.1098/rstb.2016.0206
3. Selye, H. (1936). A syndrome produced by diverse nocuous agents. Nature. doi.org/10.1038/138032a0
4. Haute Autorité de santé (2017). Repérage et prise en charge cliniques du syndrome d'épuisement professionnel ou burnout, fiche mémo. has-sante.fr
5. Goyal, M. et al. (2014). Meditation programs for psychological stress and well-being: a systematic review and meta-analysis. JAMA Internal Medicine. doi.org/10.1001/jamainternmed.2013.13018
6. Laborde, S. et al. (2022). Effects of voluntary slow breathing on heart rate and heart rate variability: a systematic review and a meta-analysis. Neuroscience & Biobehavioral Reviews. doi.org/10.1016/j.neubiorev.2022.104711
7. Goessl, V. C. et al. (2017). The effect of heart rate variability biofeedback training on stress and anxiety: a meta-analysis. Psychological Medicine. doi.org/10.1017/s0033291717001003`
  },

  'sommeil-pleine-conscience': {
    title: 'Sommeil et pleine conscience',
    meta: 'Hygiène du sommeil · 3 min de lecture',
    md: `Le sommeil peut devenir fragile quand l'esprit reste en alerte. Plus on essaie de forcer l'endormissement, plus on reste mobilisé, ce qui rend le sommeil encore plus fuyant [1].

L'insomnie s'installe souvent dans un cercle : on dort mal, on s'inquiète de moins bien dormir, on surveille davantage son état, et cette vigilance augmente encore l'activation [2]. À force, la nuit peut devenir un moment d'attente et de frustration plutôt que de repos.

### Pourquoi le sommeil devient difficile
Le sommeil ne se commande pas directement. Dans l'insomnie, on observe un état d'hyperéveil, à la fois physiologique et mental, entretenu notamment par la tendance à s'inquiéter et à ruminer [3]. Les ruminations du soir et la surveillance de chaque sensation maintiennent cette vigilance [2].

### Le piège du contrôle
Quand le sommeil se fait attendre, le réflexe est de vouloir le provoquer : vérifier l'heure, se forcer à se détendre, calculer les heures restantes. Plus le sommeil devient un objet d'attention et d'effort, plus il peut devenir difficile à retrouver [1].

La thérapie cognitivo-comportementale de l'insomnie (TCC-I) est le traitement recommandé en première intention de l'insomnie chronique, y compris en ligne [4]. Elle aide justement à sortir de cette logique de lutte.

### Les repères du soir
Des horaires réguliers, moins d'écrans et de stimulation le soir, un environnement de sommeil stable font partie des repères classiques. Ils ne remplacent pas la TCC-I, recommandée en première intention quand l'insomnie est installée [4].

Le soir, tu peux aussi te ménager un temps de transition : un moment sans écran, un peu de lecture, une douche, une respiration lente.

### Pleine conscience et sommeil
Quand les pensées reviennent au moment de dormir, plutôt que de lutter contre elles, tu peux les remarquer, puis ramener doucement ton attention vers une ancre simple, comme la respiration ou les points de contact avec le lit.

Cette approche ne promet pas un endormissement immédiat. Dans un essai contrôlé, la méditation de pleine conscience s'est montrée une option de traitement envisageable de l'insomnie chronique [5], sans remplacer la TCC-I, qui reste le traitement de première intention [4].

### La respiration comme appui
Respirer lentement augmente l'activité du nerf vague, mesurable dès la fin d'une séance [6]. Il ne s'agit pas de réussir une respiration parfaite, ni de s'en servir pour forcer le sommeil : le souffle sert simplement de point d'ancrage.

### Ce qui entretient l'insomnie
Trois éléments entretiennent souvent le problème : la surveillance (observer sans cesse si l'on s'endort), la lutte (essayer de forcer le sommeil) et les inquiétudes à propos du sommeil lui-même [1, 2]. Les repérer peut aider à ne pas tout confondre avec un manque de volonté.

### Reprendre confiance la nuit
Dans l'insomnie, le lit peut finir par être associé à l'éveil plutôt qu'au repos [3]. Si l'attention part vers une inquiétude, tu peux la remarquer, la laisser passer, puis revenir à l'ancre choisie. Ce va-et-vient fait partie de l'entraînement : ce n'est pas un échec.

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Espie, C. A. et al. (2006). The attention-intention-effort pathway in the development of psychophysiologic insomnia: a theoretical review. Sleep Medicine Reviews. doi.org/10.1016/j.smrv.2006.03.002
2. Harvey, A. G. (2002). A cognitive model of insomnia. Behaviour Research and Therapy. doi.org/10.1016/s0005-7967(01)00061-4
3. Riemann, D. et al. (2010). The hyperarousal model of insomnia: a review of the concept and its evidence. Sleep Medicine Reviews. doi.org/10.1016/j.smrv.2009.04.002
4. Riemann, D. et al. (2023). The European Insomnia Guideline: an update on the diagnosis and treatment of insomnia 2023. Journal of Sleep Research. doi.org/10.1111/jsr.14035
5. Ong, J. C. et al. (2014). A randomized controlled trial of mindfulness meditation for chronic insomnia. Sleep. doi.org/10.5665/sleep.4010
6. Laborde, S. et al. (2022). Effects of voluntary slow breathing on heart rate and heart rate variability: a systematic review and a meta-analysis. Neuroscience & Biobehavioral Reviews. doi.org/10.1016/j.neubiorev.2022.104711`
  },

  'respiration-regulateur': {
    title: 'La respiration comme régulateur nerveux',
    meta: 'Régulation du système nerveux · 2 min de lecture',
    md: `Ta respiration est l'une des rares fonctions automatiques de ton corps que tu peux aussi conduire volontairement. La ralentir modifie l'activité de ton système nerveux autonome, de façon mesurable [1, 2].

### Ce que change une respiration lente
Ton système nerveux autonome règle des fonctions comme le rythme cardiaque. Le nerf vague en est une voie majeure : il relie ton cerveau à ton cœur et à d'autres organes.

Respirer lentement augmente l'activité vagale mesurée par la variabilité de la fréquence cardiaque, pendant la séance et après un entraînement régulier [2]. Chez des personnes en bonne santé, les techniques de respiration lente s'accompagnent d'un sentiment accru de détente et d'une baisse de l'anxiété rapportée [1]. Respirer par le ventre (respiration diaphragmatique) a aussi abaissé le cortisol et amélioré l'attention soutenue dans un essai [3].

Une méta-analyse des exercices respiratoires trouve un effet faible à modéré sur le stress, l'anxiété et l'humeur, tout en appelant à la prudence face à des études encore inégales [4].

### Trois techniques
**La cohérence cardiaque** : inspirer pendant cinq secondes, expirer pendant cinq secondes. Ce rythme lent vise à approcher la fréquence de résonance, à laquelle les oscillations du rythme cardiaque sont les plus amples ; cette fréquence varie d'une personne à l'autre [5].

**La respiration 4-7-8** : inspirer par le nez pendant 4 secondes, retenir le souffle 7 secondes, expirer par la bouche pendant 8 secondes. Elle a été peu étudiée : un petit essai chez de jeunes adultes en bonne santé a observé une amélioration de la variabilité cardiaque et de la tension artérielle [6].

**La respiration au carré** : inspirer 4 secondes, retenir 4 secondes, expirer 4 secondes, retenir 4 secondes à poumons vides. Elle faisait partie des exercices comparés dans un essai de 2023 : pratiqués cinq minutes par jour pendant un mois, les exercices respiratoires ont davantage amélioré l'humeur que la méditation de pleine conscience, et c'est celui qui allonge l'expiration (le soupir cyclique) qui a donné les résultats les plus nets [7].

### Quelques minutes par jour
Les essais utilisent souvent des séances courtes, comme cinq minutes par jour pendant un mois [7]. Tu n'as pas besoin de t'isoler une heure pour pratiquer.

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Zaccaro, A. et al. (2018). How breath-control can change your life: a systematic review on psycho-physiological correlates of slow breathing. Frontiers in Human Neuroscience. doi.org/10.3389/fnhum.2018.00353
2. Laborde, S. et al. (2022). Effects of voluntary slow breathing on heart rate and heart rate variability: a systematic review and a meta-analysis. Neuroscience & Biobehavioral Reviews. doi.org/10.1016/j.neubiorev.2022.104711
3. Ma, X. et al. (2017). The effect of diaphragmatic breathing on attention, negative affect and stress in healthy adults. Frontiers in Psychology. doi.org/10.3389/fpsyg.2017.00874
4. Fincham, G. W. et al. (2023). Effect of breathwork on stress and mental health: a meta-analysis of randomised-controlled trials. Scientific Reports. doi.org/10.1038/s41598-022-27247-y
5. Vaschillo, E. G., Vaschillo, B. & Lehrer, P. M. (2006). Characteristics of resonance in heart rate variability stimulated by biofeedback. Applied Psychophysiology and Biofeedback. doi.org/10.1007/s10484-006-9009-3
6. Vierra, J. et al. (2022). Effects of sleep deprivation and 4-7-8 breathing control on heart rate variability, blood pressure, blood glucose, and endothelial function in healthy young adults. Physiological Reports. doi.org/10.14814/phy2.15389
7. Balban, M. Y. et al. (2023). Brief structured respiration practices enhance mood and reduce physiological arousal. Cell Reports Medicine. doi.org/10.1016/j.xcrm.2022.100895`
  },

  'attention-entrainement': {
    title: "L'attention, ça s'entraîne",
    meta: 'Entraîner son attention · 2 min de lecture',
    md: `Ton esprit vagabonde souvent [1]. La méditation propose d'entraîner la façon dont tu remarques ce vagabondage et dont tu ramènes ton attention. Les études trouvent un effet réel sur certaines composantes de l'attention, modeste, et d'autant plus net que la pratique est régulière [2, 3].

### Le pilote automatique
L'esprit passe près de la moitié du temps à penser à autre chose qu'à ce qu'il fait [1]. On parle parfois de « pilote automatique » pour décrire ces moments où l'on agit sans y prêter attention.

Chez les personnes anxieuses, l'attention a en plus tendance à se porter vers ce qui évoque une menace : c'est un biais attentionnel bien établi, d'ampleur modérée, qu'on ne retrouve pas chez les personnes non anxieuses [4].

### Deux façons d'entraîner l'attention
La recherche distingue deux grandes formes de méditation [5] :
- **l'attention focalisée** : diriger volontairement ton attention sur un point d'appui, comme le souffle, et l'y ramener quand elle s'échappe ;
- **l'observation ouverte** : accueillir ce qui se présente, moment après moment, sans s'y accrocher.

Tu peux pratiquer de façon formelle, en t'asseyant quelques minutes pour observer ta respiration ou parcourir les sensations de ton corps, ou de façon informelle, en portant attention aux gestes d'une activité ordinaire : te brosser les dents, te doucher, manger.

### Ce que la recherche montre
À court terme, huit minutes de respiration en pleine conscience ont réduit les signes de vagabondage dans une tâche d'attention [6].

Sur la durée, deux méta-analyses récentes, fondées sur des tests objectifs de l'attention, trouvent des effets faibles mais significatifs : la méditation améliore surtout le contrôle exécutif (la capacité à inhiber une réponse automatique et à mettre à jour ce que l'on garde en tête), l'attention soutenue et la vigilance [2, 3]. Elle n'améliore pas toutes les composantes de l'attention [3]. Les effets sont plus nets avec la pratique de l'attention focalisée, et ils augmentent avec le nombre de séances [2].

Une méta-analyse plus ancienne, centrée sur les programmes de méditation et des mesures plus variées, n'avait pas trouvé de preuves suffisantes d'un effet sur l'attention [7]. Et les mécanismes cérébraux restent mal connus [8].

Le geste au cœur de la pratique, lui, est toujours le même : remarquer que l'esprit est parti, puis le ramener. Ce retour est l'exercice [5].

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Killingsworth, M. A. & Gilbert, D. T. (2010). A wandering mind is an unhappy mind. Science. doi.org/10.1126/science.1192439
2. Verhaeghen, P. (2021). Mindfulness as attention training: meta-analyses on the links between attention performance and mindfulness interventions, long-term meditation practice, and trait mindfulness. Mindfulness. doi.org/10.1007/s12671-020-01532-1
3. Sumantry, D. & Stewart, K. E. (2021). Meditation, mindfulness, and attention: a meta-analysis. Mindfulness. doi.org/10.1007/s12671-021-01593-w
4. Bar-Haim, Y. et al. (2007). Threat-related attentional bias in anxious and nonanxious individuals: a meta-analytic study. Psychological Bulletin. doi.org/10.1037/0033-2909.133.1.1
5. Lutz, A. et al. (2008). Attention regulation and monitoring in meditation. Trends in Cognitive Sciences. doi.org/10.1016/j.tics.2008.01.005
6. Mrazek, M. D., Smallwood, J. & Schooler, J. W. (2012). Mindfulness and mind-wandering: finding convergence through opposing constructs. Emotion. doi.org/10.1037/a0026678
7. Goyal, M. et al. (2014). Meditation programs for psychological stress and well-being: a systematic review and meta-analysis. JAMA Internal Medicine. doi.org/10.1001/jamainternmed.2013.13018
8. Tang, Y.-Y., Hölzel, B. K. & Posner, M. I. (2015). The neuroscience of mindfulness meditation. Nature Reviews Neuroscience. doi.org/10.1038/nrn3916`
  },

  'emotions-act': {
    title: 'Accueillir ses émotions sans les combattre',
    meta: "Thérapie d'acceptation et d'engagement · 2 min de lecture",
    md: `Face à une émotion difficile, le réflexe naturel est souvent de vouloir la chasser au plus vite. La thérapie d'acceptation et d'engagement (ACT) propose une autre voie : faire de la place à l'émotion plutôt que la combattre, pour pouvoir continuer à avancer vers ce qui compte [1].

### Le piège de la lutte contre soi-même
Quand une émotion désagréable surgit, la tentation est grande de la repousser ou de te distraire pour ne plus la sentir. Ce mécanisme naturel porte un nom : l'évitement expérientiel. Il joue un rôle dans de nombreuses difficultés psychologiques [2].

Le problème, c'est que cette lutte a un coût. Chercher à chasser une pensée la fait souvent revenir davantage [3]. Les personnes qui ont l'habitude de réprimer leurs émotions ressentent plus d'émotions négatives, pas moins [4].

### L'acceptation, une posture active
Accepter ne signifie ni se résigner, ni aimer ce que l'on ressent. C'est faire de la place à ton expérience intérieure telle qu'elle est, sans chercher à la modifier tout de suite [1].

Concrètement, tu peux observer ton émotion avec curiosité : où se loge-t-elle dans ton corps ? Quelle forme, quelle intensité a-t-elle ? Dans une étude auprès de personnes ayant un trouble anxieux ou de l'humeur, celles invitées à accepter leurs émotions pendant un film éprouvant ont ressenti moins d'émotions négatives ensuite que celles invitées à les réprimer [5].

### Avancer vers ce qui compte vraiment
L'objectif de l'ACT n'est pas de se sentir bien à tout prix, mais de pouvoir agir selon tes valeurs, même en présence d'une émotion inconfortable [1]. L'ACT est plus efficace que les soins habituels ou un placebo, et elle pourrait l'être autant que les psychothérapies établies dans l'anxiété et la dépression [6].

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Hayes, S. C. et al. (2006). Acceptance and Commitment Therapy: model, processes and outcomes. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2005.06.006
2. Hayes, S. C. et al. (1996). Experiential avoidance and behavioral disorders: a functional dimensional approach to diagnosis and treatment. Journal of Consulting and Clinical Psychology. doi.org/10.1037/0022-006x.64.6.1152
3. Wegner, D. M. et al. (1987). Paradoxical effects of thought suppression. Journal of Personality and Social Psychology. doi.org/10.1037/0022-3514.53.1.5
4. Gross, J. J. & John, O. P. (2003). Individual differences in two emotion regulation processes: implications for affect, relationships, and well-being. Journal of Personality and Social Psychology. doi.org/10.1037/0022-3514.85.2.348
5. Campbell-Sills, L. et al. (2006). Effects of suppression and acceptance on emotional responses of individuals with anxiety and mood disorders. Behaviour Research and Therapy. doi.org/10.1016/j.brat.2005.10.001
6. A-Tjak, J. G. L. et al. (2015). A meta-analysis of the efficacy of acceptance and commitment therapy for clinically relevant mental and physical health problems. Psychotherapy and Psychosomatics. doi.org/10.1159/000365764`
  },

  'colere-reguler': {
    title: 'Comprendre et réguler la colère',
    meta: 'Comprendre et réguler · 2 min de lecture',
    md: `La colère a souvent mauvaise réputation. C'est pourtant une émotion qui mérite d'être écoutée, à condition d'apprendre à l'exprimer sans déborder.

### Le message derrière la colère
La colère accompagne souvent le sentiment d'avoir subi un tort ou une injustice dont quelqu'un est responsable, même si aucune de ces conditions n'est indispensable pour qu'elle apparaisse [1]. L'écouter, c'est te demander ce qu'elle signale pour toi : une limite franchie, un besoin non respecté ?

Le problème n'est pas l'émotion elle-même, mais la manière d'y répondre. Ravaler sa colère a un coût : les personnes qui répriment habituellement leurs émotions ressentent davantage d'émotions négatives et ont des relations moins satisfaisantes [2]. Mais la « défouler » ne l'apaise pas non plus : dans une expérience, frapper un sac en ressassant l'offense a augmenté la colère et l'agressivité, davantage que ne rien faire [3].

### Repérer les signes avant-coureurs
Avant son pic, la colère s'annonce souvent dans le corps : mâchoires serrées, chaleur au visage, cœur qui s'accélère, voix qui monte. Les programmes de TCC pour la colère, dont l'efficacité est au moins modérée [4], apprennent à repérer ces signes et à prendre du recul avant de réagir. Pour la colère du moment, ce sont les techniques de relaxation qui ont montré le plus d'intérêt [5].

Quand tu repères ces signes, tu peux faire une courte pause : t'éloigner quelques minutes, respirer, attendre avant de répondre.

### L'affirmation de soi comme alternative
Entre taire sa colère et la laisser déborder, l'affirmation de soi propose une voie médiane : exprimer calmement ce que tu ressens et ce dont tu as besoin, sans agresser ni te dévaloriser. L'entraînement à l'affirmation de soi est une intervention étudiée, utile dans de nombreuses difficultés [6]. Une formule souvent utilisée consiste à nommer le fait observé, l'émotion ressentie, puis le besoin ou la demande.

Cette posture demande de l'entraînement. Elle vise à défendre tes limites tout en préservant tes relations.

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Kuppens, P. et al. (2003). The appraisal basis of anger: specificity, necessity and sufficiency of components. Emotion. doi.org/10.1037/1528-3542.3.3.254
2. Gross, J. J. & John, O. P. (2003). Individual differences in two emotion regulation processes: implications for affect, relationships, and well-being. Journal of Personality and Social Psychology. doi.org/10.1037/0022-3514.85.2.348
3. Bushman, B. J. (2002). Does venting anger feed or extinguish the flame? Catharsis, rumination, distraction, anger, and aggressive responding. Personality and Social Psychology Bulletin. doi.org/10.1177/0146167202289002
4. Lee, A. H. & DiGiuseppe, R. (2018). Anger and aggression treatments: a review of meta-analyses. Current Opinion in Psychology. doi.org/10.1016/j.copsyc.2017.04.004
5. Del Vecchio, T. & O'Leary, K. D. (2004). Effectiveness of anger treatments for specific anger problems: a meta-analytic review. Clinical Psychology Review. doi.org/10.1016/j.cpr.2003.09.006
6. Speed, B. C., Goldstein, B. L. & Goldfried, M. R. (2018). Assertiveness training: a forgotten evidence-based treatment. Clinical Psychology: Science and Practice. doi.org/10.1111/cpsp.12216`
  },

  'tristesse-activation': {
    title: "La tristesse et l'activation comportementale",
    meta: 'Activation comportementale · 2 min de lecture',
    md: `Quand la tristesse s'installe, le réflexe naturel est souvent de se retirer et d'attendre d'aller mieux pour reprendre une activité. L'activation comportementale propose l'inverse : agir, même un peu, avant de se sentir prêt. Dans la dépression, cette approche a fait ses preuves [1, 2].

### La spirale du retrait
Face à la tristesse, il est tentant de se replier : annuler une sortie, repousser un appel, rester au lit. Ce retrait soulage sur le moment, parce qu'il réduit l'effort. Mais il réduit aussi les occasions de plaisir, de lien et d'accomplissement, ce qui entretient la tristesse : c'est le modèle sur lequel repose l'activation comportementale [3].

### Agir avant d'aller mieux
L'activation comportementale renverse cette logique : plutôt que d'attendre la motivation, elle propose d'agir d'abord, en planifiant de petites actions choisies à l'avance [3]. Une marche de dix minutes, un message à un proche, une tâche simple.

Chez les adultes souffrant de dépression sévère, elle s'est montrée aussi efficace qu'un antidépresseur dans un essai contrôlé [2], et ses effets se maintiennent dans le temps presque autant que ceux de la thérapie cognitive [4].

### Des petits pas, sans pression
L'objectif n'est pas la performance ni de se forcer à être heureux, mais de réintroduire du mouvement dans ton quotidien, en commençant par des actions très accessibles.

Ces outils sont des supports de soutien. Si tu traverses une période difficile, consulter un·e psychologue ou ton médecin traitant reste la meilleure démarche. Si tu te sens en danger ou as des idées suicidaires, appelle le 3114 (24 h/24, gratuit). En cas d'urgence : 15 ou 112.

### Sources
1. Cuijpers, P., van Straten, A. & Warmerdam, L. (2007). Behavioral activation treatments of depression: a meta-analysis. Clinical Psychology Review. doi.org/10.1016/j.cpr.2006.11.001
2. Dimidjian, S. et al. (2006). Randomized trial of behavioral activation, cognitive therapy, and antidepressant medication in the acute treatment of adults with major depression. Journal of Consulting and Clinical Psychology. doi.org/10.1037/0022-006x.74.4.658
3. Dimidjian, S. et al. (2011). The origins and current status of behavioral activation treatments for depression. Annual Review of Clinical Psychology. doi.org/10.1146/annurev-clinpsy-032210-104535
4. Dobson, K. S. et al. (2008). Randomized trial of behavioral activation, cognitive therapy, and antidepressant medication in the prevention of relapse and recurrence in major depression. Journal of Consulting and Clinical Psychology. doi.org/10.1037/0022-006x.76.3.468`
  }
};

// Écran depuis lequel un article a été ouvert quand ce n'était pas Apprendre
// (ex. fiche Explorer) : permet à goBack() de revenir au bon endroit au lieu
// d'atterrir systématiquement sur Apprendre (bug remonté par César : ouvrir un
// article depuis Explorer puis revenir en arrière renvoyait vers Apprendre).
let articleOriginScreen = null;

function openArticle(slug) {
  const art = ARTICLES[slug];
  if (!art) return;
  // Permet d'ouvrir un article depuis un autre onglet (ex. fiche Explorer) :
  // on bascule sur l'onglet Apprendre avant d'afficher la sous-vue article,
  // en mémorisant l'onglet d'origine pour un retour cohérent.
  const guideActive = document.getElementById('guide').classList.contains('active');
  articleOriginScreen = guideActive ? null : SCREENS.find(s => document.getElementById(s).classList.contains('active'));
  if (!guideActive) showScreen('guide');
  document.getElementById('article-title').textContent = art.title;
  document.getElementById('article-meta').textContent = art.meta;
  document.getElementById('article-body').innerHTML = mdToHTML(art.md);
  showGuideView('article');
  if (articleOriginScreen) {
    const top = overlayStack[overlayStack.length - 1];
    if (top && top.name.startsWith('guide-')) {
      const origin = articleOriginScreen;
      top.closeFn = () => { articleOriginScreen = null; showScreen(origin); };
    }
  }
}

// Associe chaque parcours (et sous-groupe d'Émotions) à sa fiche de
// psychoéducation. Clé "Groupe::Sous-groupe" pour les sous-groupes.
const PARCOURS_ARTICLES = {
  'Anxiété': 'anxiete-tcc',
  'Sommeil': 'sommeil-pleine-conscience',
  'Respirer': 'respiration-regulateur',
  'Concentration': 'attention-entrainement',
  'Émotions': 'emotions-act',
  'Émotions::Stress': 'stress-mecanisme',
  'Émotions::Colère': 'colere-reguler',
  'Émotions::Tristesse': 'tristesse-activation'
};

// Illustrations vectorielles (page d'accueil/Explorer) par parcours, avec le
// recadrage approuvé par parcours et la hauteur de carte (rythme « masonry »).
const PARCOURS_ILLUS = {
  'Premiers pas':  { src: 'assets/illustrations/Illustrations site-01.webp', y: 10, h: 150 },
  'Émotions':      { src: 'assets/illustrations/Illustrations site-02.webp', y: 20, h: 205 },
  'Sommeil':       { src: 'assets/illustrations/Illustrations site-03.webp', y: 10, h: 175 },
  'Respirer':      { src: 'assets/illustrations/Illustrations site-04.webp', y: 20, h: 150 },
  'Anxiété':       { src: 'assets/illustrations/Illustrations site-05.webp', y: 0,  h: 195 },
  'Concentration': { src: 'assets/illustrations/Illustrations site-06.webp', y: 0,  h: 160 }
};

function groupSessionCount(group) {
  const sessions = group.sessions || (group.subgroups ? group.subgroups.flatMap(sg => sg.sessions) : []);
  return sessions.length;
}

// Grille « masonry » de l'Explorer, générée depuis le catalogue (compteurs
// toujours à jour, contrairement à des libellés codés en dur dans le HTML).
function renderExploreGrid() {
  const grid = document.getElementById('explore-parcours-grid');
  if (!grid || !CATALOG) return;
  grid.innerHTML = '';
  CATALOG.groups.forEach(group => {
    const illus = PARCOURS_ILLUS[group.name];
    if (!illus) return;
    const card = document.createElement('article');
    card.className = 'card path-card';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.setAttribute('aria-label', 'Parcours ' + group.name + ', voir les séances');
    card.style.minHeight = illus.h + 'px';
    card.onclick = () => openParcoursOverlay(group.name);
    const img = document.createElement('img');
    img.className = 'card-illustration';
    img.src = illus.src;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.style.objectPosition = 'center ' + illus.y + '%';
    const content = document.createElement('div');
    content.className = 'card-content';
    const h3 = document.createElement('h3');
    h3.textContent = group.name;
    const meta = document.createElement('p');
    meta.className = 'meta';
    meta.textContent = groupSessionCount(group) + ' séances';
    content.appendChild(h3);
    content.appendChild(meta);
    card.appendChild(img);
    card.appendChild(content);
    grid.appendChild(card);
  });
}

// Retire les accents pour une recherche tolérante ("meditation" trouve "méditation").
// Décompose en NFD (lettre + marque diacritique séparées) puis filtre les marques
// combinantes par code de caractère (768–879 = U+0300–U+036F) plutôt qu'une regex
// \uXXXX, plus fiable à travers les différentes couches de transport de texte.
function stripAccents(s) {
  return Array.from(s.normalize('NFD'))
    .filter(ch => { const c = ch.codePointAt(0); return c < 768 || c > 879; })
    .join('');
}

// Filtre texte de l'Explorer : recherche un parcours (carte masquée/affichée)
// et, si une requête est active, les séances par titre/description.
function searchExplore(value) {
  const query = stripAccents(value.trim().toLowerCase());
  const clearBtn = document.getElementById('explore-search-clear');
  if (clearBtn) clearBtn.classList.toggle('show', !!query);
  document.querySelectorAll('#explore-parcours-grid .path-card').forEach(card => {
    const name = stripAccents((card.querySelector('h3')?.textContent || '').toLowerCase());
    card.style.display = (!query || name.includes(query)) ? '' : 'none';
  });
  if (!query) { applyFilters(); return; }
  document.querySelectorAll('.session-list .session-card').forEach(card => {
    const hay = stripAccents((card.dataset.title + ' ' + (card.querySelector('.session-desc')?.textContent || '')).toLowerCase());
    card.style.display = hay.includes(query) ? '' : 'none';
  });
  updateFilterCount();
}

function clearExploreSearch() {
  const input = document.getElementById('explore-search-input');
  if (input) { input.value = ''; searchExplore(''); input.focus(); }
}

// Teaser de fiche (réutilise le style .article-hero déjà existant dans
// l'onglet Apprendre) : ouvre l'article complet dans le lecteur partagé.
function ficheTeaserHTML(slug) {
  const art = ARTICLES[slug];
  if (!art) return '';
  const lede = (art.md.split('\n\n')[0] || '').trim().replace(REF_RE, '');
  return '<div class="article-hero fiche-teaser" role="button" tabindex="0" aria-label="Lire : ' + art.title + '" onclick="openArticleFromParcours(\'' + slug + '\')">' +
    '<div class="article-hero-content">' +
    '<span class="article-hero-badge">Comprendre</span>' +
    '<h3>' + art.title + '</h3>' +
    '<p class="fiche-lede">' + lede + '</p>' +
    '<p class="article-hero-meta">' + art.meta + '</p>' +
    '</div></div>';
}

function openArticleFromParcours(slug) {
  // On NE ferme PAS la fiche parcours (pas de closeParcoursOverlay ici) :
  // elle reste ouverte, visible en dessous, pour que le swipe retour donne
  // un aperçu réel de la fiche pendant le glissement — pas juste le fond de
  // l'app. #guide-article passe par-dessus via .article-peek-parcours (voir
  // CSS), qui l'élève en overlay plein écran (z-index > la fiche parcours)
  // le temps que l'article est affiché.
  const groupName = document.getElementById('parcours-title').textContent;
  // handOverOverlay (pas releaseOverlay) : releaseOverlay lance un
  // history.back() asynchrone, or openArticle() qui suit enchaîne aussitôt
  // sur un history.pushState() avant que ce back() ait eu le temps de se
  // résoudre — les deux s'entrechoquaient et cassaient le bouton retour et
  // le swipe bord gauche pour un article ouvert depuis un parcours. Comme
  // pour l'enchaînement sheet voix → player, on réutilise l'entrée
  // d'historique du parcours au lieu d'en empiler une nouvelle.
  handOverOverlay('parcours');
  openArticle(slug);
  document.getElementById('guide-article').classList.add('article-peek-parcours');
  // openArticle() vient de régler la fermeture pour revenir à l'onglet
  // d'origine (Accueil/Explorer) — on la remplace : la fiche parcours n'a
  // jamais été fermée, juste retirer l'élévation de l'article suffit.
  const top = overlayStack[overlayStack.length - 1];
  if (top) {
    const origin = articleOriginScreen;
    top.closeFn = () => {
      articleOriginScreen = null;
      // showGuideView('comprendre') fait normalement ce ménage à la
      // fermeture d'un article — notre closeFn le court-circuite (on
      // remonte directement sur la fiche parcours déjà ouverte en dessous),
      // donc on le refait ici à la main. Sans ça, #guide-article restait
      // display:'' (visible) pour de bon : frontmostScreen() le retrouvait
      // ensuite comme "écran au premier plan" pour N'IMPORTE QUEL swipe
      // ailleurs dans l'app tant qu'aucun autre overlay .open+fixed n'était
      // présent, cassant le swipe sur des écrans sans rapport avec l'article.
      const article = document.getElementById('guide-article');
      if (article) {
        article.style.display = 'none';
        article.classList.remove('article-peek-parcours');
      }
      currentGuideView = 'comprendre';
      if (origin) showScreen(origin);
      // La fiche parcours n'a jamais été fermée (voir plus haut) donc pas
      // besoin de la rouvrir — mais handOverOverlay() l'avait retirée
      // d'overlayStack sans jamais l'y remettre : un swipe/retour suivant
      // ne trouvait plus rien à fermer et ne faisait plus rien, alors que
      // la fiche restait bien visible à l'écran. On la réenregistre donc
      // ici (juste la pile/l'historique, pas de re-rendu : le DOM est déjà
      // correct puisqu'il n'a jamais bougé).
      registerOverlay('parcours', closeParcoursOverlay);
    };
  }
}

// Vue détail d'un parcours : hero + fiche(s) de psychoéducation + séances
// réelles du catalogue (mêmes cartes que la liste complète, favoris inclus).
// ── PROGRAMMES JOUR PAR JOUR ──
// Un seul programme actif à la fois. Progression en localStorage (+ miroir
// natif). Soft-lock 1 jour/jour SANS pénalité de gap : le jour du moment se
// relance le lendemain, mais sauter des jours ne casse rien (pas de streak).
const PROGRAM_KEY = 'serein-program';
let programDayInProgress = null; // {programId, day} : séance lancée depuis un jour de programme

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c])); }
function getPrograms() { return (CATALOG && CATALOG.programs) || []; }
function findProgram(id) { return getPrograms().find(p => p.id === id) || null; }
function programToday() { return new Date().toLocaleDateString('fr-CA'); }

function getProgramState() {
  try { const s = JSON.parse(localStorage.getItem(PROGRAM_KEY) || 'null'); return (s && s.programId) ? s : null; }
  catch(e) { return null; }
}
function setProgramState(state) {
  try {
    if (state) localStorage.setItem(PROGRAM_KEY, JSON.stringify(state));
    else localStorage.removeItem(PROGRAM_KEY);
  } catch(e) {}
  mirrorToNative(PROGRAM_KEY);
  publierEtatWidget();
}
// Soft-lock : le jour du moment est lançable tant qu'aucun jour n'a été complété
// AUJOURD'HUI. Aucune pénalité de gap : sauter des jours ne verrouille rien.
function isProgramDayAvailable(state) { return !state.lastDate || state.lastDate !== programToday(); }

function enrollProgram(id) {
  if (!findProgram(id)) return;
  const existing = getProgramState();
  if (existing && existing.programId !== id && existing.doneCount > 0
      && !confirm('Changer de programme ? Ta progression actuelle sera remise à zéro.')) return;
  setProgramState({ programId: id, doneCount: 0, lastDate: null });
  renderProgramHomeCard();
  openProgramOverlay(id);
}
function restartProgram(id) {
  setProgramState({ programId: id, doneCount: 0, lastDate: null });
  renderProgramHomeCard();
  openProgramOverlay(id);
}

function launchProgramDay() {
  const state = getProgramState();
  if (!state) return;
  const p = findProgram(state.programId);
  if (!p || state.doneCount >= p.days.length || !isProgramDayAvailable(state)) return;
  const found = findSessionById(p.days[state.doneCount].sessionId);
  if (!found) return;
  const { session, group } = found;
  programDayInProgress = { programId: state.programId, day: state.doneCount, sessionId: session.id };
  openVoiceOverlay(session.id, session.title, group.name, session.duration + ' min', session.file, session.fileFem || false, group.artwork);
}

// Appelée depuis le handler `ended` du player quand la séance jouée venait d'un
// jour de programme. Avance d'un jour et pose la date du jour (soft-lock).
function completeProgramDay(jour = programDayInProgress, date = programToday()) {
  const state = getProgramState();
  if (!state || !jour || jour.programId !== state.programId || jour.day !== state.doneCount) return;
  const p = findProgram(state.programId);
  if (!p || state.doneCount >= p.days.length) return;
  // La séance terminée doit être celle du jour (les notes d'avant la 1.6 n'ont pas d'identifiant).
  if (jour.sessionId && p.days[state.doneCount].sessionId !== jour.sessionId) return;
  state.doneCount++;
  state.lastDate = date;
  setProgramState(state);
  renderProgramHomeCard();
  const ov = document.getElementById('program-overlay');
  if (ov && ov.classList.contains('open')) renderProgramOverlayContent(state.programId);
}

function dayRowHTML(day, title, kind) {
  const dot = kind === 'done'
    ? '<span class="pday-dot done"><svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></span>'
    : '<span class="pday-dot ' + kind + '"></span>';
  const lock = kind === 'locked' ? '<div class="pday-lock">Disponible demain</div>' : '';
  const dim = (kind === 'future' || kind === 'locked') ? ' dim' : '';
  return `<div class="pday${dim}">${dot}<div class="pday-txt"><div class="pday-num">Jour ${day}</div><div class="pday-title">${escapeHtml(title)}</div>${lock}</div></div>`;
}
function dayTodayHTML(day, title, intro) {
  return `<div class="pday-today"><div class="pday-today-row"><div class="pday-today-info"><div class="pday-today-eyebrow">Aujourd'hui · Jour ${day}</div><h3>${escapeHtml(title)}</h3><div class="pday-intro">${escapeHtml(intro || '')}</div></div><button class="pday-launch" onclick="launchProgramDay()">Lancer</button></div></div>`;
}
function dayTitleOf(sessionId) { const f = findSessionById(sessionId); return f ? f.session.title : ''; }

function renderProgramOverlayContent(programId) {
  const p = findProgram(programId);
  if (!p) return;
  const state = getProgramState();
  const enrolled = !!(state && state.programId === programId);
  const doneCount = enrolled ? state.doneCount : 0;
  const available = enrolled ? isProgramDayAvailable(state) : true;
  const total = p.days.length;

  document.getElementById('program-hero-img').src = p.artwork || '';
  document.getElementById('program-title').textContent = p.title;

  let html = '';
  if (!enrolled) {
    html += `<p class="program-intro">${escapeHtml(p.subtitle || '')}</p>`;
    if (p.note) html += `<p class="program-note">${escapeHtml(p.note)}</p>`;
    html += `<button class="btn btn-primary program-start" onclick="enrollProgram('${p.id}')">Commencer ce programme</button>`;
    html += '<div class="program-days">';
    p.days.forEach((d, i) => { html += dayRowHTML(i + 1, dayTitleOf(d.sessionId), 'future'); });
    html += '</div>';
  } else if (doneCount >= total) {
    html += `<div class="program-done"><div class="program-done-em"><svg class="icone" aria-hidden="true"><use href="#i-feuille"/></svg></div><h2>Programme terminé</h2><p>Tu as traversé les ${total} jours. Tu peux le recommencer quand tu veux, ou en choisir un autre.</p><button class="btn btn-ghost" onclick="restartProgram('${p.id}')">↩\uFE0E Recommencer</button></div>`;
  } else {
    html += `<div class="program-progress"><div class="program-progress-track"><div class="program-progress-fill" style="width:${doneCount / total * 100}%"></div></div><span class="program-progress-label">Jour ${doneCount + 1} sur ${total}</span></div>`;
    html += '<div class="program-days">';
    p.days.forEach((d, i) => {
      const day = i + 1, title = dayTitleOf(d.sessionId);
      if (day <= doneCount) html += dayRowHTML(day, title, 'done');
      else if (day === doneCount + 1) html += available ? dayTodayHTML(day, title, d.intro) : dayRowHTML(day, title, 'locked');
      else html += dayRowHTML(day, title, 'future');
    });
    html += '</div>';
  }
  document.getElementById('program-body').innerHTML = html;
}

function openProgramOverlay(programId) {
  if (!findProgram(programId)) return;
  renderProgramOverlayContent(programId);
  const ov = document.getElementById('program-overlay');
  if (!ov.classList.contains('open')) {
    ov.classList.add('open');
    document.body.style.overflow = 'hidden';
    registerOverlay('program', closeProgramOverlay);
  }
  window.scrollTo(0, 0);
}
function closeProgramOverlay() {
  document.getElementById('program-overlay').classList.remove('open');
  document.body.style.overflow = '';
}

// Carte "Ton programme" sur l'accueil (affichée seulement si un programme est actif).
function renderProgramHomeCard() {
  const wrap = document.getElementById('program-home-card');
  if (!wrap) return;
  const state = getProgramState();
  const p = state ? findProgram(state.programId) : null;
  if (!p) { wrap.style.display = 'none'; wrap.innerHTML = ''; return; }
  const total = p.days.length;
  const finished = state.doneCount >= total;
  const dayTitle = finished ? 'Programme terminé' : ('Jour ' + (state.doneCount + 1) + ' · ' + dayTitleOf(p.days[state.doneCount].sessionId));
  let dots = '';
  for (let i = 0; i < total; i++) dots += `<span class="${i < state.doneCount ? 'on' : ''}"></span>`;
  wrap.innerHTML = `<button class="program-hc" onclick="openProgramOverlay('${p.id}')">`
    + `<img class="program-hc-ill" src="${p.artwork}" alt="">`
    + `<div class="program-hc-txt"><div class="program-hc-eyebrow">Ton programme</div>`
    + `<div class="program-hc-title">${escapeHtml(dayTitle)}</div>`
    + `<div class="program-hc-dots">${dots}</div></div>`
    + `<span class="program-hc-go">›</span></button>`;
  wrap.style.display = 'block';
}

// Section "Programmes" en haut d'Explorer.
function renderProgramsSection() {
  const grid = document.getElementById('programs-grid');
  if (!grid) return;
  const programs = getPrograms();
  if (!programs.length) { grid.closest('.programs-section')?.style && (grid.closest('.programs-section').style.display = 'none'); return; }
  grid.innerHTML = programs.map(p =>
    `<button class="program-card" onclick="openProgramOverlay('${p.id}')">`
    + `<img src="${p.artwork}" alt="">`
    + `<div class="program-card-txt"><div class="program-card-eyebrow">${p.days.length} jours</div>`
    + `<div class="program-card-title">${escapeHtml(p.title)}</div>`
    + `<div class="program-card-sub">${escapeHtml(p.subtitle || '')}</div></div></button>`
  ).join('');
}

function openParcoursOverlay(groupName) {
  if (!CATALOG) return;
  const group = CATALOG.groups.find(g => g.name === groupName);
  if (!group) return;
  const illus = PARCOURS_ILLUS[groupName];
  const heroImg = document.getElementById('parcours-hero-img');
  heroImg.src = (illus && illus.src) || group.artwork || '';
  heroImg.style.objectPosition = 'center ' + (illus ? illus.y : 30) + '%';
  document.getElementById('parcours-title').textContent = groupName;

  const body = document.getElementById('parcours-body');
  body.innerHTML = '';

  const slug = PARCOURS_ARTICLES[groupName];
  if (slug) body.insertAdjacentHTML('beforeend', ficheTeaserHTML(slug));

  if (group.disclaimer) {
    const d = document.createElement('p');
    d.className = 'emotion-top-disclaimer';
    d.textContent = group.disclaimer;
    body.appendChild(d);
  }

  if (group.subgroups) {
    group.subgroups.forEach(sg => {
      const label = document.createElement('p');
      label.className = 'parcours-sub-label';
      label.textContent = sg.label;
      body.appendChild(label);
      const subSlug = PARCOURS_ARTICLES[groupName + '::' + sg.name];
      if (subSlug) body.insertAdjacentHTML('beforeend', ficheTeaserHTML(subSlug));
      sg.sessions.forEach(s => body.appendChild(makeSessionCard(s, group, sg.name, { dansParcours: true })));
    });
  } else {
    const label = document.createElement('p');
    label.className = 'parcours-sub-label';
    label.textContent = 'Les séances';
    body.appendChild(label);
    group.sessions.forEach(s => body.appendChild(makeSessionCard(s, group, null, { dansParcours: true })));
  }
  if (group.resources) body.appendChild(makeResourcesBlock(group.resources));

  updateSessionChecks();
  const ov = document.getElementById('parcours-overlay');
  ov.classList.add('open');
  document.body.style.overflow = 'hidden';
  registerOverlay('parcours', closeParcoursOverlay);
  window.scrollTo(0, 0);
}

function closeParcoursOverlay() {
  document.getElementById('parcours-overlay').classList.remove('open');
  document.body.style.overflow = '';
}

function toggleFaq(item) {
  const isOpen = item.classList.contains('open');
  document.querySelectorAll('.faq-item.open').forEach(i => {
    i.classList.remove('open');
    i.querySelector('.faq-question').setAttribute('aria-expanded', 'false');
  });
  if (!isOpen) {
    item.classList.add('open');
    item.querySelector('.faq-question').setAttribute('aria-expanded', 'true');
  }
}

// Données d'utilisation effacées par « Réinitialiser ma progression ». La
// politique de confidentialité y renvoie pour tout effacer : la liste doit
// couvrir tout ce que la pratique laisse sur l'appareil (test regles.test.js).
// Restent les réglages (voix, thème, texte, vitesse, volumes, ambiance,
// rappel, Wi-Fi) et les marqueurs « déjà proposé » (don, avis, rappel), pour
// ne pas resolliciter quelqu'un qui a déjà répondu.
// (Fonction et non constante : certaines clés sont déclarées plus bas dans le fichier.)
function clesDonneesUtilisation() {
  return [
  'serein-stats', 'serein-history', 'serein-feedback', 'serein-mood-log', 'serein-support-shown',
  RESUME_KEY, FIN_EN_ATTENTE_KEY, PROGRAM_KEY, 'serein-favoris', GUIDE_SESSION_KEY,
  DON_COUNT_KEY, REMINDER_REPORTE_KEY, STORE_REVIEW_A_DEMANDER_KEY, ERROR_LOG_KEY,
  ];
}

function confirmResetProgress() {
  if (!confirm('Réinitialiser toute ta progression ?\n\nCette action supprimera tes statistiques, ton historique, ta séance en cours, ton programme, tes favoris et tes réponses au guide. Tes réglages sont conservés. Elle est irréversible.')) return;
  try {
    clesDonneesUtilisation().forEach(k => localStorage.removeItem(k));
    NATIVE_MIRROR_KEYS.forEach(removeFromNative);
    publierEtatWidget(); // le widget repart de zéro lui aussi
  } catch(e) {}
  // Recharger plutôt que rafraîchir écran par écran : accueil, carte
  // « Reprendre », programme, favoris et pratique repartent tous de zéro.
  location.reload();
}

// ── ANNONCES AU LECTEUR D'ÉCRAN ──
// Ce qui change sans que le focus bouge. Vidée d'abord : un texte identique au
// précédent ne serait pas relu.
function annoncer(texte, zone = 'annonces') {
  const el = document.getElementById(zone);
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = texte; }, 50);
}

// ── GUIDE CHATBOT ──
// Chaque entrée = une recommandation principale + des alternatives.
// Deux durées seulement (« 5 minutes » / « 5 à 10 minutes ») : le catalogue
// n'a presque rien au-delà de 10 min. Une recommandation doit respecter la
// durée annoncée (test dans guide.test.js) ; remettre « Plus de 10 minutes »
// quand les séances longues existeront.
// Format : { main: { id, reason }, alts: [{ id, reason }] } — seul l'id de la
// séance est stocké : titre, fichier, durée, parcours et artwork sont résolus
// depuis le catalogue (sessions.json) au moment de l'affichage, ce qui évite
// toute dérive entre le guide et le catalogue.
const GUIDE_MAP = {
  'stress': {
    'court': {
      'corps':   { main: { id: 's6', reason: "Respirer lentement, au rythme de la cohérence cardiaque" }, alts: [{ id: 's5', reason: 'Un temps court, appuyé sur le souffle, quand ça monte' }] },
      'tete':    { main: { id: 's5', reason: 'Un temps court pour revenir au souffle quand ça tourne' }, alts: [{ id: 's16', reason: "Pour ancrer l'attention ici et maintenant" }] },
      'default': { main: { id: 's5', reason: "Un temps court pour t'appuyer sur ton souffle" }, alts: [{ id: 's16', reason: "Pour ancrer l'attention ici et maintenant" }] }
    },
    'moyen': {
      'corps':   { main: { id: 's4', reason: "Parcourir le corps et ses tensions, sans chercher à les chasser" }, alts: [{ id: 's6', reason: "Respirer lentement, au rythme de la cohérence cardiaque" }, { id: 's29', reason: "Porter attention aux tensions que le stress laisse dans le corps" }] },
      'tete':    { main: { id: 's6', reason: 'Respirer lentement, au rythme de la cohérence cardiaque' }, alts: [{ id: 's31', reason: "Prendre du recul quand tout semble urgent" }] },
      'default': { main: { id: 's6', reason: 'Respirer lentement, au rythme de la cohérence cardiaque' }, alts: [{ id: 's31', reason: "Prendre du recul quand tout semble urgent" }] }
    }
  },
  'anxiete': {
    'court': {
      'soudaine': { main: { id: 's11', reason: "Un ancrage par les sens, pour traverser la vague" }, alts: [{ id: 's25', reason: "Tes cinq sens comme points d'appui, même les yeux ouverts" }] },
      'fond':     { main: { id: 's16', reason: "Revenir à l'instant présent quand les pensées inquiètes tournent" }, alts: [{ id: 's11', reason: "Un ancrage sensoriel quand l'inquiétude insiste" }] },
      'default':  { main: { id: 's11', reason: "Un ancrage par les sens, pour traverser la vague" }, alts: [{ id: 's25', reason: "Tes cinq sens comme points d'appui, même les yeux ouverts" }] }
    },
    'moyen': {
      'soudaine': { main: { id: 's13', reason: "Un appui hors de toi, les sons, quand la vague monte" }, alts: [{ id: 's25', reason: "Tes cinq sens comme points d'appui, même les yeux ouverts" }, { id: 's24', reason: "Quand tu t'en sens capable : rester avec les sensations de la peur, sans les combattre" }] },
      'fond':     { main: { id: 's14', reason: "Regarder l'inquiétude comme une pensée, pas comme une urgence" }, alts: [{ id: 's12', reason: "Faire de la place à l'anxiété plutôt que lutter contre elle" }] },
      'default':  { main: { id: 's12', reason: "Faire de la place à l'anxiété plutôt que lutter contre elle" }, alts: [{ id: 's13', reason: "Un appui hors de toi quand l'esprit s'emballe" }] }
    }
  },
  // Sommeil : aucune promesse d'endormissement (voir CLAUDE.md), test à l'appui.
  'sommeil': {
    'court': {
      'precoucher': { main: { id: 's22', reason: "Observer le souffle sans rien lui demander, pour ralentir avant la nuit" }, alts: [{ id: 's2', reason: "Ne rien faire, sans objectif : une transition douce vers la nuit" }] },
      'nuit':       { main: { id: 's22', reason: "Revenir au souffle, sans chercher à te rendormir" }, alts: [{ id: 's2', reason: "Rester là, sans rien attendre de la nuit" }] },
      'matin':      { main: { id: 's16', reason: "Un ancrage simple pour démarrer la journée" }, alts: [{ id: 's6', reason: "Un rythme de souffle lent et régulier pour te mettre en route" }] },
      'default':    { main: { id: 's22', reason: "Observer le souffle sans rien lui demander, pour ralentir avant la nuit" }, alts: [{ id: 's2', reason: "Ne rien faire, sans objectif : une transition douce vers la nuit" }] }
    },
    'moyen': {
      'precoucher': { main: { id: 's7', reason: "Couper le fil de la journée avant d'aller au lit" }, alts: [{ id: 's20', reason: "Détendre le corps, sans chercher à t'endormir" }] },
      'nuit':       { main: { id: 's20', reason: "Relâcher le corps, que le sommeil revienne ou non" }, alts: [{ id: 's14', reason: "Si ce sont les pensées qui te tiennent éveillé·e" }] },
      'matin':      { main: { id: 's21', reason: "Émerger en douceur, à ton rythme" }, alts: [{ id: 's18', reason: "Un point d'appui à garder pour la journée" }] },
      'default':    { main: { id: 's7', reason: "Couper le fil de la journée avant d'aller au lit" }, alts: [{ id: 's20', reason: "Détendre le corps, sans chercher à t'endormir" }] }
    }
  },
  'fatigue': {
    'court': { 'default': { main: { id: 's16', reason: 'Court et doux, sans rien à réussir' }, alts: [{ id: 's1', reason: 'Une première pause simple dans la journée' }] } },
    'moyen': { 'default': { main: { id: 's17', reason: 'Une pause douce, sans te juger de manquer d\'énergie' }, alts: [{ id: 's4', reason: 'Parcourir le corps tel qu\'il est, sans rien lui demander' }, { id: 's45', reason: "Quand la fatigue ressemble plutôt à une perte d'élan" }] } }
  },
  'brouillard': {
    'court': { 'default': { main: { id: 's2', reason: "S'arrêter un moment, sans rien chercher à régler" }, alts: [{ id: 's16', reason: "Revenir au souffle quand tout semble flou" }] } },
    'moyen': { 'default': { main: { id: 's3', reason: "Prendre du recul sur le flux mental" }, alts: [{ id: 's32', reason: "Observer ce qui encombre l'esprit, une chose après l'autre" }, { id: 's45', reason: "Quand le brouillard ressemble plutôt à une perte d'envie" }] } }
  },
  'concentration': {
    'court': { 'default': { main: { id: 's16', reason: "Un ancrage court pour te mettre en route" }, alts: [{ id: 's23', reason: "La respiration au carré, comme point d'appui pour l'attention" }] } },
    'moyen': { 'default': { main: { id: 's15', reason: "Un temps pour te poser avant de te lancer" }, alts: [{ id: 's28', reason: "Entraîner l'attention à revenir quand elle s'échappe" }, { id: 's27', reason: "Faire une seule chose à la fois, pleinement" }, { id: 's33', reason: "Préparer un moment de travail concentré" }] } }
  },
  // Colère : à chaud (la vague est là) ou après coup (la scène se rejoue).
  'colere': {
    'court': {
      'chaud':   { main: { id: 's37', reason: "Laisser retomber la colère, sans la ravaler ni la ressasser" }, alts: [{ id: 's6', reason: "Un souffle lent et régulier comme point d'appui" }] },
      'rumine':  { main: { id: 's16', reason: "Revenir à l'instant présent quand la scène se rejoue" }, alts: [{ id: 's17', reason: "Un regard plus doux sur toi après la dispute" }] },
      'default': { main: { id: 's37', reason: "Laisser retomber la colère, sans la ravaler ni la ressasser" }, alts: [{ id: 's6', reason: "Un souffle lent et régulier comme point d'appui" }] }
    },
    'moyen': {
      'chaud':   { main: { id: 's44', reason: "Accueillir l'irritation et la laisser passer, sans la nourrir" }, alts: [{ id: 's37', reason: "Laisser retomber la colère, sans la ressasser" }] },
      'rumine':  { main: { id: 's14', reason: "Regarder la scène qui se rejoue comme une pensée, sans t'y accrocher" }, alts: [{ id: 's44', reason: "Accueillir l'agacement qui reste et le laisser passer" }, { id: 's26', reason: "Déposer la tension accumulée sur la journée" }] },
      'default': { main: { id: 's44', reason: "Accueillir l'irritation et la laisser passer, sans la nourrir" }, alts: [{ id: 's37', reason: "Laisser retomber la colère, sans la ressasser" }, { id: 's26', reason: "Déposer la tension et la colère accumulées sur la journée" }] }
    }
  },
  'tristesse': {
    'court': { 'default': { main: { id: 's17', reason: "Pour s'accompagner avec douceur dans les moments durs" }, alts: [{ id: 's22', reason: "Juste respirer, sans rien avoir à réparer" }] } },
    'moyen': { 'default': { main: { id: 's40', reason: "Traverser la tristesse ou la mauvaise humeur avec douceur" }, alts: [{ id: 's45', reason: "Pour les moments où tout semble terne" }] } }
  }
};

// ── Résolution des recommandations ──
// Le guide ne stocke que des ids : tout le reste vient du catalogue.
const GUIDE_EMOJIS = { 'Premiers pas': '🌱', 'Stress': '😮‍💨', 'Colère': '😤', 'Tristesse': '☁️', 'Émotions': '🌿', 'Sommeil': '🌙', 'Respirer': '🌬️', 'Anxiété': '🤍', 'Concentration': '🎯' };

function findSessionById(id) {
  if (!CATALOG) return null;
  for (const group of CATALOG.groups) {
    const lists = group.subgroups
      ? group.subgroups.map(sub => ({ sub, sessions: sub.sessions }))
      : [{ sub: null, sessions: group.sessions }];
    for (const { sub, sessions } of lists) {
      const session = sessions.find(s => s.id === id);
      if (session) return { session, group, sub };
    }
  }
  return null;
}

function recFromSession(session, group, sub, reason) {
  return {
    id: session.id,
    title: session.title,
    parcours: group.name,
    duration: session.duration + ' min',
    file: session.file,
    fileFem: session.fileFem || false,
    emoji: (sub && GUIDE_EMOJIS[sub.name]) || GUIDE_EMOJIS[group.name] || '🌿',
    artwork: group.artwork,
    reason
  };
}

function resolveRec(ref) {
  const found = findSessionById(ref.id);
  if (!found) {
    console.warn('[Serein guide] id introuvable dans le catalogue :', ref.id);
    return null;
  }
  return recFromSession(found.session, found.group, found.sub, ref.reason);
}

function resolveEntry(rawEntry) {
  const main = resolveRec(rawEntry.main);
  if (!main) return null;
  return { main, alts: (rawEntry.alts || []).map(resolveRec).filter(Boolean) };
}

let guideMood = null;
let guideDuration = null;
let guideContext = null;
let guideInitialized = false;

// Vérifie que toutes les combinaisons mood × duration sont bien couvertes
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  (function validateGuideMap() {
    const durations = ['court', 'moyen'];
    const warnings = [];
    for (const mood of Object.keys(GUIDE_MAP)) {
      for (const dur of durations) {
        if (!GUIDE_MAP[mood][dur]) {
          warnings.push(`GUIDE_MAP: combinaison manquante → ${mood} / ${dur}`);
          continue;
        }
        const entries = GUIDE_MAP[mood][dur];
        if (!entries.default && Object.keys(entries).length === 0) {
          warnings.push(`GUIDE_MAP: aucune entrée pour ${mood} / ${dur}`);
        }
        for (const ctxKey of Object.keys(entries)) {
          const e = entries[ctxKey];
          if (!e.main || !e.main.id) warnings.push(`GUIDE_MAP: pas de 'main.id' pour ${mood}/${dur}/${ctxKey}`);
          if (!e.alts) warnings.push(`GUIDE_MAP: pas de 'alts' pour ${mood}/${dur}/${ctxKey}`);
          else e.alts.forEach((a, i) => { if (!a.id) warnings.push(`GUIDE_MAP: alt ${i} sans id pour ${mood}/${dur}/${ctxKey}`); });
        }
      }
    }
    if (warnings.length) console.warn('[Serein] GUIDE_MAP validation:\n' + warnings.join('\n'));
  })();
}

let pendingGuideRec = null;

const GUIDE_SESSION_KEY = 'serein-guide-session';

function saveSessionSnapshot() {
  try {
    sessionStorage.setItem(GUIDE_SESSION_KEY, JSON.stringify({
      mood: guideMood, duration: guideDuration, context: guideContext,
      ts: Date.now()
    }));
  } catch(e) {}
}

function clearSessionSnapshot() {
  try { sessionStorage.removeItem(GUIDE_SESSION_KEY); } catch(e) {}
}

function getSessionSnapshot() {
  try {
    const raw = sessionStorage.getItem(GUIDE_SESSION_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (Date.now() - snap.ts > 5 * 60 * 1000) { clearSessionSnapshot(); return null; }
    return snap;
  } catch(e) { return null; }
}

// Fiche de psychoéducation proposée sous la recommandation, selon l'humeur.
// La fatigue n'a pas (encore) de fiche : rien n'est affiché.
const GUIDE_FICHES = {
  stress: 'stress-mecanisme', anxiete: 'anxiete-tcc', colere: 'colere-reguler',
  tristesse: 'tristesse-activation', sommeil: 'sommeil-pleine-conscience',
  concentration: 'attention-entrainement', brouillard: 'pensees'
};

function showGuideResult(entry) {
  const res = document.getElementById('guide-result');
  res.style.display = 'block';
  pendingGuideRec = entry;

  function makeCard(rec, isMain) {
    const id = isMain ? 'guide-launch-main' : 'guide-launch-alt-' + rec.title.replace(/\s/g,'');
    const card = document.createElement('div');
    card.className = 'guide-rec-card' + (isMain ? ' guide-rec-main' : ' guide-rec-alt');

    const header = document.createElement('div');
    header.className = 'guide-rec-header';

    const emoji = document.createElement('span');
    emoji.className = 'guide-rec-emoji';
    emoji.textContent = rec.emoji;

    const info = document.createElement('div');
    info.className = 'guide-rec-info';

    const title = document.createElement('div');
    title.className = 'guide-rec-title';
    title.textContent = rec.title;

    const meta = document.createElement('div');
    meta.className = 'guide-rec-meta';
    meta.textContent = rec.parcours + ' · ' + rec.duration;

    info.appendChild(title);
    info.appendChild(meta);
    header.appendChild(emoji);
    header.appendChild(info);

    const reason = document.createElement('p');
    reason.className = 'guide-rec-reason';
    reason.textContent = rec.reason;

    const btn = document.createElement('button');
    btn.className = 'btn ' + (isMain ? 'btn-primary' : 'btn-ghost') + ' guide-rec-btn';
    btn.dataset.id = id;
    btn.style.width = '100%';
    btn.textContent = '▶\uFE0E Lancer';
    btn.setAttribute('aria-label', 'Lancer ' + rec.title);
    btn.addEventListener('click', () => {
      openVoiceOverlay(rec.id, rec.title, rec.parcours, rec.duration, rec.file, rec.fileFem || false, rec.artwork);
    });

    card.appendChild(header);
    card.appendChild(reason);
    card.appendChild(btn);
    return card;
  }

  res.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'guide-result-wrap';

  const labelMain = document.createElement('p');
  labelMain.className = 'guide-result-label';
  labelMain.textContent = 'Ma suggestion';
  wrap.appendChild(labelMain);
  wrap.appendChild(makeCard(entry.main, true));

  if (entry.alts && entry.alts.length > 0) {
    const labelAlt = document.createElement('p');
    labelAlt.className = 'guide-result-label';
    labelAlt.style.marginTop = '.9rem';
    labelAlt.textContent = 'Aussi adapté';
    wrap.appendChild(labelAlt);
    entry.alts.forEach(alt => wrap.appendChild(makeCard(alt, false)));
  }

  // Retenue ici : guideMood est effacé quand on ferme le lecteur, et le lien
  // n'ouvrait alors plus rien après avoir écouté la séance recommandée.
  const slugFiche = GUIDE_FICHES[guideMood];
  const fiche = ARTICLES[slugFiche];
  if (fiche) {
    const labelFiche = document.createElement('p');
    labelFiche.className = 'guide-result-label';
    labelFiche.style.marginTop = '.9rem';
    labelFiche.textContent = 'Pour comprendre';
    wrap.appendChild(labelFiche);
    const lien = document.createElement('button');
    lien.className = 'guide-fiche';
    lien.textContent = '📖 ' + fiche.title;
    lien.setAttribute('aria-label', 'Lire la fiche : ' + fiche.title);
    lien.addEventListener('click', () => openArticle(slugFiche));
    wrap.appendChild(lien);
  }

  const restartBtn = document.createElement('button');
  restartBtn.className = 'guide-restart';
  restartBtn.textContent = '↩\uFE0E Recommencer';
  restartBtn.setAttribute('aria-label', 'Recommencer le guide');
  restartBtn.addEventListener('click', restartGuide);
  wrap.appendChild(restartBtn);

  res.appendChild(wrap);

  res.setAttribute('role', 'region');
  res.setAttribute('aria-label', prendreBulles() || 'Recommandation');
  focaliserGuide(res);
  res.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function restartGuide() {
  guideInitialized = false;
  guideMood = null;
  guideDuration = null;
  guideContext = null;
  clearSessionSnapshot();
  document.getElementById('guide-result').style.display = 'none';
  initGuide();
}

// ── Filtrage horaire ──
function getCurrentHour() {
  return new Date().getHours();
}

function isConcentrationBlocked() {
  const h = getCurrentHour();
  return h >= 22 || h < 6;
}

const HISTORY_KEY = 'serein-history';
const FEEDBACK_KEY = 'serein-feedback';

// Séances renommées : l'historique et les retours enregistrent les séances par
// leur titre (coches « déjà écoutée », progression des parcours, Ta pratique,
// guide). Sans cette conversion, renommer une séance effaçait ces traces chez
// tous ceux qui l'avaient écoutée. Ajouter ici tout futur renommage ; le
// harnais vérifie que chaque nouveau titre existe dans le catalogue.
const TITRES_RENOMMES = {
  'Sons & silence : endormissement profond': 'Sons & silence : laisser venir la nuit',
};

function migrerTitresRenommes() {
  for (const cle of [HISTORY_KEY, FEEDBACK_KEY]) {
    try {
      const liste = JSON.parse(localStorage.getItem(cle) || '[]');
      let change = false;
      for (const e of liste) {
        if (e && TITRES_RENOMMES[e.title]) { e.title = TITRES_RENOMMES[e.title]; change = true; }
      }
      if (change) {
        localStorage.setItem(cle, JSON.stringify(liste));
        if (cle === HISTORY_KEY) mirrorToNative(HISTORY_KEY);
      }
    } catch (e) {}
  }
}
const MOOD_LOG_KEY = 'serein-mood-log';
const SUPPORT_SHOWN_KEY = 'serein-support-shown';

// ── Validation : accueillir ce que la personne vient de dire avant d'enchaîner ──
const MOOD_VALIDATIONS = {
  stress: [
    "Le stress, c'est ton corps qui veut bien faire, un peu trop fort.",
    "Tu t'arrêtes un moment pour t'en occuper : on regarde ça ensemble."
  ],
  anxiete: [
    "L'anxiété est inconfortable, mais elle ne te met pas en danger.",
    "Tu as pris le temps de la remarquer : on part de là."
  ],
  colere: [
    "La colère est une information, pas un défaut.",
    "On peut lui faire un peu de place avant d'agir."
  ],
  tristesse: [
    "La tristesse a le droit d'être là.",
    "Elle n'a pas besoin d'être réparée pour mériter de l'attention."
  ],
  fatigue: [
    "La fatigue se respecte.",
    "Le repos est une forme de pratique à part entière."
  ],
  brouillard: [
    "Pas besoin de forcer pour commencer.",
    "On peut simplement ralentir un peu, sans chercher à tout démêler."
  ],
  sommeil: [
    "Le sommeil se prépare, il ne se force pas.",
    "On peut ralentir, sans rien attendre de la nuit."
  ],
  concentration: [
    "Quelques minutes pour rassembler ton attention avant de te lancer.",
    "Ton attention s'échappera sûrement : la ramener, c'est justement l'exercice."
  ]
};

function pickValidation(mood) {
  const pool = MOOD_VALIDATIONS[mood];
  return pool ? pool[Math.floor(Math.random() * pool.length)] : "OK, on va trouver ce qu'il te faut.";
}

// Journal local des humeurs choisies (30 jours) — sert uniquement au filet de
// sécurité ci-dessous, comme tout le reste : rien ne quitte l'appareil.
function recordMoodChoice(mood) {
  try {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const log = JSON.parse(localStorage.getItem(MOOD_LOG_KEY) || '[]').filter(e => e.ts > cutoff);
    log.push({ mood, ts: Date.now() });
    localStorage.setItem(MOOD_LOG_KEY, JSON.stringify(log));
  } catch(e) {}
}

// Filet de sécurité : si la tristesse (3+ fois sur 7 jours) ou l'anxiété
// (4+ fois) revient souvent, orienter doucement vers de vraies ressources —
// au plus une fois par semaine, toutes humeurs confondues.
const FILET_SECURITE = {
  tristesse: { seuil: 3, nom: 'la tristesse' },
  anxiete:   { seuil: 4, nom: "l'anxiété" }
};

function maybeOfferSupport() {
  const filet = FILET_SECURITE[guideMood];
  if (!filet) return;
  try {
    const week = 7 * 24 * 60 * 60 * 1000;
    if (Date.now() - parseInt(localStorage.getItem(SUPPORT_SHOWN_KEY) || '0', 10) < week) return;
    const log = JSON.parse(localStorage.getItem(MOOD_LOG_KEY) || '[]');
    if (log.filter(e => e.mood === guideMood && e.ts > Date.now() - week).length < filet.seuil) return;
    const emotions = CATALOG && CATALOG.groups.find(g => g.name === 'Émotions');
    if (!emotions || !emotions.resources) return;
    const wrap = document.querySelector('#guide-result .guide-result-wrap');
    if (!wrap) return;
    localStorage.setItem(SUPPORT_SHOWN_KEY, String(Date.now()));
    const note = document.createElement('div');
    note.className = 'guide-support-note';
    const p = document.createElement('p');
    p.textContent = "Je remarque que " + filet.nom + " revient souvent ces derniers temps. Une appli peut accompagner, mais elle ne remplace pas le fait d'en parler à quelqu'un. Si tu en ressens le besoin :";
    note.appendChild(p);
    note.appendChild(makeResourcesBlock(emotions.resources));
    wrap.insertBefore(note, wrap.querySelector('.guide-restart'));
  } catch(e) {}
}

function getRecentHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const all = JSON.parse(raw);
    const cutoff = Date.now() - 15 * 24 * 60 * 60 * 1000;
    return all.filter(e => e.ts > cutoff);
  } catch(e) { return []; }
}

// Écrit sur l'historique COMPLET, jamais sur la fenêtre de 15 jours renvoyée
// par getRecentHistory() : celle-ci ne sert qu'au guide (ne pas re-recommander
// du déjà-écouté). Réécrire le tableau filtré supprimait définitivement tout
// ce qui datait de plus de 15 jours à chaque séance terminée — or cet
// historique est partagé avec getListenedTitles(), donc les coches « déjà
// écoutée » et les compteurs de progression des parcours régressaient tout
// seuls (« 5/7 » qui retombe à « 1/7 » après trois semaines d'absence).
// La croissance est négligeable : {title, ts} par séance terminée.
function recordGuidePlay(title, quand = new Date()) {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const all = raw ? JSON.parse(raw) : [];
    all.push({ title, ts: quand.getTime() });
    localStorage.setItem(HISTORY_KEY, JSON.stringify(all));
    mirrorToNative('serein-history');
  } catch(e) {}
}

function applyHistoryToEntry(entry) {
  if (!entry) return entry;
  const history = getRecentHistory();
  const played = new Set(history.map(e => e.title));
  const result = { main: entry.main, alts: [...(entry.alts || [])] };
  if (played.has(result.main.title) && result.alts.length > 0) {
    const freshAltIdx = result.alts.findIndex(a => !played.has(a.title));
    if (freshAltIdx !== -1) {
      const fresh = result.alts[freshAltIdx];
      result.alts[freshAltIdx] = { ...result.main, reason: result.main.reason + ' (déjà écoutée récemment)' };
      result.main = fresh;
    }
  }
  return result;
}

// ── Q3 : questions contextuelles ──
const CONTEXT_QUESTIONS = {
  stress: {
    question: "Où tu le ressens le plus ?",
    choices: [
      { label: '💪 Dans le corps (tensions, mâchoire, épaules)', value: 'corps' },
      { label: '🧠 Dans la tête (pensées, ruminations)', value: 'tete' }
    ]
  },
  anxiete: {
    question: "C'est plutôt…",
    choices: [
      { label: '⚡ Une agitation soudaine', value: 'soudaine' },
      { label: '🌫 Un fond d\'inquiétude persistant', value: 'fond' }
    ]
  },
  colere: {
    question: "C'est plutôt…",
    choices: [
      { label: '🔥 À chaud, ça monte maintenant', value: 'chaud' },
      { label: '🔁 Après coup, ça tourne encore', value: 'rumine' }
    ]
  },
  sommeil: {
    question: 'Où en es-tu ?',
    choices: [
      { label: '🌙 Je me prépare à dormir', value: 'precoucher' },
      { label: '🌑 Je suis réveillé·e en pleine nuit', value: 'nuit' },
      { label: "☀️ C'est le matin", value: 'matin' }
    ]
  }
};

// Pleine nuit : de 1 h à 5 h (minuit et demi, c'est encore souvent l'heure du coucher).
function estPleineNuit() {
  const h = getCurrentHour();
  return h >= 1 && h < 5;
}

// Choix de contexte, dans l'ordre qui colle à l'heure : la nuit, « réveillé·e
// en pleine nuit » d'abord.
function choixDeContexte(mood) {
  const choix = [...CONTEXT_QUESTIONS[mood].choices];
  if (mood === 'sommeil' && estPleineNuit()) choix.unshift(...choix.splice(choix.findIndex(c => c.value === 'nuit'), 1));
  return choix;
}

function onContextChoice(value) {
  const contextLabels = {
    corps: 'Dans le corps', tete: 'Dans la tête',
    soudaine: 'Agitation soudaine', fond: "Fond d'inquiétude persistant",
    precoucher: 'Je me prépare à dormir', nuit: 'Réveillé·e en pleine nuit', matin: "C'est le matin",
    chaud: 'À chaud', rumine: 'Après coup, ça tourne encore'
  };
  guideContext = value;
  saveSessionSnapshot();
  addUserBubble(contextLabels[value] || value);
  clearChoices();
  askDuration();
}

async function askDuration() {
  await delay(400);
  addBotBubble('Combien de temps as-tu ?');
  await delay(400);
  addChoices([
    { label: '⚡ 5 minutes', value: 'court' },
    { label: '🌿 5 à 10 minutes', value: 'moyen' }
  ], onDurationChoice);
}

function saveFeedback(mood, duration, context, sessionTitle, rating) {
  try {
    const raw = localStorage.getItem(FEEDBACK_KEY);
    const all = raw ? JSON.parse(raw) : [];
    all.push({ mood, duration, context, title: sessionTitle, rating, ts: Date.now() });
    const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
    localStorage.setItem(FEEDBACK_KEY, JSON.stringify(all.filter(e => e.ts > cutoff)));
  } catch(e) {}
}

function getIntensityBias(mood, duration, context) {
  try {
    const raw = localStorage.getItem(FEEDBACK_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw);
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const relevant = all.filter(e =>
      e.mood === mood &&
      e.duration === duration &&
      (e.context === context || !context) &&
      e.ts > cutoff
    );
    // Déclenchement progressif : il faut au moins 3 retours pertinents ET au
    // moins 2 occurrences du même signal pour infléchir la recommandation.
    // Avant, 2 retours suffisaient avec un seuil à 50 % : un seul « trop
    // intense » accompagné d'un « bien » basculait déjà tout le résultat, sur
    // un signal beaucoup trop bruité pour ça.
    if (relevant.length < 3) return null;

    let intense = 0, doux = 0;
    for (const e of relevant) {
      if (e.rating === 'intense') intense++;
      else if (e.rating === 'doux') doux++;
    }
    // Signaux contradictoires à égalité : on ne tranche pas.
    if (intense === doux) return null;
    const total = relevant.length;
    if (intense >= 2 && intense / total >= 0.5) return 'softer';
    if (doux >= 2 && doux / total >= 0.5) return 'harder';
    return null;
  } catch(e) { return null; }
}

// Pratiques qui se tournent vers la difficulté (s'exposer aux sensations,
// accueillir l'émotion, observer les pensées), par opposition aux appuis
// (souffle, sens, sons, ancrage). C'est ce qui rend une séance « intense »,
// bien plus que sa durée : cinq minutes face aux sensations de la peur
// demandent davantage qu'un scan corporel de dix.
const SEANCES_EXIGEANTES = new Set(['s3', 's8', 's12', 's14', 's24', 's40', 's44']);
const estExigeante = rec => SEANCES_EXIGEANTES.has(rec.id);

// Applique le biais d'intensité : « trop intense » → un appui plutôt qu'une
// pratique exigeante (à défaut, la plus courte) ; « trop doux » → l'inverse.
function applyFeedbackToEntry(entry, mood, duration, context) {
  if (!entry) return entry;
  const bias = getIntensityBias(mood, duration, context);
  if (!bias || !entry.alts || entry.alts.length === 0) return entry;

  const main = entry.main;
  let cible = -1;
  if (bias === 'softer') {
    cible = estExigeante(main) ? entry.alts.findIndex(a => !estExigeante(a)) : -1;
    if (cible === -1) cible = entry.alts.findIndex(a => !estExigeante(a) && parseInt(a.duration) < parseInt(main.duration));
  } else if (bias === 'harder') {
    cible = estExigeante(main) ? -1 : entry.alts.findIndex(estExigeante);
    if (cible === -1) cible = entry.alts.findIndex(a => parseInt(a.duration) > parseInt(main.duration));
  }
  if (cible === -1) return entry;

  const alts = [...entry.alts];
  const promue = alts[cible];
  alts[cible] = { ...main, reason: main.reason + ' (ajustée selon tes retours)' };
  const note = bias === 'softer' ? ' (plus douce, selon tes retours)' : ' (plus soutenue, selon tes retours)';
  return { main: { ...promue, reason: promue.reason + note }, alts };
}

// Retour par séance : une séance précise jugée « trop intense » à répétition
// (≥ 2 fois sur 30 jours) est rétrogradée en alternative quand elle sort en principal.
function getIntenseTitles() {
  try {
    const raw = localStorage.getItem(FEEDBACK_KEY);
    if (!raw) return new Set();
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const counts = {};
    for (const e of JSON.parse(raw)) {
      if (e.rating === 'intense' && e.title && e.ts > cutoff) counts[e.title] = (counts[e.title] || 0) + 1;
    }
    return new Set(Object.keys(counts).filter(t => counts[t] >= 2));
  } catch(e) { return new Set(); }
}

function applyTitleFeedback(entry) {
  if (!entry || !entry.alts || entry.alts.length === 0) return entry;
  const intense = getIntenseTitles();
  if (!intense.has(entry.main.title)) return entry;
  const idx = entry.alts.findIndex(a => !intense.has(a.title));
  if (idx === -1) return entry;
  const promoted = entry.alts[idx];
  const alts = [...entry.alts];
  alts[idx] = { ...entry.main, reason: entry.main.reason + ' (tu l\'as souvent trouvée intense)' };
  return { main: { ...promoted, reason: promoted.reason + ' (plus adaptée, selon tes retours)' }, alts };
}

// Variété : si tout (principal + alternatives) a déjà été écouté récemment,
// pioche une séance fraîche du même thème directement dans le catalogue.
const MOOD_PARCOURS = {
  stress:        { group: 'Émotions', sub: 'Stress' },
  anxiete:       { group: 'Anxiété' },
  colere:        { group: 'Émotions', sub: 'Colère' },
  tristesse:     { group: 'Émotions', sub: 'Tristesse' },
  fatigue:       { group: 'Premiers pas' },
  brouillard:    { group: 'Concentration' },
  sommeil:       { group: 'Sommeil' },
  concentration: { group: 'Concentration' }
};

function applyCatalogVariety(entry, mood, duration) {
  if (!entry || !CATALOG) return entry;
  const played = new Set(getRecentHistory().map(e => e.title));
  if (![entry.main, ...entry.alts].every(r => played.has(r.title))) return entry;
  const target = MOOD_PARCOURS[mood];
  if (!target) return entry;
  const group = CATALOG.groups.find(g => g.name === target.group);
  if (!group) return entry;
  const sub = target.sub && group.subgroups ? group.subgroups.find(s => s.name === target.sub) : null;
  const pool = sub ? sub.sessions
    : (group.subgroups ? group.subgroups.flatMap(s => s.sessions) : group.sessions);
  // Même tranches que le guide (tests/guide.test.js) : jamais au-delà de la
  // durée choisie. Rien de neuf qui tienne ? On garde la recommandation, même
  // déjà écoutée, plutôt que de proposer 10 min à qui en a choisi 5.
  const [minMin, maxMin] = duration === 'court' ? [0, 6] : (duration === 'moyen' ? [5, 10] : [0, 99]);
  const inEntry = new Set([entry.main.title, ...entry.alts.map(a => a.title)]);
  const fresh = pool.find(s => !played.has(s.title) && !inEntry.has(s.title) && s.duration >= minMin && s.duration <= maxMin);
  if (!fresh) return entry;
  const rec = recFromSession(fresh, group, sub, 'Pour varier : une séance du même thème que tu n\'as pas encore écoutée');
  return { main: rec, alts: [entry.main, ...entry.alts].slice(0, 2) };
}

// Feedback en fin de séance — pour les séances guidées (contexte du guide)
// comme pour les séances lancées directement (mood/contexte inconnus).
function showCompletionFeedback() {
  const completeScreen = document.getElementById('complete-screen');
  if (!completeScreen) return;

  // Supprimer un feedback existant si déjà affiché
  const existing = document.getElementById('guide-feedback-wrap');
  if (existing) existing.remove();

  const wrap = document.createElement('div');
  wrap.id = 'guide-feedback-wrap';
  wrap.style.cssText = 'margin-top:1.25rem;display:flex;flex-direction:column;align-items:center;gap:.6rem;width:100%;';

  const label = document.createElement('p');
  label.textContent = 'Cette séance était…';
  label.style.cssText = 'font-size:.75rem;color:rgba(255,255,255,.45);text-transform:uppercase;letter-spacing:.08em;';
  wrap.appendChild(label);

  const btns = document.createElement('div');
  btns.style.cssText = 'display:flex;gap:.6rem;';

  const feedbacks = [
    { label: 'Trop intense', value: 'intense' },
    { label: 'C\'était bien', value: 'ok'      },
    { label: 'Trop doux',    value: 'doux'     },
  ];

  feedbacks.forEach(f => {
    const btn = document.createElement('button');
    btn.textContent = f.label;
    btn.setAttribute('aria-label', libelleLisible(f.label));
    btn.style.cssText = [
      'background:rgba(255,255,255,.1)',
      'border:1px solid rgba(255,255,255,.2)',
      'border-radius:999px',
      'color:rgba(255,255,255,.85)',
      'padding:.4rem .85rem',
      'font-size:.78rem',
      'cursor:pointer',
      'transition:all .18s',
    ].join(';');
    btn.addEventListener('click', () => {
      if (currentSession) {
        // Hors guide, mood/durée/contexte sont inconnus : le retour reste
        // rattaché au titre et nourrit les recommandations.
        saveFeedback(guideMood || null, guideDuration || null, guideContext || null, currentSession.title, f.value);
      }
      haptic('light');
      // Remplacer les boutons par un message de confirmation discret
      wrap.innerHTML = '';
      const thanks = document.createElement('p');
      thanks.textContent = 'Merci, j\'en tiens compte pour la prochaine fois.';
      thanks.style.cssText = 'font-size:.78rem;color:rgba(255,255,255,.4);font-style:italic;';
      wrap.appendChild(thanks);
    });
    btns.appendChild(btn);
  });

  wrap.appendChild(btns);

  // Insérer avant les boutons d'action existants
  const completeActions = completeScreen.querySelector('.complete-don') || completeScreen.querySelector('.complete-actions');
  if (completeActions) {
    completeScreen.insertBefore(wrap, completeActions);
  } else {
    completeScreen.appendChild(wrap);
  }
}


function launchObservationSession(cb) {
  // Lance la mini séance d'observation
  launchPlayer(
    'observation',
    "Prendre un instant pour s'observer",
    'Premiers pas',
    '2 min',
    "Prendre un instant pour s-observer.mp3",
    'masculine',
    'assets/illustrations/player-01.jpg'
  );

  // Flag pour bloquer showGuideFeedback sur cette séance spéciale
  const prevMood = guideMood;
  guideMood = null;

  const onEnded = async () => {
    audio.removeEventListener('ended', onEnded);
    // Pause quittée avant la fin : l'écouteur survivait et se déclenchait à
    // la fin de la séance suivante (lecteur refermé, question hors sujet).
    if (!currentSession || currentSession.id !== 'observation') return;
    guideMood = prevMood; // restaurer pour ne pas bloquer showGuideFeedback si besoin

    await delay(800);
    closePlayer();
    await delay(400);
    addBotBubble('Comment tu te sens après cette pause ?');
    await delay(600);
    addChoices([
      { label: '💪 Corps tendu, besoin de relâcher',   value: 'stress_corps' },
      { label: '🧠 Tête agitée, pensées qui tournent', value: 'stress_tete'  },
      { label: '😴 Fatigué·e, besoin de repos',        value: 'fatigue'      },
      { label: '🌿 Ça va, je n\'ai plus besoin',       value: 'done'         },
    ], async (v) => {
      clearChoices();

      if (v === 'done') {
        addUserBubble("Ça va, merci");
        await delay(400);
        addBotBubble('Parfait. Prends soin de toi 🌿');
        guideInitialized = false; // permet de relancer le guide proprement
        return;
      }

      const mapping = {
        stress_corps: { mood: 'stress',  context: 'corps' },
        stress_tete:  { mood: 'stress',  context: 'tete'  },
        fatigue:      { mood: 'fatigue', context: null     },
      };
      const { mood, context } = mapping[v];
      guideMood = mood;
      guideContext = context;

      const labels = {
        stress_corps: 'Corps tendu',
        stress_tete:  'Tête agitée',
        fatigue:      'Fatigué·e',
      };
      addUserBubble(labels[v]);
      askDuration();
    });
  };

  audio.addEventListener('ended', onEnded);
}

// ── Chips d'humeur de l'accueil ──
// Un tap ouvre le guide conversationnel avec la première réponse déjà donnée.
let pendingHomeMood = null;

function openGuideMood(value) {
  pendingHomeMood = value;
  guideInitialized = false; // repart sur une conversation propre
  showScreen('guide');
  showGuideView('chat');
}

// Concentration déconseillée la nuit : le chip suit la même règle que le chat.
function updateMoodChips() {
  const chip = document.getElementById('mood-chip-concentration');
  if (chip) chip.style.display = isConcentrationBlocked() ? 'none' : '';
}

async function initGuide() {
  if (guideInitialized) return;
  guideInitialized = true;
  conversationGuide++;
  prendreBulles();

  const win = document.getElementById('chat-window');
  const res = document.getElementById('guide-result');
  win.innerHTML = '';
  res.style.display = 'none';
  res.innerHTML = '';

  // Humeur pré-choisie depuis l'accueil : conversation neuve, pas de reprise
  if (pendingHomeMood) {
    guideMood = null;
    guideDuration = null;
    guideContext = null;
    clearSessionSnapshot();
    startFreshGuide();
    return;
  }

  // Reprendre une session interrompue (< 5 min) si elle existe
  const snap = getSessionSnapshot();
  if (snap && snap.mood) {
    guideMood = snap.mood;
    guideDuration = snap.duration;
    guideContext = snap.context;

    await delay(200);
    addBotBubble('On reprend là où on s\'était arrêtés 👋');
    await delay(400);
    addChoices([
      { label: '✓ Oui, continue', value: 'resume' },
      { label: '↩\uFE0E Recommencer', value: 'restart'  }
    ], async (v) => {
      clearChoices();
      if (v === 'resume') {
        addUserBubble('Oui, continue');
        // Interrompue avant d'avoir précisé (corps ou tête, à chaud…) : la
        // question est reposée, sinon la recommandation perdait cette nuance.
        if (CONTEXT_QUESTIONS[guideMood] && !guideContext) demanderContexte(guideMood);
        else askDuration();
      } else {
        addUserBubble('Recommencer');
        guideMood = null; guideDuration = null; guideContext = null;
        clearSessionSnapshot();
        await delay(400);
        startFreshGuide();
      }
    });
    return;
  }

  guideMood = null;
  guideDuration = null;
  guideContext = null;
  clearSessionSnapshot();
  startFreshGuide();
}

async function startFreshGuide() {
  const hour = getCurrentHour();
  const greeting = (hour >= 6 && hour < 12) ? 'Bonjour'
    : (hour >= 12 && hour < 18) ? 'Bon après-midi'
    : 'Bonsoir';

  await delay(200);
  addBotBubble(greeting + ' 👋 Comment tu te sens en ce moment ?');
  await delay(400);
  if (pendingHomeMood) {
    const mood = pendingHomeMood;
    pendingHomeMood = null;
    onMoodChoice(mood);
    return;
  }
  showMoodChoices();
}

function showMoodChoices() {
  const choices = [
    { label: '😮‍💨 Stressé·e',                 value: 'stress'        },
    { label: '😰 Anxieux·se',                 value: 'anxiete'       },
    { label: '😤 En colère / irritable',       value: 'colere'        },
    { label: '😔 Mauvaise humeur / tristesse', value: 'tristesse'     },
    { label: '😴 Fatigué·e',                  value: 'fatigue'       },
    { label: '😶 Brouillard mental',           value: 'brouillard'    },
    { label: '🌙 Difficultés à dormir',        value: 'sommeil'       },
    { label: '🎯 Besoin de concentration',     value: 'concentration' },
    { label: '🤷 Je ne sais pas vraiment',     value: 'unknown'       },
  ];

  if (isConcentrationBlocked()) {
    choices.find(c => c.value === 'concentration').disabled = true;
  }
  // En pleine nuit, « Difficultés à dormir » passe en tête : un toucher de
  // moins, et moins de lecture, pour quelqu'un de réveillé.
  if (estPleineNuit()) choices.unshift(...choices.splice(choices.findIndex(c => c.value === 'sommeil'), 1));

  addChoices(choices, onMoodChoice);
}


async function onMoodChoice(value) {
  const labels = {
    stress: 'Stressé·e', anxiete: 'Anxieux·se', fatigue: 'Fatigué·e',
    brouillard: 'Brouillard mental', sommeil: 'Difficultés à dormir',
    concentration: 'Besoin de concentration', unknown: 'Je ne sais pas vraiment',
    colere: 'En colère / irritable', tristesse: 'Mauvaise humeur / tristesse'
  };
  addUserBubble(labels[value] || value);
  clearChoices();

  // Mode "Je ne sais pas"
  if (value === 'unknown') {
    await delay(400);
    addBotBubble("Pas de problème. Je te propose une petite pause de 2 minutes pour t'observer, puis on reprend ensemble.");
    await delay(600);
    addChoices([
      { label: '▶\uFE0E Lancer la pause', value: 'launch_obs' },
      { label: '↩\uFE0E Choisir quand même', value: 'back'   }
    ], (v) => {
      clearChoices();
      if (v === 'launch_obs') {
        launchObservationSession();
      } else {
        guideInitialized = false;
        initGuide();
      }
    });
    return;
  }

  guideMood = value;
  saveSessionSnapshot();
  recordMoodChoice(value);

  // Bloquer Concentration après 22h
  if (value === 'concentration' && isConcentrationBlocked()) {
    await delay(400);
    addBotBubble("Il est tard : tu préfères peut-être quelque chose de plus doux avant la nuit ?");
    await delay(400);
    addChoices([
      { label: '🌙 Plutôt du sommeil',                            value: 'sommeil'              },
      { label: '😮‍💨 Me détendre',                                  value: 'stress'               },
      { label: '🎯 Non, je veux quand même concentration',         value: 'concentration_force'  }
    ], (v) => {
      if (v === 'concentration_force') {
        guideMood = 'concentration';
        addUserBubble('Je veux quand même concentration');
        clearChoices();
        askDuration();
      } else {
        onMoodChoice(v);
      }
    });
    return;
  }

  // Accueillir ce qui vient d'être dit avant d'enchaîner sur les questions
  await delay(450);
  addBotBubble(pickValidation(value));

  // Q2 contextuelle uniquement pour stress/anxiete/colere/sommeil — les autres moods
  // n'ont pas de sous-question car leur recommandation est uniforme quelle que
  // soit la nuance (ex: fatigue, brouillard, concentration, tristesse).
  if (CONTEXT_QUESTIONS[value]) demanderContexte(value);
  else askDuration();
}

async function demanderContexte(mood) {
  await delay(500);
  addBotBubble(CONTEXT_QUESTIONS[mood].question);
  await delay(400);
  addChoices(choixDeContexte(mood), onContextChoice);
}


async function showRestartError() {
  await delay(400);
  addBotBubble("Quelque chose s'est mal passé. On recommence ?");
  await delay(400);
  addChoices([{ label: '↩\uFE0E Recommencer', value: 'restart' }], () => { restartGuide(); });
}

async function onDurationChoice(value) {
  guideDuration = value;
  addUserBubble({ court: '5 minutes', moyen: '5 à 10 minutes' }[value]);
  clearChoices();

  const moodMap = GUIDE_MAP[guideMood];
  if (!moodMap) { showRestartError(); return; }
  const durationMap = moodMap[value];
  if (!durationMap) { showRestartError(); return; }

  const contextKey = guideContext && durationMap[guideContext] ? guideContext : 'default';
  const rawEntry = durationMap[contextKey];
  if (!rawEntry) { showRestartError(); return; }

  // Ids → séances du catalogue, puis personnalisation locale :
  // historique récent → variété catalogue → retours par séance → biais d'intensité
  const resolved = resolveEntry(rawEntry);
  if (!resolved) { showRestartError(); return; }
  let entry = applyHistoryToEntry(resolved);
  entry = applyCatalogVariety(entry, guideMood, guideDuration);
  entry = applyTitleFeedback(entry);
  entry = applyFeedbackToEntry(entry, guideMood, guideDuration, guideContext);

  await delay(400);
  addBotBubble('Voilà ce que je te recommande :');
  await delay(400);
  showGuideResult(entry);
  maybeOfferSupport();
}



// Chaque conversation du guide a son numéro. Une attente commencée dans une
// conversation remplacée entre-temps (« Recommencer », autre humeur choisie
// sur l'accueil) n'aboutit jamais : sa suite n'écrit donc rien dans la nouvelle.
let conversationGuide = 0;
function delay(ms) {
  const conversation = conversationGuide;
  return new Promise(r => setTimeout(() => { if (conversation === conversationGuide) r(); }, ms));
}

// Bulles pas encore lues par le lecteur d'écran. Répondre supprime le bouton
// touché : le focus va donc aux réponses suivantes, dont le groupe porte le
// texte des bulles. Sans réponse à donner (fin de conversation), annoncées.
let bullesALire = [];
let annonceBulles = null;

function prendreBulles() {
  clearTimeout(annonceBulles);
  const texte = bullesALire.join(' ').replace(/\p{Extended_Pictographic}\uFE0F?/gu, '').replace(/\s+/g, ' ').trim();
  bullesALire = [];
  return texte;
}

function focaliserGuide(el) {
  if (currentGuideView === 'chat' && !fenetreActive && document.getElementById('guide').classList.contains('active')) focaliser(el);
}

function addBotBubble(text) {
  bullesALire.push(text);
  clearTimeout(annonceBulles);
  annonceBulles = setTimeout(() => annoncer(prendreBulles()), 1500);
  const win = document.getElementById('chat-window');
  const row = document.createElement('div');
  row.className = 'chat-bot-row';
  const avatar = document.createElement('div');
  avatar.className = 'chat-bot-avatar';
  avatar.textContent = '🌿';
  const div = document.createElement('div');
  div.className = 'chat-bubble bot';
  div.textContent = text;
  row.appendChild(avatar);
  row.appendChild(div);
  win.appendChild(row);
  win.scrollTop = win.scrollHeight;
}

function addUserBubble(text) {
  prendreBulles();
  const win = document.getElementById('chat-window');
  const div = document.createElement('div');
  div.className = 'chat-bubble user'; div.textContent = text;
  win.appendChild(div); win.scrollTop = win.scrollHeight;
}

function addChoices(choices, cb) {
  const win = document.getElementById('chat-window');
  const wrap = document.createElement('div');
  wrap.className = 'chat-choices'; wrap.id = 'current-choices';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', prendreBulles() || 'Réponses possibles');
  choices.forEach(c => {
    const btn = document.createElement('button');
    btn.className = 'chat-choice'; btn.textContent = c.label;
    if (c.disabled) btn.disabled = true;
    btn.onclick = () => {
      wrap.querySelectorAll('.chat-choice').forEach(b => { b.disabled = true; });
      cb(c.value);
    };
    wrap.appendChild(btn);
  });
  win.appendChild(wrap); win.scrollTop = win.scrollHeight;
  focaliserGuide(wrap);
}

function clearChoices() {
  const el = document.getElementById('current-choices');
  if (el) el.remove();
}


// ════════════════════════════════════════════════════════════
// RESPIRATION GUIDÉE — feature autonome (overlay #breath-overlay)
// Portée de Serein TCC·ACT : cohérence 5-5, boîte 4-4-4-4, 4-7-8,
// cercle animé + anneau de progression, cloche aiguë à l'inspiration
// et grave à l'expiration (les paliers "Retiens" restent silencieux).
// ════════════════════════════════════════════════════════════
const breathBellInhale = new Audio(AUDIO_BASE_URL + "cloche.mp3");
const breathBellExhale = new Audio(AUDIO_BASE_URL + "clochegrave.mp3");

function breathPlayBell(which) {
  const el = which === "grave" ? breathBellExhale : breathBellInhale;
  if (!el) return;
  try { el.currentTime = 0; el.play().catch(function() {}); } catch(e) {}
}

const breathTechs = {
  coherence: { phases: [5, 5],          labels: ["Inspire", "Expire"],                   name: "Cohérence cardiaque" },
  box:       { phases: [4, 4, 4, 4],    labels: ["Inspire", "Retiens", "Expire", "Retiens"], name: "Respiration en boîte" },
  "478":     { phases: [4, 7, 8],       labels: ["Inspire", "Retiens", "Expire"],        name: "Technique 4-7-8" }
};
let breathActive = false;
let breathTech = "coherence";
let breathPhaseIdx = 0;
let breathSecondsLeft = 0;
let breathPhaseDuration = 0;
let breathCycles = 0;
let breathTimer = null;
let breathTargetSec = 0;   // 0 = séance libre (illimitée)
let breathStartTime = 0;
let breathCounted = false; // garde-fou : 1 seul incrément de stats par run
const BREATH_RING_CIRC = 2 * Math.PI * 100; // r=100 sur le cercle SVG
const BREATH_MIN_CYCLES = 4; // en deçà, trop court pour compter comme une séance

// Compte la respiration dans les stats (séances/minutes/jours), comme le
// minuteur libre (recordTimerCompletion). Pas d'historique ni de compteur de
// don : ce n'est pas une séance du catalogue.
function recordBreathCompletion(minutes) {
  try {
    enregistrerPratique(minutes);
  } catch(e) { console.warn('[Serein stats]', e); }
}

function breathFmt(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }

function setBreathRingProgress(fractionRemaining, instant) {
  const ring = document.getElementById("breathProgressRing");
  if (!ring) return;
  const offset = BREATH_RING_CIRC * (1 - fractionRemaining);
  if (instant) {
    ring.style.transition = "none";
    ring.style.strokeDashoffset = offset;
    ring.getBoundingClientRect(); // force le reflow avant de réactiver la transition
    ring.style.transition = "stroke-dashoffset 1s linear";
  } else {
    ring.style.strokeDashoffset = offset;
  }
}

function selectBreathTech(tech, el) {
  if (breathActive) stopBreathing();
  breathTech = tech;
  document.querySelectorAll(".breath-tab").forEach(function(b) { b.classList.remove("active"); b.setAttribute("aria-pressed", "false"); });
  el.classList.add("active");
  el.setAttribute("aria-pressed", "true");
  resetBreathCircle();
}

function selectBreathDuration(sec, el) {
  if (breathActive) stopBreathing();
  breathTargetSec = sec;
  document.querySelectorAll(".breath-dur").forEach(function(b) { b.classList.remove("active"); b.setAttribute("aria-pressed", "false"); });
  el.classList.add("active");
  el.setAttribute("aria-pressed", "true");
}

function toggleBreathing() { breathActive ? stopBreathing() : startBreathing(); }

function startBreathing() {
  breathActive = true;
  breathPhaseIdx = 0;
  breathCycles = 0;
  breathCounted = false;
  breathStartTime = Date.now();
  const btn = document.getElementById("breathBtn");
  btn.textContent = "Arrêter";
  libelleRespiration("Arrêter la respiration guidée");
  runBreathPhase();
}

function stopBreathing() {
  // Compte la séance si l'utilisateur a tenu un minimum de cycles (libre comme
  // minuté interrompu) : minutes = temps réellement écoulé.
  if (breathActive && !breathCounted && breathCycles >= BREATH_MIN_CYCLES) {
    recordBreathCompletion(Math.max(1, Math.round((Date.now() - breathStartTime) / 60000)));
    breathCounted = true;
  }
  breathActive = false;
  clearTimeout(breathTimer);
  const btn = document.getElementById("breathBtn");
  btn.textContent = "▶\uFE0E Commencer";
  libelleRespiration("Démarrer la respiration guidée");
  resetBreathCircle();
}

// Le cercle et le bouton font la même chose : même libellé.
function libelleRespiration(texte) {
  ["breathBtn", "breathCircle"].forEach(id => document.getElementById(id).setAttribute("aria-label", texte));
}

function resetBreathCircle() {
  const c = document.getElementById("breathCircle");
  if (!c) return;
  c.classList.remove("holding");
  c.style.transition = "transform 0.5s ease, box-shadow 0.5s ease";
  c.style.transform = "scale(0.72)";
  c.style.boxShadow = "0 0 0 0 rgba(147,201,172,0.2)";
  document.getElementById("breathPhaseText").textContent = "";
  document.getElementById("breathCountdown").textContent = "";
  document.getElementById("breathInfo").textContent = "";
  setBreathRingProgress(0, true);
}

function runBreathPhase() {
  if (!breathActive) return;
  const tech = breathTechs[breathTech];
  const duration = tech.phases[breathPhaseIdx];
  const label = tech.labels[breathPhaseIdx];
  const isInspire = label === "Inspire";
  const isExpire = label === "Expire";
  const isHold = !isInspire && !isExpire; // "Retiens" (boîte, 4-7-8)

  document.getElementById("breathPhaseText").textContent = label;
  annoncer(label, "breath-annonces"); // la phase, jamais le décompte

  // Cloche aiguë à l'inspiration, grave à l'expiration ; les paliers
  // "Retiens" restent silencieux (seule l'haptique les marque).
  if (isInspire) breathPlayBell("aigu");
  else if (isExpire) breathPlayBell("grave");

  const c = document.getElementById("breathCircle");
  if (isHold) {
    haptic("medium");
    const prevLabel = tech.labels[(breathPhaseIdx - 1 + tech.phases.length) % tech.phases.length];
    c.style.setProperty("--hold-base", prevLabel === "Inspire" ? 1 : 0.72);
    c.classList.add("holding");
  } else {
    haptic("light");
    c.classList.remove("holding");
    c.style.transition = "transform " + duration + "s ease-in-out, box-shadow " + duration + "s ease-in-out";
    if (isInspire) {
      c.style.transform = "scale(1)";
      c.style.boxShadow = "0 0 50px 16px rgba(147,201,172,0.18)";
    } else {
      c.style.transform = "scale(0.72)";
      c.style.boxShadow = "0 0 0 0 rgba(147,201,172,0.2)";
    }
  }

  breathPhaseDuration = duration;
  breathSecondsLeft = duration;
  setBreathRingProgress(1, true);
  tickBreath();
}

function tickBreath() {
  if (!breathActive) return;
  if (breathSecondsLeft <= 0) { advanceBreathPhase(); return; }
  document.getElementById("breathCountdown").textContent = breathSecondsLeft;
  setBreathRingProgress(breathSecondsLeft / breathPhaseDuration, false);
  if (breathTargetSec > 0) {
    const remaining = breathTargetSec - (Date.now() - breathStartTime) / 1000;
    document.getElementById("breathInfo").textContent = breathFmt(remaining) + " restantes";
  }
  breathSecondsLeft--;
  breathTimer = setTimeout(tickBreath, 1000);
}

function advanceBreathPhase() {
  if (!breathActive) return;
  const tech = breathTechs[breathTech];
  breathPhaseIdx = (breathPhaseIdx + 1) % tech.phases.length;
  if (breathPhaseIdx === 0) { // fin d'un cycle complet (on termine sur une expiration)
    breathCycles++;
    if (breathTargetSec > 0) {
      const elapsed = (Date.now() - breathStartTime) / 1000;
      if (elapsed >= breathTargetSec) { finishBreathSession(); return; }
    } else {
      document.getElementById("breathInfo").textContent = breathCycles === 1 ? "1 cycle complété" : breathCycles + " cycles complétés";
    }
  }
  runBreathPhase();
}

function finishBreathSession() {
  breathActive = false;
  clearTimeout(breathTimer);
  // Séance minutée menée à terme : on compte la durée cible visée.
  if (!breathCounted) { recordBreathCompletion(Math.round(breathTargetSec / 60)); breathCounted = true; }
  haptic("success");
  const c = document.getElementById("breathCircle");
  c.classList.remove("holding");
  c.style.transition = "transform 0.6s ease, box-shadow 0.6s ease";
  c.style.transform = "scale(0.82)";
  c.style.boxShadow = "0 0 40px 12px rgba(147,201,172,0.2)";
  document.getElementById("breathPhaseText").innerHTML = "Séance<br>terminée";
  document.getElementById("breathCountdown").textContent = "";
  document.getElementById("breathInfo").textContent = "Bravo, tu as pris ce temps pour toi.";
  annoncer("Séance terminée. Bravo, tu as pris ce temps pour toi.", "breath-annonces");
  setBreathRingProgress(1, true);
  const btn = document.getElementById("breathBtn");
  btn.textContent = "▶\uFE0E Recommencer";
  libelleRespiration("Recommencer la respiration guidée");
}

function openBreathing() {
  const ov = document.getElementById("breath-overlay");
  if (!ov) return;
  ov.classList.add("open");
  document.body.style.overflow = "hidden";
  resetBreathCircle();
  registerOverlay("breath", closeBreathing);
}

function closeBreathing() {
  if (breathActive) stopBreathing();
  const ov = document.getElementById("breath-overlay");
  if (ov) ov.classList.remove("open");
  document.body.style.overflow = "";
  releaseOverlay("breath");
}

// ── MINUTEUR LIBRE ──
const bell = new Audio(AUDIO_BASE_URL + 'cloche.mp3');

function playBell() {
  if (localStorage.getItem('serein-bells') !== 'true') return;
  bell.currentTime = 0;
  bell.play().catch(() => {});
}

function openTimerSheet() {
  document.getElementById('timer-sheet-backdrop').classList.add('open');
  registerOverlay('timer-sheet', () => document.getElementById('timer-sheet-backdrop').classList.remove('open'));
}

function closeTimerSheet() {
  document.getElementById('timer-sheet-backdrop').classList.remove('open');
  releaseOverlay('timer-sheet');
}

let timerComptabilise = false;     // la pratique de ce minuteur est déjà comptée
let timerFinTimeout = null;        // affichage différé de l'écran de fin (annulé à la fermeture)
let minuteurNuit = false;          // lancé par « Rester encore » après une fin de nuit
const MINUTEUR_MINUTES_COMPTEES = 2;

function startTimer(minutes) {
  haptic('light');
  timerComptabilise = false;
  minuteurNuit = false;
  // Fermeture visuelle de la sheet ; son entrée d'historique passe au player
  document.getElementById('timer-sheet-backdrop').classList.remove('open');
  handOverOverlay('timer-sheet');
  timerTotalSeconds = minutes * 60;
  timerSecondsLeft = timerTotalSeconds;
  timerRunning = false;

  const playerEl = document.getElementById('player-screen');
  playerEl.dataset.parcours = 'timer';
  document.getElementById('player-bg').style.backgroundImage = '';

  document.getElementById('player-artwork-wrap').style.display = 'none';
  document.getElementById('timer-display').style.display = 'flex';
  document.getElementById('player-progress').style.display = 'none';

  document.getElementById('player-title').textContent = 'Minuteur libre';
  document.getElementById('player-meta').textContent = minutes + ' min · Méditation silencieuse';
  document.getElementById('player-voice-tag').style.display = 'none';
  document.getElementById('audio-loading').textContent = '';

  setupMediaSession('Minuteur libre', minutes + ' min · Méditation silencieuse', window.location.origin + '/assets/logo-serein.png');

  updateTimerDisplay();

  document.getElementById('complete-screen').classList.remove('visible');
  document.getElementById('player-main').classList.remove('hidden');
  document.getElementById('player-main').style.display = 'flex';

  openPlayerScreen();

  timerElapsedBeforePause = 0;

  const timerEngine = document.getElementById('timer-engine');
  appliquerAmbianceParDefaut();
  timerEngine.src = AUDIO_BASE_URL + 'timer-' + minutes + 'min.mp3';
  timerEngine.load();
  // Le MP3 démarre avec la cloche intégrée — pas de bell.play() séparé.
  // Si le fichier est absent on replie sur AudioContext + cloche seule.
  timerEngine.play().catch(() => {
    bell.currentTime = 0;
    bell.play().catch(() => {});
    startSilentSession();
  });

  timerStartTimeout = setTimeout(() => {
    timerStartTimeout = null;
    timerRunning = true;
    timerStartTimestamp = Date.now();
    updatePlayIcon(true);
    timerInterval = setInterval(timerTick, 1000);
  }, 1500);
}

// Les MP3 du minuteur (timer-Nmin.mp3) portent leurs deux cloches : au
// début, et ~6,2 s avant la fin du fichier (mesuré sur 5 et 20 min). Le
// décompte suit l'horloge du fichier et arrive à 0:00 sur cette cloche ; l'app
// n'en joue plus une deuxième (elle sonnait ~8 s après celle du fichier,
// alors que l'écran affichait encore 0:08 au moment de la première).
const MINUTEUR_CLOCHE_FIN_AVANCE = 6.2;

// Le MP3 du minuteur joue-t-il ? (sinon : repli sur une session silencieuse
// AudioContext, décomptée à l'horloge murale, avec la cloche jouée par l'app)
function minuteurSurMp3() {
  const engine = document.getElementById('timer-engine');
  return !timerAudioCtx && engine && typeof engine.duration === 'number' && isFinite(engine.duration) && engine.duration > MINUTEUR_CLOCHE_FIN_AVANCE;
}

// Secondes de pratique écoulées depuis la cloche de départ.
function minuteurEcoule() {
  if (minuteurSurMp3()) return document.getElementById('timer-engine').currentTime;
  return (timerElapsedBeforePause + (timerRunning ? Date.now() - timerStartTimestamp : 0)) / 1000;
}

function timerTick() {
  if (!timerRunning) return;
  const surMp3 = minuteurSurMp3();
  let fini;
  if (surMp3) {
    const engine = document.getElementById('timer-engine');
    const cloche = engine.duration - MINUTEUR_CLOCHE_FIN_AVANCE;
    const avance = Math.min(1, engine.currentTime / cloche);
    timerSecondsLeft = Math.max(0, Math.ceil(timerTotalSeconds * (1 - avance)));
    fini = engine.currentTime >= cloche;
    if (fini) timerSecondsLeft = 0;
  } else {
    const elapsed = timerElapsedBeforePause + (Date.now() - timerStartTimestamp);
    timerSecondsLeft = Math.max(0, timerTotalSeconds - Math.floor(elapsed / 1000));
    fini = timerSecondsLeft <= 0;
  }
  updateTimerDisplay();
  if (fini) {
    clearInterval(timerInterval);
    timerRunning = false;
    updatePlayIcon(false);
    haptic('success');
    if (!surMp3) { bell.currentTime = 0; bell.play().catch(() => {}); }
    // Comptée dès la cloche, une seule fois : fermer pendant les 2,5 s qui
    // suivent comptait sinon la pratique « écourtée » puis la pratique entière.
    recordTimerCompletion();
    timerFinTimeout = setTimeout(() => {
      timerFinTimeout = null;
      document.getElementById('player-main').style.display = 'none';
      document.getElementById('player-main').classList.add('hidden');
      document.getElementById('complete-screen').classList.add('visible');
      document.getElementById('complete-title').textContent = 'Minuteur libre · ' + (timerTotalSeconds / 60) + ' min';
      // Rien d'une séance guidée précédente ne doit rester sur cet écran.
      const retour = document.getElementById('guide-feedback-wrap');
      if (retour) retour.remove();
      preparerSuiteFin(null);
      // Fin de nuit : comme pour une séance guidée (pas de question ici de toute façon).
      const nuit = minuteurNuit || heureDeNuit();
      appliquerFinNocturne(nuit);
      programmerExtinctionAmbiance(nuit);
    }, 2500);
  }
}

function updateTimerDisplay() {
  const m = Math.floor(timerSecondsLeft / 60);
  const s = timerSecondsLeft % 60;
  document.getElementById('timer-countdown').textContent = m + ':' + String(s).padStart(2, '0');
  document.getElementById('timer-total').textContent = (timerTotalSeconds / 60) + ' min';
  const circumference = 603;
  const progress = timerSecondsLeft / timerTotalSeconds;
  const offset = circumference * (1 - progress);
  document.getElementById('timer-ring').style.strokeDashoffset = offset;
}

function recordTimerCompletion() {
  timerComptabilise = true;
  try {
    enregistrerPratique(Math.round(timerTotalSeconds / 60));
  } catch(e) { console.warn('[Serein stats]', e); }
}




// ── INTRO AUDIO ──
function launchIntroAudio() {
  launchPlayer(
    'intro',
    "Qu'est-ce que la pleine conscience ?",
    'Introduction',
    '3 min',
    'Qu-est-ce que la pleine conscience.mp3',
    'masculine',
    'assets/illustrations/player-01.jpg'
  );
}


// ── REPORT ──
function openReportSheet() {
  const title = currentSession ? currentSession.title : 'cette séance';
  document.getElementById('report-sheet-sub').textContent = `Signaler un problème avec "${title}"`;
  document.getElementById('report-sheet-backdrop').classList.add('open');
  registerOverlay('report', () => document.getElementById('report-sheet-backdrop').classList.remove('open'));
}

function closeReportSheet() {
  document.getElementById('report-sheet-backdrop').classList.remove('open');
  releaseOverlay('report');
}

function sendReport(type) {
  closeReportSheet();
  const title = currentSession ? currentSession.title : 'séance inconnue';
  const parcours = currentSession ? currentSession.parcours : '';

  let subject, body;

  if (type === 'track') {
    subject = `[Serein] Problème signalé : ${title}`;
    body = `Bonjour,

Je souhaite signaler un problème sur la séance suivante :

Séance : ${title}
Parcours : ${parcours}

Description du problème :
[décris ici ce que tu as constaté]

---
Envoyé depuis sereinapp.fr`;
  } else {
    const currentTime = audio.currentTime ? fmt(audio.currentTime) : '0:00';
    subject = `[Serein] Problème signalé à ${currentTime} : ${title}`;
    body = `Bonjour,

Je souhaite signaler un problème à un moment précis de la séance suivante :

Séance : ${title}
Parcours : ${parcours}
Timestamp : ${currentTime}

Description du problème :
[décris ici ce que tu as constaté]

---
Envoyé depuis sereinapp.fr`;
  }

  const mailto = `mailto:serein@cesarbroche.fr?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform();
  window.open(mailto, isNative ? '_system' : '_blank');
}


// ── DON (Stripe, dans l'app) ──
// L'association est reconnue « approved nonprofit » par Apple (via Benevity)
// et validée par Goodstack côté Google : le don se fait DANS l'app, ce que la
// guideline 3.2.1(vi) autorise à condition de proposer Apple Pay sur iOS.
// Paiement : feuille native Stripe (@capacitor-community/stripe). Chaque
// paiement est préparé par le serveur de dons (workers/dons), seul détenteur
// de la clé secrète. Les valeurs ci-dessous sont publiques par conception :
// aucune ne donne accès au compte Stripe.
const DONS_CONFIG = {
  apiUrl: 'https://serein-dons.serein-dons.workers.dev', // URL du Worker de dons
  stripePublishableKey: 'pk_live_51UInsi2NrLvFsJhgXDcPRwEhBMBgbkBGPdGlccB9dBQYcqwhLH2Ivc7S53n2NK6Qbis87qBRNDZB4YT0XQJGGLIP008LDRdXyP', // production
  portailUrl: 'https://billing.stripe.com/p/login/6oU00c0brb1a4On6rGg7e00', // lien de connexion au portail client Stripe (production)
  applePayMerchantId: 'merchant.fr.sereinapp.app', // doit correspondre à App/App.entitlements (iOS)
  googlePayTest: false,     // Google Pay en production
  // Google Pay en production exige l'accord de Google (Google Pay & Wallet
  // Console, intégration « Gateway ») : sans lui, le bouton mène à une erreur.
  // Accord obtenu le 2026-09-30.
  googlePayActif: true,
};
// En centimes. Minimum 3 € : les frais fixes Stripe (0,25 €) pèsent trop
// lourd en dessous. Les mêmes bornes sont revérifiées par le serveur.
const DON_PALIERS = { mensuel: [300, 500, 1000, 2000], ponctuel: [500, 1000, 2000, 5000] };
const DON_MONTANT_MIN = 300;
const DON_MONTANT_MAX = 100000;

// Type proposé à l'ouverture : le don ponctuel. Présélectionner l'engagement
// mensuel est l'incitation classique des apps dont Serein veut se distinguer ;
// le mensuel reste à un toucher.
const DON_TYPE_DEFAUT = 'ponctuel';
let donType = DON_TYPE_DEFAUT;
let donMontant = DON_PALIERS[DON_TYPE_DEFAUT][1];
let donMontantLibre = false;
let donPresentationActive = false;

function isIosNative() {
  try {
    return typeof Capacitor !== 'undefined'
      && typeof Capacitor.getPlatform === 'function'
      && Capacitor.getPlatform() === 'ios';
  } catch(e) { return false; }
}

function isAndroidNative() {
  try {
    return typeof Capacitor !== 'undefined'
      && typeof Capacitor.getPlatform === 'function'
      && Capacitor.getPlatform() === 'android';
  } catch(e) { return false; }
}

function stripePlugin() {
  return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Stripe;
}

// Sans Apple Pay configuré, iOS ne propose PAS le don : c'est une condition
// de la guideline 3.2.1(vi), et un don sans Apple Pay risquerait un rejet de
// l'app entière. Même logique si le serveur ou la clé ne sont pas renseignés :
// mieux vaut aucun bouton qu'un bouton qui échoue.
function donsDisponibles() {
  if (!DONS_CONFIG.apiUrl || !DONS_CONFIG.stripePublishableKey) return false;
  if (!stripePlugin()) return false;
  if (isIosNative() && !DONS_CONFIG.applePayMerchantId) return false;
  return true;
}

function appliquerDisponibiliteDons() {
  const carte = document.getElementById('settings-don-card');
  if (carte) {
    const dispo = donsDisponibles();
    carte.style.display = dispo ? '' : 'none';
    carte.parentElement.classList.toggle('sans-don', !dispo);
  }
  const portail = document.getElementById('don-portail');
  if (portail) portail.hidden = !DONS_CONFIG.portailUrl;
}

function formatEuros(centimes) {
  return new Intl.NumberFormat('fr-FR', {
    style: 'currency', currency: 'EUR',
    minimumFractionDigits: centimes % 100 ? 2 : 0, maximumFractionDigits: 2,
  }).format(centimes / 100);
}

// « 4,50 », « 4.50 », « 12 », « 12 € » → centimes entiers ; null si illisible.
function parseMontantSaisi(texte) {
  const t = String(texte).replace(/[\s €]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(parseFloat(t) * 100);
}

function nouvelleCleIdempotence() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  // crypto.randomUUID n'existe qu'à partir d'iOS 15.4 ; l'app cible iOS 15.0.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

// Réponse perdue en route (réseau coupé) : Stripe a peut-être déjà préparé le
// paiement. Réessayer le même don reprend alors la même clé, et Stripe rend le
// même paiement au lieu d'en créer un second. Oubliée dès que l'issue est
// connue ou qu'un élément du don change ; jamais écrite sur l'appareil.
const DON_TENTATIVE_MS = 15 * 60 * 1000;
let donTentative = null;

function cleDeTentative(type, montant, email) {
  const don = [type, montant, email.toLowerCase()].join('|');
  if (!donTentative || donTentative.don !== don || Date.now() - donTentative.ts > DON_TENTATIVE_MS) {
    donTentative = { don, cle: nouvelleCleIdempotence(), ts: Date.now() };
  }
  return donTentative.cle;
}

function montantDonValide() {
  return donMontant !== null && donMontant >= DON_MONTANT_MIN && donMontant <= DON_MONTANT_MAX;
}

function openDon() {
  if (!donsDisponibles()) return;
  donType = DON_TYPE_DEFAUT;
  donMontant = DON_PALIERS[DON_TYPE_DEFAUT][1];
  donMontantLibre = false;
  document.getElementById('don-autre').value = '';
  document.getElementById('don-erreur').textContent = '';
  document.getElementById('don-formulaire').hidden = false;
  document.getElementById('don-merci').hidden = true;
  renderDon();
  const ov = document.getElementById('don-overlay');
  ov.classList.add('open');
  ov.scrollTop = 0;
  document.body.style.overflow = 'hidden';
  registerOverlay('don', closeDonOverlay);
}

function closeDonOverlay() {
  document.getElementById('don-overlay').classList.remove('open');
  document.body.style.overflow = '';
}

function renderDon() {
  document.getElementById('don-type-mensuel').classList.toggle('active', donType === 'mensuel');
  document.getElementById('don-type-ponctuel').classList.toggle('active', donType === 'ponctuel');

  const grille = document.getElementById('don-montants');
  grille.textContent = '';
  DON_PALIERS[donType].forEach(centimes => {
    const actif = !donMontantLibre && centimes === donMontant;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'don-montant' + (actif ? ' active' : '');
    b.setAttribute('aria-pressed', String(actif));
    b.textContent = formatEuros(centimes);
    b.addEventListener('click', () => {
      donMontant = centimes;
      donMontantLibre = false;
      document.getElementById('don-autre').value = '';
      renderDon();
    });
    grille.appendChild(b);
  });

  const valide = montantDonValide();
  document.getElementById('don-equivalent').textContent =
    donType === 'mensuel' && valide ? `Soit ${formatEuros(donMontant * 12)} par an.` : '';
  document.getElementById('don-valider').textContent = !valide ? 'Donner'
    : donType === 'mensuel' ? `Donner ${formatEuros(donMontant)} par mois` : `Donner ${formatEuros(donMontant)}`;
}

function selectDonType(type) {
  donType = type;
  if (!donMontantLibre) donMontant = DON_PALIERS[type][1];
  renderDon();
}

function onDonAutreMontant(valeur) {
  if (!valeur.trim()) {
    donMontantLibre = false;
    donMontant = DON_PALIERS[donType][1];
  } else {
    donMontantLibre = true;
    donMontant = parseMontantSaisi(valeur);
  }
  renderDon();
}

// Demande un paiement au serveur de dons, puis ouvre la feuille de paiement
// native Stripe (Apple Pay sur iOS, Google Pay sur Android, carte partout).
async function validerDon() {
  const erreur = document.getElementById('don-erreur');
  erreur.textContent = '';
  if (donMontant === null || donMontant < DON_MONTANT_MIN) { erreur.textContent = 'Le don minimum est de 3 €.'; return; }
  if (donMontant > DON_MONTANT_MAX) { erreur.textContent = 'Pour un don de plus de 1 000 €, écris-nous : serein@cesarbroche.fr.'; return; }

  const email = document.getElementById('don-email').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    erreur.textContent = 'Indique ton adresse e-mail, pour recevoir la confirmation du don.';
    return;
  }

  const type = donType;
  // Pas de reçu fiscal : l'association n'est pas reconnue d'intérêt général,
  // en émettre serait illégal. D'où aucune donnée au-delà de l'e-mail.
  const demande = { montant: donMontant, email, cleIdempotence: cleDeTentative(type, donMontant, email) };

  const btn = document.getElementById('don-valider');
  btn.disabled = true;
  btn.textContent = 'Préparation…';
  try {
    const rep = await fetch(DONS_CONFIG.apiUrl.replace(/\/$/, '') + '/don/' + type, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(demande),
    });
    const corps = await rep.json().catch(() => ({}));
    // Seuls les messages du serveur de dons (en français, pensés pour
    // l'utilisateur) sont affichés tels quels.
    // Refus explicite : Stripe rejouerait ce même refus pour la même clé.
    if (!rep.ok) donTentative = null;
    if (!rep.ok) { erreur.textContent = corps.erreur || 'Le don n’a pas pu être préparé. Réessaie dans un instant.'; return; }

    const Stripe = stripePlugin();
    await demarrerStripe(Stripe);
    await Stripe.createPaymentSheet({
      paymentIntentClientSecret: corps.clientSecret,
      merchantDisplayName: 'Serein',
      countryCode: 'FR',
      currencyCode: 'EUR',
      enableApplePay: isIosNative(),
      applePayMerchantId: DONS_CONFIG.applePayMerchantId || undefined,
      enableGooglePay: isAndroidNative() && DONS_CONFIG.googlePayActif,
      GooglePayIsTesting: DONS_CONFIG.googlePayTest,
      defaultBillingDetails: { email },
    });

    donPresentationActive = true;
    let resultat;
    try {
      resultat = (await Stripe.presentPaymentSheet()).paymentResult;
    } finally {
      // Voir initialiserDons : le plugin émet son événement AVANT de résoudre
      // cette promesse (iOS comme Android), il est donc déjà écarté ici.
      // Remise à false immédiate, surtout pas différée : un délai (3 s,
      // première version) débordait sur la feuille suivante quand on la
      // rouvrait vite, et son paiement était alors confirmé deux fois.
      donPresentationActive = false;
    }
    traiterResultatDon(resultat, type, demande);
  } catch (e) {
    console.warn('[Serein dons]', e);
    erreur.textContent = 'Le don n’a pas pu aboutir. Vérifie ta connexion et réessaie.';
  } finally {
    btn.disabled = false;
    renderDon();
  }
}

function traiterResultatDon(resultat, type, demande) {
  // Don abouti ou refusé : le prochain est un nouveau don. Feuille refermée :
  // le même paiement en attente resservira.
  if (resultat !== 'paymentSheetCanceled') donTentative = null;
  if (resultat === 'paymentSheetCompleted') {
    haptic('success');
    markDonInvitationSeen();
    const montant = formatEuros(demande.montant);
    const texte = type === 'mensuel'
      ? `Ton don de ${montant} par mois soutient Serein. Tu vas recevoir une confirmation par e-mail, et tu peux l’arrêter à tout moment depuis Réglages › Faire un don.`
      : `Ton don de ${montant} soutient Serein. Tu vas recevoir une confirmation par e-mail.`;
    document.getElementById('don-merci-texte').textContent = texte;
    document.getElementById('don-formulaire').hidden = true;
    document.getElementById('don-merci').hidden = false;
    document.getElementById('don-overlay').scrollTop = 0;
  } else if (resultat === 'paymentSheetFailed') {
    document.getElementById('don-erreur').textContent = 'Le paiement n’a pas abouti. Tu peux réessayer.';
  }
  // paymentSheetCanceled : la personne a refermé la feuille, rien à signaler.
}

// Android peut recréer l'Activity — et donc tout le JavaScript — pendant que
// la feuille de paiement est ouverte. La promesse d'origine est alors perdue,
// et le plugin retient le résultat jusqu'à ce qu'un écouteur existe : d'où ces
// écouteurs posés dès le démarrage. En temps normal l'événement arrive AUSSI,
// en plus de la promesse ; donPresentationActive l'écarte dans ce cas.
async function initialiserDons() {
  appliquerDisponibiliteDons();
  const Stripe = stripePlugin();
  if (!Stripe || !DONS_CONFIG.stripePublishableKey) return;

  const recupererResultat = resultat => {
    if (donPresentationActive) return;
    const ok = [{ label: 'OK', onClick: toast => toast.remove() }];
    if (resultat === 'paymentSheetCompleted') {
      haptic('success');
      markDonInvitationSeen();
      showActionToast('don-merci-toast', 'Merci pour ton don 🌿 Une confirmation t’a été envoyée par e-mail.', ok);
    } else if (resultat === 'paymentSheetFailed') {
      showActionToast('don-echec-toast', 'Ton paiement n’a pas abouti. Tu peux réessayer depuis les Réglages.', ok);
    }
  };
  ['paymentSheetCompleted', 'paymentSheetCanceled', 'paymentSheetFailed']
    .forEach(evt => Stripe.addListener(evt, () => recupererResultat(evt)));
}

// Stripe n'est démarré qu'au moment d'un don, jamais au lancement : son SDK
// contacte les serveurs de Stripe dès qu'il est initialisé, et la politique
// de confidentialité promet que rien ne quitte l'appareil pour méditer.
// Les écouteurs d'initialiserDons n'en ont pas besoin (Android relance).
let stripeDemarre = null;
function demarrerStripe(Stripe) {
  if (!stripeDemarre) {
    stripeDemarre = Stripe.initialize({ publishableKey: DONS_CONFIG.stripePublishableKey })
      .catch(e => { stripeDemarre = null; throw e; });
  }
  return stripeDemarre;
}

function ouvrirPortailDons() {
  if (!DONS_CONFIG.portailUrl) return;
  // La résiliation n'est pas une collecte de fonds : l'ouvrir hors de l'app
  // ne pose aucun problème, et c'est Stripe qui y vérifie l'identité par e-mail.
  const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform();
  window.open(DONS_CONFIG.portailUrl, isNative ? '_system' : '_blank', 'noopener,noreferrer');
}

// iOS ignore HTMLMediaElement.volume (voir en-tête du fichier) : le curseur
// "Volume principal" y bougerait sans le moindre effet sur le son réellement
// joué — un curseur qui ment plutôt qu'un réglage manquant. Masqué sur iOS
// uniquement ; le volume y reste au bouton matériel.
function hideMainVolumeSliderOnIos() {
  if (!isIosNative()) return;
  const label = document.getElementById('main-volume-label');
  const wrap = document.getElementById('main-volume-wrap');
  if (label) label.style.display = 'none';
  if (wrap) wrap.style.display = 'none';
}

function openPrivacyPolicy() {
  // Sans réseau, la copie embarquée (elle a son lien « Retour à Serein »).
  if (navigator.onLine === false) { location.href = 'privacy.html'; return; }
  const url = 'https://sereinapp.fr/privacy.html';
  const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform();
  window.open(url, isNative ? '_system' : '_blank', 'noopener,noreferrer');
}

// ── EXPORT / IMPORT DES DONNÉES (local-first, aucun serveur) ──
const DATA_KEYS = [
  'serein-stats', 'serein-history', 'serein-feedback', 'serein-favoris',
  'serein-theme', 'serein-text-size', 'serein-speed', 'serein-volume', 'serein-bells', 'serein-wifi-only',
  'serein-ambiance-default', 'serein-ambiance-volume', 'serein-reminder-enabled', 'serein-reminder-time',
  'serein-voice', 'serein-resume', 'serein-mood-log', 'serein-program',
  'serein_seances_terminees', 'serein_invitation_don_vue',
  // Flags "une seule fois" : sans eux, une restauration re-sollicite
  // l'utilisateur (proposition de rappel, avis store, bloc soutien).
  // serein-error-log exclu volontairement : diagnostic propre à l'appareil.
  'serein-reminder-prompt-vue', 'serein-store-review-demande', 'serein-support-shown',
  'serein-onboarding-vu'
];

// ── SAUVEGARDE NATIVE (résilience) ──
// localStorage reste la source de vérité, lue de façon synchrone partout
// dans l'app (aucun autre endroit n'est touché par ce qui suit). Ces 4 clés
// — les plus coûteuses à perdre pour l'utilisateur (statistiques, favoris,
// séances déjà écoutées, programme en cours) — sont EN PLUS mirror-ées vers le stockage natif
// Capacitor Preferences (UserDefaults iOS / SharedPreferences Android),
// plus résistant qu'une WebView à une purge de stockage. Écriture
// fire-and-forget à chaque sauvegarde ; lecture seulement au démarrage,
// et seulement pour restaurer si localStorage s'avère vide.
const NATIVE_MIRROR_KEYS = ['serein-stats', 'serein-favoris', 'serein-history', 'serein-program'];

// ── WIDGET D'ÉCRAN D'ACCUEIL ──
// L'app publie un petit état dans le stockage natif (Capacitor Preferences :
// SharedPreferences « CapacitorStorage » sur Android) ; le widget le lit et
// recalcule seul la date du jour (jour de programme déjà fait ou non, séance
// du jour), pour rester juste même si l'app n'est pas rouverte. Aucune donnée
// ne quitte l'appareil. Lu par SereinWidget.java.
const WIDGET_KEY = 'serein-widget';

function etatWidget() {
  let programme = null;
  const state = getProgramState();
  const p = state && findProgram(state.programId);
  if (p) {
    const termine = state.doneCount >= p.days.length;
    const prochain = termine ? null : findSessionById(p.days[state.doneCount].sessionId);
    programme = {
      nom: p.title,
      jour: Math.min(state.doneCount + 1, p.days.length),
      total: p.days.length,
      titre: prochain ? prochain.session.title : '',
      duree: prochain ? Number(prochain.session.duration) || null : null,
      derniereDate: state.lastDate || null,
      termine
    };
  }
  const seances = poolSeanceDuJour().map(e => ({ id: e.session.id, t: e.session.title, d: Number(e.session.duration) || null }));
  return { v: 1, programme, seances };
}

function publierEtatWidget() {
  try {
    if (!CATALOG) return;
    const plugin = window.Capacitor?.Plugins?.Preferences;
    if (!plugin) return;
    // Le widget est redessiné une fois l'état écrit : un jour de programme
    // terminé écran verrouillé restait sinon affiché comme « à faire ».
    plugin.set({ key: WIDGET_KEY, value: JSON.stringify(etatWidget()) })
      .then(() => window.Capacitor?.Plugins?.PlaybackState?.rafraichirWidget?.())
      .catch(() => {});
  } catch(e) {}
}

function mirrorToNative(key) {
  try {
    const plugin = window.Capacitor?.Plugins?.Preferences;
    if (!plugin) return;
    const value = localStorage.getItem(key);
    if (value === null) return;
    plugin.set({ key, value }).catch(() => {});
  } catch(e) {}
}

async function restoreFromNativeIfMissing() {
  try {
    const plugin = window.Capacitor?.Plugins?.Preferences;
    if (!plugin) return;
    for (const key of NATIVE_MIRROR_KEYS) {
      if (localStorage.getItem(key) !== null) continue; // déjà présent, rien à restaurer
      const res = await plugin.get({ key });
      if (res && res.value !== null) localStorage.setItem(key, res.value);
    }
  } catch(e) {}
}

// Sans ça, une réinitialisation resterait locale à la WebView : au prochain
// lancement, restoreFromNativeIfMissing() ressusciterait silencieusement les
// stats/l'historique tout juste supprimés depuis le miroir natif.
function removeFromNative(key) {
  try {
    const plugin = window.Capacitor?.Plugins?.Preferences;
    if (!plugin) return;
    plugin.remove({ key }).catch(() => {});
  } catch(e) {}
}

function exportData() {
  const payload = { app: 'serein', version: 1, exportedAt: new Date().toISOString(), data: {} };
  DATA_KEYS.forEach(k => {
    const v = localStorage.getItem(k);
    if (v !== null) payload.data[k] = v;
  });
  const json = JSON.stringify(payload, null, 2);
  const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform();
  if (isNative && navigator.clipboard) {
    // Le téléchargement de Blob ne fonctionne pas dans la WebView native :
    // on passe par le presse-papiers.
    navigator.clipboard.writeText(json).then(
      () => alert('Données copiées dans le presse-papiers.\nColle-les dans une note ou un fichier pour les conserver.'),
      () => alert('Impossible de copier les données.')
    );
    return;
  }
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'serein-donnees-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// Pas de crash reporting réseau : le diagnostic reste local et c'est
// l'utilisateur qui choisit de le coller dans un mail s'il signale un bug
// (évite les allers-retours de devinettes sur version/plateforme/cache).
async function copyDiagnostics(btn) {
  const lines = [];
  lines.push('Serein — infos de diagnostic');
  lines.push('Version : ' + (document.getElementById('app-version-value')?.textContent || 'inconnue'));
  const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform();
  const platform = isNative && Capacitor.getPlatform ? Capacitor.getPlatform() : 'web';
  lines.push('Plateforme : ' + platform);
  lines.push('Thème : ' + (localStorage.getItem('serein-theme') || 'auto'));
  lines.push('Ambiance par défaut : ' + (AMBIANCE_LABELS[localStorage.getItem('serein-ambiance-default') || ''] || 'Aucun'));

  let cacheCount = 0, swActive = false;
  try {
    if ('caches' in window) {
      const cache = await caches.open(AUDIO_CACHE);
      cacheCount = (await cache.keys()).length;
    }
    swActive = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  } catch(e) {}
  lines.push('Séances en cache hors ligne : ' + cacheCount);
  lines.push('Service worker actif : ' + (swActive ? 'oui' : 'non'));

  let errorLog = [];
  try { errorLog = JSON.parse(localStorage.getItem(ERROR_LOG_KEY) || '[]'); } catch(e) {}
  lines.push('Erreurs récentes : ' + (errorLog.length ? errorLog.length : 'aucune'));
  errorLog.forEach(e => lines.push('  · ' + e.t + ' — ' + e.message));

  const text = lines.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    haptic('light');
    if (btn) {
      const original = btn.textContent;
      btn.textContent = 'Copié !';
      setTimeout(() => { btn.textContent = original; }, 2000);
    }
  } catch(e) {
    alert('Impossible de copier automatiquement. Voici les infos :\n\n' + text);
  }
}

// ── Restauration : le fichier vient de l'extérieur, rien n'est cru sur parole ──
// Chaque valeur est relue et reconstruite. Mauvaise forme (statistiques qui
// n'en sont pas…) : le fichier entier est refusé, avant toute écriture.
// Contenu inconnu de cette version (programme, séance) : ignoré.
const estObjet = v => !!v && typeof v === 'object' && !Array.isArray(v);
const estNombre = v => typeof v === 'number' && isFinite(v) && v >= 0;
const estJour = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

function lireListe(brut, garder) {
  const liste = JSON.parse(brut);
  if (!Array.isArray(liste)) throw new Error('liste attendue');
  return JSON.stringify(liste.filter(garder));
}
const parmi = (...valeurs) => brut => (valeurs.includes(brut) ? brut : null);
const nombreEntre = (min, max) => brut => {
  const n = brut.trim() === '' ? NaN : Number(brut);
  return n >= min && n <= max ? String(n) : null;
};
const marqueur = brut => (brut.length <= 40 ? brut : null);

const LECTEURS_SAUVEGARDE = {
  'serein-stats': brut => {
    const s = JSON.parse(brut);
    if (!estObjet(s)) throw new Error('statistiques illisibles');
    const propre = { sessions: estNombre(s.sessions) ? s.sessions : 0, minutes: estNombre(s.minutes) ? s.minutes : 0 };
    if (Array.isArray(s.jours)) propre.jours = s.jours.filter(estJour).sort().slice(-JOURS_CONSERVES);
    if (estJour(s.lastDate)) propre.lastDate = s.lastDate;
    return JSON.stringify(propre);
  },
  'serein-history': brut => lireListe(brut, e => estObjet(e) && typeof e.title === 'string' && estNombre(e.ts)),
  'serein-feedback': brut => lireListe(brut, e => estObjet(e) && typeof e.rating === 'string' && estNombre(e.ts)),
  'serein-mood-log': brut => lireListe(brut, e => estObjet(e) && typeof e.mood === 'string' && estNombre(e.ts)),
  'serein-favoris': brut => lireListe(brut, id => typeof id === 'string' && !!findSessionById(id)),
  'serein-program': brut => {
    const e = JSON.parse(brut);
    const p = estObjet(e) && findProgram(e.programId);
    if (!p || !Number.isInteger(e.doneCount) || e.doneCount < 0) return null;
    return JSON.stringify({ ...e, doneCount: Math.min(e.doneCount, p.days.length), lastDate: estJour(e.lastDate) ? e.lastDate : null });
  },
  // Titre, fichier et image viennent du catalogue, jamais du fichier importé.
  'serein-resume': brut => {
    const r = JSON.parse(brut);
    const trouvee = estObjet(r) && estObjet(r.session) && findSessionById(r.session.id);
    if (!trouvee || !estNombre(r.time) || !estNombre(r.total) || !estNombre(r.ts)) return null;
    const { session, group } = trouvee;
    const fem = r.session.voice === 'feminine' && session.fileFem;
    const j = r.programDay;
    const jourValide = estObjet(j) && findProgram(j.programId) && Number.isInteger(j.day) && j.sessionId === session.id;
    return JSON.stringify({
      session: {
        id: session.id, title: session.title, parcours: group.name, duration: session.duration + ' min',
        filename: fem ? session.fileFem : session.file, voice: fem ? 'feminine' : 'masculine', artwork: group.artwork
      },
      time: r.time, total: r.total, ts: r.ts,
      programDay: jourValide ? { programId: j.programId, day: j.day, sessionId: j.sessionId } : null
    });
  },
  'serein-theme': parmi('light', 'dark', 'auto'),
  'serein-text-size': parmi('normal', 'large', 'xlarge'),
  'serein-speed': brut => (SPEEDS.includes(Number(brut)) ? brut : null),
  'serein-volume': nombreEntre(0, 1),
  'serein-ambiance-volume': nombreEntre(0, 1),
  'serein-ambiance-default': brut => (Object.keys(AMBIANCE_LABELS).includes(brut) ? brut : null),
  'serein-bells': parmi('true', 'false'),
  'serein-wifi-only': parmi('true', 'false'),
  'serein-reminder-enabled': parmi('true', 'false'),
  'serein-reminder-time': brut => (/^([01]\d|2[0-3]):[0-5]\d$/.test(brut) ? brut : null),
  'serein-voice': parmi('masculine', 'feminine'),
  'serein_seances_terminees': brut => (/^\d{1,6}$/.test(brut) ? brut : null),
  'serein_invitation_don_vue': marqueur,
  'serein-reminder-prompt-vue': marqueur,
  'serein-store-review-demande': marqueur,
  'serein-support-shown': marqueur,
  'serein-onboarding-vu': marqueur,
};

// « Déjà proposé » : absents d'une vieille sauvegarde, ils sont gardés tels
// quels, sinon la restauration resolliciterait (don, avis, rappel).
const MARQUEURS_CONSERVES = [
  'serein_invitation_don_vue', 'serein-reminder-prompt-vue', 'serein-store-review-demande',
  'serein-support-shown', 'serein-onboarding-vu'
];

// Sauvegarde → { clé: valeur sûre, ou null si absente ou inconnue }. Lève une
// erreur si le fichier est abîmé ; n'écrit rien.
function lireSauvegarde(payload) {
  if (!estObjet(payload) || payload.app !== 'serein' || !estObjet(payload.data)) throw new Error('pas une sauvegarde Serein');
  const lu = {};
  DATA_KEYS.forEach(k => {
    const brut = Object.prototype.hasOwnProperty.call(payload.data, k) ? payload.data[k] : null;
    if (brut !== null && typeof brut !== 'string') throw new Error('valeur inattendue');
    lu[k] = brut === null ? null : LECTEURS_SAUVEGARDE[k](brut);
  });
  return lu;
}

// « Remplacer » : ce que la sauvegarde ne contient pas est effacé aussi, y
// compris dans la copie native, qui le ressusciterait au prochain lancement.
function appliquerSauvegarde(lu) {
  DATA_KEYS.forEach(k => {
    if (lu[k] !== null) localStorage.setItem(k, lu[k]);
    else if (!MARQUEURS_CONSERVES.includes(k)) localStorage.removeItem(k);
  });
  // Restes de la pratique remplacée, absents des sauvegardes.
  [FIN_EN_ATTENTE_KEY, REMINDER_REPORTE_KEY, STORE_REVIEW_A_DEMANDER_KEY].forEach(k => localStorage.removeItem(k));
  clearSessionSnapshot();
  NATIVE_MIRROR_KEYS.forEach(k => (lu[k] !== null ? mirrorToNative(k) : removeFromNative(k)));
  publierEtatWidget();
}

function importData() {
  document.getElementById('import-file-input').click();
}

function handleImportFile(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    let lu;
    try {
      lu = lireSauvegarde(JSON.parse(reader.result));
    } catch(e) {
      console.warn('[Serein sauvegarde]', e);
      alert('Ce fichier n\'est pas une sauvegarde Serein, ou il est abîmé. Tes données n\'ont pas changé.');
      return;
    }
    if (!confirm('Remplacer les données actuelles par cette sauvegarde ?')) return;
    try {
      appliquerSauvegarde(lu);
    } catch(e) {
      alert('La restauration n\'a pas pu aller au bout : ' + e.message);
      return;
    }
    await synchroniserRappel();
    alert('Données restaurées.');
    location.reload(); // tous les écrans repartent des données restaurées
  };
  reader.readAsText(file);
}

// ── HAPTICS (natif uniquement, silencieux sur le web) ──
function haptic(kind) {
  try {
    const H = window.Capacitor?.Plugins?.Haptics;
    if (!H || !window.Capacitor?.isNativePlatform?.()) return;
    if (kind === 'success') H.notification({ type: 'SUCCESS' });
    else H.impact({ style: kind === 'medium' ? 'MEDIUM' : 'LIGHT' });
  } catch(e) {}
}

// ── PONT NATIF : état de lecture ──
// Android ne démarre le service de premier plan (lecture écran verrouillé)
// que si quelque chose joue réellement (voir MainActivity / PlaybackStatePlugin).
function notifyNativePlayback() {
  try {
    const P = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.PlaybackState;
    if (!P) return;
    const timerEngine = document.getElementById('timer-engine');
    const playing = (!audio.paused && !audio.ended)
      || (!!currentAmbiance && !ambianceAudio.paused)
      || timerRunning
      || !!(timerEngine && timerEngine.src && !timerEngine.paused);
    P.setPlaying({ playing: !!playing });
  } catch(e) {}
}

// ── ACCESSIBILITÉ CLAVIER ──
// Les cartes interactives (parcours, guide, minuteur…) sont des éléments
// non-button avec role="button" : Entrée et Espace doivent les activer.
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target.closest('[role="button"][tabindex], [role="article"][tabindex]');
  if (!el || el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'INPUT') return;
  e.preventDefault();
  el.click();
});

// Choix exclusifs (ambiance, voix) : la sélection n'est qu'une classe CSS,
// que le lecteur d'écran ne voit pas. aria-pressed la suit, d'un seul endroit,
// quel que soit le code qui change la classe.
const CHOIX_SELECTEUR = '.ambiance-btn, .ambiance-settings-btn, .voice-option, .speed-btn, .seg-btn';
function synchroniserChoix(el) {
  el.setAttribute('aria-pressed', String(el.classList.contains('active') || el.classList.contains('selected')));
}
document.querySelectorAll(CHOIX_SELECTEUR).forEach(synchroniserChoix);
if (typeof MutationObserver !== 'undefined') {
  new MutationObserver(mutations => {
    for (const m of mutations) if (m.target.matches && m.target.matches(CHOIX_SELECTEUR)) synchroniserChoix(m.target);
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
}

// ── FENÊTRES : FOCUS ET ARRIÈRE-PLAN ──
// Lecteur d'écran et clavier : quand une fenêtre s'ouvre, le focus y entre, ce
// qu'elle recouvre devient inerte, et sa fermeture rend le focus à ce qui
// l'avait ouverte. Un seul endroit observe les fenêtres ouvertes, plutôt que
// chacune des fonctions qui les ouvrent ou les ferment : toute nouvelle
// fenêtre s'ajoute ici, dans l'ordre d'empilement (du fond vers le dessus).
const FENETRES = [
  'breath-overlay', 'parcours-overlay', 'program-overlay', 'pratique-overlay', 'don-overlay',
  'guide-article', // seulement quand l'article recouvre une fiche parcours restée ouverte
  'player-screen', 'options-sheet', 'ecran-noir',
  'voice-overlay', 'timer-sheet-backdrop', 'ambiance-settings-backdrop', 'report-sheet-backdrop',
  'onboarding-overlay'
];
const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]';
// Jamais inertes : messages flottants (posés au-dessus de tout) et sons.
const HORS_ISOLEMENT = 'script, style, audio, [role="status"], #sw-update-toast, #annonces';

let fenetreActive = null;           // élément de la fenêtre du dessus
let fenetresOuvertes = new Set();
let finAffichee = false;
let elementsInertes = new Set();
const declencheurs = new Map();     // fenêtre → ce qui l'a ouverte
// WebKit ne donne pas le focus à un bouton qu'on touche : activeElement ne
// suffit pas, on retient le dernier élément activé.
let dernierActive = null;

function fenetreOuverte(el) {
  if (!el) return false;
  if (el.id === 'ecran-noir') return !el.hidden && fenetreOuverte(document.getElementById('player-screen'));
  if (el.id === 'options-sheet') return el.classList.contains('open') && fenetreOuverte(document.getElementById('player-screen'));
  if (el.id === 'guide-article') return el.classList.contains('article-peek-parcours');
  if (el.id === 'onboarding-overlay') return document.documentElement.classList.contains('needs-onboarding');
  return el.classList.contains('open');
}

function focaliser(el) {
  if (!el) return;
  if (!el.matches(FOCUSABLE)) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}

function peutRecevoirFocus(el) {
  return !!el && el.isConnected && el.getClientRects().length > 0 && !el.closest('[inert]') && !el.disabled;
}

function cibleFenetre(el) {
  if (el.id === 'player-screen' && document.getElementById('complete-screen').classList.contains('visible')) return el.querySelector('#complete-screen h2');
  if (el.id === 'guide-article') return document.getElementById('article-title');
  if (el.id === 'onboarding-overlay') return el.querySelectorAll('.ob-slide h1')[onboardingIndex];
  return el;
}

function rendreFocus(fenetre) {
  // Le déclencheur peut lui-même appartenir à une fenêtre refermée (« Lancer »
  // dans le choix de voix) : on remonte alors à ce qui avait ouvert celle-ci.
  let cible = declencheurs.get(fenetre);
  for (let i = 0; i < FENETRES.length && cible && !peutRecevoirFocus(cible); i++) {
    const parente = FENETRES.map(id => document.getElementById(id)).reverse().find(f => f && f.contains(cible) && !fenetreOuverte(f));
    cible = parente ? declencheurs.get(parente) : null;
  }
  if (!peutRecevoirFocus(cible)) cible = fenetreActive ? cibleFenetre(fenetreActive) : document.querySelector('.screen.active h1');
  focaliser(cible);
}

function isolerFenetre(el) {
  const inertes = new Set();
  for (let n = el; n && n !== document.body && n.parentElement; n = n.parentElement) {
    for (const voisin of n.parentElement.children) if (voisin !== n && !voisin.matches(HORS_ISOLEMENT)) inertes.add(voisin);
  }
  elementsInertes.forEach(x => { if (!inertes.has(x)) x.inert = false; });
  inertes.forEach(x => { x.inert = true; });
  elementsInertes = inertes;
}

function suivreFenetres() {
  const ouvertes = FENETRES.map(id => document.getElementById(id)).filter(fenetreOuverte);
  const dessus = ouvertes[ouvertes.length - 1] || null;
  const fin = document.getElementById('complete-screen').classList.contains('visible');
  const finChange = fin !== finAffichee;
  finAffichee = fin;
  const avant = fenetreActive, dejaOuvertes = fenetresOuvertes;
  fenetresOuvertes = new Set(ouvertes);
  if (dessus !== avant) {
    fenetreActive = dessus;
    isolerFenetre(dessus);
    if (dessus && !dejaOuvertes.has(dessus)) {
      const actif = document.activeElement;
      declencheurs.set(dessus, dernierActive || (actif !== document.body ? actif : null));
      focaliser(cibleFenetre(dessus));
    } else {
      rendreFocus(avant);
    }
  } else if (finChange && dessus && dessus.id === 'player-screen') {
    // Séance terminée : le bouton qui avait le focus vient de disparaître.
    focaliser(fin ? cibleFenetre(dessus) : document.getElementById('play-btn'));
  }
}

if (typeof MutationObserver !== 'undefined') {
  document.addEventListener('click', e => { dernierActive = e.target.closest ? e.target.closest(FOCUSABLE) : null; }, true);
  new MutationObserver(suivreFenetres).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  suivreFenetres();
}

// Échap ferme la fenêtre du dessus, comme le bouton retour d'Android.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !fenetreActive || fenetreActive.id === 'onboarding-overlay') return;
  e.preventDefault();
  if (fenetreActive.id === 'ecran-noir') desactiverEcranNoir();
  else goBack();
});

// ── INIT ──
document.addEventListener('DOMContentLoaded', async () => {
  // Restaure stats/favoris/historique depuis le stockage natif si localStorage
  // est vide (purge WebView) : à faire AVANT tout ce qui les lit ci-dessous.
  await restoreFromNativeIfMissing();
  migrerTitresRenommes();
  // Stockage persistant : évite que le navigateur purge les séances
  // téléchargées hors ligne sous pression de stockage.
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }
  applyTheme();
  applyTextSize();
  setupAndroidBackButton();
  setupOnboarding();
  loadSpeed();
  loadStats();
  loadPrefs();
  hideMainVolumeSliderOnIos();
  initialiserDons();
  updateVoiceSettingLabel();
  renderResumeCard();
  updateMoodChips();
  await renderSessionList();
  rattraperFinEnAttente(); // séance fermée au tout dernier moment la fois d'avant
  demanderAvisEnAttente(); // avis sur le store, s'il attendait depuis la dernière séance
  initialiserLiensProfonds();
  executerLienEnAttente(); // lien arrivé avant le chargement du catalogue
  publierEtatWidget();
  restoreOfflineButtons();
  updateOfflineCount();

  // Slider de progression : navigation au clavier (±15 s, Début/Fin)
  const progressTrack = document.getElementById('progress-track');
  progressTrack.addEventListener('keydown', e => {
    if (!audio.duration) return;
    if (e.key === 'ArrowLeft')       audio.currentTime = Math.max(0, audio.currentTime - 15);
    else if (e.key === 'ArrowRight') audio.currentTime = Math.min(audio.duration, audio.currentTime + 15);
    else if (e.key === 'Home')       audio.currentTime = 0;
    else if (e.key === 'End')        audio.currentTime = Math.max(0, audio.duration - 3);
    else return;
    e.preventDefault();
  });

  // Tap sur le fond = fermer la sheet (geste standard des bottom sheets)
  const BACKDROP_CLOSERS = {
    'voice-overlay': closeVoiceOverlay,
    'timer-sheet-backdrop': closeTimerSheet,
    'ambiance-settings-backdrop': closeAmbianceSettings,
    'report-sheet-backdrop': closeReportSheet
  };
  Object.entries(BACKDROP_CLOSERS).forEach(([id, close]) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', e => { if (e.target === el) close(); });
  });
  // Options du player : tap en dehors de la sheet la referme
  // (écouté sur tout le lecteur : ce que la sheet recouvre est inerte)
  document.getElementById('player-screen').addEventListener('click', e => {
    const sheet = document.getElementById('options-sheet');
    if (sheet.classList.contains('open') && !sheet.contains(e.target)) toggleOptionsSheet();
  });

  // Swipe down to close ambient sound sheet
  const optionsSheet = document.getElementById('options-sheet');
  let swipeStartY = 0;
  optionsSheet.addEventListener('touchstart', e => {
    swipeStartY = e.touches[0].clientY;
  }, { passive: true });
  optionsSheet.addEventListener('touchend', e => {
    const delta = e.changedTouches[0].clientY - swipeStartY;
    if (delta > 60) toggleOptionsSheet();
  }, { passive: true });

  // Swipe depuis le bord gauche de l'écran pour revenir en arrière (équivalent
  // du geste système Android/iOS), unifié avec goBack() donc avec le bouton
  // back matériel : ferme sheet/overlay/écran secondaire actuellement ouvert.
  // Suit le doigt en direct (comme le geste natif) au lieu d'un retour brut :
  // l'écran du dessus glisse avec le doigt, puis termine sa course (fermeture)
  // ou revient à sa place (annulation) selon la distance parcourue au lâcher.
  const EDGE_ZONE = 24;
  const EDGE_SWIPE_THRESHOLD = 60;
  let edgeSwipeActive = false, edgeSwipeStartX = 0, edgeSwipeStartY = 0, edgeSwipeEl = null;
  // Empêche un second swipe de démarrer tant que le premier n'a pas fini de
  // se résoudre (animation + attente du popstate réel) : sans ça, deux
  // swipes rapprochés empilaient deux goBack() qui se marchaient dessus et
  // désynchronisaient overlayStack de l'historique réel — l'app finissait
  // bloquée (plus rien de cliquable).
  let swipeInFlight = false;

  // L'écran actuellement au premier plan n'est pas gardé dans une variable
  // globale (chaque overlay gère son propre élément) — on le retrouve au
  // besoin via le z-index calculé, ce qui reste valable quel que soit le
  // type d'écran ouvert (player, parcours, sheet…) sans les lister ici.
  function frontmostScreen() {
    // .article-peek-parcours (l'article élevé au-dessus d'une fiche parcours
    // restée ouverte, voir openArticleFromParcours) n'a pas la classe .open
    // des autres overlays — inclus explicitement pour entrer dans la même
    // comparaison de z-index plutôt que d'être ignoré.
    const candidates = Array.from(document.querySelectorAll('.open, #guide-article.article-peek-parcours'))
      .filter(el => getComputedStyle(el).position === 'fixed');
    if (candidates.length) {
      candidates.sort((a, b) => (parseInt(getComputedStyle(b).zIndex, 10) || 0) - (parseInt(getComputedStyle(a).zIndex, 10) || 0));
      return candidates[0];
    }
    // Sous-vue sans classe .open/position fixed dédiée (article ouvert
    // depuis l'onglet Apprendre, affiché via style.display plutôt qu'un
    // overlay) : pas de match ci-dessus, mais on veut quand même l'animation
    // de swipe.
    const article = document.getElementById('guide-article');
    if (article && getComputedStyle(article).display !== 'none') return article;
    return null;
  }

  document.addEventListener('touchstart', e => {
    const t = e.touches[0];
    edgeSwipeActive = t.clientX <= EDGE_ZONE && !swipeInFlight;
    edgeSwipeStartX = t.clientX;
    edgeSwipeStartY = t.clientY;
    edgeSwipeEl = edgeSwipeActive ? frontmostScreen() : null;
    if (edgeSwipeEl) edgeSwipeEl.style.transition = 'none';
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!edgeSwipeActive || !edgeSwipeEl) return;
    const t = e.touches[0];
    const dx = Math.max(0, t.clientX - edgeSwipeStartX);
    const dy = Math.abs(t.clientY - edgeSwipeStartY);
    if (dy > 50) return; // dérive verticale : probablement un scroll, on laisse filer
    edgeSwipeEl.style.transform = 'translateX(' + dx + 'px)';
  }, { passive: true });
  document.addEventListener('touchend', e => {
    if (!edgeSwipeActive) return;
    edgeSwipeActive = false;
    const el = edgeSwipeEl;
    edgeSwipeEl = null;
    const dx = e.changedTouches[0].clientX - edgeSwipeStartX;
    const dy = Math.abs(e.changedTouches[0].clientY - edgeSwipeStartY);
    const shouldGoBack = dx > EDGE_SWIPE_THRESHOLD && dy < 50;
    if (!el) {
      // Rien à animer (ex. sous-vue comme l'article, pas un overlay plein
      // écran) : sans ça goBack() n'était plus jamais appelé du tout sur ces
      // écrans-là, régression introduite avec l'animation.
      if (shouldGoBack) goBack();
      return;
    }
    el.style.transition = 'transform .22s cubic-bezier(.16,1,.3,1)';
    if (shouldGoBack) {
      swipeInFlight = true;
      // Termine la course jusqu'au bord puis ferme réellement l'écran.
      el.style.transform = 'translateX(100%)';
      setTimeout(() => {
        // goBack() ferme désormais l'écran de façon synchrone (plus besoin
        // d'attendre un popstate qui, sur WebView iOS, pouvait ne jamais
        // arriver et laissait auparavant swipeInFlight bloqué à true pour
        // toujours). Une fois goBack() revenu, .open est déjà retiré :
        // l'élément est display:none, son transform devient sans effet.
        goBack();
        el.style.transition = '';
        el.style.transform = '';
        swipeInFlight = false;
      }, 220);
    } else {
      // Geste annulé : retour à sa place.
      swipeInFlight = true;
      el.style.transform = 'translateX(0)';
      setTimeout(() => { el.style.transition = ''; el.style.transform = ''; swipeInFlight = false; }, 220);
    }
  }, { passive: true });
  // touchcancel (jamais géré jusqu'ici) : iOS peut annuler la séquence
  // tactile en cours de route sur un geste au bord de l'écran pour se le
  // réserver lui-même (geste système) — WebKit délivre alors touchcancel à
  // la place de touchend, et notre swipe ne recevait plus AUCUN événement :
  // l'écran restait figé à mi-course (transform partiel), edgeSwipeActive
  // ne se réinitialisait jamais, sans la moindre erreur JS. Traité comme un
  // geste annulé : pas de goBack(), juste un retour propre à la position de
  // départ pour que l'app reste dans un état cohérent et réutilisable.
  document.addEventListener('touchcancel', () => {
    if (!edgeSwipeActive) return;
    edgeSwipeActive = false;
    const el = edgeSwipeEl;
    edgeSwipeEl = null;
    if (!el) return;
    swipeInFlight = true;
    el.style.transition = 'transform .22s cubic-bezier(.16,1,.3,1)';
    el.style.transform = 'translateX(0)';
    setTimeout(() => { el.style.transition = ''; el.style.transform = ''; swipeInFlight = false; }, 220);
  }, { passive: true });
});