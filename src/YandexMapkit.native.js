import {
  YandexMapView,
  Marker,
  Polyline,
  findDrivingRoutes as nativeFindDrivingRoutes
} from 'expo-yandex-mapkit';

const YANDEX_PROXY_BASES = [
  'https://ladygo-kav.ru/api/yandex',
  'https://ladygo-edge-router.nasral08-16.workers.dev/api/yandex',
  'https://ladygo-api.nasral08-16.workers.dev/yandex'
];
const YANDEX_REQUEST_TIMEOUT_MS = 2800;
const YANDEX_TOTAL_TIMEOUT_MS = 8500;
const YANDEX_CACHE_TTL_MS = 45_000;
const yandexResponseCache = new Map();

function coordinateQuery(query) {
  if (Array.isArray(query) && query.length >= 2) {
    const latitude = Number(query[0]);
    const longitude = Number(query[1]);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)
      && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
      return longitude.toFixed(6) + ',' + latitude.toFixed(6);
    }
    return '';
  }
  const value = String(query || '').trim();
  const pair = value.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (pair) {
    const latitude = Number(pair[1]);
    const longitude = Number(pair[2]);
    if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
      return longitude.toFixed(6) + ',' + latitude.toFixed(6);
    }
  }
  return value;
}

function normalizeGeocoderV1(item) {
  const geoObject = item?.GeoObject || item;
  const position = String(geoObject?.Point?.pos || '').trim().split(/\s+/).map(Number);
  if (position.length < 2 || !position.every(Number.isFinite)) return null;
  const longitude = position[0];
  const latitude = position[1];
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const meta = geoObject?.metaDataProperty?.GeocoderMetaData || {};
  const address = meta.Address || {};
  const name = String(geoObject?.name || address.formatted || meta.text || '').trim();
  const description = String(geoObject?.description || '').trim();
  const formattedAddress = String(
    address.formatted || meta.text || [name, description].filter(Boolean).join(', ')
  ).trim();
  return {
    latitude,
    longitude,
    point: { latitude, longitude },
    name,
    title: name,
    subtitle: description,
    formattedAddress,
    uri: geoObject?.uri || null,
    kind: meta.kind || null,
    precision: meta.precision || null
  };
}

function parseGeocoderV1(payload) {
  const members = payload?.response?.GeoObjectCollection?.featureMember;
  return (Array.isArray(members) ? members : [])
    .map(normalizeGeocoderV1)
    .filter(Boolean);
}

function createAbortError() {
  const error = new Error('Address search was cancelled');
  error.name = 'AbortError';
  return error;
}

async function requestYandexProxy(path, params, externalSignal = null) {
  if (externalSignal?.aborted) throw createAbortError();
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const queryString = query.toString();
  const cacheKey = path + '?' + queryString;
  const cached = yandexResponseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.payload;

  let lastError = null;
  const deadline = Date.now() + YANDEX_TOTAL_TIMEOUT_MS;
  for (const base of YANDEX_PROXY_BASES) {
    if (externalSignal?.aborted) throw createAbortError();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    externalSignal?.addEventListener?.('abort', abortFromCaller, { once: true });
    const timeoutId = setTimeout(
      () => controller.abort(),
      Math.max(100, Math.min(YANDEX_REQUEST_TIMEOUT_MS, remaining))
    );
    try {
      const response = await fetch(base + path + (queryString ? '?' + queryString : ''), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal
      });
      const body = await response.text();
      let payload;
      try {
        payload = body ? JSON.parse(body) : {};
      } catch (_) {
        lastError = new Error('Сервер Яндекс Адресов вернул некорректный ответ.');
        continue;
      }
      if (!response.ok) {
        const message = payload?.message || payload?.error || ('HTTP ' + response.status);
        lastError = new Error('LadyGo Yandex ' + path + ': ' + message);
        lastError.status = response.status;
        if (![403, 404, 408, 429, 500, 502, 503, 504, 520, 522, 523, 524].includes(response.status)) {
          throw lastError;
        }
        continue;
      }
      yandexResponseCache.set(cacheKey, {
        payload,
        expiresAt: Date.now() + YANDEX_CACHE_TTL_MS
      });
      if (yandexResponseCache.size > 120) {
        const firstKey = yandexResponseCache.keys().next().value;
        if (firstKey) yandexResponseCache.delete(firstKey);
      }
      return payload;
    } catch (error) {
      if (externalSignal?.aborted) throw createAbortError();
      lastError = error;
      console.warn('LadyGo server-side Yandex route failed:', base, error?.message || error);
    } finally {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener?.('abort', abortFromCaller);
    }
  }
  if (externalSignal?.aborted) throw createAbortError();
  throw lastError || new Error('Серверы поиска адресов временно недоступны.');
}

export async function searchText(query, options = {}) {
  const geocode = coordinateQuery(query);
  if (!geocode) return [];
  const params = {
    geocode,
    lang: 'ru_RU',
    results: Math.min(10, Math.max(1, Number(options.resultPageSize || 10)))
  };
  if (options.kind) params.kind = options.kind;
  if (options.skip) params.skip = options.skip;
  const payload = await requestYandexProxy('/geocode', params, options.signal || null);
  return parseGeocoderV1(payload);
}

export async function suggest(query, options = {}) {
  const text = String(query || '').trim();
  if (text.length < 2) return [];
  const params = {
    text,
    lang: 'ru_RU',
    results: Math.min(10, Math.max(1, Number(options.resultPageSize || 10))),
    types: typeof options.types === 'string' && options.types ? options.types : 'geo',
    print_address: 1,
    attrs: 'uri'
  };
  if (options.orgAddressKind) params.org_address_kind = String(options.orgAddressKind);
  if (options.countries) params.countries = String(options.countries);
  const payload = await requestYandexProxy('/suggest', params, options.signal || null);
  const rows = Array.isArray(payload?.results) ? payload.results : [];
  return rows.map(row => {
    const title = String(row?.title?.text || row?.title || '').trim();
    const subtitle = String(row?.address?.formatted_address || row?.subtitle?.text || '').trim();
    return { title, subtitle, searchText: title, uri: row?.uri || null };
  }).filter(item => item.title);
}

export async function searchPoint(point, options = {}) {
  const latitude = Number(point?.latitude);
  const longitude = Number(point?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
  const coordinate = [latitude, longitude];
  const kinds = options.kind ? [options.kind] : ['house', 'street', 'locality'];
  const pageSize = Math.max(2, Number(options.resultPageSize || 5));
  for (const kind of kinds) {
    if (options.signal?.aborted) return [];
    try {
      const matches = await searchText(coordinate, { ...options, kind, resultPageSize: pageSize });
      if (matches.length) return matches;
    } catch (error) {
      if (options.signal?.aborted) return [];
      console.warn('LadyGo Yandex reverse geocoding failed:', kind, error?.message || error);
    }
  }
  if (!options.kind && !options.signal?.aborted) {
    try {
      return await searchText(coordinate, { ...options, resultPageSize: pageSize });
    } catch (error) {
      if (!options.signal?.aborted) console.warn('LadyGo Yandex unrestricted reverse geocoding failed:', error?.message || error);
    }
  }
  return [];
}

export async function resolveURI(uri, options = {}) {
  const value = String(uri || '').trim();
  if (!value) return [];
  const payload = await requestYandexProxy('/geocode', {
    uri: value,
    lang: 'ru_RU',
    results: Math.min(10, Math.max(1, Number(options.resultPageSize || 1)))
  }, options.signal || null);
  return parseGeocoderV1(payload);
}

export async function findDrivingRoutes(points) {
  return nativeFindDrivingRoutes(points);
}

export { YandexMapView, Marker, Polyline };
