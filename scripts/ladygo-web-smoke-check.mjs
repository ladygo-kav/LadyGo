import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const app = read('src/LadyGoApp.js');
const webPlatform = read('src/platform.web.js');
const nativePlatform = read('src/platform.native.js');
const mapWeb = read('src/YandexMapkit.web.js');
const mapNative = read('src/YandexMapkit.native.js');
const supabase = read('src/supabase.js');
const config = JSON.parse(read('app.json'));
const pkg = JSON.parse(read('package.json'));
const webRoot = read('App.web.js');
const index = read('index.html');
const publicIndex = read('public/index.html');
const oldDownload = read('download.html');
const publicUpdatePolicy = JSON.parse(read('public/app-update.json'));
const signOutMatch = app.match(/const signOut = async \(\) => \{([\s\S]*?)\n  \};/);
assert.ok(signOutMatch, 'Account sign-out handler exists');
assert.ok(signOutMatch[1].includes("supabase.auth.signOut({ scope: 'local' })"), 'Sign-out ends only the current Supabase session');
assert.ok(!signOutMatch[1].includes('setAuthMode'), 'Sign-out does not call an undefined auth-mode setter');
assert.ok(signOutMatch[1].includes('setRegister(false)') && signOutMatch[1].includes('setLoginWithEmail(false)') && !app.includes('setPasswordRecoveryMode'), 'Sign-out resets the remaining auth form modes and no recovery state exists');
assert.ok(!app.includes('resetPasswordForEmail') && !app.includes('Забыли пароль?') && !app.includes('reset-password'), 'The shared web and native UI has no password-reset entry point or recovery flow');
assert.ok(signOutMatch[1].includes('setProfile(null)') && signOutMatch[1].includes('setSession(null)'), 'Sign-out clears the active local identity');


const callbackDeclarations = [...app.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*useCallback\s*\(/g)];
for (const declaration of callbackDeclarations) {
  const callbackName = declaration[1];
  const beforeInitialization = app.slice(0, declaration.index);
  assert.ok(!new RegExp('\\b' + callbackName + '\\b').test(beforeInitialization),
    'Callback ' + callbackName + ' must be declared before any earlier render-time reference.');
}

assert.equal(config.expo.web.bundler, 'metro');
assert.equal(config.expo.web.output, 'single');
assert.ok(pkg.dependencies['react-dom'] && pkg.dependencies['react-native-web'] && pkg.dependencies['@expo/metro-runtime']);
assert.ok(app.includes("from './platform'") && app.includes("from './YandexMapkit'"));
assert.ok(nativePlatform.includes("from 'expo-yandex-mapkit'") === false, 'Native map is resolved by its platform-specific module');
assert.ok(mapNative.includes("from 'expo-yandex-mapkit'"), 'Android continues to use the native Yandex MapKit SDK');
assert.ok(mapWeb.includes('api-maps.yandex.ru/2.1/') && mapWeb.includes('EXPO_PUBLIC_YANDEX_MAPS_JS_API_KEY'));
assert.ok(mapWeb.includes('YANDEX_PROXY_BASE') && mapWeb.includes("requestYandexProxy('/geocode'") && mapWeb.includes("requestYandexProxy('/suggest'"), 'Web address lookup uses the server-side Yandex Geocoder and Geosuggest proxy');
assert.ok(mapWeb.includes('findDrivingRoutes') && mapWeb.includes('parseGeocoderV1') && mapWeb.includes('normalizeGeocoderV1'));
assert.ok(mapWeb.includes('coordinateQuery') && mapWeb.includes("longitude.toFixed(6) + ',' + latitude.toFixed(6)") && mapWeb.includes('const coordinates = [latitude, longitude]'), 'Reverse GPS coordinates are translated to the Yandex Geocoder API longitude-latitude request order');
assert.ok(mapWeb.includes("split(/\\s+/)") && mapWeb.includes("/^(?:not-used)$/") === false && mapWeb.includes("value.match(/^\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*$/)"), 'Geocoder coordinate parsing handles whitespace, signed decimals and longitude-latitude conversion correctly');
assert.ok(mapWeb.includes("['house', 'street', 'locality']"), 'Reverse geocoding progressively resolves house, street, and locality labels');
assert.ok(app.includes('async function findAddresses(query, contextPoint)') && app.includes('...(boundedBy ? { boundedBy } : {})') && app.includes("{ kind: 'locality', resultPageSize: 2 }") && app.includes('Address-to-coordinate geocoding is the primary path') && app.includes('lastGeocoderError') && app.includes('setAddressSearchError') && app.includes('домен ladygo-kav.ru'), 'Address search uses locality context, direct geocoding and visible API error reporting');
assert.ok(app.includes('canonicalStreetAddress') && app.includes('улица '), 'Russian street-and-house queries are normalized for Yandex Geocoder');
assert.ok(app.includes('ADDRESS_UNRESOLVED_LABEL') && !app.includes('Точка на карте ('), 'Unresolved reverse geocoding does not expose raw coordinates as an address');
assert.ok(read('public/sw.js').includes('ladygo-app-shell-v16'), 'Address search update invalidates the previous browser app shell cache');
assert.ok(!mapWeb.includes('boundsFor(userPosition)'), 'Browser address search is not constrained by the current GPS location');
assert.ok(mapWeb.includes('setZoom(zoom, options = {})'), 'Web Yandex map adapter provides map zoom controls');
assert.ok(!mapWeb.includes('suggest_apikey=') && !mapWeb.includes('EXPO_PUBLIC_YANDEX_GEOCODER_API_KEY') && !mapWeb.includes('EXPO_PUBLIC_YANDEX_MAPS_SUGGEST_API_KEY'), 'Geocoder and Geosuggest credentials are not exposed in the browser bundle');
assert.ok(mapWeb.includes('findDrivingRoutes') && mapWeb.includes('maps.route'), 'Web routing uses the official Yandex Maps JavaScript API');
assert.ok(webPlatform.includes('navigator.geolocation') && webPlatform.includes('window.Notification'));
assert.ok(app.includes("Platform.OS === 'web' && data.role === 'driver'"), 'Driver web sessions are rejected');
assert.ok(app.includes("Platform.OS !== 'web' && tab === 'driver'"), 'Driver workspace is not shown on website');
assert.ok(app.includes("Platform.OS !== 'web' && tab === 'apply'"), 'Driver application form is not shown on website');
assert.ok(app.includes("Platform.OS !== 'web' && profile?.role === 'passenger'"), 'Become-a-driver option is hidden from the web profile');
assert.ok(app.includes("tab === 'admin' && (profile?.role === 'admin'"), 'Admin workspace remains present');
assert.ok(app.includes("event: 'INSERT', schema: 'public', table: 'notifications'"), 'Browser notification events use Supabase Realtime');
assert.ok(supabase.includes('detectSessionInUrl: Platform.OS === \'web\''));
assert.ok(supabase.includes("storage: Platform.OS === 'web' ? undefined : AsyncStorage"));
assert.ok(webRoot.includes("register('/sw.js')"));
assert.ok(read('public/sw.js').includes("['script','style','image','font'].includes(request.destination)"), 'App assets are cached without caching authenticated API data');
assert.ok(index.includes('manifest.webmanifest'));
assert.ok(oldDownload.includes('Скачать APK'), 'Original Android download page is preserved at /download.html');
assert.ok(!webRoot.includes('LadyGoDownloadBanner') && !webRoot.includes('ladygo-download-cta'), 'The old full-width download strip is removed from the browser app');
assert.ok(app.includes('Скачать приложение') && app.includes('Скачать приложение ↓') && app.includes('https://github.com/ladygo-kav/LadyGo/releases/latest/download/LadyGo.apk'), 'The compact direct APK download action is placed beside the LadyGo brand in the app header');
assert.ok(app.includes('expandedMapHeight') && app.includes('0.60'), 'Passenger map is sized to approximately 60 percent of the available viewport');
assert.ok(mapWeb.includes('new maps.Map(hostRef.current, {') && mapWeb.includes('center: [lat, lon], zoom:'), 'Yandex Maps is initialized with the required state object, not an invalid four-argument constructor');
assert.ok(mapWeb.includes('fitToViewport') && mapWeb.includes('ResizeObserver'), 'Yandex map resizes when the map viewport changes');
assert.ok(read('public/sw.js').includes("ladygo-app-shell-v16"), 'The website refreshes the previous service-worker cache after the Yandex address-search update');
assert.ok(app.includes("https://ladygo-kav.ru/app-update.json") && app.includes("https://ladygo-kav.ru/download.html") && !app.includes('ladygo.pages.dev/#download'), 'App update prompts and fallback links use the canonical custom domain');
assert.equal(publicUpdatePolicy.enabled, true);
assert.equal(publicUpdatePolicy.minimumVersion, '1.17.36');
assert.equal(publicUpdatePolicy.downloadUrl, 'https://github.com/ladygo-kav/LadyGo/releases/latest/download/LadyGo.apk');
assert.ok(!index.includes('ladygo.pages.dev') && index.includes('https://ladygo-kav.ru/'), 'Web metadata is canonical to ladygo-kav.ru, not pages.dev');
assert.ok(publicIndex.includes('%WEB_TITLE%') && publicIndex.includes('https://ladygo-kav.ru/') && publicIndex.includes('ladygo-kav.ru/og-cover.svg') && publicIndex.includes('/manifest.webmanifest'), 'Expo Metro uses the public HTML template with the LadyGo title, canonical domain, social image and PWA metadata');
assert.ok(!mapWeb.toLowerCase().includes('maplibre') && !mapWeb.toLowerCase().includes('openstreetmap') && !mapWeb.includes('google.com/maps'));
console.log('LadyGo web-role and platform-adapter smoke checks passed.');

const yandexWebAdapter = read('src/YandexMapkit.web.js');
assert.ok(yandexWebAdapter.includes('propsRef.current.onMapError?.(error)'), 'Yandex browser adapter reports map startup failures to the shared screen');
assert.ok(yandexWebAdapter.includes('Проверьте доступность api-maps.yandex.ru') && yandexWebAdapter.includes('script.parentNode.removeChild(script)'), 'Yandex browser loader cleans up timed-out scripts and reports actionable network/key errors');

assert.ok(publicIndex.includes('id="ladygo-boot"') && publicIndex.includes('ladygo-boot-spinner'), 'The exported website displays a branded loading screen instead of a blank white page while JavaScript initializes');
assert.ok(app.includes('auth bootstrap safety deadline reached') && app.includes("Auth bootstrap exceeded 8 seconds") && app.includes('clearTimeout(bootFailSafe)'), 'A stalled Supabase browser auth restore cannot leave the app behind an endless loading spinner');
assert.ok(read('.github/workflows/ladygo-web.yml').includes('npx expo export --platform web --output-dir dist --clear') && !read('.github/workflows/ladygo-web.yml').includes('--no-minify'), 'Production web bundle is minified to reduce startup time on mobile networks');
assert.ok(read('public/sw.js').includes('ladygo-app-shell-v16'), 'The new release invalidates the previous service-worker cache');
