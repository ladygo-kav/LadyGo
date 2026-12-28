import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { Text, View } from 'react-native';

let apiPromise = null;

function loadMapsApi() {
  if (typeof window === 'undefined') return Promise.reject(new Error('Яндекс Карты доступны только в браузере.'));
  if (window.ymaps) return Promise.resolve(window.ymaps);
  if (apiPromise) return apiPromise;
  const key = process.env.EXPO_PUBLIC_YANDEX_MAPS_JS_API_KEY;
  if (!key) return Promise.reject(new Error('Не настроен ключ JavaScript API Яндекс Карт.'));
  const suggestKey = process.env.EXPO_PUBLIC_YANDEX_MAPS_SUGGEST_API_KEY;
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
      'Яндекс Карты не ответили за 20 секунд. Проверьте доступность api-maps.yandex.ru и ограничения ключа для ladygo-kav.ru.'
    ), 20000);
    script.src = 'https://api-maps.yandex.ru/2.1/?apikey=' + encodeURIComponent(key) + '&lang=ru_RU&coordorder=latlong'
      + (suggestKey ? '&suggest_apikey=' + encodeURIComponent(suggestKey) : '');
    script.async = true;
    script.crossOrigin = 'anonymous';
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

async function geocode(query, options = {}) {
  const key = process.env.EXPO_PUBLIC_YANDEX_GEOCODER_API_KEY;
  if (!key) {
    throw new Error('Не настроен отдельный ключ API Геокодера Яндекса. Добавьте EXPO_PUBLIC_YANDEX_GEOCODER_API_KEY в GitHub Actions Secrets.');
  }
  const params = new URLSearchParams({
    apikey: key,
    lang: 'ru_RU',
    format: 'json',
    results: String(Math.min(20, Math.max(1, Number(options.resultPageSize || 10))))
  });
  if (typeof query === 'string' && /^(?:ymapsbm1:|https?:\/\/)/i.test(query)) {
    params.set('uri', query);
  } else if (Array.isArray(query)) {
    params.set('geocode', query.map(Number).join(','));
    params.set('sco', options.searchCoordOrder || 'latlong');
  } else {
    params.set('geocode', String(query || '').trim());
  }
  if (options.kind) params.set('kind', options.kind);

  const response = await fetch('https://geocode-maps.yandex.ru/v1/?' + params.toString(), {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    headers: { Accept: 'application/json' }
  });
  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json();
      detail = String(body?.message || body?.error || '');
    } catch (_) {}
    if (response.status === 403) throw new Error('Яндекс Геокодер вернул 403: проверьте отдельный ключ API Геокодера и разрешённый домен ladygo-kav.ru.');
    if (response.status === 429) throw new Error('Яндекс Геокодер ограничил частоту запросов. Повторите поиск через несколько секунд.');
    throw new Error('Яндекс Геокодер: HTTP ' + response.status + (detail ? ' — ' + detail : ''));
  }
  const payload = await response.json();
  if (payload?.message || payload?.error) {
    throw new Error(String(payload.message || payload.error));
  }
  const features = payload?.response?.GeoObjectCollection?.featureMember;
  return (Array.isArray(features) ? features : []).map(normalizeGeocoderFeature).filter(Boolean);
}

export async function suggest(query, options = {}) {
  if (!process.env.EXPO_PUBLIC_YANDEX_MAPS_SUGGEST_API_KEY) {
    throw new Error('Для подсказок адресов нужен отдельный ключ Geosuggest API Яндекса.');
  }
  const maps = await loadMapsApi();
  const suggestOptions = { results: Math.min(20, Math.max(1, Number(options.resultPageSize || 10))) };
  if (Array.isArray(options.boundedBy)) suggestOptions.boundedBy = options.boundedBy;
  const rows = await maps.suggest(query, suggestOptions);
  return (Array.isArray(rows) ? rows : []).map(row => ({
    title: row.value || row.displayName || '',
    subtitle: row.displayName || '',
    searchText: row.value || row.displayName || '',
    uri: row.uri || null
  })).filter(item => item.title);
}

export async function searchText(query, options = {}) {
  return geocode(query, options);
}

export async function searchPoint(point, options = {}) {
  const latitude = Number(point?.latitude), longitude = Number(point?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
  // The JS API is loaded with coordorder=latlong and searchCoordOrder=latlong.
  // Therefore reverse geocoding must receive [latitude, longitude], matching
  // the map click and GPS coordinate tuple without swapping its axes.
  const coordinates = [latitude, longitude];
  const coordinateText = latitude.toFixed(6) + ', ' + longitude.toFixed(6);
  const geocodeOptions = { ...options, searchCoordOrder: 'latlong' };
  const kinds = options.kind ? [options.kind] : ['house', 'street', 'locality'];
  const pageSize = Math.max(2, Number(options.resultPageSize || 5));
  for (const kind of kinds) {
    for (const request of [coordinates, coordinateText]) {
      try {
        const matches = await geocode(request, { ...geocodeOptions, kind, resultPageSize: pageSize });
        if (matches.length) return matches;
      } catch (error) {
        console.warn('LadyGo Yandex reverse geocoding failed:', kind, error?.message || error);
      }
    }
  }
  if (!options.kind) {
    for (const request of [coordinates, coordinateText]) {
      try {
        const matches = await geocode(request, { ...geocodeOptions, resultPageSize: pageSize });
        if (matches.length) return matches;
      } catch (error) {
        console.warn('LadyGo Yandex unrestricted reverse geocoding failed:', error?.message || error);
      }
    }
  }
  return [];
}
export async function resolveURI(uri, options = {}) {
  return uri ? geocode(String(uri), { ...options, resultPageSize: options.resultPageSize || 1 }) : [];
}

export async function findDrivingRoutes(points) {
  const maps = await loadMapsApi();
  const pairs = (Array.isArray(points) ? points : []).map(point => [Number(point.latitude), Number(point.longitude)]);
  if (pairs.length < 2 || pairs.some(pair => !pair.every(Number.isFinite))) return [];
  const route = await maps.route(pairs, { mapStateAutoApply: false });
  const path = route?.getPaths?.()?.get?.(0);
  const geometry = route?.geometry || path?.geometry;
  const coordinates = geometry?.getCoordinates?.() || path?.getCoordinates?.() || [];
  return coordinates.length ? [{ points: coordinates.map(([latitude, longitude]) => ({ latitude, longitude })) }] : [];
}

export function Marker() { return null; }
export function Polyline() { return null; }

function labelFrom(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(labelFrom).join('');
  return React.isValidElement(node) ? labelFrom(node.props?.children) : '';
}

function childItems(children) {
  const markers = [], polylines = [];
  React.Children.forEach(children, child => {
    if (!React.isValidElement(child)) return;
    if (child.type === Marker) markers.push(child.props);
    if (child.type === Polyline) polylines.push(child.props);
  });
  return { markers, polylines };
}

export const YandexMapView = forwardRef(function LadyGoYandexMapWeb(props, forwardedRef) {
  const hostRef = useRef(null);
  const mapRef = useRef(null);
  const overlaysRef = useRef([]);
  const propsRef = useRef(props);
  propsRef.current = props;

  const syncOverlays = useCallback(() => {
    const map = mapRef.current, maps = typeof window !== 'undefined' ? window.ymaps : null;
    if (!map || !maps) return;
    overlaysRef.current.forEach(item => { try { map.geoObjects.remove(item); } catch (_) {} });
    overlaysRef.current = [];
    const { markers, polylines } = childItems(propsRef.current.children);
    polylines.forEach(item => {
      const points = (item.points || []).map(p => [Number(p.latitude), Number(p.longitude)]).filter(p => p.every(Number.isFinite));
      if (points.length < 2) return;
      const line = new maps.Polyline(points, {}, { strokeColor: item.strokeColor || '#2563EB', strokeWidth: Number(item.strokeWidth) || 6, strokeOpacity: 0.92 });
      map.geoObjects.add(line); overlaysRef.current.push(line);
    });
    markers.forEach(item => {
      const lat = Number(item.point?.latitude), lon = Number(item.point?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const id = String(item.identifier || ''), label = labelFrom(item.children).trim().slice(0, 8);
      const isDriver = id.includes('driver'), isDestination = id.includes('destination'), isStop = id.includes('stop');
      const marker = new maps.Placemark([lat, lon], { iconCaption: label, hintContent: label || id }, {
        preset: isDriver ? 'islands#blueAutoIcon' : isDestination ? 'islands#darkGreenCircleDotIcon' : isStop ? 'islands#orangeCircleIcon' : 'islands#greenCircleDotIcon',
        zIndex: Number(item.zIndex) || 10, iconCaptionMaxWidth: 90
      });
      map.geoObjects.add(marker); overlaysRef.current.push(marker);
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
      alive = false; overlaysRef.current = [];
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
