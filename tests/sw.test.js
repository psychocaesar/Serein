// Service worker, côté audio : la lecture ne dépend jamais de la mise en
// cache (stockage plein, écriture lente), et les demandes partielles que font
// Safari et Chrome reçoivent les bons octets.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'pwa', 'sw.js'), 'utf8');
const URL_AUDIO = 'https://audio.sereinapp.fr/masculin/x.mp3';

function lancerSw({ enCache = null, put = async () => {}, noms = [] } = {}) {
  const ecouteurs = {};
  const supprimes = [];
  const cache = { match: async () => enCache, put };
  const caches = { open: async () => cache, keys: async () => noms, delete: async k => { supprimes.push(k); return true; } };
  const self = { addEventListener: (n, f) => { ecouteurs[n] = f; }, location: { origin: 'https://localhost', hostname: 'localhost' }, clients: { claim() {} }, skipWaiting() {} };
  const fetchReseau = async () => new Response('0123456789', { status: 200 });
  vm.runInNewContext(src, { self, caches, fetch: fetchReseau, Response, URL, Promise, Number, Math, String });
  const demander = range => {
    let reponse;
    const attentes = [];
    ecouteurs.fetch({
      request: { method: 'GET', url: URL_AUDIO, headers: new Headers(range ? { range } : {}) },
      respondWith: p => { reponse = p; }, waitUntil: p => attentes.push(p),
    });
    return { reponse, attentes };
  };
  return { demander, ecouteurs, supprimes };
}

test('stockage plein : la séance se lit quand même', async () => {
  const { demander } = lancerSw({ put: async () => { throw new Error('QuotaExceededError'); } });
  const { reponse, attentes } = demander();
  const rep = await reponse;
  assert.strictEqual(await rep.text(), '0123456789');
  await Promise.all(attentes); // l'échec d'écriture est absorbé
});

test('écriture en cache lente : le son n\'attend pas la fin du fichier', async () => {
  const { demander } = lancerSw({ put: () => new Promise(() => {}) });
  const rep = await Promise.race([demander().reponse, new Promise(r => setTimeout(() => r('bloqué'), 200))]);
  assert.notStrictEqual(rep, 'bloqué');
});

test('demandes partielles : début, milieu, fin de fichier, plage impossible', async () => {
  const lire = async range => {
    const { demander } = lancerSw({ enCache: new Response('0123456789') });
    const rep = await demander(range).reponse;
    return [rep.status, rep.headers.get('Content-Range'), rep.status === 206 ? await rep.text() : null];
  };
  assert.deepStrictEqual(await lire('bytes=0-3'), [206, 'bytes 0-3/10', '0123']);
  assert.deepStrictEqual(await lire('bytes=6-'), [206, 'bytes 6-9/10', '6789']);
  assert.deepStrictEqual(await lire('bytes=-3'), [206, 'bytes 7-9/10', '789']);
  assert.deepStrictEqual(await lire('bytes=5-2'), [416, 'bytes */10', null]);
  assert.deepStrictEqual(await lire('bytes=50-'), [416, 'bytes */10', null]);
});

test('nettoyage des anciens caches : seulement ceux de Serein, jamais les téléchargements', async () => {
  const { ecouteurs, supprimes } = lancerSw({ noms: ['serein-0.1-static', 'serein-audio', 'autre-app'] });
  let fini;
  ecouteurs.activate({ waitUntil: p => { fini = p; } });
  await fini;
  assert.deepStrictEqual(supprimes, ['serein-0.1-static']);
});
