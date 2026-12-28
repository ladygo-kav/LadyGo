import { readFileSync, writeFileSync } from 'node:fs';

const indexPath = process.argv[2] || 'dist/index.html';
const workerBase = 'https://ladygo-edge-router.nasral08-16.workers.dev/api/app-static';
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const buildTag = encodeURIComponent(String(packageJson.version || 'dev'));
let html = readFileSync(indexPath, 'utf8');

const scriptPattern = /<script\s+src="([^"]*\/_expo\/static\/js\/web\/[^"]+\.js)"\s+defer><\/script>/;
const match = html.match(scriptPattern);
if (!match) {
  throw new Error('Expo web bundle script was not found in ' + indexPath);
}
const bundlePath = match[1];
if (!bundlePath.startsWith('/_expo/static/js/web/')) {
  throw new Error('Unexpected Expo bundle path: ' + bundlePath);
}

let cssRewrites = 0;
html = html.replace(/href="(\/_expo\/static\/css\/[^"]+\.css)"/g, (_whole, path) => {
  cssRewrites += 1;
  return 'href="' + workerBase + path + '"';
});
if (cssRewrites < 1) {
  throw new Error('Expo web stylesheet reference was not found in ' + indexPath);
}

html = html.replace(
  /<link rel="stylesheet" href="(https:\/\/(?:api\.ladygo-kav\.ru|ladygo-edge-router\.nasral08-16\.workers\.dev\/api|ladygo-kav\.ru\/api|ladygo-api\.nasral08-16\.workers\.dev)\/app-static\/(_expo\/static\/css\/[^"]+))">/g,
  (_whole, proxyUrl, originalPath) => '<link rel="stylesheet" href="' + proxyUrl
    + '" onerror="this.onerror=null;this.href=&quot;/' + originalPath + '&quot;">'
);

const loader = `<script id="ladygo-bundle-loader" data-bundle-path="${bundlePath}">
(function () {
  var workerBase = '${workerBase}';
  var bundlePath = '${bundlePath}';
  var bundleUrl = bundlePath + '?ladygo_build=${buildTag}';
  var sources = [workerBase + bundleUrl, 'https://api.ladygo-kav.ru/app-static' + bundleUrl, 'https://api-gateway.ladygo-kav.ru/app-static' + bundleUrl, 'https://ladygo-api.nasral08-16.workers.dev/app-static' + bundleUrl, bundleUrl];
  var root = document.getElementById('root');

  // Refresh an older installed service worker before loading the current bundle.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then(function (registrations) {
      registrations.forEach(function (registration) {
        registration.update().catch(function () {});
      });
    }).catch(function () {});
  }

  function showFailure() {
    if (!root || !document.getElementById('ladygo-boot')) return;
    root.innerHTML = '<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#F7F7F2;font-family:Arial,sans-serif;color:#17231C"><div style="width:100%;max-width:420px;padding:24px;border:1px solid #E1E9E2;border-radius:20px;background:#fff;box-shadow:0 12px 32px rgba(20,70,40,.08)"><div style="font-size:28px;font-weight:900;color:#13834B">LadyGo</div><h2 style="font-size:18px;margin:12px 0 8px">Не удалось загрузить приложение</h2><p style="font-size:14px;line-height:1.5;color:#68756D">Не удалось получить файл приложения из доступных сетевых адресов. Проверьте подключение и повторите загрузку.</p><button id="ladygo-retry-load" style="width:100%;min-height:48px;border:0;border-radius:12px;background:#13834B;color:#fff;font-weight:800;font-size:15px">Повторить загрузку</button><a href="/download.html" style="display:block;text-align:center;margin-top:14px;color:#13834B;font-weight:700">Скачать приложение для Android</a></div></div>';
    var button = document.getElementById('ladygo-retry-load');
    if (button) button.addEventListener('click', function () { window.location.reload(); });
  }

  function loadNext() {
    if (!sources.length) {
      showFailure();
      return;
    }
    var src = sources.shift();
    var script = document.createElement('script');
    var settled = false;
    var timeout = window.setTimeout(function () {
      if (settled) return;
      settled = true;
      script.remove();
      loadNext();
    }, 10000);
    script.async = true;
    script.src = src;
    script.onload = function () {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
    };
    script.onerror = function () {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      script.remove();
      loadNext();
    };
    document.body.appendChild(script);
  }

  loadNext();
  window.setTimeout(function () {
    if (document.getElementById('ladygo-boot')) showFailure();
  }, 26000);
})();
</script>`;

html = html.replace(scriptPattern, loader);
writeFileSync(indexPath, html);
console.log('LadyGo web assets now load through the Cloudflare edge proxy first, with same-origin fallback.');
console.log('Bundle:', bundlePath);
console.log('Stylesheet links redirected:', cssRewrites);
