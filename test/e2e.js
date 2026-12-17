// Test de bout en bout : node test/e2e.js  (nécessite Chrome et puppeteer-core)
const { spawn } = require('child_process');
const path = require('path');
const puppeteer = require('puppeteer-core');

const HTTP = 18080, HTTPS = 18443;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server;
function startServer() {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HTTP_PORT: HTTP, HTTPS_PORT: HTTPS }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write('[srv] ' + d));
  server.stderr.on('data', (d) => process.stdout.write('[srv err] ' + d));
  return sleep(1500);
}
async function frames(viewer) {
  return viewer.evaluate(() => ({ frames: lastFrames, state: pc && pc.connectionState, stats: statsLine, w: currentVideo && currentVideo.videoWidth }));
}
async function waitFlowing(viewer, label, timeout = 20000) {
  const t0 = Date.now();
  let a = await frames(viewer);
  while (Date.now() - t0 < timeout) {
    await sleep(250);
    const b = await frames(viewer);
    if (b.frames > a.frames && b.w > 0) { console.log(`OK ${label} : vidéo en ${Date.now() - t0} ms  (${b.stats})`); return Date.now() - t0; }
    a = b;
  }
  throw new Error(`ÉCHEC ${label} : ${JSON.stringify(await frames(viewer))}`);
}

(async () => {
  await startServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const sender = await browser.newPage();
    const viewer = await browser.newPage();
    for (const [n, p] of [['send', sender], ['view', viewer]]) {
      p.on('console', (m) => process.env.VERBOSE && console.log(`[${n}] ${m.text()}`));
      p.on('pageerror', (e) => console.log(`[${n} ERREUR] ${e.message}`));
    }
    await viewer.goto(`http://localhost:${HTTP}/view?cam=t1&status=1`);
    await sender.goto(`https://127.0.0.1:${HTTPS}/send?cam=t1`);
    await waitFlowing(viewer, 'premier démarrage');
    await sleep(3000);
    console.log('  émetteur :', await sender.$eval('#stats', (e) => e.textContent.replace(/\n/g, ' | ')));
    console.log('  pastille :', await sender.$eval('#pill', (e) => e.textContent));

    // 1. Serveur coupé : la vidéo doit continuer (elle ne passe pas par le serveur)
    server.kill(); await sleep(500);
    await waitFlowing(viewer, 'pendant l\'arrêt du serveur');
    await startServer();
    await sleep(2500);
    console.log('  pastille après redémarrage serveur :', await sender.$eval('#pill', (e) => e.textContent));
    await waitFlowing(viewer, 'après redémarrage du serveur');

    // 2. Page téléphone rechargée
    await sender.reload();
    await waitFlowing(viewer, 'après rechargement du téléphone');

    // 3. Page OBS rechargée
    await viewer.reload();
    await waitFlowing(viewer, 'après rechargement OBS');

    // 4. Changement de caméra / résolution / codec à chaud
    await sender.bringToFront();
    await sender.evaluate(() => document.getElementById('flip').click());
    await waitFlowing(viewer, 'après changement de caméra');
    await sender.select('#res', '640x360'); await viewer.bringToFront(); await sleep(2500);
    console.log('  après 360p :', (await frames(viewer)).stats);
    await sender.select('#codec', 'VP8');
    await sleep(500);
    await waitFlowing(viewer, 'après changement de codec');
    await sleep(2000);
    console.log('  codec :', (await frames(viewer)).stats);

    // 5. Coupure réseau simulée sur la connexion vidéo (fermeture côté OBS)
    await viewer.evaluate(() => pc.close());
    await waitFlowing(viewer, 'après coupure vidéo forcée', 25000);

    // 6. Deux affichages en même temps
    const v2 = await browser.newPage();
    await v2.goto(`http://localhost:${HTTP}/view?cam=t1`);
    await waitFlowing(v2, 'second affichage');
    await waitFlowing(viewer, 'premier affichage toujours actif');

    // 7. Tableau de bord
    const dash = await browser.newPage();
    await dash.goto(`http://localhost:${HTTP}/`);
    await sleep(2500);
    console.log('  tableau de bord :', (await dash.$eval('#cams', (e) => e.innerText)).replace(/\s+/g, ' '));
    console.log('  QR :', await dash.$eval('#qr', (e) => e.naturalWidth > 0));
    console.log('\nTOUS LES TESTS SONT PASSÉS');
  } catch (e) {
    console.log(e.message); process.exitCode = 1;
  } finally {
    await browser.close(); server.kill();
  }
})();
