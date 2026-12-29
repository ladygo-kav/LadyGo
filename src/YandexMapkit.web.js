import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { Text, View } from 'react-native';

let apiPromise = null;
const yandexResponseCache = new Map();
const yandexInFlight = new Map();
const YANDEX_CACHE_TTL_MS = 45_000;

function loadMapsApi() {
  if (typeof window === 'undefined') return Promise.reject(new Error('Яндекс Карты доступны только в браузере.'));
  if (window.ymaps) return Promise.resolve(window.ymaps);
  if (apiPromise) return apiPromise;
  const key = process.env.EXPO_PUBLIC_YANDEX_MAPS_JS_API_KEY;
  const suggestKey = process.env.EXPO_PUBLIC_YANDEX_MAPS_SUGGEST_API_KEY;
  if (!key) return Promise.reject(new Error('Не настроен ключ JavaScript API Яндекс Карт.'));
  apiPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let settled = false;
    const finishWithError = message => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      script.onload = null;
      script.onerror = null;
      if (script.parentNode) script.parentNode.removeChild(script);
      apiPromise = null;
      reject(new Error(message));
    };
    const timeout = window.setTimeout(() => finishWithError(
      'Яндекс Карты не ответили за 12 секунд. Проверьте доступность api-maps.yandex.ru и ограничения ключа для ladygo-kav.ru.'
    ), 12000);
    // Map rendering uses the browser Maps JS key only. Address search is
    // routed through LadyGo's server-side Geocoder and Geosuggest secrets.
    script.src = 'https://api-maps.yandex.ru/2.1/?apikey=' + encodeURIComponent(key) + '&lang=ru_RU&coordorder=latlong'
      + (suggestKey ? '&suggest_apikey=' + encodeURIComponent(suggestKey) : '');
    script.async = true;
    script.onload = () => {
      if (!window.ymaps) { finishWithError('Скрипт Яндекс Карт загрузился, но API не инициализировалось. Проверьте ключ JavaScript API.'); return; }
      try {
        window.ymaps.ready(() => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeout);
          resolve(window.ymaps);
        });
      } catch (error) {
        finishWithError('Ошибка инициализации Яндекс Карт: ' + (error?.message || error));
      }
    };
    script.onerror = () => finishWithError(
      'Браузер не смог загрузить api-maps.yandex.ru. Проверьте сетевой доступ и разрешённые домены ключа.'
    );
    document.head.appendChild(script);
  });
  return apiPromise;
}

function readYandexProperty(source, key) {
  try {
    const value = source?.get?.(key);
    if (value !== undefined && value !== null) return value;
  } catch (_) {}
  return source?.[key];
}

function normalize(item) {
  const pair = item?.geometry?.getCoordinates?.();
  if (!Array.isArray(pair) || pair.length < 2) return null;
  // Yandex Maps JS geometry coordinates are [latitude, longitude].
  const latitude = Number(pair[0]), longitude = Number(pair[1]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const properties = item?.properties;
  const metaRoot = readYandexProperty(properties, 'metaDataProperty') || {};
  const meta = readYandexProperty(metaRoot, 'GeocoderMetaData')
    || readYandexProperty(properties, 'metaDataProperty.GeocoderMetaData') || {};
  const address = readYandexProperty(meta, 'Address') || {};
  const name = readYandexProperty(properties, 'name') || readYandexProperty(address, 'formatted') || '';
  const description = readYandexProperty(properties, 'description') || '';
  const formattedAddress = readYandexProperty(address, 'formatted')
    || readYandexProperty(meta, 'text')
    || readYandexProperty(properties, 'text')
    || [name, description].filter(Boolean).join(', ');
  return {
    latitude, longitude, point: { latitude, longitude },
    name: String(name || '').trim(), title: String(name || '').trim(),
    subtitle: String(description || '').trim(),
    formattedAddress: String(formattedAddress || '').trim()
  };
}

async function searchWithYandexControl(maps, query, options = {}) {
  const SearchControl = maps?.control?.SearchControl;
  if (typeof SearchControl !== 'function') return [];
  const pageSize = Math.min(20, Math.max(1, Number(options.resultPageSize || 10)));
  const controlOptions = {
    provider: 'yandex#map',
    results: pageSize,
    noCentering: true,
    noPlacemark: true,
    noPopup: true,
    noSuggestPanel: true,
    useMapBounds: false,
    searchCoordOrder: 'latlong',
    ...(options.kind ? { kind: options.kind } : {}),
    ...(Array.isArray(options.boundedBy) ? { boundedBy: options.boundedBy } : {})
  };
  const control = new SearchControl({ options: controlOptions });
  // SearchControl expects a string request; coordinates are serialized in
  // the JS API's documented latitude-longitude order.
  const controlQuery = Array.isArray(query) ? query.map(Number).join(', ') : String(query);
  // SearchControl is Yandex's own programmatic map-search provider. It is
  // used when the standalone Geocoder call returns no objects or is denied.
  await control.search(controlQuery, {
    results: pageSize,
    searchCoordOrder: 'latlong',
    ...(options.kind ? { kind: options.kind } : {}),
    ...(Array.isArray(options.boundedBy) ? { boundedBy: options.boundedBy } : {})
  });
  const rows = control.getResultsArray?.() || [];
  return rows.map(normalize).filter(Boolean);
}

function normalizeGeocoderFeature(feature) {
  const item = feature?.GeoObject;
  const position = String(item?.Point?.pos || '').trim().split(/\s+/).map(Number);
  if (position.length < 2 || !position.every(Number.isFinite)) return null;
  const [longitude, latitude] = position;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const meta = item?.metaDataProperty?.GeocoderMetaData || {};
  const address = meta.Address || {};
  const name = String(item?.name || address.formatted || meta.text || '').trim();
  const description = String(item?.description || '').trim();
  return {
    latitude, longitude, point: { latitude, longitude },
    name, title: name, subtitle: description,
    formattedAddress: String(address.formatted || meta.text || [name, description].filter(Boolean).join(', ')).trim()
  };
}

const YANDEX_PROXY_BASES = [
  'https://ladygo-edge-router.nasral08-16.workers.dev/api/yandex',
  'https://api.ladygo-kav.ru/yandex',
  'https://api-gateway.ladygo-kav.ru/yandex',
  'https://ladygo-api.nasral08-16.workers.dev/yandex',
  'https://ladygo-kav.ru/api/yandex'
];
const YANDEX_PROXY_ROUTE_TIMEOUT_MS = 1800;
const YANDEX_PROXY_TOTAL_TIMEOUT_MS = 5600;
const YANDEX_PROXY_COOLDOWN_MS = 60000;
const failedYandexProxyRoutes = new Map();
let preferredYandexProxyBase = YANDEX_PROXY_BASES[0];

async function requestYandexProxy(path, params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const cacheKey = path + '?' + query.toString();
  const cached = yandexResponseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.payload;
  if (yandexInFlight.has(cacheKey)) return yandexInFlight.get(cacheKey);

  const request = (async () => {
    let lastError = null;
    const now = Date.now();
    const routes = [...new Set([preferredYandexProxyBase, ...YANDEX_PROXY_BASES])];
    const availableRoutes = routes.filter(base => (failedYandexProxyRoutes.get(base) || 0) <= now);
    // Keep requests bounded. A slow Yandex gateway must not make every
    // suggestion wait through all five host timeouts.
    const selectedRoutes = availableRoutes.length
      ? availableRoutes
      : [preferredYandexProxyBase || YANDEX_PROXY_BASES[0]];
    const deadline = now + YANDEX_PROXY_TOTAL_TIMEOUT_MS;

    for (const base of selectedRoutes) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const url = base + path + '?' + query.toString();
      const controller = new AbortController();
      const timeoutId = window.setTimeout(
        () => controller.abort(),
        Math.max(100, Math.min(YANDEX_PROXY_ROUTE_TIMEOUT_MS, remaining))
      );
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal
        });
        const body = await response.text();
        let payload;
        try { payload = body ? JSON.parse(body) : {}; }
        catch (_) { payload = { error: body || 'Invalid JSON from Yandex proxy' }; }
        if (!response.ok) {
          const message = payload?.message || payload?.error || ('HTTP ' + response.status);
          const error = new Error('LadyGo Yandex ' + path + ': ' + message);
          error.status = response.status;
          error.code = payload?.code || payload?.error;
          lastError = error;
          if ([400, 401, 405, 410].includes(response.status)) throw error;
          failedYandexProxyRoutes.set(base, Date.now() + YANDEX_PROXY_COOLDOWN_MS);
          continue;
        }
        failedYandexProxyRoutes.delete(base);
        preferredYandexProxyBase = base;
        yandexResponseCache.set(cacheKey, { payload, expiresAt: Date.now() + YANDEX_CACHE_TTL_MS });
        if (yandexResponseCache.size > 120) {
          const firstKey = yandexResponseCache.keys().next().value;
          if (firstKey) yandexResponseCache.delete(firstKey);
        }
        return payload;
      } catch (error) {
        lastError = error?.name === 'AbortError'
          ? new Error('Маршрут Яндекс Адресов не ответил за 1,8 секунды.')
          : error;
        failedYandexProxyRoutes.set(base, Date.now() + YANDEX_PROXY_COOLDOWN_MS);
        console.warn('LadyGo Yandex proxy route failed:', base, lastError?.message || lastError);
        if ([400, 401, 405, 410].includes(Number(error?.status))) throw error;
      } finally {
        window.clearTimeout(timeoutId);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error('Сервис Яндекс Адресов не ответил за 5,6 секунды.');
    }
    throw lastError || new Error('Все серверы поиска адресов временно недоступны');
  })();
  yandexInFlight.set(cacheKey, request);
  try { return await request; }
  finally { yandexInFlight.delete(cacheKey); }
}

function normalizeGeocoderV1(item) {
  const geoObject = item?.GeoObject || item;
  const position = String(geoObject?.Point?.pos || '').trim().split(/\s+/).map(Number);
  if (position.length < 2 || !position.every(Number.isFinite)) return null;
  // Geocoder API v1 returns Point.pos as "longitude latitude".
  const longitude = position[0], latitude = position[1];
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const meta = geoObject?.metaDataProperty?.GeocoderMetaData || {};
  const address = meta?.Address || {};
  const name = String(geoObject?.name || address?.formatted || meta?.text || '').trim();
  const description = String(geoObject?.description || '').trim();
  const formattedAddress = String(address?.formatted || meta?.text || [name, description].filter(Boolean).join(', ')).trim();
  return {
    latitude,
    longitude,
    point: { latitude, longitude },
    name,
    title: name,
    subtitle: description,
    formattedAddress,
    uri: geoObject?.uri || null,
    kind: meta?.kind || null,
    precision: meta?.precision || null
  };
}

function parseGeocoderV1(payload) {
  const members = payload?.response?.GeoObjectCollection?.featureMember;
  return (Array.isArray(members) ? members : [])
    .map(normalizeGeocoderV1)
    .filter(Boolean);
}

function coordinateQuery(query) {
  if (Array.isArray(query) && query.length >= 2) {
    const latitude = Number(query[0]), longitude = Number(query[1]);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)
      && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
      return longitude.toFixed(6) + ',' + latitude.toFixed(6);
    }
    return '';
  }
  const value = String(query || '').trim();
  const pair = value.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (pair) {
    const latitude = Number(pair[1]), longitude = Number(pair[2]);
    if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
      return longitude.toFixed(6) + ',' + latitude.toFixed(6);
    }
  }
  return value;
}

async function geocode(query, options = {}) {
  const normalizedQuery = coordinateQuery(query);
  if (!normalizedQuery) return [];
  const pageSize = Math.min(10, Math.max(1, Number(options.resultPageSize || 10)));
  const params = {
    geocode: normalizedQuery,
    lang: 'ru_RU',
    results: pageSize
  };
  if (options.kind) params.kind = options.kind;
  if (options.skip) params.skip = options.skip;

  let proxyError = null;
  try {
    const payload = await requestYandexProxy('/geocode', params);
    const matches = parseGeocoderV1(payload);
    if (matches.length) return matches;
    // The browser Maps JS API may resolve a POI/address that the HTTP Geocoder
    // returned as an empty collection; use it as a bounded secondary resolver.
  } catch (error) {
    proxyError = error;
    console.warn('LadyGo Yandex server geocoder unavailable; trying official browser API:', error?.message || error);
  }

  // Browser-side Yandex search is a bounded recovery path only when the
  // server proxy actually failed, not when Yandex returned a valid empty set.
  try {
    const maps = await loadMapsApi();
    const jsOptions = {
      results: pageSize,
      searchCoordOrder: 'latlong',
      ...(options.kind ? { kind: options.kind } : {}),
      ...(Array.isArray(options.boundedBy) ? { boundedBy: options.boundedBy } : {}),
      ...(typeof options.strictBounds === 'boolean' ? { strictBounds: options.strictBounds } : {})
    };
    const response = await maps.geocode(query, jsOptions);
    const rows = response?.geoObjects;
    const matches = [];
    for (let index = 0; index < Number(rows?.getLength?.() || 0); index += 1) {
      const match = normalize(rows.get(index));
      if (match) matches.push(match);
    }
    if (matches.length) return matches;

    const controlMatches = await searchWithYandexControl(maps, query, options);
    if (controlMatches.length) return controlMatches;
  } catch (error) {
    console.warn('LadyGo Yandex browser geocoder failed:', error?.message || error);
    if (!proxyError) proxyError = error;
  }

  if (proxyError) throw proxyError;
  return [];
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
  try {
    const payload = await requestYandexProxy('/suggest', params);
    const rows = Array.isArray(payload?.results) ? payload.results : [];
    const items = rows.map(row => {
      const title = String(row?.title?.text || row?.title || '').trim();
      const subtitle = String(row?.address?.formatted_address || row?.subtitle?.text || '').trim();
      return { title, subtitle, searchText: title, uri: row?.uri || null };
    }).filter(item => item.title);
    if (items.length) return items;
  } catch (error) {
    console.warn('LadyGo Yandex server suggestions unavailable; trying official browser API:', error?.message || error);
  }

  const maps = await loadMapsApi();
  if (typeof maps.suggest !== 'function') return [];
  const rows = await maps.suggest(text, {
    results: Math.min(10, Math.max(1, Number(options.resultPageSize || 10))),
    ...(Array.isArray(options.boundedBy) ? { boundedBy: options.boundedBy } : {})
  });
  return (Array.isArray(rows) ? rows : []).map(row => ({
    title: String(row?.value || row?.displayName || '').trim(),
    subtitle: String(row?.displayName || '').trim(),
    searchText: String(row?.value || row?.displayName || '').trim(),
    uri: row?.uri || null
  })).filter(item => item.title);
}

export async function searchText(query, options = {}) {
  return geocode(query, options);
}

export async function searchPoint(point, options = {}) {
  const latitude = Number(point?.latitude), longitude = Number(point?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
  const coordinates = [latitude, longitude];
  const kinds = options.kind ? [options.kind] : ['house', 'street', 'locality'];
  const pageSize = Math.max(2, Number(options.resultPageSize || 5));
  // One coordinate request per precision. The previous nested loops repeated
  // the same normalized coordinate twice for every kind, multiplying latency.
  for (const kind of kinds) {
    try {
      const matches = await geocode(coordinates, { ...options, kind, resultPageSize: pageSize });
      if (matches.length) return matches;
    } catch (error) {
      console.warn('LadyGo server-side Yandex reverse geocoding failed:', kind, error?.message || error);
    }
  }
  if (!options.kind) {
    try {
      return await geocode(coordinates, { ...options, resultPageSize: pageSize });
    } catch (error) {
      console.warn('LadyGo unrestricted Yandex reverse geocoding failed:', error?.message || error);
    }
  }
  return [];
}

export async function resolveURI(uri, options = {}) {
  const value = String(uri || '').trim();
  if (!value) return [];
  try {
    const payload = await requestYandexProxy('/geocode', {
      uri: value,
      lang: 'ru_RU',
      results: Math.min(10, Math.max(1, Number(options.resultPageSize || 1)))
    });
    const matches = parseGeocoderV1(payload);
    if (matches.length) return matches;
  } catch (error) {
    console.warn('LadyGo Yandex server URI lookup unavailable; trying browser API:', error?.message || error);
  }
  try {
    const maps = await loadMapsApi();
    const response = await maps.geocode(value, { results: Math.min(10, Math.max(1, Number(options.resultPageSize || 1))), searchCoordOrder: 'latlong' });
    const rows = response?.geoObjects;
    const matches = [];
    for (let index = 0; index < Number(rows?.getLength?.() || 0); index += 1) {
      const item = normalize(rows.get(index));
      if (item) matches.push(item);
    }
    return matches;
  } catch (error) {
    console.warn('LadyGo Yandex browser URI lookup failed:', error?.message || error);
    return [];
  }
}

export async function findDrivingRoutes(points) {
  const maps = await loadMapsApi();
  const pairs = (Array.isArray(points) ? points : [])
    .map(point => [Number(point?.latitude), Number(point?.longitude)])
    .filter(pair => pair.every(Number.isFinite)
      && Math.abs(pair[0]) <= 90 && Math.abs(pair[1]) <= 180);
  if (pairs.length < 2) return [];
  const route = await maps.route(pairs, { mapStateAutoApply: false });
  const path = route?.getPaths?.()?.get?.(0);
  const geometry = route?.geometry || path?.geometry;
  const coordinates = geometry?.getCoordinates?.() || path?.getCoordinates?.() || [];
  return coordinates.length
    ? [{ points: coordinates.map(([latitude, longitude]) => ({ latitude, longitude })) }]
    : [];
}


// Web children are declarative overlay descriptions. They are intentionally
// not rendered as DOM nodes: the adapter translates them into native Yandex
// MapKit GeoObjects. Keep these functions exported so JSX elements have stable
// component identities when YandexMapView inspects its children.
export function Marker(_props) {
  return null;
}
Marker.displayName = 'LadyGoYandexMarker';

export function Polyline(_props) {
  return null;
}
Polyline.displayName = 'LadyGoYandexPolyline';

function childItems(children) {
  const markers = [];
  const polylines = [];
  const visit = node => {
    if (node == null || typeof node === 'boolean') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!React.isValidElement(node)) return;
    if (node.type === Marker || node.type?.displayName === 'LadyGoYandexMarker') {
      markers.push(node.props || {});
      return;
    }
    if (node.type === Polyline || node.type?.displayName === 'LadyGoYandexPolyline') {
      polylines.push(node.props || {});
      return;
    }
    // Fragments and ordinary layout nodes (View/Text) may contain overlays.
    visit(node.props?.children);
  };
  visit(children);
  return { markers, polylines };
}

function labelFrom(children) {
  const parts = [];
  const visit = node => {
    if (node == null || typeof node === 'boolean') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node === 'string' || typeof node === 'number') {
      parts.push(String(node));
      return;
    }
    if (React.isValidElement(node)) visit(node.props?.children);
  };
  visit(children);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

export const YandexMapView = forwardRef(function LadyGoYandexMapWeb(props, forwardedRef) {
  const hostRef = useRef(null);
  const mapRef = useRef(null);
  const overlaysRef = useRef([]);
  const driverMarkerRef = useRef(null);
  const driverMarkerFrameRef = useRef(0);
  const propsRef = useRef(props);
  propsRef.current = props;

  const syncOverlays = useCallback(() => {
    const map = mapRef.current, maps = typeof window !== 'undefined' ? window.ymaps : null;
    if (!map || !maps) return;
    // Keep the driver's Placemark attached to the map. Recreating it on
    // every GPS update makes the vehicle jump; interpolate its coordinates.
    overlaysRef.current.forEach(item => {
      if (item === driverMarkerRef.current) return;
      try { map.geoObjects.remove(item); } catch (_) {}
    });
    overlaysRef.current = driverMarkerRef.current ? [driverMarkerRef.current] : [];
    const { markers, polylines } = childItems(propsRef.current.children);
    const hasDriverMarker = markers.some(item => String(item.identifier || '').includes('driver'));
    if (!hasDriverMarker && driverMarkerRef.current) {
      if (driverMarkerFrameRef.current && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(driverMarkerFrameRef.current);
      }
      driverMarkerFrameRef.current = 0;
      try { map.geoObjects.remove(driverMarkerRef.current); } catch (_) {}
      overlaysRef.current = overlaysRef.current.filter(item => item !== driverMarkerRef.current);
      driverMarkerRef.current = null;
    }
    polylines.forEach(item => {
      const points = (item.points || []).map(p => [Number(p.latitude), Number(p.longitude)]).filter(p => p.every(Number.isFinite));
      if (points.length < 2) return;
      const outlineWidth = Number(item.outlineWidth) || 0;
      if (item.outlineColor && outlineWidth > 0) {
        const outline = new maps.Polyline(points, {}, {
          strokeColor: item.outlineColor,
          strokeWidth: Math.max(Number(item.strokeWidth) || 6, outlineWidth),
          strokeOpacity: 0.96
        });
        map.geoObjects.add(outline);
        overlaysRef.current.push(outline);
      }
      const line = new maps.Polyline(points, {}, {
        strokeColor: item.strokeColor || '#2563EB',
        strokeWidth: Number(item.strokeWidth) || 6,
        strokeOpacity: 0.92
      });
      map.geoObjects.add(line);
      overlaysRef.current.push(line);
    });
    markers.forEach(item => {
      const lat = Number(item.point?.latitude), lon = Number(item.point?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const id = String(item.identifier || ''), label = labelFrom(item.children).trim().slice(0, 8);
      const isDriver = id.includes('driver'), isDestination = id.includes('destination'), isStop = id.includes('stop');
      if (isDriver && driverMarkerRef.current) {
        const marker = driverMarkerRef.current;
        const geometry = marker.geometry;
        const from = geometry?.getCoordinates?.() || [lat, lon];
        const to = [lat, lon];
        if (driverMarkerFrameRef.current && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(driverMarkerFrameRef.current);
        }
        driverMarkerFrameRef.current = 0;
        const distance = Math.hypot(Number(from[0]) - lat, Number(from[1]) - lon);
        if (distance < 0.000005 || typeof window.requestAnimationFrame !== 'function') {
          geometry?.setCoordinates?.(to);
        } else {
          let startedAt = 0;
          const duration = 750;
          const animate = timestamp => {
            if (driverMarkerRef.current !== marker) return;
            if (!startedAt) startedAt = timestamp;
            const progress = Math.min(1, (timestamp - startedAt) / duration);
            const eased = 1 - Math.pow(1 - progress, 3);
            geometry.setCoordinates([
              Number(from[0]) + (to[0] - Number(from[0])) * eased,
              Number(from[1]) + (to[1] - Number(from[1])) * eased
            ]);
            if (progress < 1) driverMarkerFrameRef.current = window.requestAnimationFrame(animate);
            else driverMarkerFrameRef.current = 0;
          };
          driverMarkerFrameRef.current = window.requestAnimationFrame(animate);
        }
        overlaysRef.current.push(marker);
        return;
      }
      const marker = new maps.Placemark([lat, lon], { iconCaption: label, hintContent: label || id }, {
        preset: isDriver ? 'islands#blueAutoIcon' : isDestination ? 'islands#darkGreenCircleDotIcon' : isStop ? 'islands#orangeCircleIcon' : 'islands#greenCircleDotIcon',
        zIndex: Number(item.zIndex) || 10, iconCaptionMaxWidth: 90
      });
      map.geoObjects.add(marker);
      if (isDriver) driverMarkerRef.current = marker;
      overlaysRef.current.push(marker);
    });
  }, []);

  useImperativeHandle(forwardedRef, () => ({
    setCenter(position, options = {}) {
      const map = mapRef.current;
      if (map) {
        const pair = [Number(position.latitude), Number(position.longitude)];
        if (pair.every(Number.isFinite)) map.setCenter(pair, Number(position.zoom) || 15, { duration: Math.max(0, Number(options.durationSeconds || 0) * 1000) });
      }
      return Promise.resolve();
    },
    setZoom(zoom, options = {}) {
      const map = mapRef.current;
      const level = Number(zoom);
      if (map && Number.isFinite(level)) map.setZoom(Math.max(3, Math.min(20, level)), { duration: Math.max(0, Number(options.durationSeconds || 0) * 1000) });
      return Promise.resolve();
    },
    fitMarkers(points, options = {}) {
      const map = mapRef.current;
      const pairs = (Array.isArray(points) ? points : []).map(p => [Number(p.latitude), Number(p.longitude)]).filter(p => p.every(Number.isFinite));
      if (map && pairs.length === 1) map.setCenter(pairs[0], 16, { duration: 300 });
      if (map && pairs.length > 1) {
        const lats = pairs.map(p => p[0]), lons = pairs.map(p => p[1]);
        map.setBounds([[Math.min(...lats), Math.min(...lons)], [Math.max(...lats), Math.max(...lons)]], {
          checkZoomRange: true, zoomMargin: Math.max(24, Number(options.edgePadding?.top || 44))
        });
      }
      return Promise.resolve();
    }
  }), []);

  useEffect(() => {
    let alive = true;
    loadMapsApi().then(maps => {
      if (!alive || !hostRef.current || mapRef.current) return;
      const center = propsRef.current.cameraPosition || {};
      const lat = Number(center.latitude) || 43.9052, lon = Number(center.longitude) || 42.7168;
      const map = new maps.Map(hostRef.current, {
        center: [lat, lon], zoom: Number(center.zoom) || 14, controls: ['zoomControl', 'typeSelector']
      }, { suppressMapOpenBlock: true, yandexMapDisablePoiInteractivity: true });
      mapRef.current = map;
      map.events.add('error', event => { propsRef.current.onMapError?.(event?.get?.('error') || event); });
      map.events.add('click', event => {
        const pair = event.get('coords');
        propsRef.current.onMapPress?.({ nativeEvent: { point: { latitude: Number(pair[0]), longitude: Number(pair[1]) } } });
      });
      propsRef.current.onMapReady?.();
      propsRef.current.onMapLoaded?.();
      syncOverlays();
    }).catch(error => { console.error('LadyGo Yandex Maps web adapter failed:', error); propsRef.current.onMapError?.(error); });
    return () => {
      alive = false;
      if (driverMarkerFrameRef.current && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(driverMarkerFrameRef.current);
      }
      driverMarkerFrameRef.current = 0;
      driverMarkerRef.current = null;
      overlaysRef.current = [];
      if (mapRef.current) { try { mapRef.current.destroy(); } catch (_) {} mapRef.current = null; }
    };
  }, [syncOverlays]);

  useEffect(() => { syncOverlays(); }, [props.children, syncOverlays]);
  useEffect(() => {
    const map = mapRef.current, center = props.cameraPosition || {};
    const lat = Number(center.latitude), lon = Number(center.longitude);
    if (map && Number.isFinite(lat) && Number.isFinite(lon)) map.setCenter([lat, lon], Number(center.zoom) || 14, { duration: 250 });
  }, [props.cameraPosition?.latitude, props.cameraPosition?.longitude, props.cameraPosition?.zoom]);

  useEffect(() => {
    const container = mapRef.current?.container;
    if (!container) return undefined;
    let frame = 0;
    const fit = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => { try { container.fitToViewport(); } catch (_) {} });
    };
    fit();
    let observer;
    if (typeof ResizeObserver !== 'undefined' && hostRef.current) {
      observer = new ResizeObserver(fit);
      observer.observe(hostRef.current);
    }
    window.addEventListener('resize', fit);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', fit);
    };
  });

  return <View style={[{ flex: 1, minHeight: 180, width: '100%', overflow: 'hidden' }, props.style]}>
    <View ref={hostRef} collapsable={false} style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }} />
    {!process.env.EXPO_PUBLIC_YANDEX_MAPS_JS_API_KEY ? <View pointerEvents="none" style={{ position: 'absolute', left: 12, right: 12, bottom: 12, padding: 10, borderRadius: 12, backgroundColor: '#FFF9E9', borderWidth: 1, borderColor: '#E8D8AD' }}>
      <Text style={{ color: '#765B26', fontSize: 11, fontWeight: '700' }}>Для отображения карты нужен отдельный ключ JavaScript API Яндекс Карт.</Text>
    </View> : null}
  </View>;
});
