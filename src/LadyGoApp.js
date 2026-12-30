import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Animated, AppState, BackHandler, Dimensions, Keyboard, KeyboardAvoidingView, Linking, Modal, Platform, SafeAreaView, ScrollView, PanResponder, Vibration,
  StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View, Image, RefreshControl
} from 'react-native';
import { Alert, Location, ImagePicker, ImageManipulator, Notifications, Device, TaskManager, useAudioPlayer } from './platform';
import { YandexMapView, Marker as YandexMarker, Polyline as YandexPolyline, suggest as yandexSuggest, searchText as yandexSearchText, searchPoint as yandexSearchPoint, resolveURI as yandexResolveURI, findDrivingRoutes as yandexFindDrivingRoutes } from './YandexMapkit';
import Constants from 'expo-constants';
import { supabase } from './supabase';
import { LadyGoTheme } from './design-system';
import { ScreenHeader, SectionHeader, SurfaceCard, MetricCard, StatusPill, IconTile } from './LadyGoUI';


const LADYGO_DRIVER_LOCATION_TASK = 'ladygo-driver-location';
const LADYGO_UPDATE_POLICY_URL = 'https://ladygo-kav.ru/app-update.json';

function compareLadyGoVersions(currentVersion, minimumVersion) {
  const parse = value => String(value || '0').split('.').map(part => Number.parseInt(part, 10) || 0);
  const current = parse(currentVersion);
  const minimum = parse(minimumVersion);
  for (let index = 0; index < Math.max(current.length, minimum.length); index += 1) {
    const difference = (current[index] || 0) - (minimum[index] || 0);
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  return 0;
}

function buildYandexNavigatorUrl(order, currentLocation) {
  const isToPickup = order?.status === 'accepted';
  const latitude = Number(isToPickup ? order?.pickup_lat : order?.destination_lat);
  const longitude = Number(isToPickup ? order?.pickup_lng : order?.destination_lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const orderedStops = order?.status === 'in_progress' && Array.isArray(order?.route_stops)
    ? order.route_stops.map(stop => ({ latitude: Number(stop?.latitude), longitude: Number(stop?.longitude) }))
        .filter(stop => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude)
          && Math.abs(stop.latitude) <= 90 && Math.abs(stop.longitude) <= 180)
    : [];
  const nativeTarget = orderedStops[0] || { latitude, longitude };
  const params = ['lat_to=' + encodeURIComponent(String(nativeTarget.latitude)),
    'lon_to=' + encodeURIComponent(String(nativeTarget.longitude))];
  const fromLat = Number(currentLocation?.latitude);
  const fromLon = Number(currentLocation?.longitude);
  const hasOrigin = Number.isFinite(fromLat) && Number.isFinite(fromLon)
    && Math.abs(fromLat) <= 90 && Math.abs(fromLon) <= 180;
  if (hasOrigin) {
    params.push('lat_from=' + encodeURIComponent(String(fromLat)));
    params.push('lon_from=' + encodeURIComponent(String(fromLon)));
  }
  return {
    nativeUrl: orderedStops.length ? null : 'yandexnavi://build_route_on_map?' + params.join('&'),
    webUrl: 'https://yandex.ru/maps/?rtext='
      + (hasOrigin ? encodeURIComponent(fromLat + ',' + fromLon) : '')
      + (hasOrigin ? '~' : '')
      + [...orderedStops.map(stop => stop.latitude + ',' + stop.longitude), latitude + ',' + longitude]
        .map(point => encodeURIComponent(point)).join('~') + '&rtt=auto'
  };
}

async function openLadyGoNavigator(order, currentLocation) {
  const urls = buildYandexNavigatorUrl(order, currentLocation);
  if (!urls) {
    Alert.alert('Маршрут пока недоступен', 'Не удалось определить координаты точки назначения. Обновите заказ и попробуйте снова.');
    return;
  }
  try {
    // Attempt the native Navigator URI directly. Android can resolve installed
    // URI handlers even when canOpenURL is restricted by package visibility.
    await Linking.openURL(urls.nativeUrl);
  } catch (error) {
    try {
      // The Maps universal URL keeps the already-filled origin and destination.
      await Linking.openURL(urls.webUrl);
    } catch (fallbackError) {
      Alert.alert('Не удалось открыть маршрут', 'Проверьте подключение и установку Яндекс Карт или Яндекс Навигатора.');
    }
  }
}



// Register before any screen can start or stop background location updates.
// A slow mobile connection must never create overlapping background GPS requests.
let ladyGoLocationTaskInFlight = false;
let ladyGoLocationTaskLastStartedAt = 0;

function isLadyGoAuthFailure(error) {
  const status = Number(error?.status || error?.statusCode || error?.context?.status || 0);
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();
  return status === 401 || code === 'PGRST301'
    || /jwt expired|invalid jwt|missing authorization|permission denied for function ladygo_driver_heartbeat|only verified drivers can change availability/.test(message);
}

async function getValidLadyGoSession(expectedUserId = null) {
  if (!supabase) return null;
  try {
    const current = await supabase.auth.getSession();
    if (current.error) return null;
    let active = current.data?.session || null;
    if (!active?.user?.id || (expectedUserId && active.user.id !== expectedUserId)) return null;
    const expiresAt = Number(active.expires_at || 0) * 1000;
    if (!active.access_token || (expiresAt > 0 && expiresAt <= Date.now() + 60000)) {
      const refreshed = await supabase.auth.refreshSession();
      if (refreshed.error) return null;
      active = refreshed.data?.session || null;
    }
    if (!active?.access_token || !active?.user?.id
      || (expectedUserId && active.user.id !== expectedUserId)) return null;
    return active;
  } catch (error) {
    console.warn('LadyGo background auth session check failed:', error?.message || error);
    return null;
  }
}

async function stopLadyGoBackgroundLocationTask() {
  try {
    if (await Location.hasStartedLocationUpdatesAsync(LADYGO_DRIVER_LOCATION_TASK)) {
      await Location.stopLocationUpdatesAsync(LADYGO_DRIVER_LOCATION_TASK);
    }
  } catch (error) {
    console.warn('LadyGo could not stop stale background GPS task:', error?.message || error);
  }
}

async function sendLadyGoDriverHeartbeat(expectedUserId, payload) {
  const active = await getValidLadyGoSession(expectedUserId);
  if (!active) return { error: new Error('LadyGo session is unavailable for background GPS.') };
  let result = await supabase.rpc('ladygo_driver_heartbeat', payload);
  if (!result.error) return result;
  // A single refresh-and-retry covers a token that expired between the check
  // and the RPC. Never loop or retry a forbidden business action.
  if (Number(result.error.status || result.error.statusCode || 0) === 401
    || String(result.error.code || '').toUpperCase() === 'PGRST301') {
    const refreshed = await supabase.auth.refreshSession();
    const nextSession = refreshed.data?.session;
    if (!refreshed.error && nextSession?.user?.id === expectedUserId && nextSession?.access_token) {
      result = await supabase.rpc('ladygo_driver_heartbeat', payload);
    }
  }
  return result;
}

try {
  TaskManager.defineTask(LADYGO_DRIVER_LOCATION_TASK, async ({ data, error }) => {
  if (error) {
    console.warn('LadyGo background location task failed:', error.message || error);
    return;
  }
  const now = Date.now();
  if (!supabase || ladyGoLocationTaskInFlight || now - ladyGoLocationTaskLastStartedAt < 12000) return;
  const locations = Array.isArray(data?.locations) ? data.locations : [];
  const coords = locations[locations.length - 1]?.coords;
  if (!coords || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) return;

  ladyGoLocationTaskInFlight = true;
  ladyGoLocationTaskLastStartedAt = now;
  try {
    // Background location tasks may outlive logout or a token reset. Never
    // call an authenticated driver RPC from a signed-out/headless context.
    const activeSession = await getValidLadyGoSession();
    if (!activeSession) {
      await stopLadyGoBackgroundLocationTask();
      return;
    }
    const { data: ownProfile, error: profileError } = await supabase.from('profiles')
      .select('role').eq('id', activeSession.user.id).maybeSingle();
    if (profileError) {
      if (isLadyGoAuthFailure(profileError)) await stopLadyGoBackgroundLocationTask();
      else console.warn('LadyGo background driver profile check failed:', profileError.message || profileError);
      return;
    }
    if (ownProfile?.role !== 'driver') {
      await stopLadyGoBackgroundLocationTask();
      return;
    }
    const { error: heartbeatError } = await sendLadyGoDriverHeartbeat(activeSession.user.id, {
      p_is_online: true, p_latitude: coords.latitude, p_longitude: coords.longitude,
      p_heading: Number.isFinite(coords.heading) ? coords.heading : null
    });
    if (heartbeatError) {
      console.warn('LadyGo background GPS heartbeat failed:', heartbeatError?.message || heartbeatError);
      if (isLadyGoAuthFailure(heartbeatError)) await stopLadyGoBackgroundLocationTask();
    }
  } catch (taskError) {
    console.warn('LadyGo background GPS heartbeat failed:', taskError?.message || taskError);
  } finally {
    ladyGoLocationTaskInFlight = false;
  }
  });
} catch (taskRegistrationError) {
  console.warn('LadyGo background location task registration failed:', taskRegistrationError?.message || taskRegistrationError);
}

try {
  Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
    shouldShowBanner: true,
    shouldShowList: true
  })
  });
} catch (notificationSetupError) {
  console.warn('LadyGo notification handler setup failed:', notificationSetupError?.message || notificationSetupError);
}


function LineIcon({ name, size = 24, color = '#16834B' }) {
  const scale = size / 24;
  const box = { width: size, height: size, alignItems: 'center', justifyContent: 'center' };
  const stroke = { borderColor: color, borderWidth: Math.max(1.4, 1.8 * scale) };
  const shape = (width, height, extra = {}) => ({ width: width * scale, height: height * scale, ...stroke, ...extra });
  const dot = (diameter, extra = {}) => ({ width: diameter * scale, height: diameter * scale, borderRadius: diameter * scale, ...stroke, ...extra });
  const fill = { backgroundColor: color };
  if (name === 'bell') return <View style={box}><View style={shape(15, 15, { borderTopLeftRadius: 9 * scale, borderTopRightRadius: 9 * scale, borderBottomLeftRadius: 4 * scale, borderBottomRightRadius: 4 * scale, borderBottomWidth: 0, marginTop: 1 * scale })}/><View style={{ width: 19 * scale, height: 2 * scale, backgroundColor: color, marginTop: -1 * scale, borderRadius: 2 }}/><View style={{ width: 5 * scale, height: 3 * scale, backgroundColor: color, borderRadius: 3, marginTop: 2 * scale }}/></View>;
  if (name === 'user') return <View style={box}><View style={dot(8, { marginBottom: 2 * scale })}/><View style={shape(17, 9, { borderTopLeftRadius: 10 * scale, borderTopRightRadius: 10 * scale, borderBottomWidth: 0, marginTop: 1 * scale })}/></View>;
  if (name === 'car') return <View style={box}><View style={shape(17, 8, { borderTopLeftRadius: 7 * scale, borderTopRightRadius: 7 * scale, borderBottomWidth: 0, marginBottom: -1 * scale })}/><View style={shape(21, 8, { borderRadius: 4 * scale })}/><View style={{ flexDirection: 'row', width: 17 * scale, justifyContent: 'space-between', marginTop: -2 * scale }}><View style={{ width: 4 * scale, height: 4 * scale, borderRadius: 3, backgroundColor: color }}/><View style={{ width: 4 * scale, height: 4 * scale, borderRadius: 3, backgroundColor: color }}/></View></View>;
  if (name === 'child') return <View style={box}><View style={dot(12, { marginBottom: 1 * scale })}/><View style={shape(13, 7, { borderTopLeftRadius: 8 * scale, borderTopRightRadius: 8 * scale, borderBottomWidth: 0 })}/></View>;
  if (name === 'parcel') return <View style={box}><View style={shape(17, 17, { borderRadius: 2 * scale })}/><View style={{ position: 'absolute', width: 11 * scale, height: 1.5 * scale, backgroundColor: color, top: 5 * scale, transform: [{ rotate: '25deg' }] }}/><View style={{ position: 'absolute', width: 1.5 * scale, height: 9 * scale, backgroundColor: color, top: 5 * scale }}/></View>;
  if (name === 'navigation') return <View style={box}><View style={{ width: 0, height: 0, borderLeftWidth: 9 * scale, borderRightWidth: 9 * scale, borderBottomWidth: 21 * scale, borderLeftColor: 'transparent', borderRightColor: 'transparent', borderBottomColor: color, transform: [{ rotate: '38deg' }] }}/><View style={{ position: 'absolute', width: 4 * scale, height: 4 * scale, borderRadius: 3, backgroundColor: '#F0F6F1', top: 10 * scale, left: 10 * scale }}/></View>;
  if (name === 'pin') return <View style={box}><View style={{ width: 15 * scale, height: 15 * scale, borderRadius: 10 * scale, borderWidth: 2 * scale, borderColor: color, alignItems: 'center', justifyContent: 'center', marginTop: -4 * scale }}><View style={{ width: 4 * scale, height: 4 * scale, borderRadius: 3, backgroundColor: color }}/></View><View style={{ width: 9 * scale, height: 9 * scale, borderRightWidth: 2 * scale, borderBottomWidth: 2 * scale, borderColor: color, transform: [{ rotate: '45deg' }], marginTop: -6 * scale }}/></View>;
  if (name === 'chat') return <View style={box}><View style={shape(19, 14, { borderRadius: 6 * scale, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 2 * scale })}><View style={dot(2, { backgroundColor: color })}/><View style={dot(2, { backgroundColor: color })}/><View style={dot(2, { backgroundColor: color })}/></View><View style={{ width: 5 * scale, height: 5 * scale, borderLeftWidth: 1.6 * scale, borderBottomWidth: 1.6 * scale, borderColor: color, transform: [{ rotate: '-12deg' }], alignSelf: 'flex-start', marginLeft: 5 * scale, marginTop: -1 * scale }}/></View>;
  if (name === 'cash') return <View style={box}><View style={shape(21, 14, { borderRadius: 2 * scale, alignItems: 'center', justifyContent: 'center' })}><View style={{ width: 6 * scale, height: 6 * scale, borderRadius: 4 * scale, borderWidth: 1.4 * scale, borderColor: color }}/></View><View style={{ position: 'absolute', width: 15 * scale, height: 1.3 * scale, backgroundColor: color, top: 5 * scale }}/></View>;
  if (name === 'female') return <View style={box}><View style={shape(17, 8, { borderTopLeftRadius: 7 * scale, borderTopRightRadius: 7 * scale, borderBottomWidth: 0, marginBottom: -1 * scale })}/><View style={shape(21, 8, { borderRadius: 4 * scale })}/><View style={{ flexDirection: 'row', width: 17 * scale, justifyContent: 'space-between', marginTop: -2 * scale }}><View style={{ width: 4 * scale, height: 4 * scale, borderRadius: 3, backgroundColor: color }}/><View style={{ width: 4 * scale, height: 4 * scale, borderRadius: 3, backgroundColor: color }}/></View></View>;
  if (name === 'home') return <View style={box}><View style={{ width: 18 * scale, height: 18 * scale, borderTopWidth: 1.8 * scale, borderLeftWidth: 1.8 * scale, borderColor: color, transform: [{ rotate: '45deg' }], marginTop: 7 * scale, borderTopLeftRadius: 2 * scale }}/><View style={{ position: 'absolute', width: 13 * scale, height: 12 * scale, borderWidth: 1.8 * scale, borderTopWidth: 0, borderColor: color, bottom: 3 * scale, left: 7 * scale, borderBottomLeftRadius: 2 * scale, borderBottomRightRadius: 2 * scale }}/><View style={{ position: 'absolute', width: 4 * scale, height: 7 * scale, borderWidth: 1.5 * scale, borderColor: color, bottom: 3 * scale, left: 11 * scale }}/></View>;
  if (name === 'briefcase') return <View style={box}><View style={{ width: 22 * scale, height: 15 * scale, borderWidth: 1.8 * scale, borderColor: color, borderRadius: 3 * scale, marginTop: 5 * scale }}/><View style={{ position: 'absolute', width: 9 * scale, height: 5 * scale, borderWidth: 1.8 * scale, borderBottomWidth: 0, borderColor: color, top: 2 * scale, borderTopLeftRadius: 3 * scale, borderTopRightRadius: 3 * scale }}/><View style={{ position: 'absolute', width: 22 * scale, height: 1.5 * scale, backgroundColor: color, top: 12 * scale }}/></View>;
  if (name === 'clock') return <View style={box}><View style={{ width: 18 * scale, height: 18 * scale, borderRadius: 10 * scale, borderWidth: 1.8 * scale, borderColor: color, alignItems: 'center', justifyContent: 'center' }}><View style={{ position: 'absolute', width: 1.8 * scale, height: 6 * scale, borderRadius: 2, backgroundColor: color, top: 3 * scale }}/><View style={{ position: 'absolute', width: 5 * scale, height: 1.8 * scale, borderRadius: 2, backgroundColor: color, top: 9 * scale, left: 9 * scale }}/></View></View>;
  if (name === 'support') return <View style={box}><View style={shape(18, 18, { borderRadius: 10 * scale, alignItems: 'center', justifyContent: 'center' })}><View style={{ width: 2 * scale, height: 7 * scale, backgroundColor: color, borderRadius: 2 }}/><View style={{ width: 2 * scale, height: 2 * scale, backgroundColor: color, borderRadius: 2, marginTop: 2 * scale }}/></View></View>;
  if (name === 'gear') return <View style={box}><View style={dot(13, { alignItems: 'center', justifyContent: 'center' })}><View style={dot(5, { borderWidth: 1.4 * scale })}/></View>{[0,45,90,135].map(a=><View key={a} style={{ position: 'absolute', width: 3 * scale, height: 7 * scale, backgroundColor: color, borderRadius: 2, transform: [{ rotate: a + 'deg' }] }}/>)}</View>;
  if (name === 'search') return <View style={box}><View style={{ width: 13 * scale, height: 13 * scale, borderRadius: 8 * scale, borderWidth: 1.8 * scale, borderColor: color, marginLeft: -3 * scale, marginTop: -3 * scale }}/><View style={{ position: 'absolute', width: 8 * scale, height: 1.8 * scale, backgroundColor: color, borderRadius: 2, transform: [{ rotate: '45deg' }], right: 2 * scale, bottom: 4 * scale }}/></View>;
  if (name === 'swap') return <View style={box}><View style={{ position: 'absolute', width: 15 * scale, height: 1.8 * scale, backgroundColor: color, top: 8 * scale, left: 3 * scale }}/><View style={{ position: 'absolute', width: 6 * scale, height: 6 * scale, borderTopWidth: 1.8 * scale, borderRightWidth: 1.8 * scale, borderColor: color, transform: [{ rotate: '45deg' }], top: 5 * scale, right: 3 * scale }}/><View style={{ position: 'absolute', width: 15 * scale, height: 1.8 * scale, backgroundColor: color, bottom: 8 * scale, right: 3 * scale }}/><View style={{ position: 'absolute', width: 6 * scale, height: 6 * scale, borderLeftWidth: 1.8 * scale, borderBottomWidth: 1.8 * scale, borderColor: color, transform: [{ rotate: '45deg' }], bottom: 5 * scale, left: 3 * scale }}/></View>;
  if (name === 'route') return <View style={box}><View style={{ position: 'absolute', width: 8 * scale, height: 8 * scale, borderRadius: 5 * scale, borderWidth: 1.8 * scale, borderColor: color, left: 2 * scale, top: 3 * scale }}/><View style={{ position: 'absolute', width: 8 * scale, height: 8 * scale, borderRadius: 2 * scale, borderWidth: 1.8 * scale, borderColor: color, right: 2 * scale, bottom: 3 * scale }}/><View style={{ width: 11 * scale, height: 8 * scale, borderTopWidth: 1.8 * scale, borderRightWidth: 1.8 * scale, borderColor: color, transform: [{ rotate: '12deg' }], marginTop: 1 * scale }}/></View>;
  if (name === 'check') return <View style={box}><View style={{ width: 9 * scale, height: 5 * scale, borderLeftWidth: 2 * scale, borderBottomWidth: 2 * scale, borderColor: color, transform: [{ rotate: '-45deg' }], marginTop: -2 * scale }}/></View>;
  if (name === 'check-circle') return <View style={box}><View style={{ width: 19 * scale, height: 19 * scale, borderRadius: 10 * scale, borderWidth: 1.8 * scale, borderColor: color, alignItems: 'center', justifyContent: 'center' }}><View style={{ width: 8 * scale, height: 5 * scale, borderLeftWidth: 1.8 * scale, borderBottomWidth: 1.8 * scale, borderColor: color, transform: [{ rotate: '-45deg' }], marginTop: -2 * scale }}/></View></View>;
  if (name === 'credit-card') return <View style={box}><View style={{ width: 21 * scale, height: 15 * scale, borderRadius: 3 * scale, borderWidth: 1.8 * scale, borderColor: color }}/><View style={{ position: 'absolute', width: 18 * scale, height: 2 * scale, backgroundColor: color, top: 10 * scale }}/></View>;
  return <View style={box}><View style={dot(15)}/></View>;
}

const P = { green: LadyGoTheme.colors.brand.primary, gold: LadyGoTheme.colors.brand.primary, pale: LadyGoTheme.colors.surface.subtle, ink: LadyGoTheme.colors.text.primary, muted: LadyGoTheme.colors.text.secondary, line: LadyGoTheme.colors.border.subtle, white: LadyGoTheme.colors.surface.base };
const TARIFFS = [
  // Сохраняем тарифные ID для совместимости с действующим сервисом расчёта цены.
  { id: 'economy', name: 'Женский', sub: 'Поездки для женщин', icon: 'female' },
  { id: 'comfort', name: 'Детский', sub: 'Поездки с детьми', icon: 'child' },
  { id: 'comfort_plus', name: 'Доставка', sub: 'Доставка вещей и заказов', icon: 'parcel' }
];
const STATUS = { draft: 'Маршрут сохранён', saved: 'Тестовая заявка сохранена', new: 'Ищем водителя', accepted: 'Назначен', arrived: 'На месте', in_progress: 'В пути', completed: 'Завершена', cancelled: 'Отменена', declined: 'Отклонена' };

// Original LadyGo web sound identity: short, soft synthesized chimes.
let ladyGoWebAudioContext = null;
function unlockLadyGoWebAudio() {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  try {
    if (!ladyGoWebAudioContext) ladyGoWebAudioContext = new AudioContextClass();
    if (ladyGoWebAudioContext.state === 'suspended') void ladyGoWebAudioContext.resume();
  } catch (error) {
    console.warn('LadyGo web audio is unavailable:', error?.message || error);
  }
}
function playLadyGoWebChime(kind = 'status') {
  const context = ladyGoWebAudioContext;
  if (Platform.OS !== 'web' || !context || context.state !== 'running' || window.__ladygoSoundEnabled === false) return;
  const patterns = {
    accepted: [659.25, 830.61],
    arrived: [783.99, 987.77, 1174.66],
    in_progress: [523.25, 659.25],
    completed: [659.25, 783.99, 1046.5],
    cancelled: [493.88, 392],
    offer: [880, 1174.66, 880]
  };
  const notes = patterns[kind] || [587.33, 783.99];
  const startAt = context.currentTime + 0.025;
  notes.forEach((frequency, index) => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const start = startAt + index * 0.105;
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.045, start + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.19);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.205);
  });
}

// Normalize database rows before they reach React Native renderers. Keep this at the data boundary.
const historyText = (value, fallback = '') => {
  if (typeof value === 'string') return value.trim() || fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
};
const historyNumber = value => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const historyDate = value => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
};
const normalizeHistoryOrder = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || (typeof value.id !== 'string' && typeof value.id !== 'number')) return null;
  return {
    ...value,
    id: String(value.id),
    status: historyText(value.status, 'unknown'),
    created_at: historyDate(value.created_at),
    pickup_address: historyText(value.pickup_address, 'Адрес подачи не указан'),
    destination_address: historyText(value.destination_address, 'Адрес назначения не указан'),
    driver_id: historyText(value.driver_id, '') || null,
    price_rub: historyNumber(value.price_rub),
    estimated_price_rub: historyNumber(value.estimated_price_rub),
    offer_expires_at: historyDate(value.offer_expires_at),
    arrived_at: historyDate(value.arrived_at),
    started_at: historyDate(value.started_at),
    completed_at: historyDate(value.completed_at)
  };
};
const LEGAL_TERMS_VERSION = '2026-12-17';
const LEGAL_PRIVACY_VERSION = '2026-12-17';
const TRIP_PROGRESS = [
  { status: 'new', label: 'Поиск водителя' },
  { status: 'accepted', label: 'Водитель назначен' },
  { status: 'arrived', label: 'Водитель на месте' },
  { status: 'in_progress', label: 'Поездка началась' }
];
const normalizeRussianPhoneForCall = value => {
  const raw = String(value || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (raw.startsWith('+')) return '+' + digits;
  if (digits.startsWith('7') && digits.length === 11) return '+' + digits;
  if (digits.startsWith('8') && digits.length === 11) return '+7' + digits.slice(1);
  // Driver profiles commonly store a local mobile number without a country code.
  return '+7' + digits;
};
const fmt = n => Number(n || 0).toLocaleString('ru-RU') + ' руб.';
const formatLadyGoDateInput = value => {
  const digits=String(value||'').replace(/\D/g,'').slice(0,8);
  if(digits.length<=2)return digits;
  if(digits.length<=4)return digits.slice(0,2)+'.'+digits.slice(2);
  return digits.slice(0,2)+'.'+digits.slice(2,4)+'.'+digits.slice(4);
};
const formatLadyGoTimeInput = value => {
  const digits=String(value||'').replace(/\D/g,'').slice(0,4);
  if(digits.length<=2)return digits;
  return digits.slice(0,2)+':'+digits.slice(2);
};
const parseLadyGoSchedule = (dateText,timeText) => {
  const d=String(dateText||'').trim().match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  const t=String(timeText||'').trim().match(/^(\d{2}):(\d{2})$/);
  if(!d||!t)return null;
  const value=new Date(+d[3],+d[2]-1,+d[1],+t[1],+t[2],0,0);
  if(value.getFullYear()!==+d[3]||value.getMonth()!==+d[2]-1||value.getDate()!==+d[1]||value.getHours()!==+t[1]||value.getMinutes()!==+t[2])return null;
  return value;
};
const getWaitingMetrics = (arrivedAt, now = Date.now()) => {
  const startedAt = Date.parse(arrivedAt || '');
  const seconds = Number.isFinite(startedAt) ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  return { seconds, chargeRub: Math.ceil(Math.max(0, seconds / 60 - 2)) * 7 };
};

// Older app builds stored a few driver photos as full Storage URLs instead of
// object paths. createSignedUrl accepts only the object path within the bucket.
const driverMediaObjectPath = value => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = raw.match(/\/storage\/v1\/object\/(?:public|sign)\/ladygo-driver-media\/([^?#]+)/i);
  if (match) {
    try { return decodeURIComponent(match[1]); } catch (_) { return match[1]; }
  }
  return raw.replace(/^\/+/, '').replace(/^ladygo-driver-media\//i, '');
};

const DRIVER_MEDIA_SIGNED_URL_TTL = 7 * 24 * 60 * 60;
async function createSignedDriverMediaUrls(paths, expiresIn = DRIVER_MEDIA_SIGNED_URL_TTL) {
  const normalized = [...new Set((paths || []).map(driverMediaObjectPath).filter(Boolean))];
  if (!normalized.length) return new Map();
  const signed = new Map();
  try {
    const { data, error } = await supabase.storage.from('ladygo-driver-media').createSignedUrls(normalized, expiresIn);
    if (error) throw error;
    (data || []).forEach((item, index) => {
      if (item?.signedUrl) signed.set(item.path || normalized[index], item.signedUrl);
    });
  } catch (batchError) {
    console.warn('LadyGo batch photo signing failed; retrying individually:', batchError?.message || batchError);
  }
  const missing = normalized.filter(path => !signed.has(path));
  if (missing.length) {
    const fallbackResults = await Promise.all(missing.map(async path => {
      const { data, error } = await supabase.storage.from('ladygo-driver-media').createSignedUrl(path, expiresIn);
      if (error) return null;
      return data?.signedUrl ? [path, data.signedUrl] : null;
    }));
    fallbackResults.filter(Boolean).forEach(([path, url]) => signed.set(path, url));
  }
  return signed;
}

// Convert the camera's base64 payload into raw bytes without relying on Node Buffer
// or a browser-only atob polyfill (both vary across React Native runtimes).
function decodeBase64Image(value) {
  const encoded = String(value || '').replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error('Не удалось прочитать данные фотографии. Сделай снимок ещё раз.');
  }
  const normalized = encoded.replace(/=+$/, '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = new Uint8Array(Math.floor(normalized.length * 3 / 4));
  let accumulator = 0;
  let bits = 0;
  let offset = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const digit = alphabet.indexOf(normalized[i]);
    if (digit < 0) throw new Error('Формат фотографии не поддерживается.');
    accumulator = (accumulator << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset++] = (accumulator >> bits) & 255;
      accumulator &= (1 << bits) - 1;
    }
  }
  return offset === bytes.length ? bytes : bytes.slice(0, offset);
}

async function prepareDriverMediaBytes(asset, maxWidth = 1024, quality = 0.7) {
  if (!asset?.uri) throw new Error('Не удалось прочитать фотографию. Сделай снимок ещё раз.');
  const sourceWidth = Number(asset.width) > 0 ? Number(asset.width) : maxWidth;
  const targetWidth = Math.max(1, Math.min(maxWidth, sourceWidth));
  const optimized = await ImageManipulator.manipulateAsync(
    asset.uri,
    [{ resize: { width: targetWidth } }],
    { compress: quality, format: ImageManipulator.SaveFormat.JPEG, base64: true }
  );
  if (!optimized?.base64) throw new Error('Не удалось обработать фотографию. Сделай снимок ещё раз.');
  const bytes = decodeBase64Image(optimized.base64);
  if (!bytes.length) throw new Error('Фото пустое или повреждено.');
  if (bytes.length > 3 * 1024 * 1024) throw new Error('Не удалось достаточно сжать фото. Выбери другое изображение.');
  return bytes;
}

const translateError = error => {
  const raw = String(error?.message || error || '').trim();
  const message = raw.toLowerCase();
  if (!raw) return 'Произошла ошибка. Попробуй ещё раз.';
  if (/invalid login credentials|invalid email or password/.test(message)) return 'Неверный номер телефона/email или пароль.';
  if (/unsupported phone provider|phone provider.*(disabled|not enabled)|phone authentication.*disabled|sms provider.*not configured/.test(message)) return 'Восстановление по SMS пока не включено на сервере LadyGo. Обратитесь в поддержку.';
  if (/(phone|sms|otp).*(not found|does not exist|not registered)/.test(message)) return 'Не удалось найти аккаунт с этим номером. Проверьте номер или восстановите доступ через email.';
  if (/invalid otp|otp.*expired|token has expired|invalid token/.test(message)) return 'Код неверный или устарел. Запросите новый SMS-код.';
  if (/email not confirmed/.test(message)) return 'Подтверди адрес электронной почты по ссылке в письме.';
  if (/user already registered|already been registered/.test(message)) return 'Этот адрес электронной почты уже зарегистрирован. Войди в аккаунт.';
  if (/для этого номера найдено несколько старых аккаунтов|несколько старых профилей/.test(message)) return 'Для номера найдено несколько старых аккаунтов. Выбери «Войти по email» и введи email именно нужного аккаунта. Данные не объединялись и не удалялись.';
  if (/этот номер уже привязан к существующему аккаунту|phone.*already.*(used|registered)/.test(message)) return 'Этот номер уже связан с аккаунтом LadyGo. Переключись на вход в существующий аккаунт, а не создавай второй.';

  if (/password.*(at least|minimum)|weak password/.test(message)) return 'Пароль слишком простой или короткий. Придумай другой пароль.';
  if (/over_email_send_rate_limit|email rate limit exceeded/.test(message)) return 'Почтовый лимит Supabase исчерпан: встроенная отправка ограничена 2 письмами в час на весь проект. Не нажимай повторно; подожди сброса лимита или выбери восстановление по SMS. Для постоянной отправки писем нужен собственный SMTP.';
  if (/over_sms_send_rate_limit/.test(message)) return 'Лимит SMS на сервере LadyGo исчерпан. Подожди и попробуй отправить код позже.';
  if (/over_request_rate_limit|too many requests/.test(message)) return 'Слишком много запросов с этого подключения. Подожди несколько минут и попробуй снова.';
  if (/rate limit/.test(message)) return 'Слишком много запросов. Подожди немного и попробуй снова.';
  if (/пользователь с таким email ещё не зарегистрирован|пользователь не найден/.test(message)) return 'Аккаунт не найден. Укажи email или номер телефона, под которым пользователь зарегистрирован в LadyGo.';
  if (/водитель временно заморожен администратором/.test(message)) return 'Администратор временно ограничил выход на линию. Проверь статус блокировки и срок её действия в панели водителя.';
  if (/network request failed|failed to fetch|fetch failed|networkerror|aborterror|aborted|timeout|timed out|LADYGO_PROXY_UNAVAILABLE/.test(message)) return 'Сервер LadyGo не ответил. Повтори действие через несколько секунд; если ошибка повторяется, проблема на стороне сервера, а не обязательно в твоём интернете.';
  if (/orders_one_active_per_passenger_idx|у вас уже есть активн(?:ый пассажирский заказ|ая поездка)/.test(message)) return 'У тебя уже есть активный заказ. Открой раздел «Мои поездки».';
  if (error?.code === '23505' || /duplicate key|unique constraint/.test(message)) return 'Такая заявка или запись уже существует. Обнови экран и проверь её статус.';
  if (/only verified drivers can change availability/.test(message)) return 'Профиль водителя ещё не подтверждён администратором. После одобрения можно будет выйти на линию.';
  if (/valid gps coordinates are required/.test(message)) return 'Не удалось получить точные координаты. Проверь разрешение на геолокацию и попробуй снова.';
  if (/otp_disabled|signups not allowed for otp|phone provider.*disabled|sms provider.*disabled/.test(message)) return 'Восстановление по SMS пока не включено на сервере LadyGo. Это не ошибка прав администратора. Используй восстановление по email или дождись включения SMS-провайдера.';
  if (/admin access required|только главный администратор/.test(message)) return 'Это действие доступно только главному администратору LadyGo.';
  if (/permission denied|not allowed|unauthorized|forbidden|jwt|недостаточно прав/.test(message)) return 'Сервер отклонил запрос по правам доступа. Это не означает, что аккаунт неверный. Повтори вход; если ошибка повторится, сообщи в поддержку LadyGo.';
  if (/function .* not found|could not find the function|schema cache/.test(message)) return 'Функция временно недоступна. Обнови приложение или попробуй позже.';
  if (/row-level security|violates row-level security/.test(message)) return 'Действие не разрешено для этого аккаунта.';
  if (/поездка уже завершена|заказ не найден|нет прав на отмену|отменить поездку может только пассажир|недопустимое изменение заказа/.test(message)) return raw;
  if (/маршрут|координат|тариф|mapkit|yandex/.test(message)) return raw;
  if (/маршрут не найден/.test(message)) return 'Не удалось построить маршрут. Проверь выбранные адреса.';
  if (/edge function returned a non-2xx|internal server error|http (?:500|502|503|504)|gateway timeout|bad gateway/.test(message)) return 'Сервис расчёта стоимости временно недоступен. Повтори расчёт чуть позже.';
  return raw.length <= 180 ? raw : 'Сервер не принял действие. Обнови экран и попробуй ещё раз.';
};



async function unwrapFunctionError(error) {
  const response = error?.context;
  if (response && typeof response.clone === 'function') {
    let body = '';
    try { body = await response.clone().text(); } catch (_) {}
    if (body) {
      try {
        const payload = JSON.parse(body);
        const message = payload?.error || payload?.message || payload?.details;
        if (message) return new Error(String(message));
      } catch (_) {
        if (body.length <= 360) return new Error(body);
      }
    }
    const status = Number(response.status);
    if (status === 429) return new Error('Слишком много запросов к расчёту. Подожди немного и повтори.');
    if (status >= 500) return new Error('Сервис расчёта стоимости временно недоступен (HTTP ' + status + ').');
    if (status === 401) return new Error('Сессия авторизации расчёта истекла (HTTP 401). Обнови вход и повтори расчёт.');
    if (status === 403) return new Error('Шлюз или сервер расчёта отклонил запрос (HTTP 403). Повтори расчёт; причина будет записана в журнале.');
    if (status >= 400) return new Error('Сервер расчёта отклонил запрос (HTTP ' + status + '). Проверь адреса и выбранный тариф.');
  }
  if (error?.name === 'FunctionsRelayError') return new Error('Не удалось связаться с сервером расчёта. Проверь соединение и повтори попытку.');
  if (error?.name === 'FunctionsFetchError') return new Error('Не удалось отправить запрос на сервер расчёта. Проверь соединение и повтори попытку.');
  return error;
}

function translateAuthError(error) {
  const raw = String(error?.message || error || '').trim();
  const normalized = raw.toLowerCase();
  const status = Number(error?.context?.status || error?.status || 0);

  if (/invalid login credentials|invalid email or password|invalid_grant|неверный пароль|номер телефона или пароль указаны неверно/i.test(raw)) {
    return 'Номер телефона, email или пароль указаны неверно. Проверь данные и попробуй снова.';
  }
  if (status === 401) return 'Номер телефона, email или пароль указаны неверно. Проверь данные и попробуй снова.';
  if (status === 429 || /too many requests|rate limit|слишком много попыток/i.test(normalized)) {
    return 'Слишком много попыток входа. Подожди немного и попробуй снова.';
  }
  if (status === 403 || /forbidden|gateway.*denied|шлюз отклонил/i.test(normalized)) {
    return 'Сервер авторизации отклонил запрос. Проверь подключение и повтори вход.';
  }
  if (status >= 500 || /internal server error|edge function returned a non-2xx|gateway timeout|bad gateway|http (?:500|502|503|504)/i.test(normalized)) {
    return 'Сервер авторизации временно недоступен. Расчёт стоимости поездки не влияет на вход. Попробуй войти ещё раз.';
  }
  if (error?.name === 'FunctionsFetchError' || error?.name === 'FunctionsRelayError'
    || /network request failed|fetch failed|timed? out|aborterror|не удалось связаться/i.test(normalized)) {
    return 'Не удалось связаться с сервером авторизации. Проверь интернет и повтори вход.';
  }

  // Auth must never surface the pricing-service banner. A failed quote is a
  // separate passenger-screen concern and cannot explain a password failure.
  if (/pricing-service|сервис расчёта стоимости|osrm|маршрут не найден/i.test(normalized)) {
    return 'Вход не зависит от расчёта стоимости. Сервер авторизации не подтвердил вход; повтори попытку. Ошибка расчёта обрабатывается отдельно.';
  }
  const translated = translateError(error);
  if (/сервис расчёта стоимости временно недоступен/i.test(translated)) {
    return 'Сервер авторизации временно недоступен. Попробуй войти ещё раз.';
  }
  return translated || 'Не удалось выполнить вход. Проверь данные и подключение.';
}

async function unwrapAuthFunctionError(error) {
  const response = error?.context;
  const status = Number(response?.status) || 0;
  let body = '';

  if (response && typeof response.clone === 'function') {
    try { body = await response.clone().text(); } catch (_) {}
    if (status === 401) return new Error('Номер телефона или пароль указаны неверно.');
    if (status === 429) return new Error('Слишком много попыток входа. Подожди 10 минут и попробуй снова.');
    if (status === 404) return new Error('Маршрут сервера входа не найден. Повтори попытку через резервное подключение.');
    if (status === 403) return new Error('Шлюз отклонил запрос входа. Повтори попытку через резервное подключение.');
    if (status >= 500) return new Error('Сервер входа временно недоступен (HTTP ' + status + '). Повтори попытку.');
    if (body) {
      try {
        const payload = JSON.parse(body);
        const message = payload?.error || payload?.message || payload?.details;
        if (message) return new Error(String(message));
      } catch (_) {
        if (body.length <= 360) return new Error(body);
      }
    }
  }

  if (error?.name === 'FunctionsFetchError') return new Error('Network request failed');
  if (error?.name === 'FunctionsRelayError') return new Error('Не удалось связаться с сервером входа. Проверь подключение и повтори попытку.');
  return error instanceof Error ? error : new Error('Не удалось выполнить вход. Повтори попытку.');
}

async function buildRoadRoute(points) {
  if (!Array.isArray(points) || points.length < 2 || points.length > 6) throw new Error('Для маршрута требуется от двух до шести точек.');
  const normalized = points.map(point => ({ latitude: Number(point?.latitude), longitude: Number(point?.longitude) }));
  if (!normalized.every(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180)) throw new Error('Проверь координаты начала и конца маршрута.');
  const { data, error } = await supabase.functions.invoke('pricing-service', {
    body: { action: 'route', points: normalized }
  });
  if (error) throw new Error(error.message || 'Бесплатный сервис маршрутизации временно недоступен.');
  const routePoints = Array.isArray(data?.route_points) ? data.route_points.map(point => ({
    latitude: Number(point.latitude), longitude: Number(point.longitude)
  })).filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180) : [];
  const distance = Number(data?.distance_km) * 1000;
  const durationSeconds = Number(data?.duration_min) * 60;
  if (data?.route_estimated || routePoints.length < 2 || !Number.isFinite(distance) || distance < 30
    || !Number.isFinite(durationSeconds) || durationSeconds < 20) {
    throw new Error(data?.error || 'Бесплатный сервис не вернул точный автомобильный маршрут. Попробуй позже.');
  }
  return { distance, durationSeconds, points: routePoints };
}

async function withLocationTimeout(promise, timeoutMessage, timeoutMs = 5500) {
  let timeoutId;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

function formatStreetFirstAddress(result) {
  const fullAddress = String(result?.formattedAddress || '').trim();
  const streetPattern = /(?:^|\s)(?:ул\.?|улица|проспект|пр-т|пер\.?|переулок|шоссе|бульвар|набережная|проезд|площадь|дом|д\.?|корпус|корп\.?|строение|стр\.?)(?:\s|$)/i;
  const parts = fullAddress.split(',').map(part => part.trim()).filter(Boolean);
  const streetIndex = parts.findIndex(part => streetPattern.test(part));
  if (streetIndex >= 0) {
    const streetPart = parts[streetIndex];
    const houseIndex = parts.findIndex((part, index) => index !== streetIndex
      && /^(?:(?:дом|д\.?|№)\s*)?\d+[а-яёa-z]?(?:\/\d+)?(?:\s*(?:к\.?|корп\.?|стр\.?)\s*\d+[а-яёa-z]?)?$/iu.test(part));
    const ordered = [streetPart];
    if (houseIndex >= 0) ordered.push(parts[houseIndex]);
    parts.forEach((part, index) => {
      if (index !== streetIndex && index !== houseIndex) ordered.push(part);
    });
    return ordered.join(', ');
  }

  const streetOrPlace = String(result?.name || '').trim();
  if (!streetOrPlace) return fullAddress;
  if (!fullAddress || streetOrPlace.toLocaleLowerCase() === fullAddress.toLocaleLowerCase()) return streetOrPlace;
  if (streetPattern.test(streetOrPlace)) return streetOrPlace + ', ' + fullAddress;
  return fullAddress;
}


const ADDRESS_UNRESOLVED_LABEL = 'Адрес рядом не определён — уточните точку на карте';
const yandexAddressContextCache = new Map();

async function reverseGeocodeAddress(point) {
  const latitude = Number(point?.latitude), longitude = Number(point?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return ADDRESS_UNRESOLVED_LABEL;
  try {
    // Prefer a real street/house result. A locality-only result is not an
    // address and must never replace the pickup field with only a city.
    // Ask Yandex MapKit for house and street matches independently. A
    // non-empty locality-only result must not prevent a more precise street
    // result from being requested and selected.
    const lookups = await Promise.allSettled(['house', 'street'].map(kind =>
      withLocationTimeout(
        yandexSearchPoint({ latitude, longitude }, { kind, resultPageSize: 8 }),
        'Yandex ' + kind + ' reverse geocoding timed out',
        8000
      )
    ));
    const rows = lookups.flatMap(result => result.status === 'fulfilled' && Array.isArray(result.value)
      ? result.value : []);
    const detailPattern = /(?:ул\.?|улица|проспект|пр-т|пер\.?|переулок|шоссе|бульвар|набережная|проезд|площадь|дом|д\.?|корпус|корп\.?|строение|стр\.?)/i;
    const detailed = rows.find(result => {
      // Inspect both the precise Yandex object name and its broader address.
      const value = [result?.name, result?.title, result?.formattedAddress, result?.subtitle]
        .map(part => String(part || '').trim()).filter(Boolean).join(', ');
      return detailPattern.test(value) || /(?:^|[,\s])\d+[а-яёa-z]?(?:\/\d+)?(?:$|[,\s])/iu.test(value);
    });
    if (detailed) {
      const address = formatStreetFirstAddress(detailed);
      if (address && !/^г\.?\s*[^,]+$/i.test(address)) return address;
    }
  } catch (error) {
    console.warn('LadyGo Yandex reverse geocoding failed:', error?.message || error);
  }
  return ADDRESS_UNRESOLVED_LABEL;
}


function distanceBetweenCoordinatesKm(a, b) {
  const lat1 = Number(a?.latitude), lon1 = Number(a?.longitude);
  const lat2 = Number(b?.latitude), lon2 = Number(b?.longitude);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return Infinity;
  const radians = value => value * Math.PI / 180;
  const dLat = radians(lat2 - lat1), dLon = radians(lon2 - lon1);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

async function findAddresses(query, contextPoint, signal = null) {
  const clean = String(query || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 2) return [];

  const parts = clean.split(/[,;]+/).map(part => part.trim()).filter(Boolean);
  const looksLikeStreet = value => /\d|\b(ул\.?|улица|пр\.?|проспект|пер\.?|переулок|ш\.?|шоссе|дом|д\.?|корп\.?|кв\.?)\b/i.test(value)
    || /\b(ленина|мира|победы|гагарина|советская|октябрьская|пушкина|горького)\b/i.test(value);
  const firstPart = parts.length > 1 ? parts[0] : '';
  const lastPart = parts.length > 1 ? parts[parts.length - 1] : '';
  const cityAtEnd = parts.length > 1 && lastPart && !looksLikeStreet(lastPart);
  const cityAtStart = parts.length > 1 && firstPart && !looksLikeStreet(firstPart) && looksLikeStreet(lastPart);
  const explicitCity = cityAtEnd ? lastPart : cityAtStart ? firstPart : '';
  const addressPart = explicitCity
    ? (cityAtStart ? parts.slice(1).join(', ') : parts.slice(0, -1).join(', '))
    : clean;

  const facilityPattern = '(?:школа|лицей|гимназия|детский\\s+сад|детсад|больница|поликлиника|аптека|вокзал|аэропорт|университет|колледж|институт)';
  const facilityFirst = addressPart.match(new RegExp('^(' + facilityPattern + ')\\s*(?:№|номер|n)?\\s*(\\d+[а-яёa-z]?)$', 'iu'));
  const facilityNumberFirst = addressPart.match(new RegExp('^(\\d+[а-яёa-z]?)\\s*(' + facilityPattern + ')$', 'iu'));
  const facilityType = facilityFirst?.[1] || facilityNumberFirst?.[2] || '';
  const facilityNumber = facilityFirst?.[2] || facilityNumberFirst?.[1] || '';
  const poiCanonical = facilityType && facilityNumber
    ? facilityType.charAt(0).toLocaleUpperCase() + facilityType.slice(1).toLocaleLowerCase() + ' № ' + facilityNumber
    : '';
  const poiVariants = poiCanonical ? [
    poiCanonical,
    facilityNumber + ' ' + facilityType,
    facilityNumber + '-я ' + facilityType
  ] : [];
  const houseMatch = poiCanonical ? null : addressPart.match(/^(?:(?:ул\.?|улица|пр-т|проспект|пр\.?|пер\.?|переулок)\s*)?(.+?)\s+(\d+[а-яёa-z]?(?:\/\d+)?(?:\s*(?:к\.?|корп\.?|стр\.?)\s*\d+[а-яёa-z]?)?)$/iu);
  const canonicalStreetAddress = houseMatch
    ? 'улица ' + houseMatch[1].trim() + ', дом ' + houseMatch[2].trim()
    : '';

  const latitude = Number(contextPoint?.latitude);
  const longitude = Number(contextPoint?.longitude);
  const hasContextPoint = Number.isFinite(latitude) && Number.isFinite(longitude)
    && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;

  // Resolve the locality around the selected pickup/destination point first.
  // This is what makes a short query such as "Горького 14" unambiguous without
  // requiring the passenger to type the city every time.
  let contextAddress = '';
  let contextLocality = '';
  if (hasContextPoint && !explicitCity) {
    // The pickup point stays almost unchanged while a user types. Reuse its
    // locality result instead of sending a second Yandex request on every
    // keystroke (which previously added up to 2.5 sec to each search).
    const contextKey = latitude.toFixed(3) + ':' + longitude.toFixed(3);
    const cachedContext = yandexAddressContextCache.get(contextKey);
    if (cachedContext && cachedContext.expiresAt > Date.now()) {
      try {
        const value = await cachedContext.promise;
        contextAddress = value.contextAddress;
        contextLocality = value.contextLocality;
      } catch (_) {
        yandexAddressContextCache.delete(contextKey);
      }
    } else {
      const promise = withLocationTimeout(
        yandexSearchPoint({ latitude, longitude }, { kind: 'locality', resultPageSize: 2, ...(signal ? { signal } : {}) }),
        'Yandex locality lookup timed out',
        2500
      ).then(nearby => {
        const locality = (Array.isArray(nearby) ? nearby : []).find(item => item?.name || item?.formattedAddress);
        const address = String(locality?.formattedAddress || '').trim();
        let name = String(locality?.name || '').trim();
        if (!name && address) {
          name = address.split(',').map(part => part.trim()).find(part =>
            /город|г\.|пос[её]лок|село|станиц|курорт/i.test(part)
          ) || address.split(',')[0]?.trim() || '';
        }
        return { contextAddress: address, contextLocality: name };
      });
      yandexAddressContextCache.set(contextKey, { promise, expiresAt: Date.now() + 10 * 60 * 1000 });
      try {
        const value = await promise;
        contextAddress = value.contextAddress;
        contextLocality = value.contextLocality;
      } catch (error) {
        yandexAddressContextCache.delete(contextKey);
        console.warn('LadyGo locality context lookup failed:', error?.message || error);
      }
    }
    if (yandexAddressContextCache.size > 80) {
      const firstKey = yandexAddressContextCache.keys().next().value;
      if (firstKey) yandexAddressContextCache.delete(firstKey);
    }
  }

  if (signal?.aborted) return [];

  const regionSuffix = contextAddress
    ? contextAddress.split(',').slice(1).join(',').trim()
    : '';
  const citySuffix = explicitCity || contextLocality;
  const localContextSearch = Boolean(canonicalStreetAddress)
    || looksLikeStreet(addressPart)
    || /^(?:школа|лицей|гимназия|детский сад|детсад|больница|поликлиника|аптека|вокзал|аэропорт|университет|колледж|институт)(?: |$)/iu.test(addressPart);
  const variants = [];
  const fallbackVariants = [];
  const addVariant = (value, target = variants) => {
    const normalized = String(value || '').replace(/\s+/g, ' ').replace(/,\s*,/g, ',').trim().replace(/^,|,$/g, '');
    if (normalized && !variants.includes(normalized) && !fallbackVariants.includes(normalized)) target.push(normalized);
  };

  // Organizations are searched as businesses, not rewritten into fake
  // street/house addresses. This supports queries such as "школа 12" and "12 школа".
  if (poiCanonical) {
    const locality = explicitCity || citySuffix;
    for (const poiName of poiVariants) {
      if (locality) {
        addVariant(poiName + ', ' + locality + (regionSuffix ? ', ' + regionSuffix : ', Ставропольский край') + ', Россия');
        addVariant(poiName + ', ' + locality);
      } else {
        addVariant(poiName + ', Россия');
      }
    }
  } else if (explicitCity) {
    addVariant(addressPart + ', ' + explicitCity);
    addVariant(addressPart + ', ' + explicitCity + ', Россия');
  } else if (hasContextPoint && canonicalStreetAddress) {
    const kmvCities = [
      { name: 'Кисловодск', latitude: 43.9052, longitude: 42.7168 },
      { name: 'Ессентуки', latitude: 44.0444, longitude: 42.8606 },
      { name: 'Пятигорск', latitude: 44.0486, longitude: 43.0594 },
      { name: 'Железноводск', latitude: 44.1394, longitude: 43.0197 },
      { name: 'Минеральные Воды', latitude: 44.2089, longitude: 43.1350 },
      { name: 'Учкекен', latitude: 43.9370, longitude: 42.5110 },
      { name: 'Лермонтов', latitude: 44.1053, longitude: 42.9731 },
      { name: 'Зеленокумск', latitude: 44.4069, longitude: 43.8806 }
    ];
    const nearestCities = kmvCities
      .map(city => ({ ...city, distance: distanceBetweenCoordinatesKm(contextPoint, city) }))
      .sort((a, b) => a.distance - b.distance);
    const orderedCities = [];
    if (citySuffix) orderedCities.push(citySuffix);
    nearestCities.forEach(city => {
      if (city.distance <= 85 && !orderedCities.some(name => name.toLocaleLowerCase() === city.name.toLocaleLowerCase())) {
        orderedCities.push(city.name);
      }
    });
    orderedCities.slice(0, 5).forEach(city => {
      addVariant(addressPart + ', ' + city + ', Ставропольский край, Россия');
    });
    if (citySuffix) addVariant(addressPart + ', ' + citySuffix);
  } else if (citySuffix && localContextSearch) {
    addVariant(addressPart + ', ' + citySuffix);
    addVariant(addressPart + ', ' + citySuffix + (regionSuffix ? ', ' + regionSuffix : '') + ', Россия');
  } else {
    // A standalone destination name must stay global. Do not transform
    // 'Пятигорск' into 'Пятигорск, Кисловодск' because pickup is in Kislovodsk.
    addVariant(addressPart || clean, variants);
    addVariant((addressPart || clean) + ', Россия', fallbackVariants);
  }

  if (poiCanonical) poiVariants.forEach(poiName => addVariant(poiName, fallbackVariants));
  addVariant(clean, fallbackVariants);
  addVariant(clean + ', Россия', fallbackVariants);
  if (canonicalStreetAddress) {
    addVariant(canonicalStreetAddress + (citySuffix ? ', ' + citySuffix : ', Ставропольский край') + ', Россия', fallbackVariants);
    if (!explicitCity && !hasContextPoint) {
      ['Кисловодск', 'Ессентуки', 'Пятигорск', 'Железноводск', 'Минеральные Воды', 'Учкекен', 'Ставрополь'].forEach(city =>
        addVariant(addressPart + ', ' + city + ', Ставропольский край, Россия', fallbackVariants));
    }
  }

  // boundedBy only ranks local matches; it never excludes addresses outside it.
  const boundedBy = hasContextPoint && !explicitCity ? [
    [Math.max(-90, latitude - 0.30), Math.max(-180, longitude - 0.35)],
    [Math.min(90, latitude + 0.30), Math.min(180, longitude + 0.35)]
  ] : undefined;
  const searchOptions = { resultPageSize: 10, ...(boundedBy ? { boundedBy } : {}), ...(signal ? { signal } : {}) };
  const found = new Map();
  let lastGeocoderError = null;

  const addResolved = (item, fallbackLabel, fallbackDetail) => {
    const resolvedPoint = item?.point || item;
    const resultLatitude = Number(resolvedPoint?.latitude);
    const resultLongitude = Number(resolvedPoint?.longitude);
    if (!Number.isFinite(resultLatitude) || !Number.isFinite(resultLongitude)
      || Math.abs(resultLatitude) > 90 || Math.abs(resultLongitude) > 180) return;
    const key = resultLatitude.toFixed(5) + ':' + resultLongitude.toFixed(5);
    const label = String(item?.title || item?.name || item?.label || fallbackLabel || clean).trim();
    const detail = String(item?.formattedAddress || item?.subtitle || fallbackDetail || '').trim();
    const entry = {
      id: 'yandex:' + key,
      label,
      detail: detail && detail.toLocaleLowerCase() !== label.toLocaleLowerCase() ? detail : '',
      latitude: resultLatitude,
      longitude: resultLongitude
    };
    const previous = found.get(key);
    if (!previous || (!previous.detail && entry.detail) || (previous.label === clean && entry.label !== clean)) {
      found.set(key, entry);
    }
  };

  // Address-to-coordinate geocoding is the primary path, not an optional
  // fallback behind Geosuggest. Try the raw input and city-qualified forms.
  const runGeocoderVariants = async list => {
    const batch = [...new Set(list)].slice(0, 3);
    const responses = await Promise.all(batch.map(async searchText => {
      try {
        return {
          searchText,
          rows: await withLocationTimeout(
            yandexSearchText(searchText, searchOptions),
            'Yandex direct address geocoding timed out',
            3200
          )
        };
      } catch (error) {
        if (signal?.aborted) return { searchText, rows: [] };
        lastGeocoderError = error;
        console.warn('LadyGo Yandex direct address geocoding failed:', searchText, error?.message || error);
        return { searchText, rows: [] };
      }
    }));
    for (const response of responses) {
      for (const item of Array.isArray(response.rows) ? response.rows : []) {
        addResolved(item, item?.name || addressPart || clean);
      }
    }
  };

  // Run direct Geocoder first, but a city-only or unrelated house result
  // is not a successful match for a numbered organization such as "школа 12".
  await runGeocoderVariants(variants);
  if (signal?.aborted) return [];

  if (poiCanonical) {
    // Keep only direct Geocoder rows whose names actually identify the
    // requested facility and number. Broad locality matches must not suppress
    // Yandex Geosuggest, which knows organization names and addresses.
    const numberPattern = new RegExp('(?:№\\s*|номер\\s*|\\b)' + facilityNumber + '(?:\\b|$)', 'iu');
    const exactPoiEntries = [...found.entries()].filter(([, entry]) => {
      const text = (String(entry.label || '') + ' ' + String(entry.detail || '')).toLocaleLowerCase();
      return text.includes(facilityType.toLocaleLowerCase()) && numberPattern.test(text);
    });
    found.clear();
    exactPoiEntries.forEach(([key, entry]) => found.set(key, entry));

    for (const searchText of variants.slice(0, 3)) {
      if (signal?.aborted) return [];
      try {
        const suggestions = await withLocationTimeout(
          yandexSuggest(searchText, {
            resultPageSize: 8,
            types: 'biz,geo',
            orgAddressKind: 'house',
            countries: 'ru',
            ...(boundedBy ? { boundedBy } : {}),
            ...(signal ? { signal } : {})
          }),
          'Yandex organization suggestions timed out',
          3000
        );
        for (const suggestion of (Array.isArray(suggestions) ? suggestions : []).slice(0, 8)) {
          if (signal?.aborted) return [];
          let matches = [];
          if (suggestion?.uri) {
            try {
              matches = await withLocationTimeout(
                yandexResolveURI(suggestion.uri, { resultPageSize: 2, ...(signal ? { signal } : {}) }),
                'Yandex organization URI lookup timed out',
                2500
              );
            } catch (error) {
              if (signal?.aborted) return [];
              console.warn('LadyGo Yandex organization URI lookup failed:', error?.message || error);
            }
          }
          if (!matches.length) {
            try {
              // Geocoder's URI endpoint does not resolve every business URI.
              // Use the full address from the suggestion, not only its title,
              // so the returned coordinates stay attached to the right city.
              const suggestionQuery = [
                suggestion?.title || suggestion?.searchText,
                suggestion?.subtitle
              ].filter(Boolean).join(', ') || searchText;
              matches = await withLocationTimeout(
                yandexSearchText(suggestionQuery, { resultPageSize: 4, ...(signal ? { signal } : {}) }),
                'Yandex organization geocoding timed out',
                2500
              );
            } catch (error) {
              if (signal?.aborted) return [];
              console.warn('LadyGo Yandex organization geocoding failed:', error?.message || error);
            }
          }
          for (const item of matches) addResolved({
            ...item,
            title: suggestion?.title || item?.name,
            formattedAddress: item?.formattedAddress || suggestion?.subtitle
          }, suggestion?.title || poiCanonical, suggestion?.subtitle || '');
        }
        if (found.size) break;
      } catch (error) {
        if (signal?.aborted) return [];
        console.warn('LadyGo Yandex organization suggestions unavailable:', error?.message || error);
      }
    }
  }

  // Only broaden to unqualified/global results when local KMV queries did not
  // return anything. This prevents Orel/Kirov/Vologda matches from occupying
  // the first screen while a nearby address exists around the pickup point.
  if (!found.size && fallbackVariants.length && !poiCanonical) await runGeocoderVariants(fallbackVariants);
  if (signal?.aborted) return [];

  // Geosuggest improves typing UX but is never allowed to block direct
  // geocoding or make a valid address disappear when its optional key fails.
  if (!found.size && !poiCanonical) {
    for (const searchText of variants.slice(0, 3)) {
      try {
        const suggestions = await withLocationTimeout(
          yandexSuggest(searchText, { resultPageSize: 8, ...(boundedBy ? { boundedBy } : {}), ...(signal ? { signal } : {}) }),
          'Yandex address suggestions timed out',
          3000
        );
        for (const suggestion of (Array.isArray(suggestions) ? suggestions : []).slice(0, 8)) {
          let matches = [];
          if (suggestion?.uri) {
            try {
              matches = await withLocationTimeout(
                yandexResolveURI(suggestion.uri, { resultPageSize: 2, ...(signal ? { signal } : {}) }),
                'Yandex suggestion URI lookup timed out',
                2500
              );
            } catch (error) {
              console.warn('LadyGo Yandex suggestion URI lookup failed:', error?.message || error);
            }
          }
          if (!matches.length) {
            try {
              matches = await withLocationTimeout(
                yandexSearchText(suggestion?.searchText || suggestion?.title || searchText, { resultPageSize: 4, ...(signal ? { signal } : {}) }),
                'Yandex suggestion geocoding timed out',
                2500
              );
            } catch (error) {
              console.warn('LadyGo Yandex suggestion geocoding failed:', error?.message || error);
            }
          }
          for (const item of matches) addResolved({
            ...item,
            title: item?.name || suggestion?.title,
            formattedAddress: item?.formattedAddress || suggestion?.subtitle
          }, addressPart || clean);
        }
        if (found.size) break;
      } catch (error) {
        console.warn('LadyGo Yandex Geosuggest unavailable:', error?.message || error);
      }
    }
  }

  if (signal?.aborted) return [];

  if (!found.size && lastGeocoderError) {
    const detail = String(lastGeocoderError?.message || lastGeocoderError || '').trim();
    if (/403|forbidden|invalid.*key|unauthori[sz]ed|not activated|access denied/i.test(detail)) {
      throw new Error('Яндекс отклонил запрос адреса. В Кабинете разработчика проверьте, что продукт «Геокодер» подключён и активен для ключа сайта, а в ограничениях разрешён Referer https://ladygo-kav.ru.');
    }
    if (/scriptError|geocoder|service.*unavailable|timeout/i.test(detail)) {
      throw new Error('Яндекс не выполнил поиск адреса. Проверьте в Кабинете разработчика: активен ли продукт «Геокодер» и разрешён ли домен ladygo-kav.ru для тарифицируемых запросов. Карта может отображаться даже при отключённом Геокодере.');
    }
    throw new Error('Яндекс Геокодер не ответил на поиск адреса. Проверьте доступность API и настройки ключа сайта.');
  }

  const results = [...found.values()];
  if (hasContextPoint && !explicitCity && localContextSearch) {
    results.sort((a, b) => distanceBetweenCoordinatesKm(a, contextPoint)
      - distanceBetweenCoordinatesKm(b, contextPoint));
  }
  return results.slice(0, 10);
}


function AddressSearchModal({
  searchField, pickup, destination, pickupText, destinationText,
  savedPlaces, savedPlacesLoading, savedPlaceDrafts,
  onClose, onChooseSuggestion, onChooseSavedPlace,
  onSavedPlaceDraftChange, onSaveSavedPlaceLabel, onDeleteSavedPlace
}) {
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [addressSearchError, setAddressSearchError] = useState('');

  useEffect(() => {
    const searchText = String(query || '').replace(/\\s+/g, ' ').trim();
    if (searchText.length < 2) {
      setSuggestions([]);
      setSearching(false);
      setAddressSearchError('');
      return undefined;
    }
    let alive = true;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const contextPoint = searchField === 'pickup'
      ? (destination || pickup)
      : (pickup || destination);
    const timer = setTimeout(async () => {
      if (!alive || controller?.signal?.aborted) return;
      setSearching(true);
      setSuggestions([]);
      setAddressSearchError('');
      try {
        const result = await withLocationTimeout(
          findAddresses(searchText, contextPoint, controller?.signal || null),
          'Поиск адреса не ответил за 10 секунд. Проверьте доступность серверов Яндекса и повторите поиск.',
          10000
        );
        if (alive && !controller?.signal?.aborted) {
          setSuggestions(Array.isArray(result) ? result.filter(Boolean) : []);
          setAddressSearchError('');
        }
      } catch (error) {
        if (alive && !controller?.signal?.aborted) {
          console.warn('LadyGo address search failed:', error?.message || error);
          setSuggestions([]);
          setAddressSearchError(String(error?.message || 'Не удалось связаться с сервером поиска адресов.'));
        }
      } finally {
        if (alive && !controller?.signal?.aborted) setSearching(false);
      }
    }, 500);
    return () => {
      alive = false;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [query, searchField, pickup?.latitude, pickup?.longitude, destination?.latitude, destination?.longitude]);

  const close = () => {
    onClose?.();
    Keyboard.dismiss();
  };

  return <Modal
    visible={Boolean(searchField)}
    animationType="slide"
    presentationStyle="fullScreen"
    statusBarTranslucent={false}
    onRequestClose={close}
  >
    <SafeAreaView style={st.searchScreen}>
      <View style={st.searchTop}>
        <TouchableOpacity onPress={close} accessibilityRole="button" accessibilityLabel="Назад к заказу"><Text style={st.back}>‹</Text></TouchableOpacity>
        <View style={st.searchInputShell}>
          <LineIcon name="search" size={19} color={P.muted}/>
          <TextInput autoFocus value={query} onChangeText={setQuery}
            placeholder={searchField === 'pickup' ? 'Откуда поедем?' : String(searchField || '').startsWith('stop:') ? 'Введите промежуточный адрес' : 'Куда поедем?'}
            style={st.searchInput} autoCorrect={false} returnKeyType="search" maxLength={180}/>
          {!!query && <TouchableOpacity onPress={() => setQuery('')} accessibilityRole="button" accessibilityLabel="Очистить поиск"><Text style={st.clear}>×</Text></TouchableOpacity>}
        </View>
      </View>
      {(searchField === 'destination' ? pickupText : destinationText) ? <View style={st.searchRouteContext}>
        <View style={st.searchRouteContextDot}/>
        <View style={{flex:1,minWidth:0}}>
          <Text style={st.searchRouteContextLabel}>{searchField === 'destination' ? 'ТОЧКА ПОДАЧИ' : 'ТОЧКА НАЗНАЧЕНИЯ'}</Text>
          <Text style={st.searchRouteContextAddress} numberOfLines={1}>{searchField === 'destination' ? pickupText : destinationText}</Text>
        </View>
      </View> : null}
      {searching && <View accessibilityRole="status" style={{ marginTop: 16, minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, borderRadius: 14, marginHorizontal: 14 }}><ActivityIndicator color={P.green}/><Text style={{ color: P.muted, fontSize: 13, fontWeight: '700' }}>Ищем адрес через Яндекс…</Text></View>}
      <ScrollView keyboardShouldPersistTaps="handled">
        {savedPlacesLoading && <ActivityIndicator color={P.green} style={{ marginTop: 12 }}/>}
        {Array.isArray(savedPlaces) && savedPlaces.length > 0 && <View style={{ padding: 14, gap: 10 }}>
          <Text style={st.sectionTitle}>Избранные адреса</Text>
          {savedPlaces.filter(place => place && place.id).map(place => <View key={String(place.id)} style={{ backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, borderRadius: 14, padding: 11, gap: 8 }}>
            <TouchableOpacity onPress={() => onChooseSavedPlace?.(place)} accessibilityRole="button" style={{ minHeight: 48, justifyContent: 'center' }}>
              <Text style={{ color: P.ink, fontWeight: '900', fontSize: 13 }}>{String(place.label || 'Сохранённый адрес')}</Text>
              <Text style={{ color: P.muted, fontSize: 11, marginTop: 3 }}>{String(place.address || '')}</Text>
            </TouchableOpacity>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <TextInput value={String(savedPlaceDrafts?.[place.id] ?? place.label ?? '')}
                onChangeText={value => onSavedPlaceDraftChange?.(place.id, value)}
                placeholder="Название адреса" maxLength={40}
                style={{ flex: 1, minHeight: 48, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, borderColor: P.line, color: P.ink, fontSize: 12 }}/>
              <TouchableOpacity onPress={() => onSaveSavedPlaceLabel?.(place)} accessibilityRole="button" style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: 8 }}>
                <Text style={{ color: P.green, fontWeight: '900', fontSize: 11 }}>Сохранить</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => onDeleteSavedPlace?.(place)} accessibilityRole="button" style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: 5 }}>
                <Text style={{ color: P.muted, fontWeight: '800', fontSize: 11 }}>Удалить</Text>
              </TouchableOpacity>
            </View>
          </View>)}
        </View>}
        {(Array.isArray(suggestions) ? suggestions : []).map((item, index) => item ? <TouchableOpacity key={String(item.id || item.uri || item.label || item.title || 'address-' + index)} style={st.suggestion} onPress={() => onChooseSuggestion?.(item)}>
          <View style={st.suggestionIcon}><LineIcon name="pin" size={19}/></View><View style={{ flex: 1 }}><Text style={st.suggestionTitle}>{String(item.label || item.name || item.title || 'Адрес')}</Text><Text style={st.suggestionSub}>{String(item.detail || 'Уточните город')}</Text></View>
        </TouchableOpacity> : null)}
        {!searching && query.length > 1 && (!Array.isArray(suggestions) || suggestions.length === 0) && <View style={{paddingHorizontal:22,paddingVertical:18,gap:8}}>
          <Text style={st.empty}>{addressSearchError || 'Не получилось найти адрес. Проверь написание или попробуй указать улицу и номер дома.'}</Text>
          {!addressSearchError && <Text style={{color:P.muted,fontSize:12,lineHeight:18,textAlign:'center'}}>Поиск адресов выполняется через Яндекс Геокодер. Даже поиск названия города требует активированного продукта «Геокодер» для ключа сайта.</Text>}
        </View>}
      </ScrollView>
    </SafeAreaView>
  </Modal>;
}

class StatusScreenBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error) {
    console.error('LadyGo screen render failed (' + (this.props.screenLabel || 'trip') + '):', error?.stack || error);
  }
  render() {
    if (this.state.failed) {
      return <View style={{ margin: 20, padding: 20, borderRadius: 18, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4EAE5', gap: 12 }}>
        <Text style={{ color: '#25352B', fontSize: 17, fontWeight: '800' }}>Не удалось открыть экран поездок</Text>
        <Text style={{ color: '#68766D', fontSize: 13 }}>Данные не потеряны. Обнови экран или вернись назад.</Text>
        <TouchableOpacity onPress={() => this.setState({ failed: false })} style={{ minHeight: 46, borderRadius: 13, backgroundColor: '#13834B', alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '800' }}>Повторить</Text>
        </TouchableOpacity>
      </View>;
    }
    return this.props.children;
  }
}

function MapPanel({ pickup, destination, destinationStops = [], route, onLocate, onPickDestination, pickingDestination, driverLocation, mapHeight, allowPickDestination = true, onMapTouchStart, onMapTouchEnd }) {
  const cameraRef = useRef(null);
  const [zoom, setZoom] = useState(15);
  const [is3D, setIs3D] = useState(false);
  const [mapLoadState, setMapLoadState] = useState('loading');
  const [mapLoadError, setMapLoadError] = useState('');
  const [mapAttempt, setMapAttempt] = useState(0);
  const [nativeRoute, setNativeRoute] = useState([]);
  const mapCenter = driverLocation || pickup || destination || { latitude: 43.9052, longitude: 42.7168 };
  const suppliedRoute = Array.isArray(route) ? route.map(point => ({
    latitude: Number(point?.latitude), longitude: Number(point?.longitude)
  })).filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180) : [];
  const validRoute = suppliedRoute.length > 1 ? suppliedRoute : nativeRoute;
  const validStops = Array.isArray(destinationStops) ? destinationStops.map(stop => stop?.point || stop)
    .map(point => ({ latitude: Number(point?.latitude), longitude: Number(point?.longitude) }))
    .filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
      && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180) : [];
  const finalDestination = validStops.length ? validStops[validStops.length - 1] : destination;
  const intermediatePoints = validStops.length ? [destination, ...validStops.slice(0, -1)] : [];

  useEffect(() => {
    if (mapLoadState === 'loaded' || mapLoadState === 'failed') return;
    const timeout = setTimeout(() => setMapLoadState('failed'), 12000);
    return () => clearTimeout(timeout);
  }, [mapLoadState, mapAttempt]);

  useEffect(() => {
    let alive = true;
    if (suppliedRoute.length > 1 || !pickup || !destination) {
      setNativeRoute([]);
      return () => { alive = false; };
    }
    yandexFindDrivingRoutes([
      { latitude: Number(pickup.latitude), longitude: Number(pickup.longitude) },
      { latitude: Number(destination.latitude), longitude: Number(destination.longitude) }
    ], { vehicleType: 'taxi' }).then(routes => {
      if (!alive) return;
      const points = routes?.[0]?.points || [];
      setNativeRoute(points.map(point => ({
        latitude: Number(point.latitude), longitude: Number(point.longitude)
      })).filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)));
    }).catch(error => {
      if (alive) {
        setNativeRoute([]);
        console.warn('LadyGo Yandex road route unavailable:', error?.message || error);
      }
    });
    return () => { alive = false; };
  }, [pickup?.latitude, pickup?.longitude, destination?.latitude, destination?.longitude, suppliedRoute.length]);

  useEffect(() => {
    if (!cameraRef.current || mapLoadState !== 'loaded') return;
    if (!driverLocation && pickup && destination) {
      cameraRef.current.fitMarkers([
        { latitude: Number(pickup.latitude), longitude: Number(pickup.longitude) },
        ...intermediatePoints.map(point => ({ latitude: Number(point.latitude), longitude: Number(point.longitude) })),
        { latitude: Number(finalDestination.latitude), longitude: Number(finalDestination.longitude) }
      ], { durationSeconds: 0.55, edgePadding: { top: 54, right: 48, bottom: 76, left: 48 } }).catch(() => {});
      return;
    }
    const latitude = Number(mapCenter.latitude), longitude = Number(mapCenter.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
    cameraRef.current.setCenter({
      latitude, longitude, zoom: driverLocation ? 16 : zoom, tilt: is3D ? 38 : 0
    }, { durationSeconds: 0.45 }).catch(() => {});
  }, [mapLoadState, mapAttempt, pickup?.latitude, pickup?.longitude, destination?.latitude,
    destination?.longitude, destinationStops, driverLocation?.latitude, driverLocation?.longitude,
    validRoute.length, is3D]);

  const retryMap = () => { setMapLoadError(''); setMapLoadState('loading'); setMapAttempt(value => value + 1); };
  const handleLocate = async () => {
    const point = await onLocate?.();
    const latitude = Number(point?.latitude), longitude = Number(point?.longitude);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      cameraRef.current?.setCenter({ latitude, longitude, zoom: 17, tilt: 0 }, { durationSeconds: 0.45 }).catch(() => {});
    }
  };

  return <Animated.View collapsable={false} onTouchStart={onMapTouchStart} onTouchEnd={onMapTouchEnd} onTouchCancel={onMapTouchEnd} style={[st.map, { height: mapHeight }]}>
    <YandexMapView
      key={'yandex-mapkit-' + mapAttempt}
      ref={cameraRef}
      style={{ flex: 1 }}
      cameraPosition={{
        latitude: Number(mapCenter.latitude) || 43.9052,
        longitude: Number(mapCenter.longitude) || 42.7168,
        zoom: driverLocation ? 16 : zoom,
        tilt: is3D ? 38 : 0
      }}
      mapType="vector"
      trafficVisible={false}
      showUserPosition={false}
      rotateGesturesEnabled={false}
      tiltGesturesEnabled={false}
      minZoom={3}
      maxZoom={20}
      onMapReady={() => { setMapLoadError(''); setMapLoadState('loaded'); }}
      onMapLoaded={() => { setMapLoadError(''); setMapLoadState('loaded'); }}
      onMapError={Platform.OS === 'web' ? error => { const message = String(error?.message || error || 'Не удалось инициализировать Яндекс Карты'); setMapLoadError(message); setMapLoadState('failed'); console.warn('LadyGo Yandex map initialization failed:', message); } : undefined}
      onMapPress={event => {
        if (!allowPickDestination || !pickingDestination || !onPickDestination) return;
        const point = event?.nativeEvent?.point;
        if (point) onPickDestination({
          latitude: Number(point.latitude), longitude: Number(point.longitude)
        });
      }}
    >
      {validRoute.length > 1 && <YandexPolyline points={validRoute} strokeColor="#2563EB" strokeWidth={6} outlineColor="#FFFFFF" outlineWidth={2}/>}
      {pickup && <YandexMarker point={{ latitude: Number(pickup.latitude), longitude: Number(pickup.longitude) }} identifier="ladygo-pickup" zIndex={10}>
        <View style={{ backgroundColor: P.green, borderColor: '#FFFFFF', borderWidth: 3, borderRadius: 16, minWidth: 34, height: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8, elevation: 4 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '900' }}>А</Text>
        </View>
      </YandexMarker>}
      {intermediatePoints.map((point,index)=><YandexMarker key={'ladygo-route-stop-'+index} point={{ latitude: Number(point.latitude), longitude: Number(point.longitude) }} identifier={'ladygo-route-stop-'+index} zIndex={11+index}>
        <View style={{ backgroundColor: '#E39A35', borderColor: '#FFFFFF', borderWidth: 3, borderRadius: 16, minWidth: 32, height: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 7, elevation: 4 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '900' }}>{index+2}</Text>
        </View>
      </YandexMarker>)}
      {finalDestination && <YandexMarker point={{ latitude: Number(finalDestination.latitude), longitude: Number(finalDestination.longitude) }} identifier="ladygo-destination" zIndex={20}>
        <View style={{ backgroundColor: '#26382D', borderColor: '#FFFFFF', borderWidth: 3, borderRadius: 16, minWidth: 34, height: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8, elevation: 4 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '900' }}>Б</Text>
        </View>
      </YandexMarker>}
      {driverLocation && <YandexMarker point={{ latitude: Number(driverLocation.latitude), longitude: Number(driverLocation.longitude) }} identifier="ladygo-driver" zIndex={20}>
        <View style={{ backgroundColor: '#FFFFFF', borderRadius: 20, borderWidth: 2, borderColor: P.green, padding: 7, elevation: 5 }}>
          <LineIcon name="car" size={23} color={P.green}/>
        </View>
      </YandexMarker>}
    </YandexMapView>
    {mapLoadState !== 'loaded' && <View style={{
      position: 'absolute', top: '38%', left: 22, right: 22, alignItems: 'center',
      padding: 17, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.97)',
      borderWidth: 1, borderColor: P.line, gap: 10
    }}>
      {mapLoadState !== 'failed' && <ActivityIndicator color={P.green}/>}
      <Text style={{ color: P.ink, fontSize: 13, fontWeight: '700', textAlign: 'center' }}>
        {mapLoadState === 'failed' ? (mapLoadError ? 'Яндекс Карты не загрузились. ' + mapLoadError : 'Яндекс Карты пока не ответили. Повторите загрузку.') : 'Загружаем Яндекс Карты…'}
      </Text>
      {mapLoadState === 'failed' && <TouchableOpacity onPress={retryMap} accessibilityRole="button"
        style={{ minHeight: 46, minWidth: 150, paddingHorizontal: 18, borderRadius: 14, backgroundColor: P.green, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ color: '#FFFFFF', fontWeight: '900' }}>Повторить загрузку</Text>
      </TouchableOpacity>}
    </View>}
    <View style={st.mapControls}>
      <TouchableOpacity style={st.locateButton} onPress={handleLocate} accessibilityRole="button" accessibilityLabel="Определить местоположение">
        <LineIcon name="navigation" size={22}/>
      </TouchableOpacity>
      <View style={st.mapControlRow}>
        {Platform.OS !== 'web' && <TouchableOpacity style={[st.mapControl, is3D && st.mapControlActive]} onPress={() => {
          const next = !is3D; setIs3D(next);
          cameraRef.current?.setCenter({
            latitude: Number(mapCenter.latitude), longitude: Number(mapCenter.longitude),
            zoom, tilt: next ? 38 : 0
          }, { durationSeconds: 0.3 }).catch(() => {});
        }}><Text style={[st.mapControlText, is3D && st.mapControlTextActive]}>3D</Text></TouchableOpacity>}
        <TouchableOpacity style={st.mapControl} onPress={() => {
          const next = Math.min(20, zoom + 1); setZoom(next);
          cameraRef.current?.setZoom(next, { durationSeconds: 0.18 }).catch(() => {});
        }}><Text style={st.mapControlText}>＋</Text></TouchableOpacity>
        <TouchableOpacity style={st.mapControl} onPress={() => {
          const next = Math.max(3, zoom - 1); setZoom(next);
          cameraRef.current?.setZoom(next, { durationSeconds: 0.18 }).catch(() => {});
        }}><Text style={st.mapControlText}>−</Text></TouchableOpacity>
      </View>
    </View>
    <View style={st.mapLabel}><View style={st.liveDot}/><View style={{ gap: 2 }}>
      <Text style={st.mapLabelText}>Яндекс Карты</Text>
      <Text style={{ color: P.muted, fontSize: 9, fontWeight: '600' }}>LadyGo · Яндекс Карты</Text>
    </View></View>
  </Animated.View>;
}

function normalizeRussianNationalPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  const national = digits.length >= 10 && (digits.startsWith('7') || digits.startsWith('8'))
    ? digits.slice(1)
    : digits;
  return national.slice(0, 10);
}

function Field({ label, value, onChangeText, placeholder, onFocus, icon, autoCapitalize = 'sentences' }) {
  const isPickup = icon === 'pickup';
  return <View style={st.field}>
    <View style={[st.fieldIconWrap, isPickup ? st.fieldIconPickup : st.fieldIconDestination]}>
      <LineIcon name={isPickup ? 'navigation' : 'pin'} size={20} color={P.green}/>
    </View>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={st.fieldLabel}>{label}</Text>
      <Text numberOfLines={2} ellipsizeMode="tail" style={[st.fieldInput, !value && st.fieldPlaceholder]}>{value || placeholder}</Text>
    </View>
    <Text style={st.fieldChevron}>›</Text>
  </View>;
}

function DriverOfferAudio() {
  const offerAudioPlayer = useAudioPlayer(require('../assets/sounds/driver_order.wav'));

  useEffect(() => {
    try {
      offerAudioPlayer.volume = 1.0;
      offerAudioPlayer.loop = true;
      offerAudioPlayer.seekTo(0);
      offerAudioPlayer.play();
    } catch (error) {
      console.warn('LadyGo looping offer audio failed:', error?.message || error);
    }
    return () => {
      try {
        offerAudioPlayer.pause();
        offerAudioPlayer.seekTo(0);
      } catch (error) {
        console.warn('LadyGo offer audio cleanup failed:', error?.message || error);
      }
    };
  }, [offerAudioPlayer]);

  return null;
}


export default function LadyGoApp() {
  const pushTokenRef = useRef(null);
  const signOutInFlightRef = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const [session, setSession] = useState(null);
  const [profile, setProfile] = useState(null);
  const isCurrentAdmin = Boolean(session?.user?.id && profile?.id === session.user.id && (profile?.role === 'admin' || profile?.is_super_admin === true));
  const profileRef = useRef(null);
  const profileLoadSequenceRef = useRef(0);
  const authEventSequenceRef = useRef(0);
  const [boot, setBoot] = useState(true);
  const [mandatoryUpdate, setMandatoryUpdate] = useState(null);
  const appVersion = Constants.expoConfig?.version || '0.0.0';

  useEffect(() => {
    // Mandatory APK updates are Android-native only; never block the browser website.
    if (Platform.OS === 'web') {
      setMandatoryUpdate(null);
      return undefined;
    }
    let alive = true;
    let inFlight = false;
    const checkForRequiredUpdate = async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      try {
        const response = await fetch(`${LADYGO_UPDATE_POLICY_URL}?_=${Date.now()}`, {
          method: 'GET',
          headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
          cache: 'no-store',
          signal: controller.signal
        });
        if (!response.ok) return;
        const policy = await response.json();
        if (!alive) return;
        if (policy?.enabled === false || !policy?.minimumVersion
            || compareLadyGoVersions(appVersion, policy.minimumVersion) >= 0) {
          setMandatoryUpdate(null);
          return;
        }
        setMandatoryUpdate({
          title: typeof policy.title === 'string' ? policy.title : 'Обновите приложение',
          message: typeof policy.message === 'string' ? policy.message : 'Вышло важное обновление LadyGo. Установите новую версию, чтобы продолжить пользоваться приложением.',
          downloadUrl: typeof policy.downloadUrl === 'string' && policy.downloadUrl.startsWith('https://')
            ? policy.downloadUrl : 'https://ladygo-kav.ru/download.html'
        });
      } catch {
        // If the network or update service is unavailable, do not lock users out.
      } finally {
        clearTimeout(timeout);
        inFlight = false;
      }
    };
    checkForRequiredUpdate();
    const appStateSubscription = AppState.addEventListener('change', state => {
      if (state === 'active') checkForRequiredUpdate();
    });
    const interval = setInterval(checkForRequiredUpdate, 4 * 60 * 60 * 1000);
    return () => {
      alive = false;
      appStateSubscription.remove();
      clearInterval(interval);
    };
  }, [appVersion]);

  useEffect(() => {
    if (!mandatoryUpdate) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, [mandatoryUpdate]);
  const [email, setEmail] = useState('');
  const [phoneDigitsInput, setPhoneDigitsInput] = useState('');
  const [password, setPassword] = useState('');
  const [register, setRegister] = useState(false);
  const [loginWithEmail, setLoginWithEmail] = useState(false);
  const [passwordRecoveryMode, setPasswordRecoveryMode] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [legalAccepted, setLegalAccepted] = useState(false);
  const [legalExpanded, setLegalExpanded] = useState(false);
  const [authFinalizing, setAuthFinalizing] = useState(false);
  const [profileLoadError, setProfileLoadError] = useState('');
  const [webAccessMessage, setWebAccessMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState('ride');
  const [pickupText, setPickupText] = useState('');
  const pickupGeocodeRequest = useRef(0);
  const [destinationText, setDestinationText] = useState('');
  const [pickup, setPickup] = useState(null);
  const [destination, setDestination] = useState(null);
  const [destinationStops, setDestinationStops] = useState([]);
  const [pickingDestination, setPickingDestination] = useState(false);
  const [searchField, setSearchField] = useState('');
  const [savedPlaces, setSavedPlaces] = useState([]);
  const [savedPlacesLoading, setSavedPlacesLoading] = useState(false);
  const [savedPlaceDrafts, setSavedPlaceDrafts] = useState({});
  const [pendingSavePlace, setPendingSavePlace] = useState('');
  const [savedPlaceLabel, setSavedPlaceLabel] = useState('');
  const [savedPlaceSaving, setSavedPlaceSaving] = useState(false);
  const [route, setRoute] = useState([]);
  const [routeInfo, setRouteInfo] = useState(null);
  const [tariff, setTariff] = useState('economy');
  const mapViewportHeight = Dimensions.get('window').height - 145;
  const initialMapHeight = Math.round(Math.min(620, Math.max(300, mapViewportHeight * 0.60)));
  const expandedMapHeight = Math.round(Math.min(720, Math.max(360, mapViewportHeight * 0.78)));
  const mapHeight = useRef(new Animated.Value(initialMapHeight)).current;
  const animateMapHeight = useCallback((collapsed) => {
    Animated.spring(mapHeight, {
      toValue: collapsed ? 124 : expandedMapHeight,
      useNativeDriver: false,
      speed: 15,
      bounciness: 2
    }).start();
  }, [mapHeight, expandedMapHeight]);
  const mapPanResponder = useMemo(() => PanResponder.create({
    // The drag target is only the narrow handle, so capturing its touch does
    // not interfere with typing or scrolling the booking form.
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dy) > 6 && Math.abs(gesture.dy) > Math.abs(gesture.dx) * 1.1,
    onPanResponderTerminationRequest: () => false,
    onPanResponderRelease: (_, gesture) => {
      if (gesture.dy > 18 || gesture.vy > 0.35) animateMapHeight(false);
      else if (gesture.dy < -18 || gesture.vy < -0.35) animateMapHeight(true);
    }
  }), [animateMapHeight]);
  const [payment, setPayment] = useState('cash');
  const scheduleScrollRef = useRef(null);
  const scheduleScrollPendingRef = useRef(false);
  const [scheduleEnabled,setScheduleEnabled]=useState(false);
  const [scheduleDate,setScheduleDate]=useState('');
  const [scheduleTime,setScheduleTime]=useState('');
  const [availablePreorders,setAvailablePreorders]=useState([]);
  const [quote, setQuote] = useState(null);
  const [quoteError, setQuoteError] = useState('');
  const [quoteRefresh, setQuoteRefresh] = useState(0);
  const [orders, setOrders] = useState([]);
  const [activeOrder, setActiveOrder] = useState(null);
  const activeOrderRef = useRef(activeOrder);
  const cancelledOrderIdsRef = useRef(new Set());
  activeOrderRef.current = activeOrder;
  const [phone, setPhone] = useState('');
  const [driverOrders, setDriverOrders] = useState([]);
  const [driverEarnings, setDriverEarnings] = useState({ amount_rub: 0, reset_at: null });
  const [driverPassengerContact, setDriverPassengerContact] = useState(null);
  const [incomingOffer, setIncomingOffer] = useState(null);
  const [offerSecondsLeft, setOfferSecondsLeft] = useState(25);
  const offerSlideX = useRef(new Animated.Value(0)).current;
  const offerAutoHandled = useRef(false);
  const handledOfferId = useRef(null);
  const [driverSection, setDriverSection] = useState('overview');
  const [historyFilter, setHistoryFilter] = useState('all');
  const [driverLoading, setDriverLoading] = useState(false);
  const [driverOnline, setDriverOnline] = useState(false);
  const [driverFreeze, setDriverFreeze] = useState(null);
  const activeDriverOrder = driverOrders.find(order => order.driver_id === session?.user?.id
    && ['accepted','arrived','in_progress'].includes(order.status));
  const previousSoundStatusRef = useRef(null);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const unlock = () => unlockLadyGoWebAudio();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('touchstart', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('touchstart', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const status = activeOrder?.status || null;
    const previous = previousSoundStatusRef.current;
    previousSoundStatusRef.current = status;
    if (!previous || !status || previous === status) return;
    if (['accepted','arrived','in_progress','completed','cancelled','declined'].includes(status)) {
      playLadyGoWebChime(status === 'declined' ? 'cancelled' : status);
    }
  }, [activeOrder?.id, activeOrder?.status]);
  const previousDriverSoundStatusRef = useRef(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const status = activeDriverOrder?.status || null;
    const previous = previousDriverSoundStatusRef.current;
    previousDriverSoundStatusRef.current = status;
    if (!previous || !status || previous === status) return;
    if (['accepted','arrived','in_progress','completed','cancelled','declined'].includes(status)) {
      playLadyGoWebChime(status === 'declined' ? 'cancelled' : status);
    }
  }, [activeDriverOrder?.id, activeDriverOrder?.status]);
  const previousOfferSoundRef = useRef(null);
  useEffect(() => {
    if (Platform.OS !== 'web' || !incomingOffer?.offer_id) return;
    if (previousOfferSoundRef.current === incomingOffer.offer_id) return;
    previousOfferSoundRef.current = incomingOffer.offer_id;
    playLadyGoWebChime('offer');
  }, [incomingOffer?.offer_id]);
  useEffect(() => {
    if (activeDriverOrder?.status !== 'arrived' || !activeDriverOrder?.arrived_at) return;
    setDriverWaitingClockNow(Date.now());
    const timer = setInterval(() => setDriverWaitingClockNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeDriverOrder?.id, activeDriverOrder?.status, activeDriverOrder?.arrived_at]);

  useEffect(() => {
    if (!supabase || profile?.role !== 'driver' || !activeDriverOrder?.id) {
      setDriverPassengerContact(null);
      return;
    }
    let cancelled = false;
    setDriverPassengerContact(null);
    supabase.rpc('ladygo_get_assigned_passenger_contact', { p_order_id: activeDriverOrder.id })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.warn('LadyGo passenger contact unavailable:', error.message);
          setDriverPassengerContact(null);
          return;
        }
        setDriverPassengerContact(Array.isArray(data) ? (data[0] || null) : (data || null));
      })
      .catch(error => {
        if (!cancelled) {
          console.warn('LadyGo passenger contact unavailable:', error?.message || error);
          setDriverPassengerContact(null);
        }
      });
    return () => { cancelled = true; };
  }, [profile?.role, session?.user?.id, activeDriverOrder?.id, activeDriverOrder?.status]);
  const [driverPresenceLoading, setDriverPresenceLoading] = useState(false);
  const [driverLocation, setDriverLocation] = useState(null);
  const [driverEta, setDriverEta] = useState(null);
  const [etaClockNow, setEtaClockNow] = useState(Date.now());
  const [waitingClockNow, setWaitingClockNow] = useState(Date.now());
  const [driverWaitingClockNow, setDriverWaitingClockNow] = useState(Date.now());
  useEffect(() => {
    if (activeOrder?.status !== 'arrived' || !activeOrder?.arrived_at) return;
    setWaitingClockNow(Date.now());
    const timer = setInterval(() => setWaitingClockNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeOrder?.id, activeOrder?.status, activeOrder?.arrived_at]);
  useEffect(() => {
    if (!driverEta?.arrivalAt || driverEta.orderId !== activeOrder?.id) return;
    setEtaClockNow(Date.now());
    const timer = setInterval(() => setEtaClockNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [driverEta?.arrivalAt, driverEta?.orderId, activeOrder?.id]);
  const etaRemainingMinutes = driverEta?.arrivalAt
    ? Math.max(0, Math.ceil((driverEta.arrivalAt - etaClockNow) / 60000))
    : driverEta?.minutes;
  const driverEtaRequestRef = useRef({ orderId: null, at: 0, latitude: null, longitude: null });
  const [driverRoute, setDriverRoute] = useState([]);
  const [driverRouteInfo, setDriverRouteInfo] = useState(null);
  const [driverRouteError, setDriverRouteError] = useState('');
  const [driverRouteRefresh, setDriverRouteRefresh] = useState(0);
  const driverRouteRequestRef = useRef({ key: '', at: 0, latitude: null, longitude: null });
  const [driverVehicle, setDriverVehicle] = useState(null);
  const [vehicleForm, setVehicleForm] = useState({ display_name: '', vehicle_make: '', vehicle_model: '', vehicle_color: '', vehicle_plate: '' });
  const [vehiclePhotoPath, setVehiclePhotoPath] = useState('');
  const [vehiclePhotoPreview, setVehiclePhotoPreview] = useState('');
  const [driverPhotoPath, setDriverPhotoPath] = useState('');
  const [driverPhotoPreview, setDriverPhotoPreview] = useState('');
  const [driverPhotoUploading, setDriverPhotoUploading] = useState(false);
  const [vehicleSaving, setVehicleSaving] = useState(false);
  const [vehicleUploading, setVehicleUploading] = useState(false);
  const autoLocateStarted = useRef(false);
  const [adminOrders, setAdminOrders] = useState([]);
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminApplications, setAdminApplications] = useState([]);
  const [adminApplicationsError, setAdminApplicationsError] = useState('');
  const [adminDrivers, setAdminDrivers] = useState([]);
  const [adminDriversError, setAdminDriversError] = useState('');
  const [supportSubject, setSupportSubject] = useState('');
  const [supportMessage, setSupportMessage] = useState('');
  const [supportSending, setSupportSending] = useState(false);
  const [myTickets, setMyTickets] = useState([]);
  const [adminTickets, setAdminTickets] = useState([]);
  const [adminTicketsLoading, setAdminTicketsLoading] = useState(false);
  const [adminTicketsError, setAdminTicketsError] = useState('');
  const adminTicketsInFlightRef = useRef(null);
  const [adminReplyDrafts, setAdminReplyDrafts] = useState({});
  const [adminAccounts, setAdminAccounts] = useState([]);
  const [adminAccountsError, setAdminAccountsError] = useState('');
  const [adminEmailDraft, setAdminEmailDraft] = useState('');
  const [adminAccountsLoading, setAdminAccountsLoading] = useState(false);
  const [adminSelectedDriverId, setAdminSelectedDriverId] = useState(null);
  const [adminDriverDetails, setAdminDriverDetails] = useState({});
  const [adminDriverOrders, setAdminDriverOrders] = useState({});
  const [adminDriverDetailsLoading, setAdminDriverDetailsLoading] = useState({});
  const adminDriverDetailsLoadPromisesRef = useRef(new Map());
  const [adminPeriod, setAdminPeriod] = useState('24h');
  const [adminSection, setAdminSection] = useState('applications');
  const [application, setApplication] = useState({ full_name: '', phone: '', experience: '', vehicle_make: '', vehicle_model: '', vehicle_color: '', vehicle_plate: '' });
  const [applicationLicensePhoto, setApplicationLicensePhoto] = useState('')
  const [applicationAdult, setApplicationAdult] = useState(false);
  const [applicationAvatar, setApplicationAvatar] = useState('');
  const [applicationVehiclePhoto, setApplicationVehiclePhoto] = useState('');
  const [applicationSaving, setApplicationSaving] = useState(false);
  const [myApplication, setMyApplication] = useState(null);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatDraft, setChatDraft] = useState('');
  const [chatSending, setChatSending] = useState(false);
  const [chatExpanded, setChatExpanded] = useState(false);
  const [ratedOrderIds, setRatedOrderIds] = useState([]);
  const [ratingOrderId, setRatingOrderId] = useState(null);
  const [ratingValue, setRatingValue] = useState(0);
  const [ratingSaving, setRatingSaving] = useState(false);
  const [driverRatingStats, setDriverRatingStats] = useState({});
  const [notifications, setNotifications] = useState([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [appSettings, setAppSettings] = useState({ notifications: null, location: null, camera: null });
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsRefresh, setSettingsRefresh] = useState(0);

  useEffect(() => {
    if (tab !== 'settings') return;
    let alive = true;
    setSettingsLoading(true);
    const notificationPermissionRequest = Platform.OS === 'web'
      ? Promise.resolve({ status: typeof window !== 'undefined' && 'Notification' in window ? window.Notification.permission : 'unavailable' })
      : Notifications.getPermissionsAsync();
    const cameraPermissionRequest = Platform.OS === 'web'
      ? Promise.resolve({ status: 'unavailable' })
      : ImagePicker.getCameraPermissionsAsync();
    Promise.all([
      notificationPermissionRequest,
      Location.getForegroundPermissionsAsync(),
      cameraPermissionRequest
    ]).then(([notificationPermission, locationPermission, cameraPermission]) => {
      if (!alive) return;
      setAppSettings({
        notifications: notificationPermission.status,
        location: locationPermission.status,
        camera: cameraPermission.status
      });
    }).catch(error => {
      console.warn('LadyGo settings permission status failed:', error?.message || error);
    }).finally(() => {
      if (alive) setSettingsLoading(false);
    });
    return () => { alive = false; };
  }, [tab, settingsRefresh]);

  const requestNotificationPermission = async () => {
    try {
      if (Platform.OS === 'web') {
        if (typeof window === 'undefined' || !('Notification' in window)) {
          Alert.alert('Уведомления недоступны', 'Этот браузер не поддерживает системные уведомления.');
          setAppSettings(current => ({ ...current, notifications: 'unavailable' }));
          return;
        }
        const permission = await window.Notification.requestPermission();
        setAppSettings(current => ({ ...current, notifications: permission }));
        if (permission !== 'granted') Alert.alert('Уведомления отключены', 'Разрешите уведомления для LadyGo в настройках браузера.');
        return;
      }
      const result = await Notifications.requestPermissionsAsync();
      setAppSettings(current => ({ ...current, notifications: result.status }));
      if (result.status !== 'granted') Alert.alert('Уведомления отключены', 'Разреши уведомления в системных настройках Android, чтобы получать обновления по поездкам.');
    } catch (error) {
      Alert.alert('Не удалось запросить разрешение', translateError(error));
    }
  };

  const requestLocationPermission = async () => {
    try {
      const result = await Location.requestForegroundPermissionsAsync();
      setAppSettings(current => ({ ...current, location: result.status }));
      if (result.status !== 'granted') Alert.alert('Геолокация отключена', 'Разреши доступ к местоположению в настройках Android, чтобы использовать карту и определить место подачи.');
    } catch (error) {
      Alert.alert('Не удалось запросить геолокацию', translateError(error));
    }
  };

  const loadProfile = useCallback(async u => {
    if (!u || !supabase) return null;
    const requestSequence = ++profileLoadSequenceRef.current;
    let lastError = null;
    let data = null;

    // Auth can succeed while the first profile read races session persistence or
    // a gateway transition. Retry the same authenticated read before showing a
    // fatal screen; do not create or downgrade an existing user's profile.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await supabase.from('profiles').select('*').eq('id', u.id).maybeSingle();
        if (result.error) throw result.error;
        data = result.data;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 1) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }

    if (profileLoadSequenceRef.current !== requestSequence) {
      return profileRef.current?.id === u.id ? profileRef.current : null;
    }
    if (lastError) {
      const knownProfile = profileRef.current?.id === u.id ? profileRef.current : null;
      if (knownProfile) {
        setProfile(knownProfile);
        setProfileLoadError('');
        return knownProfile;
      }
      const accessDenied = /permission denied|row-level security|not authorized|forbidden/i
        .test(String(lastError?.message || lastError || ''));
      if (accessDenied) {
        // Do not turn a successful Auth login into a failed login just because
        // the profile SELECT policy is temporarily missing on the database.
        // Keep the fallback least-privileged; admin/driver access is never
        // inferred from metadata and becomes available only after a real
        // authorized profile row can be read.
        const safeProfile = {
          id: u.id,
          email: u.email || '',
          phone: u.user_metadata?.phone || '',
          role: 'passenger'
        };
        profileRef.current = safeProfile;
        setProfile(safeProfile);
        setProfileLoadError('');
        console.warn('LadyGo profile read was denied; signed in with a least-privileged passenger profile until access is restored.');
        return safeProfile;
      }
      setProfileLoadError('Не удалось загрузить профиль. Проверьте подключение и повторите попытку.');
      throw lastError;
    }

    if (!data) {
      // Keep legacy Auth-only accounts usable without attempting an unauthorised
      // profile insert or changing any existing administrator/driver role.
      const existingProfile = profileRef.current?.id === u.id ? profileRef.current : null;
      data = existingProfile || {
        id: u.id,
        email: u.email || '',
        phone: u.user_metadata?.phone || '',
        role: 'passenger'
      };
    }

    if (profileLoadSequenceRef.current !== requestSequence) {
      return profileRef.current?.id === u.id ? profileRef.current : null;
    }
    if (Platform.OS === 'web' && data.role === 'driver' && !data.is_super_admin) {
      setWebAccessMessage('Водительский кабинет доступен только в мобильном приложении LadyGo. На сайте работают пассажирский кабинет и панель администратора.');
      await supabase.auth.signOut();
      return null;
    }
    profileRef.current = data;
    setProfile(data);
    setPhone(data.phone || u.user_metadata?.phone || '');
    setProfileLoadError('');
    setWebAccessMessage('');
    return data;
  }, []);

  // Keep the signed-in workspace in sync with admin role changes. Realtime is
  // the fast path; bounded polling is the fallback if a device misses an event.
  useEffect(() => {
    const userId = session?.user?.id;
    if (!userId || !supabase) return;
    let alive = true;
    let requestInFlight = false;
    const applyProfile = row => {
      if (!alive || !row) return;
      if (profile?.id === userId && profile?.role === 'driver' && row.role !== 'driver') {
        setDriverOnline(false);
        setIncomingOffer(null);
        setDriverOrders([]);
        setTab(current => current === 'driver' ? 'ride' : current);
      }
      const known = profileRef.current?.id === userId ? profileRef.current : {};
      const nextProfile = { ...known, ...row };
      profileRef.current = nextProfile;
      setProfile(current => {
        const currentMatchesUser = current?.id === userId;
        if (currentMatchesUser && current.role === row.role && current.phone === row.phone && current.is_super_admin === row.is_super_admin && current.admin_previous_role === row.admin_previous_role) return current;
        return { ...(currentMatchesUser ? current : {}), ...nextProfile };
      });
    };
    const refreshRole = async () => {
      if (requestInFlight) return;
      requestInFlight = true;
      try {
        const { data, error } = await supabase.from('profiles')
          .select('id,role,phone,email,is_super_admin,admin_previous_role').eq('id', userId).maybeSingle();
        if (error) throw error;
        if (alive && data) applyProfile(data);
      } catch (error) {
        console.warn('LadyGo profile role refresh failed:', error?.message || error);
      } finally {
        requestInFlight = false;
      }
    };
    const channel = supabase.channel('ladygo-own-profile-' + userId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles', filter: 'id=eq.' + userId }, payload => {
        if (payload?.new?.id === userId) applyProfile(payload.new);
        else void refreshRole();
      }).subscribe();
    const poll = setInterval(refreshRole, 12000);
    void refreshRole();
    return () => {
      alive = false;
      clearInterval(poll);
      supabase.removeChannel(channel);
    };
  }, [session?.user?.id, profile?.role]);

  const ordersLoadPromiseRef = useRef(null);
  const loadOrders = useCallback(async () => {
    const passengerId = session?.user?.id;
    if (!passengerId || !supabase) return;
    // Realtime, the active-order poll and screen focus can fire together.
    // Share one in-flight read so overlapping responses cannot race the screen state.
    if (ordersLoadPromiseRef.current) return ordersLoadPromiseRef.current;
    const request = (async () => {
    try {
      const { data, error } = await supabase.from('orders')
        .select('*').eq('passenger_id', passengerId)
        .order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      const rows = Array.isArray(data) ? data.map(normalizeHistoryOrder).filter(Boolean) : [];
      const terminalOrders = rows.filter(o => ['completed','cancelled','declined'].includes(o?.status));
      const active = rows.find(o => !cancelledOrderIdsRef.current.has(o.id) && ['new','accepted','arrived','in_progress'].includes(o?.status)) || null;
      const historicalDriverOrderIds = terminalOrders.filter(o => o.driver_id).map(o => o.id).slice(0, 50);
      let historicalDriverContacts = new Map();
      if (historicalDriverOrderIds.length) {
        const { data: contactRows, error: contactError } = await supabase.rpc(
          'ladygo_get_passenger_trip_driver_contacts',
          { p_order_ids: historicalDriverOrderIds }
        );
        if (contactError) console.warn('LadyGo historical driver contacts load failed:', contactError.message);
        if (Array.isArray(contactRows)) {
          historicalDriverContacts = new Map(contactRows.filter(Boolean).map(contact => [String(contact.order_id), contact]));
        }
      }
      const historyRows = terminalOrders.map(order => ({
        ...order,
        ...(historicalDriverContacts.get(String(order.id)) || {})
      }));
      setOrders(historyRows);
      // Do not tear down the current trip screen after a terminal transition.
      // Keep the just-finished/cancelled order visible while history refreshes.
      setActiveOrder(current => active || (
        current && ['cancelled','completed','declined'].includes(current.status) ? current : null
      ));

      const { data: ownRatings, error: ratingsError } = await supabase.from('order_ratings')
        .select('order_id').eq('passenger_id', passengerId);
      if (ratingsError) console.warn('LadyGo ratings load failed:', ratingsError.message);
      setRatedOrderIds(Array.isArray(ownRatings) ? ownRatings.map(r => r?.order_id).filter(Boolean) : []);

      const driverIds = [...new Set(rows.map(o => o?.driver_id).filter(Boolean))];
      if (driverIds.length) {
        const { data: stats, error: statsError } = await supabase.from('driver_rating_stats')
          .select('driver_id,average_rating,rating_count').in('driver_id', driverIds);
        if (statsError) console.warn('LadyGo driver rating stats load failed:', statsError.message);
        if (Array.isArray(stats)) setDriverRatingStats(current => ({
          ...current, ...Object.fromEntries(stats.filter(Boolean).map(item => [item.driver_id, item]))
        }));
      }

      if (active?.driver_id && ['accepted','arrived','in_progress'].includes(active.status)) {
        const [vehicleResult, locationResult] = await Promise.all([
          supabase.from('driver_profiles')
            .select('display_name,phone,avatar_url,vehicle_make,vehicle_model,vehicle_color,vehicle_plate,vehicle_photo_url')
            .eq('driver_id', active.driver_id).maybeSingle(),
          supabase.from('driver_locations')
            .select('latitude,longitude,heading,updated_at')
            .eq('driver_id', active.driver_id).maybeSingle()
        ]);
        if (vehicleResult.error) console.warn('LadyGo driver profile load failed:', vehicleResult.error.message);
        if (locationResult.error) console.warn('LadyGo driver location load failed:', locationResult.error.message);
        const vehicle = vehicleResult.data;
        let signedMedia = new Map();
        try {
          signedMedia = await createSignedDriverMediaUrls([vehicle?.vehicle_photo_url, vehicle?.avatar_url]);
        } catch (mediaError) {
          console.warn('LadyGo passenger driver photos could not be signed:', mediaError?.message || mediaError);
        }
        setDriverVehicle(vehicle ? {
          ...vehicle,
          vehicle_photo_signed_url: signedMedia.get(driverMediaObjectPath(vehicle.vehicle_photo_url)) || null,
          driver_photo_signed_url: signedMedia.get(driverMediaObjectPath(vehicle.avatar_url)) || null
        } : null);
        const latestDriverLocation = locationResult.data;
        const locationAge = latestDriverLocation?.updated_at ? Date.now() - new Date(latestDriverLocation.updated_at).getTime() : Infinity;
        const driverLocationFresh = Number.isFinite(locationAge) && locationAge >= 0 && locationAge <= 90000;
        const latitude = Number(latestDriverLocation?.latitude);
        const longitude = Number(latestDriverLocation?.longitude);
        setDriverLocation(latestDriverLocation && driverLocationFresh && Number.isFinite(latitude) && Number.isFinite(longitude)
          && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
          ? { latitude, longitude, heading: latestDriverLocation.heading, updated_at: latestDriverLocation.updated_at }
          : null);
      } else {
        setDriverVehicle(null);
        setDriverLocation(null);
      }
    } catch (error) {
      console.warn('LadyGo orders screen load failed:', error?.message || error);
      // Keep the last valid screen state. A transient network/database failure
      // must not crash the app or replace an empty history with invalid data.
    }
    })();
    ordersLoadPromiseRef.current = request;
    try {
      await request;
    } finally {
      if (ordersLoadPromiseRef.current === request) ordersLoadPromiseRef.current = null;
    }
  }, [session?.user?.id]);

  const loadSavedPlaces = useCallback(async () => {
    if (!session?.user?.id || !supabase) {
      setSavedPlaces([]);
      return;
    }
    setSavedPlacesLoading(true);
    try {
      const { data, error } = await supabase.from('saved_places')
        .select('id,label,address,latitude,longitude,created_at')
        .eq('user_id', session.user.id)
        .order('created_at', { ascending: true })
        .limit(30);
      if (error) throw error;
      const validPlaces = (Array.isArray(data) ? data : []).filter(place => place && place.id);
      setSavedPlaces(validPlaces);
      setSavedPlaceDrafts(Object.fromEntries(validPlaces.map(place => [place.id, String(place.label || '')])));
    } catch (error) {
      console.warn('LadyGo saved places load failed:', error.message);
    } finally {
      setSavedPlacesLoading(false);
    }
  }, [session?.user?.id]);

  useEffect(() => {
    if (session?.user?.id) loadSavedPlaces();
    else setSavedPlaces([]);
  }, [session?.user?.id, loadSavedPlaces]);

  useEffect(() => {
    let alive = true;
    let bootTimeout;
    // Never leave the whole app behind an endless auth spinner. A slow or
    // blocked browser storage/auth lock must not prevent the public UI opening.
    const bootFailSafe = setTimeout(() => {
      if (alive) {
        console.warn('LadyGo auth bootstrap safety deadline reached; opening the app without blocking on session restore.');
        setBoot(false);
      }
    }, 4500);

    if (supabase) {
      const bootstrapAuthSequence = authEventSequenceRef.current;
      let sessionRequest;
      try {
        sessionRequest = Promise.resolve(supabase.auth.getSession());
      } catch (error) {
        console.warn('LadyGo auth session read failed immediately:', error?.message || error);
        sessionRequest = Promise.resolve({ data: { session: null }, error: null });
      }
      const sessionDeadline = new Promise((_, reject) => {
        bootTimeout = setTimeout(() => reject(new Error('Auth bootstrap exceeded 4 seconds')), 4000);
      });
      Promise.race([sessionRequest, sessionDeadline])
        .then(({ data, error }) => {
          if (error) throw error;
          if (!alive || authEventSequenceRef.current !== bootstrapAuthSequence) return;
          const initialSession = data?.session || null;
          setSession(initialSession);
          if (initialSession?.user) {
            void loadProfile(initialSession.user).catch(error => {
              console.warn('LadyGo initial profile load failed:', error?.message || error);
            });
          }
        })
        .catch(error => {
          if (alive) console.warn('LadyGo auth bootstrap failed; continuing to app:', error?.message || error);
        })
        .finally(() => {
          clearTimeout(bootTimeout);
          clearTimeout(bootFailSafe);
          if (alive) setBoot(false);
        });
    } else {
      clearTimeout(bootFailSafe);
      setBoot(false);
    }

    // Keep the auth callback synchronous: Supabase holds its auth lock while
    // notifying listeners. Profile/database work is scheduled outside that lock.
    let listener = null;
    try {
      const authListener = supabase?.auth.onAuthStateChange((event, next) => {
        if (event === 'PASSWORD_RECOVERY') setPasswordRecoveryMode(true);
        const eventSequence = ++authEventSequenceRef.current;
        profileLoadSequenceRef.current += 1;
        const nextUserId = next?.user?.id || null;
        if (profileRef.current?.id !== nextUserId) {
          // Never carry one account's admin workspace or cached records into another session.
          setTab('ride');
          setAdminOrders([]);
          setAdminApplications([]);
          setAdminApplicationsError('');
          setAdminDrivers([]);
          setAdminDriversError('');
          setAdminAccounts([]);
          setAdminAccountsError('');
          setAdminTickets([]);
          setAdminTicketsError('');
          setAdminSelectedDriverId(null);
        }
        setProfile(current => {
          if (current?.id === nextUserId) {
            profileRef.current = current;
            return current;
          }
          profileRef.current = null;
          return null;
        });
        setProfileLoadError('');
        setSession(next);
        if (next?.user) {
          setTimeout(() => {
            if (alive && authEventSequenceRef.current === eventSequence) {
              void loadProfile(next.user).catch(error => {
                console.warn('LadyGo auth profile refresh failed:', error?.message || error);
              });
            }
          }, 0);
        } else {
          setOrders([]);
          setActiveOrder(null);
        }
      });
      listener = authListener?.data?.subscription || null;
    } catch (error) {
      console.warn('LadyGo auth listener setup failed; app remains available:', error?.message || error);
      clearTimeout(bootFailSafe);
      if (alive) setBoot(false);
    }


    return () => {
      alive = false;
      clearTimeout(bootTimeout);
      clearTimeout(bootFailSafe);
      listener?.unsubscribe?.();
    };
  }, [loadProfile]);

  // Open the correct workspace as soon as the account role is loaded.
  // Admins and drivers must never land on the passenger booking screen.
  useEffect(() => {
    if (profile?.role === 'admin' || profile?.is_super_admin) {
      setTab(current => current === 'ride' ? 'admin' : current);
    } else if (profile?.role === 'driver') {
      setTab(current => current === 'ride' ? 'driver' : current);
    }
  }, [profile?.role, profile?.is_super_admin]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      // Сначала закрываем экран поиска адреса.
      if (searchField) {
        setSearchField('');
        Keyboard.dismiss();
        return true;
      }

      // Role-safe navigation: Android Back must never send admins or drivers
      // into the passenger booking screen.
      if (profile?.role === 'admin' || profile?.is_super_admin) {
        if (tab !== 'admin') {
          setTab('admin');
          return true;
        }
      } else if (profile?.role === 'driver') {
        if (tab !== 'driver') {
          setTab('driver');
          return true;
        }
      } else if (tab !== 'ride') {
        const hasActiveTrip = Boolean(activeOrder && ['new','accepted','arrived','in_progress'].includes(activeOrder.status));
        setTab(hasActiveTrip ? 'orders' : 'ride');
        return true;
      }

      // На главном экране не закрываем приложение случайным нажатием.
      Alert.alert('Выйти из LadyGo?', 'Приложение останется открытым, если выбрать «Остаться».', [
        { text: 'Остаться', style: 'cancel' },
        { text: 'Выйти', style: 'destructive', onPress: () => BackHandler.exitApp() }
      ]);
      return true;
    });
    return () => subscription?.remove?.();
  }, [searchField, tab, activeOrder?.id, activeOrder?.status, profile?.role, profile?.is_super_admin]);

  useEffect(() => {
    if (!session?.user?.id || profile?.role !== 'passenger' || !supabase) return;
    let alive = true;
    const channel = supabase.channel('ladygo-passenger-orders-' + session.user.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders',
        filter: 'passenger_id=eq.' + session.user.id }, payload => {
        const row = normalizeHistoryOrder(payload?.new);
        if (row?.id && row.passenger_id === session.user.id) {
          if (['new','accepted','arrived','in_progress'].includes(row.status)) {
            setActiveOrder(row);
            setTab('orders');
          } else {
            if (['cancelled','completed','declined'].includes(row.status)) cancelledOrderIdsRef.current.add(row.id);
            setOrders(current => [row, ...(Array.isArray(current) ? current : []).filter(item => item?.id !== row.id)]);
            const wasCurrentTrip = activeOrderRef.current?.id === row.id;
            if (wasCurrentTrip) {
              // Keep the terminal row mounted on the trip screen. Clearing it here
              // caused a blank-state transition while realtime and polling were
              // both updating navigation after cancellation/completion.
              activeOrderRef.current = row;
              setActiveOrder(row);
              setTab('orders');
            }
          }
        }
        if (alive) void loadOrders();
      })
      .subscribe(status => {
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.warn('LadyGo passenger order Realtime unavailable:', status);
        }
      });
    return () => { alive = false; supabase?.removeChannel?.(channel); };
  }, [session?.user?.id, profile?.role, loadOrders]);

  // Realtime is the primary update path. Poll only the active-order row as a
  // lightweight fallback: full loadOrders also signs vehicle photos and reloads
  // history, which is too expensive to run every few seconds.
  useEffect(() => {
    if (!session?.user?.id || profile?.role !== 'passenger' || !supabase) return;
    let alive = true;
    let refreshing = false;
    const refreshActiveOrder = async () => {
      if (refreshing || !alive) return;
      refreshing = true;
      try {
        const { data, error } = await supabase.from('orders')
          .select('*')
          .eq('passenger_id', session.user.id)
          .in('status', ['new','accepted','arrived','in_progress'])
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) throw error;
        if (!alive) return;
        if (data && !cancelledOrderIdsRef.current.has(data.id)) {
          activeOrderRef.current = data;
          setActiveOrder(current => current?.id === data.id
            && current?.status === data.status
            && current?.driver_id === data.driver_id
            && current?.scheduled_at === data.scheduled_at
            && current?.updated_at === data.updated_at
            ? current : data);
        } else {
          const previousOrder = activeOrderRef.current;
          // A terminal trip remains visible until the user leaves the trip screen
          // or a new active order is received. Polling must not clear it 4s later.
          if (previousOrder && ['cancelled','completed','declined'].includes(previousOrder.status)) return;
          const hadActiveOrder = Boolean(activeOrderRef.current);
          activeOrderRef.current = null;
          setActiveOrder(null);
          if (hadActiveOrder) void loadOrders();
        }
      } catch (error) {
        console.warn('LadyGo active trip status refresh failed:', error?.message || error);
      } finally {
        refreshing = false;
      }
    };
    void refreshActiveOrder();
    const timer = setInterval(refreshActiveOrder, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [session?.user?.id, profile?.role, loadOrders]);

  const activeTripScreenRef = useRef(false);
  useEffect(() => {
    // Automatically open the trip screen when a live order appears, but do
    // not navigate away when it is cancelled or completed. Keep its final
    // status visible in trip history instead of making the screen jump away.
    if (profile?.role !== 'passenger') {
      activeTripScreenRef.current = false;
      return;
    }
    const hasActiveTrip = Boolean(activeOrder && ['new','accepted','arrived','in_progress'].includes(activeOrder.status));
    if (hasActiveTrip) {
      activeTripScreenRef.current = true;
      setTab('orders');
    } else {
      activeTripScreenRef.current = false;
    }
  }, [activeOrder?.id, activeOrder?.status, profile?.role]);

  // New-order dispatch and offer retries are handled by trusted database triggers.
  // The RPC is service_role-only; calling it from a passenger client caused avoidable 403s.


  useEffect(() => {
    if (!activeOrder?.driver_id || !['accepted','arrived','in_progress'].includes(activeOrder.status) || !supabase) return;
    const channel = supabase.channel('ladygo-driver-location-' + activeOrder.driver_id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_locations',
        filter: 'driver_id=eq.' + activeOrder.driver_id }, payload => {
        const row = payload.new;
        if (row?.latitude != null && row?.longitude != null) setDriverLocation({
          latitude: Number(row.latitude), longitude: Number(row.longitude), heading: row.heading,
          updated_at: row.updated_at
        });
      }).subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [activeOrder?.driver_id, activeOrder?.status]);

  // Realtime can be unavailable on mobile networks; poll the driver's last
  // committed GPS fix as a bounded fallback so passenger ETA remains current.
  useEffect(() => {
    const driverId = activeOrder?.driver_id;
    if (!driverId || !['accepted','arrived','in_progress'].includes(activeOrder.status) || !supabase) return;
    let alive = true;
    let refreshing = false;
    const refreshDriverLocation = async () => {
      if (refreshing || !alive) return;
      refreshing = true;
      try {
        const { data, error } = await supabase.from('driver_locations')
          .select('latitude,longitude,heading,updated_at')
          .eq('driver_id', driverId)
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) throw error;
        if (!alive || !data) return;
        const latitude = Number(data.latitude), longitude = Number(data.longitude);
        const age = data.updated_at ? Date.now() - new Date(data.updated_at).getTime() : Infinity;
        if (Number.isFinite(latitude) && Number.isFinite(longitude)
          && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && age <= 90000) {
          setDriverLocation(current => current?.updated_at === data.updated_at ? current : {
            latitude, longitude, heading: data.heading, updated_at: data.updated_at
          });
        }
      } catch (error) {
        console.warn('LadyGo passenger driver GPS polling failed:', error?.message || error);
      } finally {
        refreshing = false;
      }
    };
    void refreshDriverLocation();
    const timer = setInterval(refreshDriverLocation, 8000);
    return () => { alive = false; clearInterval(timer); };
  }, [activeOrder?.driver_id, activeOrder?.status]);

  // Passenger ETA is derived from the latest driver GPS point and a fresh road route.
  // Never substitute a fixed or straight-line estimate when routing is unavailable.
  useEffect(() => {
    if (!activeOrder?.id || activeOrder.status !== 'accepted' || !driverLocation || !supabase) {
      setDriverEta(null);
      driverEtaRequestRef.current = { orderId: null, at: 0, latitude: null, longitude: null };
      return;
    }
    const pickupPoint = activeOrder.pickup_lat != null && activeOrder.pickup_lng != null
      ? { latitude: Number(activeOrder.pickup_lat), longitude: Number(activeOrder.pickup_lng) }
      : null;
    const origin = { latitude: Number(driverLocation.latitude), longitude: Number(driverLocation.longitude) };
    if (!pickupPoint || !Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)) {
      setDriverEta(null);
      return;
    }
    const locationAge = driverLocation.updated_at
      ? Date.now() - new Date(driverLocation.updated_at).getTime()
      : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(locationAge) || locationAge > 90000) {
      setDriverEta(null);
      return;
    }
    const previous = driverEtaRequestRef.current;
    const elapsed = Date.now() - previous.at;
    const movedKm = previous.latitude == null ? Number.POSITIVE_INFINITY
      : Math.hypot((origin.latitude - previous.latitude) * 111, (origin.longitude - previous.longitude) * 70);
    const shouldRefresh = previous.orderId !== activeOrder.id
      || (elapsed >= 30000 && (movedKm >= 0.15 || elapsed >= 90000));
    if (!shouldRefresh) return;

    let alive = true;
    driverEtaRequestRef.current = {
      orderId: activeOrder.id, at: Date.now(),
      latitude: origin.latitude, longitude: origin.longitude
    };
    supabase.functions.invoke('pricing-service', { body: { action: 'route', points: [origin, pickupPoint] } })
      .then(({ data, error }) => {
        if (!alive) return;
        if (error) throw error;
        if (data?.error) throw new Error(data.error);
        const minutes = Number(data?.duration_min);
        const distanceKm = Number(data?.distance_km);
        if (!Number.isFinite(minutes) || minutes < 1 || !Number.isFinite(distanceKm) || distanceKm <= 0 || data?.route_estimated) {
          setDriverEta(null);
          return;
        }
        setDriverEta({
          orderId: activeOrder.id,
          minutes: Math.max(1, Math.round(minutes)),
          distanceKm: distanceKm.toFixed(1),
          updatedAt: Date.now(),
          arrivalAt: Date.now() + Math.max(1, Math.round(minutes)) * 60000
        });
      }).catch(error => {
        console.warn('LadyGo passenger ETA route failed:', error?.message || error);
        if (alive) setDriverEta(null);
      });
    return () => { alive = false; };
  }, [activeOrder?.id, activeOrder?.status, activeOrder?.pickup_lat, activeOrder?.pickup_lng,
      driverLocation?.latitude, driverLocation?.longitude, driverLocation?.updated_at]);

  useEffect(() => {
    if (profile?.role !== 'driver' || !session?.user?.id || !driverOnline || !supabase) return;
    let alive = true;
    let watch = null;
    (async () => {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== 'granted') {
        await supabase.rpc('ladygo_driver_heartbeat', {
          p_is_online: false, p_latitude: null, p_longitude: null, p_heading: null
        });
        if (alive) setDriverOnline(false);
        return;
      }
      let backgroundGranted = false;
      try {
        const background = await Location.requestBackgroundPermissionsAsync();
        backgroundGranted = background.status === 'granted';
      } catch (_) {}
      if (backgroundGranted) {
        const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(LADYGO_DRIVER_LOCATION_TASK);
        if (!alreadyStarted) {
          await Location.startLocationUpdatesAsync(LADYGO_DRIVER_LOCATION_TASK, {
            accuracy: Location.Accuracy.High,
            timeInterval: 20000,
            distanceInterval: 40,
            pausesUpdatesAutomatically: false,
            foregroundService: {
              notificationTitle: 'LadyGo — вы на линии',
              notificationBody: 'Обновляем местоположение, чтобы получать заказы рядом.',
              notificationColor: '#16834B'
            }
          });
        }
      } else {
        // Foreground fallback: the driver can receive orders while the app remains open.
        watch = await Location.watchPositionAsync({
          accuracy: Location.Accuracy.High, timeInterval: 12000, distanceInterval: 40
        }, async position => {
          if (!alive) return;
          // Location callbacks can fire after an auth token expires or the user signs out.
          // Re-check the active session immediately before every authenticated heartbeat.
          const activeSession = await getValidLadyGoSession(session?.user?.id);
          if (!alive || !activeSession) {
            watch?.remove?.();
            await stopLadyGoBackgroundLocationTask();
            if (alive) setDriverOnline(false);
            return;
          }
          setDriverLocation({ latitude: position.coords.latitude, longitude: position.coords.longitude, heading: position.coords.heading });
          const { error } = await sendLadyGoDriverHeartbeat(session.user.id, {
            p_is_online: true,
            p_latitude: position.coords.latitude,
            p_longitude: position.coords.longitude,
            p_heading: position.coords.heading
          });
          if (error) {
            console.warn('LadyGo GPS heartbeat failed:', error.message || error);
            if (isLadyGoAuthFailure(error)) {
              watch?.remove?.();
              await stopLadyGoBackgroundLocationTask();
              if (alive) setDriverOnline(false);
            }
          }
        });
      }
    })().catch(error => console.warn('LadyGo GPS watcher failed:', error?.message));
    return () => {
      alive = false;
      watch?.remove?.();
      Promise.resolve(Location.hasStartedLocationUpdatesAsync?.(LADYGO_DRIVER_LOCATION_TASK))
        .then(started => started ? Location.stopLocationUpdatesAsync?.(LADYGO_DRIVER_LOCATION_TASK) : null)
        .catch(() => {});
      // PostgREST RPC builders are thenable, but are not guaranteed to expose .catch().
      // Wrap the request in a native Promise so unmount cleanup never throws during React's effect teardown.
      void Promise.resolve().then(async () => {
        const currentAuth = await getValidLadyGoSession(session?.user?.id);
        if (!currentAuth) return;
        const { error } = await sendLadyGoDriverHeartbeat(session.user.id, {
          p_is_online: false, p_latitude: null, p_longitude: null, p_heading: null
        });
        if (error) console.warn('LadyGo driver heartbeat cleanup failed:', error.message);
      }).catch(error => {
        console.warn('LadyGo driver heartbeat cleanup failed:', error?.message || error);
      });
    };
  }, [profile?.role, session?.user?.id, driverOnline]);

  const loadDriverOrders = useCallback(async () => {
    if (!session?.user?.id || profile?.role !== 'driver' || !supabase) return;
    setDriverLoading(true);
    try {
      const [presenceResult, driverOrdersResult, preordersResult, earningsResult, freezeResult] = await Promise.all([
        supabase.from('driver_presence').select('is_online,updated_at').eq('driver_id', session.user.id).maybeSingle(),
        supabase.rpc('ladygo_get_driver_orders'),
        supabase.rpc('ladygo_get_available_preorders'),
        supabase.rpc('ladygo_get_driver_earnings'),
        supabase.from('driver_freezes').select('expires_at,reason').eq('driver_id', session.user.id).is('lifted_at', null).gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1).maybeSingle()
      ]);
      if (presenceResult.error && presenceResult.error.code !== 'PGRST116') throw presenceResult.error;
      if (driverOrdersResult.error) throw driverOrdersResult.error;
      if (preordersResult.error) throw preordersResult.error;
      setAvailablePreorders(Array.isArray(preordersResult.data)?preordersResult.data.map(normalizeHistoryOrder).filter(Boolean):[]);
      if (earningsResult.error) throw earningsResult.error;
      if (freezeResult.error) throw freezeResult.error;
      setDriverFreeze(freezeResult.data || null);
      const safeOrders = Array.isArray(driverOrdersResult.data)
        ? driverOrdersResult.data.map(normalizeHistoryOrder).filter(Boolean)
        : [];
      setDriverOrders(safeOrders);
      setDriverEarnings(earningsResult.data || { amount_rub: 0, reset_at: null });
      const presenceFresh = presenceResult.data?.updated_at &&
        Date.now() - new Date(presenceResult.data.updated_at).getTime() < 90000;
      setDriverOnline(Boolean(presenceResult.data?.is_online && presenceFresh));
      if (presenceResult.data?.is_online && !presenceFresh) {
        await supabase.rpc('ladygo_driver_heartbeat', {
          p_is_online: false, p_latitude: null, p_longitude: null, p_heading: null
        });
      }
    } catch (e) {
      Alert.alert('Не удалось загрузить заказы', translateError(e));
    } finally { setDriverLoading(false); }
  }, [session?.user?.id, profile?.role]);

  useEffect(() => {
    if (profile?.role !== 'driver' || !session?.user?.id || !supabase) return;
    loadDriverOrders();
    const channel = supabase.channel('ladygo-driver-dispatch-' + session.user.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_offers',
        filter: 'driver_id=eq.' + session.user.id }, () => loadDriverOrders())
      .subscribe();
    // Driver order rows are served by a fare-redacting RPC, not direct table SELECT.
    // Poll active trip state while order-table Realtime visibility is intentionally restricted.
    const refresh = setInterval(() => {
      if (AppState.currentState === 'active') void loadDriverOrders();
    }, 5000);
    return () => { clearInterval(refresh); supabase.removeChannel(channel); };
  }, [profile?.role, session?.user?.id, loadDriverOrders]);

  useEffect(() => {
    if (profile?.role !== 'driver' || !session?.user?.id || !supabase) return;
    const channel = supabase.channel('ladygo-own-driver-location-' + session.user.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_locations', filter: 'driver_id=eq.' + session.user.id }, payload => {
        const row = payload.new;
        if (row?.latitude != null && row?.longitude != null) setDriverLocation({ latitude: Number(row.latitude), longitude: Number(row.longitude), heading: row.heading });
      }).subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [profile?.role, session?.user?.id]);

  useEffect(() => {
    if (profile?.role !== 'driver') {
      setDriverRoute([]);
      setDriverRouteInfo(null);
      setDriverRouteError('');
      driverRouteRequestRef.current = { key: '', at: 0, latitude: null, longitude: null };
      return;
    }
    const active = driverOrders.find(order => order.driver_id === session?.user?.id && ['accepted','arrived','in_progress'].includes(order.status));
    if (!active) {
      setDriverRoute([]);
      setDriverRouteInfo(null);
      setDriverRouteError('');
      driverRouteRequestRef.current = { key: '', at: 0, latitude: null, longitude: null };
      return;
    }
    let alive = true;
    const buildDriverRoute = async () => {
      const pickupPoint = active.pickup_lat != null && active.pickup_lng != null ? { latitude: Number(active.pickup_lat), longitude: Number(active.pickup_lng) } : null;
      const destinationPoint = active.destination_lat != null && active.destination_lng != null ? { latitude: Number(active.destination_lat), longitude: Number(active.destination_lng) } : null;
      const toPickup = active.status === 'accepted';
      const routeStops = !toPickup && Array.isArray(active.route_stops)
        ? active.route_stops.map(stop => ({ latitude: Number(stop?.latitude), longitude: Number(stop?.longitude) }))
            .filter(stop => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude)
              && Math.abs(stop.latitude) <= 90 && Math.abs(stop.longitude) <= 180)
        : [];
      const target = toPickup ? pickupPoint : destinationPoint;
      const liveNavigation = active.status === 'accepted' || active.status === 'in_progress';
      const origin = liveNavigation && driverLocation ? driverLocation : pickupPoint;
      if (!origin || !target || !supabase) {
        setDriverRoute([]);
        setDriverRouteInfo(null);
        setDriverRouteError(active.status === 'accepted' && !driverLocation
          ? 'Получаем GPS водителя для построения маршрута…'
          : 'Не удалось определить точки маршрута.');
        return;
      }
      if (Math.hypot((origin.latitude - target.latitude) * 111, (origin.longitude - target.longitude) * 70) < 0.03) {
        setDriverRoute([]);
        setDriverRouteInfo({ km: '0.0', minutes: 0, label: toPickup ? 'Вы у пассажира' : 'Пункт назначения рядом' });
        setDriverRouteError('');
        return;
      }
      setDriverRouteError('');
      const routeKey = `${active.id}:${active.status}:${target.latitude.toFixed(5)}:${target.longitude.toFixed(5)}:${routeStops.length}`;
      const previousRequest = driverRouteRequestRef.current;
      const elapsedMs = Date.now() - previousRequest.at;
      const movedKm = previousRequest.latitude == null ? Number.POSITIVE_INFINITY
        : Math.hypot((origin.latitude - previousRequest.latitude) * 111, (origin.longitude - previousRequest.longitude) * 70);
      // Re-route both legs: to pickup and during the trip to the destination.
      // Throttle live recalculation to avoid excessive MapKit requests.
      const shouldRefreshRoute = previousRequest.key !== routeKey
        || (liveNavigation && elapsedMs >= 30000 && (movedKm >= 0.25 || elapsedMs >= 90000));
      if (!shouldRefreshRoute) return;
      driverRouteRequestRef.current = { key: routeKey, at: Date.now(), latitude: origin.latitude, longitude: origin.longitude };
      try {
        const data = await buildRoadRoute(toPickup ? [origin, target] : [origin, ...routeStops, target]);
        if (alive) {
          setDriverRoute(data.points);
          setDriverRouteInfo({ km: (data.distance / 1000).toFixed(1), minutes: Math.round(data.durationSeconds / 60), label: toPickup ? 'До пассажира' : routeStops.length ? 'Маршрут с остановками' : 'До пункта назначения' });
        }
      } catch (error) {
        console.warn('LadyGo driver route failed:', error?.message || error);
        if (alive) {
          setDriverRoute([]);
          setDriverRouteInfo(null);
          const detailedError = await unwrapFunctionError(error);
        setDriverRouteError(translateError(detailedError));
        }
      }
    };
    buildDriverRoute();
    return () => { alive = false; };
  }, [profile?.role, session?.user?.id, driverOrders, driverLocation?.latitude, driverLocation?.longitude, driverRouteRefresh]);

  useEffect(() => {
    if (!profile?.role || !session?.user?.id || !supabase || (Platform.OS !== 'web' && !Device.isDevice)) return;
    if (Platform.OS === 'web') {
      let alive = true;
      const channel = supabase.channel('ladygo-web-notifications-' + session.user.id)
        .on('postgres_changes', {
          event: 'INSERT', schema: 'public', table: 'notifications',
          filter: 'user_id=eq.' + session.user.id
        }, payload => {
          const item = payload?.new;
          if (!alive || !item) return;
          if (typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission === 'granted') {
            try {
              new window.Notification(item.title || 'LadyGo', { body: item.body || 'Появилось обновление по вашей поездке.', icon: '/icon.png', tag: item.id ? 'ladygo-' + item.id : 'ladygo-update' });
            } catch (error) { console.warn('LadyGo browser notification failed:', error?.message || error); }
          }
        }).subscribe();
      return () => { alive = false; supabase.removeChannel(channel); };
    }
    let alive = true;
    (async () => {
      try {
        if (Platform.OS === 'android') {
          await Notifications.setNotificationChannelAsync('trip-updates', {
            name: 'Статусы поездок LadyGo',
            importance: Notifications.AndroidImportance.HIGH,
            vibrationPattern: [0, 180, 100, 180],
            sound: 'default'
          });
          if (profile.role === 'driver') {
            await Notifications.setNotificationChannelAsync('driver-orders', {
              name: 'Уведомления LadyGo',
              importance: Notifications.AndroidImportance.HIGH,
              vibrationPattern: [0, 180, 100, 180],
              sound: 'default'
            });
            await Notifications.setNotificationChannelAsync('driver-order-offers-v2', {
              name: 'Новые заказы LadyGo',
              description: 'Звуковое оповещение о новом заказе водителю',
              importance: Notifications.AndroidImportance.MAX,
              vibrationPattern: [0, 300, 150, 300, 150, 300],
              sound: 'driver_order.wav'
            });
          }
        }
        let permission = await Notifications.getPermissionsAsync();
        if (permission.status !== 'granted') permission = await Notifications.requestPermissionsAsync();
        if (!alive || permission.status !== 'granted') return;
        const tokenResult = await Notifications.getExpoPushTokenAsync({
          projectId: '95ac82ec-010d-4770-9aba-9f52878e1b3b'
        });
        if (!alive || !tokenResult?.data) return;
        if (pushTokenRef.current && pushTokenRef.current !== tokenResult.data) {
          const { error: unregisterError } = await supabase.rpc('ladygo_unregister_push_token', {
            p_expo_push_token: pushTokenRef.current
          });
          if (unregisterError) console.warn('LadyGo previous push token cleanup failed:', unregisterError.message);
        }
        const { error } = await supabase.rpc('ladygo_register_push_token', {
          p_expo_push_token: tokenResult.data,
          p_device_platform: Platform.OS === 'ios' ? 'ios' : 'android'
        });
        if (error) console.warn('LadyGo push token registration failed:', error.message);
        else pushTokenRef.current = tokenResult.data;
      } catch (error) {
        console.warn('LadyGo push registration unavailable:', error?.message);
      }
    })();
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(() => {
      if (profile.role === 'driver') {
        setTab('driver');
        loadDriverOrders();
      } else if (profile.role === 'passenger') {
        setTab('orders');
        loadOrders();
      }
    });
    const receivedSubscription = Notifications.addNotificationReceivedListener(() => {
      if (profile.role === 'driver') loadDriverOrders();
      else if (profile.role === 'passenger') loadOrders();
    });
    return () => {
      alive = false;
      responseSubscription?.remove?.();
      receivedSubscription?.remove?.();
    };
  }, [profile?.role, session?.user?.id, loadDriverOrders, loadOrders]);

  useEffect(() => { if (session?.user) loadOrders(); }, [session, loadOrders]);


  useEffect(() => {
    if (!session?.user?.id || profile?.role !== 'passenger' || !supabase) { setMyApplication(null); return; }
    let alive = true;
    supabase.from('driver_applications').select('id,status,created_at,review_note,admin_note')
      .eq('user_id', session.user.id).order('created_at', { ascending: false }).limit(1).maybeSingle()
      .then(({ data }) => { if (alive) setMyApplication(data || null); });
    return () => { alive = false; };
  }, [session?.user?.id, profile?.role]);


  const loadNotifications = useCallback(async () => {
    if (!session?.user?.id || !supabase) return;
    setNotificationsLoading(true);
    try {
      const { data, error } = await supabase.from('notifications')
        .select('id,kind,title,body,created_at,read_at,order_id')
        .eq('user_id', session.user.id)
        .order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      setNotifications(data || []);
    } catch (error) {
      Alert.alert('Уведомления', 'Не удалось загрузить уведомления. Проверь подключение и попробуй ещё раз.');
      console.warn('LadyGo notifications load failed:', error?.message);
    } finally { setNotificationsLoading(false); }
  }, [session?.user?.id]);

  const markNotificationRead = useCallback(async notification => {
    if (!notification?.id || notification.read_at || !supabase) return;
    const readAt = new Date().toISOString();
    const { error } = await supabase.from('notifications').update({ read_at: readAt })
      .eq('id', notification.id).eq('user_id', session.user.id);
    if (error) { Alert.alert('Не удалось обновить', 'Попробуй ещё раз.'); return; }
    setNotifications(current => current.map(item => item.id === notification.id ? { ...item, read_at: readAt } : item));
  }, [session?.user?.id]);

  const markAllNotificationsRead = useCallback(async () => {
    if (!session?.user?.id || !supabase) return;
    const readAt = new Date().toISOString();
    const { error } = await supabase.from('notifications').update({ read_at: readAt })
      .eq('user_id', session.user.id).is('read_at', null);
    if (error) { Alert.alert('Не удалось обновить', 'Попробуй ещё раз.'); return; }
    setNotifications(current => current.map(item => item.read_at ? item : { ...item, read_at: readAt }));
  }, [session?.user?.id]);



  const refreshVerifiedAdminProfile = useCallback(async (requireSuperAdmin = false) => {
    const expectedUserId = session?.user?.id;
    if (!expectedUserId || !supabase) return false;
    const { data: refreshedSession, error: refreshError } = await supabase.auth.refreshSession();
    if (refreshError) throw refreshError;
    if (refreshedSession?.session?.user?.id !== expectedUserId) return false;
    const { data, error } = await supabase.from('profiles')
      .select('id,role,phone,email,is_super_admin,admin_previous_role')
      .eq('id', expectedUserId).maybeSingle();
    if (error) throw error;
    if (!data || data.id !== expectedUserId
      || (data.role !== 'admin' && data.is_super_admin !== true)
      || (requireSuperAdmin && data.is_super_admin !== true)) return false;
    profileRef.current = { ...(profileRef.current?.id === expectedUserId ? profileRef.current : {}), ...data };
    setProfile(profileRef.current);
    return true;
  }, [session?.user?.id]);

  const adminOrdersLoadPromiseRef = useRef(null);
  const loadAdminOrders = useCallback(async () => {
    if (profile?.id !== session?.user?.id || (profile?.role !== 'admin' && !profile?.is_super_admin) || !supabase) return;
    // Several UI entry points can request the same history at once. Share one
    // request so overlapping reads cannot race or create repeated error popups.
    if (adminOrdersLoadPromiseRef.current) return adminOrdersLoadPromiseRef.current;
    setAdminLoading(true);
    const request = (async () => {
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          // Fetch all pages before replacing state; the last good history stays
          // visible if the network fails halfway through a refresh.
          const allOrders = [];
          const pageSize = 500;
          for (let from = 0; ; from += pageSize) {
            const { data, error } = await supabase.from('orders')
              .select('id,passenger_id,pickup_address,destination_address,status,price_rub,estimated_price_rub,created_at,completed_at,driver_id,requested_for,notes')
              .order('created_at', { ascending: false }).range(from, from + pageSize - 1);
            if (error) throw error;
            allOrders.push(...(data || []));
            if (!data || data.length < pageSize) break;
          }

          const driverIds = [...new Set(allOrders.map(o => o.driver_id).filter(Boolean))];
          const passengerIds = [...new Set(allOrders.map(o => o.passenger_id).filter(Boolean))];
          let profiles = [];
          let applications = [];
          let passengerAccounts = [];
          if (driverIds.length) {
            const [profileResult, applicationResult] = await Promise.all([
              supabase.from('driver_profiles')
                .select('driver_id,display_name,vehicle_make,vehicle_model,vehicle_color,vehicle_plate')
                .in('driver_id', driverIds),
              supabase.from('driver_applications')
                .select('user_id,full_name,vehicle_make,vehicle_model,vehicle_plate,vehicle_color,status')
                .in('user_id', driverIds).eq('status', 'approved')
            ]);
            if (profileResult.error) throw profileResult.error;
            if (applicationResult.error) throw applicationResult.error;
            profiles = profileResult.data || [];
            applications = applicationResult.data || [];
          }
          if (passengerIds.length) {
            const { data, error } = await supabase.from('profiles').select('id,phone').in('id', passengerIds);
            if (error) console.warn('LadyGo admin passenger phone lookup failed:', error.message);
            passengerAccounts = data || [];
          }
          const profileById = new Map(profiles.map(d => [d.driver_id, d]));
          const applicationById = new Map(applications.map(d => [d.user_id, d]));
          const passengerById = new Map(passengerAccounts.map(account => [account.id, account]));
          const enrichedOrders = allOrders.map(order => {
            const driver = profileById.get(order.driver_id) || {};
            const application = applicationById.get(order.driver_id) || {};
            const passenger = passengerById.get(order.passenger_id) || {};
            return {
              ...order,
              passenger_contact_phone: passenger.phone || '',
              driver_full_name: application.full_name || driver.display_name || 'Имя не указано',
              driver_vehicle_make: driver.vehicle_make || application.vehicle_make || '',
              driver_vehicle_model: driver.vehicle_model || application.vehicle_model || '',
              driver_vehicle_plate: driver.vehicle_plate || application.vehicle_plate || '',
              driver_vehicle_color: driver.vehicle_color || application.vehicle_color || ''
            };
          });
          setAdminOrders(enrichedOrders);
          return;
        } catch (error) {
          lastError = error;
          const status = Number(error?.status || error?.context?.status || 0);
          const message = String(error?.message || error || '').toLowerCase();
          const transient = status === 0 || [408, 425, 429, 500, 502, 503, 504].includes(status)
            || /network|fetch|timeout|temporar|connection|socket|aborted/.test(message);
          if (attempt === 0 && transient) {
            await new Promise(resolve => setTimeout(resolve, 700));
            continue;
          }
          break;
        }
      }
      // A transient history failure is not an app-wide alert. Keep the last
      // successfully rendered records and leave a diagnostic for troubleshooting.
      console.warn('LadyGo admin trip history refresh failed; previous data retained:', lastError?.message || lastError);
    })();
    adminOrdersLoadPromiseRef.current = request;
    try {
      await request;
    } finally {
      if (adminOrdersLoadPromiseRef.current === request) adminOrdersLoadPromiseRef.current = null;
      setAdminLoading(false);
    }
  }, [profile?.id, profile?.role, session?.user?.id]);

  const loadAdminApplications = useCallback(async () => {
    if (profile?.id !== session?.user?.id || (profile?.role !== 'admin' && !profile?.is_super_admin) || !supabase) return;
    setAdminLoading(true);
    setAdminApplicationsError('');
    try {
      const { data, error } = await supabase.from('driver_applications').select('*').order('created_at', { ascending: false }).limit(100);
      if (error) throw error;
      const mediaPaths = (data || []).flatMap(item => {
        const licensePath = typeof item.license_info === 'string' && /^[0-9a-f-]{36}\/application-license-/i.test(item.license_info) ? item.license_info : '';
        return [item.avatar_url, item.vehicle_photo_url, licensePath];
      });
      const signedMedia = await createSignedDriverMediaUrls(mediaPaths);
      const withSignedPhotos = (data || []).map(item => {
        const licensePhotoPath = typeof item.license_info === 'string' && /^[0-9a-f-]{36}\/application-license-/i.test(item.license_info) ? item.license_info : '';
        return {
          ...item,
          avatar_signed_url: signedMedia.get(driverMediaObjectPath(item.avatar_url)) || null,
          vehicle_photo_signed_url: signedMedia.get(driverMediaObjectPath(item.vehicle_photo_url)) || null,
          license_photo_signed_url: signedMedia.get(driverMediaObjectPath(licensePhotoPath)) || null
        };
      });
      setAdminApplications(withSignedPhotos);
      setAdminApplicationsError('');
    } catch (e) {
      setAdminApplicationsError(translateError(e));
      console.warn('LadyGo admin application list refresh failed:', e?.message || e);
    } finally { setAdminLoading(false); }
  }, [profile?.id, profile?.role, session?.user?.id]);

  const loadAdminDrivers = useCallback(async () => {
    if (profile?.id !== session?.user?.id || (profile?.role !== 'admin' && !profile?.is_super_admin) || !supabase) return;
    setAdminDriversError('');
    try {
      // The list stays intentionally lightweight: no storage signing, documents or trip history.
      let driverResult = await supabase.rpc('ladygo_admin_list_live_drivers');
      if (driverResult.error) {
        const status = Number(driverResult.error.status || driverResult.error.statusCode || 0);
        const code = String(driverResult.error.code || '');
        if (status === 401 || status === 403 || code === '42501'
          || /admin access required|permission denied|недостаточно прав/i.test(String(driverResult.error.message || ''))) {
          if (await refreshVerifiedAdminProfile(false)) {
            driverResult = await supabase.rpc('ladygo_admin_list_live_drivers');
          }
        }
      }
      if (driverResult.error) throw driverResult.error;
      const rows = driverResult.data || [];
      const ids = rows.map(driver => driver.driver_id).filter(Boolean);
      const [profilesResult, applicationsResult] = ids.length ? await Promise.all([
        supabase.from('driver_profiles')
          .select('driver_id,phone,display_name,vehicle_make,vehicle_model,vehicle_color,vehicle_plate,experience')
          .in('driver_id', ids),
        supabase.from('driver_applications')
          .select('user_id,phone,full_name,experience,vehicle_make,vehicle_model,vehicle_color,vehicle_plate,status,created_at')
          .in('user_id', ids).eq('status','approved').order('created_at',{ascending:false})
      ]) : [{data:[],error:null},{data:[],error:null}];
      if (profilesResult.error) throw profilesResult.error;
      if (applicationsResult.error) throw applicationsResult.error;
      const profileById = new Map((profilesResult.data || []).map(item => [item.driver_id,item]));
      const applicationById = new Map();
      for (const item of applicationsResult.data || []) if (!applicationById.has(item.user_id)) applicationById.set(item.user_id,item);
      const compactRows = rows.map(driver => {
        const profile = profileById.get(driver.driver_id) || {};
        const application = applicationById.get(driver.driver_id) || {};
        return {
          ...driver,
          display_name: profile.display_name || application.full_name || driver.full_name,
          phone: profile.phone || application.phone || driver.phone || '',
          experience: profile.experience || application.experience || '',
          vehicle_make: profile.vehicle_make || application.vehicle_make || driver.vehicle_make || '',
          vehicle_model: profile.vehicle_model || application.vehicle_model || driver.vehicle_model || '',
          vehicle_color: profile.vehicle_color || application.vehicle_color || driver.vehicle_color || '',
          vehicle_plate: profile.vehicle_plate || application.vehicle_plate || driver.vehicle_plate || '',
          presence: { updated_at: driver.presence_updated_at, online_since: driver.online_since },
          freeze: driver.frozen_until ? { expires_at: driver.frozen_until, reason: driver.freeze_reason } : null,
          is_on_line: ['available','in_order'].includes(driver.driver_status)
        };
      });
      setAdminDrivers(compactRows);
      setAdminDriversError('');
    } catch (e) {
      setAdminDriversError(translateError(e));
      console.warn('LadyGo admin driver list refresh failed:', e?.message || e);
    }
  }, [profile?.id, profile?.role, session?.user?.id, refreshVerifiedAdminProfile]);

  const loadAdminDriverDetails = useCallback(async (driverId, period = adminPeriod) => {
    if (!driverId || !supabase || profile?.id !== session?.user?.id || (profile?.role !== 'admin' && !profile?.is_super_admin)) return;
    const cached = adminDriverOrders[driverId];
    if (adminDriverDetails[driverId] && cached?.period === period) return;
    const requestKey = driverId + ':' + period;
    const existing = adminDriverDetailsLoadPromisesRef.current.get(requestKey);
    if (existing) return existing;
    setAdminDriverDetailsLoading(current => ({ ...current, [driverId]: true }));
    const request = (async () => {
      const [profileResult, applicationResult] = await Promise.all([
        supabase.from('driver_profiles')
          .select('driver_id,phone,display_name,avatar_url,vehicle_make,vehicle_model,vehicle_color,vehicle_plate,vehicle_photo_url,experience')
          .eq('driver_id', driverId).maybeSingle(),
        supabase.from('driver_applications')
          .select('user_id,phone,full_name,experience,license_info,avatar_url,vehicle_photo_url,vehicle_make,vehicle_model,vehicle_color,vehicle_plate,status,created_at')
          .eq('user_id', driverId).eq('status','approved').order('created_at',{ascending:false}).limit(1).maybeSingle()
      ]);
      if (profileResult.error) throw profileResult.error;
      if (applicationResult.error) throw applicationResult.error;
      const profile = profileResult.data || {};
      const application = applicationResult.data || {};
      const licensePath = typeof application.license_info === 'string'
        && /^[0-9a-f-]{36}\/application-license-/i.test(application.license_info)
        ? application.license_info : '';
      let signedMedia = new Map();
      try {
        signedMedia = await createSignedDriverMediaUrls([
          profile.avatar_url || application.avatar_url,
          profile.vehicle_photo_url || application.vehicle_photo_url,
          licensePath
        ]);
      } catch (mediaError) {
        console.warn('LadyGo admin driver media signing failed:', mediaError?.message || mediaError);
      }
      const avatar = signedMedia.get(driverMediaObjectPath(profile.avatar_url || application.avatar_url)) || null;
      const vehicle = signedMedia.get(driverMediaObjectPath(profile.vehicle_photo_url || application.vehicle_photo_url)) || null;
      const license = signedMedia.get(driverMediaObjectPath(licensePath)) || null;
      const listRow = adminDrivers.find(driver => driver.driver_id === driverId) || {};
      const detail = {
        ...listRow,
        display_name: profile.display_name || application.full_name || listRow.display_name,
        phone: profile.phone || application.phone || listRow.phone || '',
        experience: profile.experience || application.experience || '',
        vehicle_make: profile.vehicle_make || application.vehicle_make || listRow.vehicle_make || '',
        vehicle_model: profile.vehicle_model || application.vehicle_model || listRow.vehicle_model || '',
        vehicle_color: profile.vehicle_color || application.vehicle_color || listRow.vehicle_color || '',
        vehicle_plate: profile.vehicle_plate || application.vehicle_plate || listRow.vehicle_plate || '',
        avatar_signed_url: avatar,
        vehicle_photo_signed_url: vehicle,
        license_photo_signed_url: license
      };
      const cutoff = period === '24h' ? Date.now() - 86400000
        : period === '7d' ? Date.now() - 7 * 86400000
        : period === '30d' ? Date.now() - 30 * 86400000 : 0;
      const pageSize = 200;
      const trips = [];
      for (let from = 0; ; from += pageSize) {
        let query = supabase.from('orders')
          .select('id,passenger_id,pickup_address,destination_address,status,price_rub,estimated_price_rub,created_at,completed_at,driver_id,requested_for,notes')
          .eq('driver_id', driverId).order('created_at', { ascending: false })
          .range(from, from + pageSize - 1);
        if (cutoff) query = query.gte('created_at', new Date(cutoff).toISOString());
        const { data, error } = await query;
        if (error) throw error;
        trips.push(...(data || []));
        if (!data || data.length < pageSize) break;
      }
      setAdminDriverDetails(current => ({ ...current, [driverId]: detail }));
      setAdminDriverOrders(current => ({ ...current, [driverId]: { period, items: trips } }));
    })();
    adminDriverDetailsLoadPromisesRef.current.set(requestKey, request);
    try {
      await request;
    } catch (error) {
      Alert.alert('Не удалось открыть карточку водителя', translateError(error));
    } finally {
      if (adminDriverDetailsLoadPromisesRef.current.get(requestKey) === request) {
        adminDriverDetailsLoadPromisesRef.current.delete(requestKey);
      }
      setAdminDriverDetailsLoading(current => ({ ...current, [driverId]: false }));
    }
  }, [adminPeriod, adminDriverOrders, adminDriverDetails, adminDrivers, profile?.id, profile?.role, session?.user?.id]);

  const freezeAdminDriver = (driver, hours) => {
    Alert.alert('Заморозить водителя?', `${driver.display_name || 'Водитель'} не сможет выходить на линию ${hours} ч.`, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Заморозить', style: 'destructive', onPress: async () => {
        try {
          const { error } = await supabase.rpc('ladygo_admin_freeze_driver', {
            p_driver_id: driver.driver_id,
            p_duration_hours: hours,
            p_reason: 'Временная блокировка администратором'
          });
          if (error) throw error;
          await loadAdminDrivers();
          Alert.alert('Водитель заморожен', 'Выход на линию и получение новых заказов заблокированы.');
        } catch (e) { Alert.alert('Не удалось заморозить водителя', translateError(e)); }
      }}
    ]);
  };

  const removeAdminDriver = driver => {
    Alert.alert('Снять водителя с должности?', `${driver.display_name || 'Водитель'} больше не сможет выходить на линию. Аккаунт, документы и история поездок сохранятся.`, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Снять с должности', style: 'destructive', onPress: async () => {
        try {
          const { error } = await supabase.rpc('ladygo_admin_remove_driver', { p_driver_id: driver.driver_id });
          if (error) throw error;
          setAdminSelectedDriverId(null);
          await loadAdminDrivers();
          Alert.alert('Готово', 'Пользователь переведён в пассажиры. История и документы сохранены.');
        } catch (e) { Alert.alert('Не удалось снять водителя', translateError(e)); }
      }}
    ]);
  };

  const unfreezeAdminDriver = (driver) => {
    Alert.alert('Разморозить водителя?', 'Разрешить водителю снова выходить на линию?', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Разморозить', onPress: async () => {
        try {
          const { error } = await supabase.rpc('ladygo_admin_unfreeze_driver', { p_driver_id: driver.driver_id });
          if (error) throw error;
          await loadAdminDrivers();
          Alert.alert('Готово', 'Водитель снова может выходить на линию.');
        } catch (e) { Alert.alert('Не удалось разморозить водителя', translateError(e)); }
      }}
    ]);
  };

  useEffect(() => {
    if (profile?.id !== session?.user?.id || (profile?.role !== 'admin' && !profile?.is_super_admin) || !supabase || tab !== 'admin') return;
    loadAdminDrivers();
    const channel = supabase.channel('ladygo-admin-live-drivers')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_presence' }, loadAdminDrivers)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_freezes' }, loadAdminDrivers)
      .subscribe();
    const refresh = setInterval(loadAdminDrivers, 30000);
    return () => { clearInterval(refresh); supabase.removeChannel(channel); };
  }, [profile?.id, profile?.role, session?.user?.id, tab, loadAdminDrivers]);

  const loadAdminAccounts = useCallback(async () => {
    if (!supabase) return;
    // The database RPC is intentionally restricted to the super-admin.
    // Ordinary admins must not call it or receive a misleading server error.
    if (profile?.id !== session?.user?.id || profile?.is_super_admin !== true) {
      setAdminAccounts([]);
      setAdminAccountsLoading(false);
      return;
    }
    setAdminAccountsLoading(true);
    setAdminAccountsError('');
    try {
      let result = null;
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        result = await supabase.rpc('ladygo_list_admins');
        if (!result.error) { lastError = null; break; }
        lastError = result.error;
        const code = String(lastError.code || '');
        const status = Number(lastError.status || lastError.statusCode || 0);
        const permissionFailure = status === 401 || status === 403 || code === '42501'
          || /недостаточно прав|permission denied|jwt expired|invalid jwt/i.test(String(lastError.message || ''));
        if (permissionFailure && attempt === 0) {
          const refreshed = await refreshVerifiedAdminProfile(true);
          if (refreshed) continue;
          break;
        }
        const permanent = permissionFailure || code === 'PGRST202';
        if (permanent || attempt === 2) break;
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
      }
      if (lastError) throw lastError;
      setAdminAccounts(Array.isArray(result?.data) ? result.data : []);
      setAdminAccountsError('');
    } catch (e) {
      setAdminAccountsError(translateError(e));
      console.warn('LadyGo admin accounts RPC failed:', e?.code || '', e?.message || e);
    } finally {
      setAdminAccountsLoading(false);
    }
  }, [profile?.id, profile?.is_super_admin, session?.user?.id, refreshVerifiedAdminProfile]);

  // Load the admin workspaces when the admin tab opens, not only after
  // a manual tap on a secondary button. The database RPCs enforce admin access.
  useEffect(() => {
    if (profile?.id !== session?.user?.id || (profile?.role !== 'admin' && profile?.is_super_admin !== true) || !supabase || tab !== 'admin') return;
    void loadAdminApplications();
    if (profile?.is_super_admin === true) void loadAdminAccounts();
  }, [profile?.id, profile?.role, profile?.is_super_admin, session?.user?.id, tab, loadAdminApplications, loadAdminAccounts]);

  const changeAdminAccess = async (email, grantAccess) => {
    if (profile?.id !== session?.user?.id || profile?.is_super_admin !== true || !supabase) return;
    try {
      const { error } = await supabase.rpc('ladygo_set_admin_by_email', {
        target_email: email,
        grant_access: grantAccess
      });
      if (error) throw error;
      await loadAdminAccounts();
      setAdminEmailDraft('');
      Alert.alert(grantAccess ? 'Администратор назначен' : 'Права сняты', grantAccess ? 'Пользователь получил права администратора.' : 'Пользователь больше не администратор.');
    } catch (e) {
      Alert.alert('Не удалось изменить права', translateError(e));
    }
  };

  const loadMyTickets = useCallback(async () => {
    if (!session?.user?.id || !supabase) return;
    const { data, error } = await supabase.from('support_tickets').select('id,subject,message,status,admin_reply,created_at,updated_at').eq('user_id', session.user.id).order('created_at', { ascending: false }).limit(50);
    if (!error) setMyTickets(data || []);
  }, [session?.user?.id]);

  const loadAdminTickets = useCallback(async () => {
    const isAdmin = profile?.role === 'admin' || profile?.is_super_admin === true;
    if (!isAdmin || !supabase) return null;
    if (profile?.id !== session?.user?.id) {
      setAdminTicketsError('Сессия обновляется. Повтори загрузку через несколько секунд.');
      return null;
    }
    if (adminTicketsInFlightRef.current) return adminTicketsInFlightRef.current;

    const request = (async () => {
      setAdminTicketsLoading(true);
      setAdminTicketsError('');
      try {
        let result = await supabase.rpc('ladygo_admin_list_support_tickets');
        if (result.error) {
          const status = Number(result.error.status || result.error.statusCode || 0);
          const code = String(result.error.code || '');
          const errorMessage = String(result.error.message || '');
          const authExpired = status === 401 || code === 'PGRST301'
            || /jwt expired|invalid jwt|token has expired|session.*expired/i.test(errorMessage);
          const staleAdminClaim = /только администратор может просматривать обращения поддержки/i.test(errorMessage);
          if (authExpired || staleAdminClaim) {
            const { error: refreshError } = await supabase.auth.refreshSession();
            if (refreshError) throw refreshError;
            result = await supabase.rpc('ladygo_admin_list_support_tickets');
          }
        }
        if (result.error) throw result.error;
        const rows = Array.isArray(result.data) ? result.data : [];
        setAdminTickets(rows);
        setAdminTicketsError('');
        return rows;
      } catch (error) {
        const status = Number(error?.status || error?.statusCode || 0);
        console.warn('LadyGo admin support inbox failed:', {
          code: error?.code || '',
          status,
          message: error?.message || String(error)
        });
        setAdminTicketsError(translateError(error));
        return null;
      } finally {
        setAdminTicketsLoading(false);
      }
    })();

    adminTicketsInFlightRef.current = request;
    try {
      return await request;
    } finally {
      if (adminTicketsInFlightRef.current === request) adminTicketsInFlightRef.current = null;
    }
  }, [profile?.id, profile?.role, profile?.is_super_admin, session?.user?.id]);

  const submitSupportTicket = async () => {
    const subject = supportSubject.trim();
    const message = supportMessage.trim();
    if (!session?.user?.id || supportSending) return;
    if (subject.length < 3 || message.length < 10) {
      Alert.alert('Заполни обращение', 'Тема — минимум 3 символа, сообщение — минимум 10.');
      return;
    }
    setSupportSending(true);
    try {
      const { error } = await supabase.from('support_tickets').insert({ user_id: session.user.id, subject, message });
      if (error) throw error;
      setSupportSubject('');
      setSupportMessage('');
      await loadMyTickets();
      Alert.alert('Обращение отправлено', 'Оно сохранено в системе поддержки LadyGo.');
    } catch (e) { Alert.alert('Не удалось отправить обращение', translateError(e)); }
    finally { setSupportSending(false); }
  };

  const setSupportTicketStatus = async (ticket, status) => {
    try {
      const dbStatus = status === 'closed' || status === 'resolved' ? 'resolved' : status === 'in_progress' ? 'in_progress' : 'open';
      const { error } = await supabase.rpc('ladygo_admin_update_support_ticket', {
        p_ticket_id: ticket.id, p_status: dbStatus, p_admin_reply: null
      });
      if (error) throw error;
      await loadAdminTickets();
    } catch (e) { Alert.alert('Не удалось обновить обращение', translateError(e)); }
  };

  const saveSupportReply = async ticket => {
    const reply = String(adminReplyDrafts[ticket.id] || '').trim();
    if (reply.length < 3) {
      Alert.alert('Добавь ответ', 'Ответ должен содержать не менее 3 символов.');
      return;
    }
    try {
      const { error } = await supabase.rpc('ladygo_admin_update_support_ticket', {
        p_ticket_id: ticket.id, p_status: 'resolved', p_admin_reply: reply
      });
      if (error) throw error;
      setAdminReplyDrafts(current => ({ ...current, [ticket.id]: '' }));
      await loadAdminTickets();
      Alert.alert('Ответ сохранён', 'Обращение закрыто после ответа.');
    } catch (e) { Alert.alert('Не удалось сохранить ответ', translateError(e)); }
  };

  const reviewDriverApplication = async (item, status) => {
    const label = status === 'approved' ? 'одобрить' : 'отклонить';
    Alert.alert('Проверка заявки', `Точно ${label} заявку ${item.full_name}?`, [
      { text: 'Отмена', style: 'cancel' },
      { text: status === 'approved' ? 'Одобрить' : 'Отклонить', style: status === 'rejected' ? 'destructive' : 'default', onPress: async () => {
        setAdminLoading(true);
        try {
          const { error } = await supabase.from('driver_applications').update({ status }).eq('id', item.id).eq('status', 'pending');
          if (error) throw error;
          await loadAdminApplications();
          await loadAdminDrivers();
          Alert.alert(status === 'approved' ? 'Заявка одобрена' : 'Заявка отклонена', status === 'approved' ? 'Аккаунт получил роль водителя.' : 'Заявка отмечена как отклонённая.');
        } catch (e) { Alert.alert('Не удалось обработать заявку', translateError(e)); }
        finally { setAdminLoading(false); }
      }}
    ]);
  };

  const uploadApplicationPhoto = async kind => {
    // Driver application photos must be captured live with the camera; gallery selection is intentionally disabled.
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      if (permission.canAskAgain === false) {
        Alert.alert(
          'Доступ к камере отключён',
          'Чтобы сделать фото для заявки, разреши LadyGo использовать камеру в настройках телефона.',
          [
            { text: 'Не сейчас', style: 'cancel' },
            { text: 'Открыть настройки', onPress: () => Linking.openSettings() }
          ]
        );
      }
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: kind === 'avatar' ? [1,1] : [4,3], quality: 0.78, base64: false });
    if (result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    try {
      const bytes = await prepareDriverMediaBytes(asset, kind === 'avatar' ? 512 : 1280, kind === 'license' ? 0.76 : 0.68);
      const mime = 'image/jpeg';
      const path = `${session.user.id}/application-${kind}-${Date.now()}.jpg`;
      const { error } = await supabase.storage.from('ladygo-driver-media').upload(path, bytes, { contentType: mime, cacheControl: '31536000', upsert: false });
      if (error) throw error;
      // Bucket is private: save the object path, never a public URL.
      if (kind === 'avatar') setApplicationAvatar(path);
      else if (kind === 'license') setApplicationLicensePhoto(path);
      else setApplicationVehiclePhoto(path);
      Alert.alert('Фото добавлено', 'Фотография прикреплена к заявке.');
    } catch (e) { Alert.alert('Не удалось загрузить фото', translateError(e)); }
  };

  const submitDriverApplication = async () => {
    if (!session?.user?.id || applicationSaving) return;
    if (!applicationAdult) { Alert.alert('Подтверди возраст', 'Подать заявку на работу водителем можно только с 18 лет.'); return; }
    if (!application.full_name.trim() || !application.phone.trim() || !application.vehicle_make.trim() || !application.vehicle_model.trim() || !applicationLicensePhoto) {
      Alert.alert('Заполни обязательные поля', 'Нужны ФИО, телефон, марка и модель автомобиля, а также фото водительского удостоверения.'); return;
    }
    setApplicationSaving(true);
    try {
      const { data: pendingApplication, error: pendingError } = await supabase.from('driver_applications')
        .select('id').eq('user_id', session.user.id).eq('status', 'pending').limit(1).maybeSingle();
      if (pendingError) throw pendingError;
      if (pendingApplication) {
        Alert.alert('Заявка уже на проверке', 'Повторно отправлять анкету не нужно. Администратор рассмотрит текущую заявку.');
        setMyApplication({ status: 'pending' });
        setTab('profile');
        return;
      }
      const { error } = await supabase.from('driver_applications').insert({
        user_id: session.user.id, full_name: application.full_name.trim(), phone: application.phone.trim(),
        experience: application.experience.trim() || null, license_info: applicationLicensePhoto,
        vehicle_make: application.vehicle_make.trim(), vehicle_model: application.vehicle_model.trim(),
        vehicle_color: application.vehicle_color.trim() || null, vehicle_plate: application.vehicle_plate.trim() || null,
        avatar_url: applicationAvatar || null, vehicle_photo_url: applicationVehiclePhoto || null,
        vehicle_class: 'economy', status: 'pending'
      });
      if (error) throw error;
      const { data } = await supabase.from('driver_applications').select('*').eq('user_id', session.user.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
      setMyApplication(data || { status: 'pending' });
      Alert.alert('Заявка отправлена', 'Она появится в панели администратора после обновления.');
      setTab('profile');
    } catch (e) {
      const isDuplicate = e?.code === '23505' || /duplicate key|unique constraint/i.test(String(e?.message || ''));
      if (isDuplicate) {
        try {
          const { data: existingApplication, error: lookupError } = await supabase.from('driver_applications')
            .select('*').eq('user_id', session.user.id)
            .order('created_at', { ascending: false }).limit(1).maybeSingle();
          if (lookupError) throw lookupError;
          if (existingApplication) {
            setMyApplication(existingApplication);
            setTab('profile');
            const statusMessage = existingApplication.status === 'pending'
              ? 'Твоя заявка уже находится на проверке. Повторно отправлять её не нужно.'
              : existingApplication.status === 'approved'
                ? 'Твоя заявка уже одобрена. Перейди в меню водителя.'
                : existingApplication.status === 'rejected'
                  ? 'Предыдущая заявка отклонена. Обратись в поддержку, чтобы уточнить возможность повторной подачи.'
                  : 'Заявка для этого аккаунта уже существует. Проверь её статус в профиле.';
            Alert.alert('Заявка уже существует', statusMessage);
            return;
          }
        } catch (lookupError) {
          console.warn('LadyGo duplicate application lookup failed:', lookupError?.message || lookupError);
        }
      }
      Alert.alert('Не удалось отправить заявку', translateError(e));
    }
    finally { setApplicationSaving(false); }
  };

  useEffect(() => {
    let alive = true;
    if (profile?.role !== 'driver' || !session?.user?.id || !supabase) return () => { alive = false; };
    (async () => {
      const { data } = await supabase.from('driver_profiles').select('display_name,avatar_url,vehicle_make,vehicle_model,vehicle_color,vehicle_plate,vehicle_photo_url').eq('driver_id', session.user.id).maybeSingle();
      if (!alive) return;
      setVehicleForm({ display_name: data?.display_name || '', vehicle_make: data?.vehicle_make || '', vehicle_model: data?.vehicle_model || '', vehicle_color: data?.vehicle_color || '', vehicle_plate: data?.vehicle_plate || '' });
      setVehiclePhotoPath(data?.vehicle_photo_url || '');
      setDriverPhotoPath(data?.avatar_url || '');
      try {
        const signedMedia = await createSignedDriverMediaUrls([data?.avatar_url, data?.vehicle_photo_url]);
        if (alive) {
          setDriverPhotoPreview(signedMedia.get(driverMediaObjectPath(data?.avatar_url)) || '');
          setVehiclePhotoPreview(signedMedia.get(driverMediaObjectPath(data?.vehicle_photo_url)) || '');
        }
      } catch (mediaError) {
        console.warn('LadyGo driver profile photos could not be signed:', mediaError?.message || mediaError);
        if (alive) { setDriverPhotoPreview(''); setVehiclePhotoPreview(''); }
      }
    })().catch(() => {});
    return () => { alive = false; };
  }, [profile?.role, session?.user?.id]);

  const chooseVehiclePhoto = async () => {
    if (vehicleUploading || !session?.user?.id) return;
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) { Alert.alert('Нужен доступ к фото', 'Разреши доступ к галерее, чтобы добавить фотографию автомобиля.'); return; }
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [4, 3], quality: 0.82, base64: false });
    if (result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    setVehicleUploading(true);
    try {
      const bytes = await prepareDriverMediaBytes(asset, 960, 0.68);
      const mime = 'image/jpeg';
      const path = `${session.user.id}/vehicle-${Date.now()}.jpg`;
      const { error } = await supabase.storage.from('ladygo-driver-media').upload(path, bytes, { contentType: mime, cacheControl: '31536000', upsert: false });
      if (error) throw error;
      const { data: signed } = await supabase.storage.from('ladygo-driver-media').createSignedUrl(path, DRIVER_MEDIA_SIGNED_URL_TTL);
      setVehiclePhotoPath(path);
      setVehiclePhotoPreview(signed?.signedUrl || asset.uri);
    } catch (e) { Alert.alert('Не удалось загрузить фото', translateError(e)); }
    finally { setVehicleUploading(false); }
  };

  const chooseDriverPhoto = async () => {
    if (driverPhotoUploading || !session?.user?.id) return;
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) { Alert.alert('Нужен доступ к камере', 'Разреши доступ к камере, чтобы сделать фотографию профиля водителя.'); return; }
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 0.82, base64: false });
    if (result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    setDriverPhotoUploading(true);
    try {
      const bytes = await prepareDriverMediaBytes(asset, 512, 0.68);
      const mime = 'image/jpeg';
      const path = `${session.user.id}/avatar-${Date.now()}.jpg`;
      const { error } = await supabase.storage.from('ladygo-driver-media').upload(path, bytes, { contentType: mime, cacheControl: '31536000', upsert: false });
      if (error) throw error;
      const { data: signed } = await supabase.storage.from('ladygo-driver-media').createSignedUrl(path, DRIVER_MEDIA_SIGNED_URL_TTL);
      setDriverPhotoPath(path);
      setDriverPhotoPreview(signed?.signedUrl || asset.uri);
    } catch (e) { Alert.alert('Не удалось загрузить фото', translateError(e)); }
    finally { setDriverPhotoUploading(false); }
  };

  const saveVehicleProfile = async () => {
    if (!session?.user?.id || vehicleSaving) return;
    if (!vehicleForm.vehicle_make.trim() || !vehicleForm.vehicle_model.trim()) { Alert.alert('Заполни данные машины', 'Укажи марку и модель автомобиля.'); return; }
    setVehicleSaving(true);
    try {
      const { error } = await supabase.from('driver_profiles').upsert({
        driver_id: session.user.id, display_name: vehicleForm.display_name.trim(), avatar_url: driverPhotoPath || null,
        vehicle_make: vehicleForm.vehicle_make.trim(), vehicle_model: vehicleForm.vehicle_model.trim(),
        vehicle_color: vehicleForm.vehicle_color.trim() || null, vehicle_plate: vehicleForm.vehicle_plate.trim() || null,
        vehicle_photo_url: vehiclePhotoPath || null, updated_at: new Date().toISOString()
      }, { onConflict: 'driver_id' });
      if (error) throw error;
      Alert.alert('Сохранено', 'Данные автомобиля обновлены. Пассажир увидит их после назначения поездки.');
      if (activeOrder?.driver_id === session.user.id) await loadOrders();
    } catch (e) { Alert.alert('Не удалось сохранить автомобиль', translateError(e)); }
    finally { setVehicleSaving(false); }
  };


  useEffect(() => {
    if (profile?.role !== 'driver' || !session?.user?.id) return;
    const timer = setInterval(() => { void loadDriverOrders(); }, 30000);
    return () => clearInterval(timer);
  }, [profile?.role, session?.user?.id, loadDriverOrders]);

  const toggleDriverShift = async () => {
    if (!session?.user?.id || driverPresenceLoading) return;
    if (driverOnline) {
      const activeTrip = driverOrders.find(order => order.driver_id === session.user.id && ['accepted','arrived','in_progress'].includes(order.status));
      if (activeTrip) {
        Alert.alert('Нельзя завершить смену', 'У вас есть активная поездка. Сначала завершите её, после этого можно будет выйти с линии.');
        return;
      }
      if (incomingOffer) {
        Alert.alert('Есть новый заказ', 'Сначала примите заказ или отклоните предложение.');
        return;
      }
    }
    setDriverPresenceLoading(true);
    try {
      if (driverOnline) {
        const { error } = await supabase.rpc('ladygo_driver_heartbeat', {
          p_is_online: false, p_latitude: null, p_longitude: null, p_heading: null
        });
        if (error) throw error;
        setDriverOnline(false);
        Alert.alert('Вы не на линии', 'Новые заказы больше не будут поступать.');
      } else {
        const permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status !== 'granted') {
          Alert.alert('Нужна геолокация', 'Разреши доступ к местоположению, чтобы получать заказы поблизости.');
          return;
        }
        let position = null;
        try {
          position = await withLocationTimeout(
            Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High, mayShowUserSettingsDialog: true }),
            'GPS position timeout',
            10000
          );
        } catch (gpsError) {
          console.warn('LadyGo online GPS timed out; using recent location:', gpsError?.message || gpsError);
          try {
            const cached = await Location.getLastKnownPositionAsync({ maxAge: 120000, requiredAccuracy: 1000 });
            if (cached?.coords && Number.isFinite(cached.coords.latitude) && Number.isFinite(cached.coords.longitude)
              && Date.now() - Number(cached.timestamp || 0) <= 120000) position = cached;
          } catch (cachedError) {
            console.warn('LadyGo cached GPS unavailable:', cachedError?.message || cachedError);
          }
        }
        if (!position?.coords || !Number.isFinite(position.coords.latitude) || !Number.isFinite(position.coords.longitude)) {
          Alert.alert('Не удалось определить местоположение', 'Включи геолокацию и попробуй ещё раз. Можно также проверить разрешение LadyGo на доступ к местоположению.');
          return;
        }
        const { error } = await supabase.rpc('ladygo_driver_heartbeat', {
          p_is_online: true,
          p_latitude: position.coords.latitude,
          p_longitude: position.coords.longitude,
          p_heading: Number.isFinite(position.coords.heading) ? position.coords.heading : null
        });
        if (error) throw error;
        setDriverOnline(true);
        Alert.alert('Вы на линии', 'LadyGo ищет заказы рядом с вами.');
        // Push registration runs separately: a slow Expo push endpoint must not
        // keep the shift button spinning after the server accepted the online state.
        if (!pushTokenRef.current && Device.isDevice) {
          Promise.resolve().then(async () => {
            let pushPermission = await Notifications.getPermissionsAsync();
            if (pushPermission.status !== 'granted') {
              pushPermission = await Notifications.requestPermissionsAsync();
            }
            if (pushPermission.status !== 'granted') return;
            const tokenResult = await Notifications.getExpoPushTokenAsync({
              projectId: '95ac82ec-010d-4770-9aba-9f52878e1b3b'
            });
            if (!tokenResult?.data) return;
            const { error: tokenError } = await supabase.rpc('ladygo_register_push_token', {
              p_expo_push_token: tokenResult.data,
              p_device_platform: Platform.OS === 'ios' ? 'ios' : 'android'
            });
            if (tokenError) throw tokenError;
            pushTokenRef.current = tokenResult.data;
          }).catch(pushError => {
            console.warn('LadyGo driver push registration deferred:', pushError?.message || pushError);
          });
        }
        await loadDriverOrders();
      }
    } catch (e) {
      Alert.alert('Не удалось изменить статус', translateError(e));
    } finally { setDriverPresenceLoading(false); }
  };

  const acceptDriverOrder = async order => {
    if (!order?.id || !order?.offer_id || busy || offerAutoHandled.current) return;
    offerAutoHandled.current = true;
    handledOfferId.current = order.offer_id;
    Vibration.cancel();
    setBusy(true);
    try {
      const { error } = await supabase.rpc('ladygo_accept_order', {
        p_order_id: order.id
      });
      if (error) throw error;
      setIncomingOffer(null);
      await loadDriverOrders();
      Alert.alert('Заказ назначен вам', 'Пассажир увидит ваши данные и статус поездки.');
    } catch (e) {
      offerAutoHandled.current = false;
      handledOfferId.current = null;
      Alert.alert('Не удалось принять заказ', translateError(e));
      await loadDriverOrders();
    } finally { setBusy(false); }
  };

  const reservePreorder=async order=>{if(!order?.id||busy)return;setBusy(true);try{const {error}=await supabase.rpc('ladygo_reserve_preorder',{p_order_id:order.id});if(error)throw error;await loadDriverOrders();Alert.alert('Предзаказ закреплён','Он появится в «Мои предзаказы». Отменить бронь можно не позднее чем за 15 минут до подачи.');}catch(error){Alert.alert('Не удалось забронировать',translateError(error));}finally{setBusy(false);}};
  const releasePreorder=async order=>{if(!order?.id||busy)return;Alert.alert('Отменить бронь?','Предзаказ снова станет доступен другим водителям.',[{text:'Назад',style:'cancel'},{text:'Отменить бронь',style:'destructive',onPress:async()=>{setBusy(true);try{const {error}=await supabase.rpc('ladygo_release_preorder',{p_order_id:order.id});if(error)throw error;await loadDriverOrders();}catch(error){Alert.alert('Не удалось отменить бронь',translateError(error));}finally{setBusy(false);}}}]);};
  const startPreorder=async order=>{if(!order?.id||busy)return;setBusy(true);try{const {error}=await supabase.rpc('ladygo_start_preorder',{p_order_id:order.id});if(error)throw error;await loadDriverOrders();Alert.alert('Поездка назначена вам','Откройте маршрут и направляйтесь к пассажиру.');}catch(error){Alert.alert('Пока нельзя начать поездку',translateError(error));}finally{setBusy(false);}};

  const declineDriverOrder = async (order, automatic = false) => {
    if (!order?.id || !order?.offer_id) return;
    if (offerAutoHandled.current && !automatic && incomingOffer?.offer_id === order.offer_id) return;
    offerAutoHandled.current = true;
    handledOfferId.current = order.offer_id;
    Vibration.cancel();
    if (incomingOffer?.offer_id === order.offer_id) setIncomingOffer(null);
    try {
      const { error } = await supabase.rpc('ladygo_decline_order', { p_order_id: order.id });
      if (error) throw error;
      await loadDriverOrders();
    } catch (e) {
      if (!automatic) {
        offerAutoHandled.current = false;
        handledOfferId.current = null;
      }
      Alert.alert('Не удалось отклонить заказ', translateError(e));
      await loadDriverOrders();
    }
  };

  useEffect(() => {
    if (profile?.role !== 'driver' || !driverOnline) {
      setIncomingOffer(null);
      return;
    }
    const nextOffer = driverOrders.find(order => order.offer_id && order.offer_expires_at);
    setIncomingOffer(current => {
      if (!nextOffer) return null;
      if (handledOfferId.current === nextOffer.offer_id) return null;
      if (current?.offer_id === nextOffer.offer_id) return current;
      offerAutoHandled.current = false;
      offerSlideX.setValue(0);
      return nextOffer;
    });
  }, [driverOrders, driverOnline, profile?.role]);

  useEffect(() => {
    if (!incomingOffer?.offer_id || !incomingOffer?.offer_expires_at) {
      setOfferSecondsLeft(25);
      Vibration.cancel();
      return;
    }
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((new Date(incomingOffer.offer_expires_at).getTime() - Date.now()) / 1000));
      setOfferSecondsLeft(remaining);
      if (remaining <= 0 && !offerAutoHandled.current) {
        offerAutoHandled.current = true;
        Vibration.cancel();
        declineDriverOrder(incomingOffer, true);
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [incomingOffer?.offer_id]);

  useEffect(() => {
    if (!incomingOffer?.offer_id) {
      Vibration.cancel();
      return;
    }
    Vibration.vibrate([0, 650, 250, 650, 250, 650], true);
    return () => Vibration.cancel();
  }, [incomingOffer?.offer_id]);



  const offerPanResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, gesture) => gesture.dx > 4,
    onPanResponderMove: (_, gesture) => {
      offerSlideX.setValue(Math.max(0, Math.min(gesture.dx, 205)));
    },
    onPanResponderRelease: (_, gesture) => {
      if (gesture.dx >= 125 && incomingOffer && !busy) {
        Animated.timing(offerSlideX, { toValue: 205, duration: 120, useNativeDriver: true }).start(() => {
          acceptDriverOrder(incomingOffer);
        });
      } else {
        Animated.spring(offerSlideX, { toValue: 0, useNativeDriver: true, speed: 22, bounciness: 5 }).start();
      }
    },
    onPanResponderTerminate: () => {
      Animated.spring(offerSlideX, { toValue: 0, useNativeDriver: true }).start();
    }
  }), [incomingOffer, busy, offerSlideX, acceptDriverOrder]);

  const statusLoadInFlightRef = useRef(false);
  useEffect(() => {
    if (tab !== 'orders' || profile?.role !== 'passenger' || statusLoadInFlightRef.current) return;
    statusLoadInFlightRef.current = true;
    Promise.resolve().then(() => loadOrders())
      .catch(error => console.warn('LadyGo status screen load failed:', error?.message || error))
      .finally(() => { statusLoadInFlightRef.current = false; });
  }, [tab, profile?.role, loadOrders]);

  const refreshCurrentScreen = async () => {
    setRefreshing(true);
    try {
      if (tab === 'ride') {
        setQuoteRefresh(value => value + 1);
        if (profile?.role === 'passenger' || profile?.role === 'driver') await loadOrders();
      } else if (tab === 'driver') {
        await loadDriverOrders();
      } else if (tab === 'orders') {
        await loadOrders();
      } else if (tab === 'notifications') {
        await loadNotifications();
      } else if (tab === 'admin') {
        const adminRefreshTasks = [loadAdminOrders(), loadAdminApplications(), loadAdminDrivers(), loadAdminAccounts()];
        if (adminSection === 'support') adminRefreshTasks.push(loadAdminTickets());
        await Promise.all(adminRefreshTasks);
      }
    } finally {
      setRefreshing(false);
    }
  };

  const updateDriverStatus = async (order, status) => {
    if (!order?.id || !supabase || busy) return;
    setBusy(true);
    try {
      if (status === 'in_progress' && order.status === 'arrived') {
        const { data: waitResult, error: waitError } = await supabase.functions.invoke('pricing-service', {
          body: { action: 'recalculate_wait', order_id: order.id }
        });
        if (waitError) throw await unwrapFunctionError(waitError);
        if (!waitResult?.ok) throw new Error(waitResult?.error || 'Не удалось рассчитать стоимость ожидания. Поездка пока не начата.');
      }
      const { error } = await supabase.rpc('ladygo_update_trip_status', {
        p_order_id: order.id, p_status: status
      });
      if (error) throw error;

      // Apply the acknowledged transition immediately. Do not fetch passenger
      // orders from the driver workspace: that request is unrelated and used to
      // race the driver screen teardown when a trip became terminal.
      setDriverOrders(current => (Array.isArray(current) ? current : []).map(item =>
        item?.id === order.id ? { ...item, status, updated_at: new Date().toISOString() } : item
      ));
      if (['completed', 'cancelled', 'declined'].includes(status)) {
        setDriverSection('history');
        setDriverPassengerContact(null);
        setDriverRoute([]);
        setDriverRouteInfo(null);
        setDriverRouteError('');
      }
      await loadDriverOrders();
    } catch (e) {
      Alert.alert('Не удалось обновить поездку', translateError(e));
      Promise.resolve().then(() => loadDriverOrders()).catch(refreshError => {
        console.warn('LadyGo driver orders refresh after status error failed:', refreshError?.message || refreshError);
      });
    } finally { setBusy(false); }
  };

  const submitDriverRating = async order => {
    if (!session?.user?.id || !order?.driver_id || order.status !== 'completed' || ratingValue < 1 || ratingValue > 5 || ratingSaving) return;
    setRatingSaving(true);
    try {
      const { error } = await supabase.from('order_ratings').insert({ order_id: order.id, passenger_id: session.user.id, driver_id: order.driver_id, rating: ratingValue });
      if (error) throw error;
      setRatedOrderIds(current => [...current, order.id]);
      setRatingOrderId(null);
      setRatingValue(0);
      await loadOrders();
      Alert.alert('Спасибо за оценку!', 'Твоя оценка сохранена и повлияет на рейтинг водителя.');
    } catch (e) {
      const duplicate = /duplicate|unique/i.test(String(e?.message || ''));
      Alert.alert('Не удалось сохранить оценку', duplicate ? 'Эта поездка уже оценена.' : translateError(e));
      if (duplicate) setRatedOrderIds(current => [...new Set([...current, order.id])]);
    } finally { setRatingSaving(false); }
  };
  const signIn = async () => {
    if (!supabase) return Alert.alert('Сервис временно недоступен', 'Не удалось подключиться к сервису авторизации. Проверь интернет и попробуй ещё раз.');
    if (!legalAccepted) return Alert.alert('Нужно принять условия', 'Для входа и регистрации отметь согласие с условиями поездки и политикой конфиденциальности.');
    const normalizedEmail = email.trim().toLowerCase();
    const phoneDigits = normalizeRussianNationalPhone(phoneDigitsInput);
    const useEmailLogin = !register && loginWithEmail;
    if ((register || (!useEmailLogin && !register)) && phoneDigits.length !== 10) {
      return Alert.alert('Проверь номер', 'Введи все 10 цифр номера после фиксированного +7.');
    }
    if (password.length < 6) return Alert.alert('Проверь пароль', 'Пароль должен содержать не менее 6 символов.');
    if ((register || useEmailLogin) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return Alert.alert('Проверь email', 'Укажи действующий адрес электронной почты.');
    }

    setBusy(true);
    setAuthFinalizing(true);
    try {
      let authData;
      if (register) {
        const result = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
          options: {
            data: {
              phone: phoneDigits,
              legal_terms_version: LEGAL_TERMS_VERSION,
              legal_privacy_version: LEGAL_PRIVACY_VERSION,
              legal_accepted_at: new Date().toISOString(),
              legal_platform: Platform.OS,
              legal_app_version: Constants.expoConfig?.version || null
            }
          }
        });
        if (result.error) {
          const signupFailure = String(result.error.message || result.error).toLowerCase();
          if (/user already registered|user_already_exists|already been registered|email.*already exists|email.*already registered/.test(signupFailure)) {
            throw new Error('LADYGO_EMAIL_ALREADY_REGISTERED: Этот email уже зарегистрирован. Выполни вход в существующий аккаунт.');
          }
          if (/database error saving new user|unexpected_failure|duplicate key|23505|phone.*already.*(used|registered)/.test(signupFailure)) {
            throw new Error('LADYGO_PHONE_ALREADY_REGISTERED: Сервер отклонил создание нового профиля. Этот номер уже может быть привязан к действующему аккаунту. Для существующего аккаунта используй «Войти» — второй профиль на тот же номер не создаётся.');
          }
          throw result.error;
        }
        authData = result.data;
      } else if (loginWithEmail) {
        // Email login provides an unambiguous route for legacy users whose
        // phone number was historically attached to more than one profile.
        const emailLogin = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password
        });
        if (emailLogin.error) throw emailLogin.error;
        authData = emailLogin.data;
      } else {
        // Resolve every phone-based identity on the server (passenger, driver,
        // admin and legacy accounts); never pin a role to a client-side email.
        // Prefer Supabase's native phone/password grant. It avoids the
        // Edge Function relay, which can fail on mobile carrier networks.
        // Fall back to the server resolver for legacy/synthetic-email accounts.
        const directPhoneLogin = await supabase.auth.signInWithPassword({
          phone: '+7' + phoneDigits,
          password
        });
        if (!directPhoneLogin.error && directPhoneLogin.data?.session) {
          authData = directPhoneLogin.data;
        } else {
          const directError = directPhoneLogin.error;
          const directStatus = Number(directError?.status || 0);
          const invalidCredentials = directStatus === 400 || directStatus === 401
            || /invalid login credentials|invalid_grant|invalid_credentials/i.test(String(directError?.message || ''));
          if (!invalidCredentials) throw directError || new Error('Сервис входа не вернул сессию.');

          let loginResult = null;
          let edgeLoginError = null;
          try {
            loginResult = await supabase.functions.invoke('phone-password-login', {
              body: { phone: '+7' + phoneDigits, password }
            });
          } catch (invokeError) {
            edgeLoginError = invokeError;
          }
          if (loginResult?.error) edgeLoginError = loginResult.error;
          if (edgeLoginError) {
            const fetchUnavailable = edgeLoginError?.name === 'FunctionsFetchError'
              || edgeLoginError?.name === 'FunctionsRelayError'
              || /network request failed|fetch failed|timed? out|aborterror/i.test(String(edgeLoginError?.message || ''));
            if (fetchUnavailable) throw directError;
            throw await unwrapAuthFunctionError(edgeLoginError);
          }
          if (!loginResult?.data?.access_token || !loginResult?.data?.refresh_token) {
            throw directError || new Error('Сервис входа вернул неполный ответ. Повтори попытку.');
          }
          const restored = await supabase.auth.setSession({
            access_token: loginResult.data.access_token,
            refresh_token: loginResult.data.refresh_token
          });
          if (restored.error) throw restored.error;
          authData = restored.data;
        }
      }

      if (authData?.session?.user?.id) {
        // Complete profile bootstrap in the same login/register action instead
        // of depending solely on the asynchronous auth-state callback.
        setSession(authData.session);
        try {
          await loadProfile(authData.session.user);
        } catch (profileError) {
          // A valid Auth session must not be reported as a failed login just
          // because the profile API is temporarily slow or unreachable on
          // Android. Start with a least-privileged passenger profile and let
          // the existing profile/realtime refresh restore the server role.
          const user = authData.session.user;
          const safeProfile = {
            id: user.id,
            email: user.email || '',
            phone: user.user_metadata?.phone || '+7' + phoneDigits,
            role: 'passenger'
          };
          profileRef.current = safeProfile;
          setProfile(safeProfile);
          setProfileLoadError('');
          console.warn('LadyGo login succeeded; profile bootstrap deferred:', profileError?.message || profileError);
        }
      }
      if (!register && authData?.session?.user?.id) {
        // Login is already successful. Record current consent in the background;
        // a secondary audit write must never sign the user out.
        void Promise.resolve()
          .then(() => supabase.from('user_legal_acceptances').insert({
            user_id: authData.session.user.id,
            terms_version: LEGAL_TERMS_VERSION,
            privacy_version: LEGAL_PRIVACY_VERSION,
            platform: Platform.OS,
            app_version: Constants.expoConfig?.version || null
          }))
          .then(({ error: consentError }) => {
            if (consentError) console.warn('LadyGo legal acceptance record was not synchronized:', consentError.message);
          })
          .catch(consentError => {
            console.warn('LadyGo legal acceptance record was not synchronized:', consentError?.message || consentError);
          });
      }
      if (register && !authData?.session) {
        setRegister(false);
        setLoginWithEmail(true);
        Alert.alert('Подтверди email', 'Аккаунт создан. Подтверди адрес по ссылке из письма, затем войди с этим email и паролем. Форма переключена на вход.');
      }
      setLegalAccepted(false);
      setLegalExpanded(false);
    } catch (e) {
      const authErrorText = String(e?.message || e || '');
      if (register && /LADYGO_PHONE_ALREADY_REGISTERED|этот номер уже может быть привязан к действующему аккаунту/i.test(authErrorText)) {
        setRegister(false);
        setLoginWithEmail(false);
        Alert.alert('Номер уже используется', 'Этот номер нельзя зарегистрировать повторно. Переключил форму на вход по телефону. Введи номер +7 и пароль от существующего аккаунта.');
      } else if (register && /LADYGO_EMAIL_ALREADY_REGISTERED/i.test(authErrorText)) {
        setRegister(false);
        setLoginWithEmail(true);
        Alert.alert('Email уже используется', 'Этот адрес уже связан с аккаунтом. Переключил форму на вход по email. Введи пароль от существующего аккаунта.');
      } else {
        if (register) {
          Alert.alert('Не удалось создать аккаунт', translateError(e));
        } else {
          const authFailure = await unwrapAuthFunctionError(e);
          console.warn('LadyGo sign-in failed:', {
            method: useEmailLogin ? 'email' : 'phone',
            status: Number(e?.context?.status || e?.status || 0),
            code: String(e?.code || ''),
            name: String(e?.name || ''),
            message: String(authFailure?.message || authFailure || '').slice(0, 180)
          });
          Alert.alert('Не удалось войти', translateAuthError(authFailure));
        }
      }
    } finally {
      setBusy(false);
      setAuthFinalizing(false);
    }
  };

  const requestPasswordReset = async () => {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      Alert.alert('Проверь email', 'Переключись на вход по email и введи адрес, указанный при регистрации.');
      return;
    }
    if (!supabase) {
      Alert.alert('Сервис недоступен', 'Не удалось подключиться к авторизации. Повтори попытку позже.');
      return;
    }
    setBusy(true);
    try {
      // Let Supabase use the configured Site URL. The callback returns to
      // LadyGo's web app, where PASSWORD_RECOVERY opens the new-password form.
      const { error } = await supabase.auth.resetPasswordForEmail(normalizedEmail);
      if (error) throw error;
      Alert.alert('Проверь почту', 'Если аккаунт с таким email существует, мы отправили ссылку для смены пароля.');
    } catch (error) {
      Alert.alert('Не удалось отправить ссылку', translateError(error));
    } finally {
      setBusy(false);
    }
  };

  const requestPhonePasswordReset = async () => {
    const phoneDigits = normalizeRussianNationalPhone(phoneDigitsInput);
    if (phoneDigits.length !== 10) {
      Alert.alert('Проверь номер', 'Введи 10 цифр номера телефона после +7.');
      return;
    }
    if (!supabase) {
      Alert.alert('Сервис недоступен', 'Не удалось подключиться к восстановлению доступа.');
      return;
    }
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke('phone-password-login', {
        body: { action: 'request_password_reset', phone: '+7' + phoneDigits }
      });
      if (error) throw await unwrapAuthFunctionError(error);
      Alert.alert('Проверь почту', data?.message || 'Если к номеру привязан один подтверждённый email, ссылка отправлена. Проверь папку «Спам».');
    } catch (error) {
      Alert.alert('Не удалось восстановить доступ', translateError(await unwrapAuthFunctionError(error)));
    } finally { setBusy(false); }
  };

  const saveRecoveredPassword = async () => {
    if (newPassword.length < 8) {
      Alert.alert('Слишком короткий пароль', 'Новый пароль должен содержать не менее 8 символов.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      Alert.alert('Пароли не совпадают', 'Повтори новый пароль в обоих полях.');
      return;
    }
    if (!supabase) {
      Alert.alert('Сервис недоступен', 'Не удалось подключиться к авторизации. Повтори попытку позже.');
      return;
    }
    setBusy(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      setPasswordRecoveryMode(false);
      setNewPassword('');
      setConfirmNewPassword('');
      setPassword('');
      Alert.alert('Пароль изменён', 'Новый пароль сохранён. Теперь можно войти в LadyGo с ним.');
    } catch (error) {
      Alert.alert('Не удалось изменить пароль', translateError(error));
    } finally {
      setBusy(false);
    }
  };

  const cancelPasswordRecovery = async () => {
    try {
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) throw error;
      setPasswordRecoveryMode(false);
      setNewPassword('');
      setConfirmNewPassword('');
      setSession(null);
      setProfile(null);
    } catch (error) {
      Alert.alert('Не удалось вернуться ко входу', translateError(error));
    }
  };

  const locate = async ({ silent = false } = {}) => {
    const requestId = ++pickupGeocodeRequest.current;
    let positionRevision = 0;
    const isValidPosition = position => {
      const coords = position?.coords;
      const latitude = Number(coords?.latitude);
      const longitude = Number(coords?.longitude);
      const accuracy = Number(coords?.accuracy);
      const age = Date.now() - Number(position?.timestamp || 0);
      return Number.isFinite(latitude) && Number.isFinite(longitude)
        && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
        && age >= 0 && age <= 180000
        && (!Number.isFinite(accuracy) || accuracy <= 1000);
    };
    const applyPosition = async position => {
      if (!isValidPosition(position) || requestId !== pickupGeocodeRequest.current) return null;
      const point = {
        latitude: Number(position.coords.latitude),
        longitude: Number(position.coords.longitude)
      };
      const revision = ++positionRevision;
      setPickup(point);
      setPickupText('Определяем адрес…');
      // Never block the location button on reverse geocoding. The map and
      // pickup coordinates appear immediately; the street label fills in as
      // soon as Yandex responds. Ignore stale results from an older GPS fix.
      void reverseGeocodeAddress(point).then(resolvedAddress => {
        if (requestId === pickupGeocodeRequest.current && revision === positionRevision) {
          setPickupText(resolvedAddress || 'Адрес не найден — уточните точку на карте');
        }
      }).catch(error => {
        console.warn('LadyGo pickup reverse geocoding failed:', error?.message || error);
        if (requestId === pickupGeocodeRequest.current && revision === positionRevision) {
          setPickupText(ADDRESS_UNRESOLVED_LABEL);
        }
      });
      return point;
    };

    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') {
        if (requestId === pickupGeocodeRequest.current) {
          setPickupText('Укажите адрес подачи вручную');
          if (!silent) Alert.alert('Нужен доступ к геолокации', 'Разреши LadyGo определять место подачи или введи адрес вручную.');
        }
        return null;
      }

      // Reuse a recent GPS fix immediately instead of waiting 12–20 sec for
      // the high-accuracy provider before showing the pickup address.
      let cached = null;
      try {
        cached = await Location.getLastKnownPositionAsync({ maxAge: 180000, requiredAccuracy: 1000 });
      } catch (cachedError) {
        console.warn('LadyGo cached GPS unavailable:', cachedError?.message || cachedError);
      }
      if (isValidPosition(cached)) {
        const initialPoint = await applyPosition(cached);
        // Refresh in the background while the cached point is already usable.
        void (async () => {
          try {
            const fresh = await withLocationTimeout(
              Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, mayShowUserSettingsDialog: true }),
              'GPS balanced position timeout',
              8000
            );
            if (!isValidPosition(fresh) || requestId !== pickupGeocodeRequest.current) return;
            const moved = distanceBetweenCoordinatesKm(initialPoint, fresh.coords);
            const oldAccuracy = Number(cached?.coords?.accuracy);
            const newAccuracy = Number(fresh?.coords?.accuracy);
            if (moved >= 0.025 || (Number.isFinite(newAccuracy) && (!Number.isFinite(oldAccuracy) || newAccuracy + 15 < oldAccuracy))) {
              await applyPosition(fresh);
            }
          } catch (gpsError) {
            console.warn('LadyGo background GPS refresh unavailable; keeping recent fix:', gpsError?.message || gpsError);
          }
        })();
        return initialPoint;
      }

      // Balanced GPS normally fixes much faster indoors; request high accuracy
      // only if it cannot produce a usable fix.
      let position = null;
      try {
        position = await withLocationTimeout(
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, mayShowUserSettingsDialog: true }),
          'GPS balanced position timeout',
          8000
        );
      } catch (gpsError) {
        console.warn('LadyGo balanced GPS timed out; trying high accuracy:', gpsError?.message || gpsError);
      }
      if (!isValidPosition(position)) {
        position = await withLocationTimeout(
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High, mayShowUserSettingsDialog: true }),
          'GPS high-accuracy position timeout',
          10000
        );
      }
      if (!isValidPosition(position)) throw new Error('GPS did not return valid coordinates');
      return await applyPosition(position);
    } catch (error) {
      if (requestId === pickupGeocodeRequest.current) {
        setPickupText('Адрес не определён — выберите точку на карте');
      }
      if (!silent) Alert.alert('Не удалось определить место', 'Проверь геолокацию и подключение к интернету или введи адрес вручную.');
      console.warn('LadyGo pickup location failed:', error?.message || error);
      return null;
    }
  };
  useEffect(() => {
    if (!session?.user?.id || autoLocateStarted.current) return;
    autoLocateStarted.current = true;
    locate({ silent: true });
  }, [session?.user?.id]);

  const pickDestinationOnMap = async point => {
    if (!point) { setPickingDestination(true); return; }
    setPickingDestination(false);
    setDestination(point);
    setDestinationText('Определяем адрес…');
    try {
      const label = await reverseGeocodeAddress(point);
      setDestinationText(label || ADDRESS_UNRESOLVED_LABEL);
    } catch (error) {
      console.warn('LadyGo Yandex destination reverse geocoding failed:', error?.message || error);
      setDestinationText(ADDRESS_UNRESOLVED_LABEL);
    }
  };

  const chooseSuggestion = async item => {
    const latitude = Number(item?.latitude);
    const longitude = Number(item?.longitude);
    if (!item || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      Alert.alert('Адрес недоступен', 'Яндекс не вернул корректные координаты. Выбери другой результат поиска.');
      return;
    }
    const point = { latitude, longitude };
    const primary = String(item?.label || item?.name || item?.title || '').trim();
    const secondary = item?.includeDetail === false ? '' : String(item?.detail || '').trim();
    const secondaryWithoutPrimary = secondary && primary
      ? (() => {
          const index = secondary.toLocaleLowerCase().indexOf(primary.toLocaleLowerCase());
          return index >= 0
            ? (secondary.slice(0, index) + secondary.slice(index + primary.length)).replace(/^[,\\s]+|[,\\s]+$/g, '').trim()
            : secondary;
        })()
      : secondary;
    const addressLabel = [primary, secondaryWithoutPrimary].filter(Boolean).join(', ');
    if (searchField === 'pickup') { setPickup(point); setPickupText(addressLabel || primary); }
    else if (String(searchField || '').startsWith('stop:')) {
      const stopIndex = Number(String(searchField).slice(5));
      if (Number.isInteger(stopIndex) && stopIndex >= 0 && stopIndex < 4) {
        setDestinationStops(current => (Array.isArray(current) ? current : []).map((stop, index) => index === stopIndex ? { point, address: addressLabel || primary } : stop));
      }
    } else { setDestination(point); setDestinationText(addressLabel || primary); }
    setSearchField(''); Keyboard.dismiss();
  };

  const chooseSavedPlace = place => {
    const latitude = Number(place.latitude);
    const longitude = Number(place.longitude);
    if (place.latitude == null || place.longitude == null ||
        !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return Alert.alert('Адрес без координат', 'Открой адрес на карте и сохрани его заново, чтобы использовать в маршруте.');
    }
    chooseSuggestion({
      id: place.id,
      latitude,
      longitude,
      label: place.address,
      detail: place.label,
      includeDetail: false
    });
  };

  const saveCurrentPlace = async () => {
    const source = pendingSavePlace === 'pickup'
      ? { point: pickup, address: pickupText }
      : { point: destination, address: destinationText };
    const label = savedPlaceLabel.trim().slice(0, 40);
    if (!session?.user?.id || !supabase) return;
    const latitude = Number(source.point?.latitude);
    const longitude = Number(source.point?.longitude);
    if (!source.point || !source.address || ['Моё местоположение', 'Определяем адрес…'].includes(source.address) || /^(адрес не найден|адрес не определён|адрес рядом не определён)/i.test(source.address) ||
        !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || !label) {
      return Alert.alert('Не удалось сохранить адрес', 'Проверь выбранную точку и название адреса.');
    }
    const existing = savedPlaces.find(place => place.label.trim().toLowerCase() === label.toLowerCase());
    if (!existing && savedPlaces.length >= 30) {
      return Alert.alert('Лимит избранного', 'Можно сохранить не более 30 адресов. Удали ненужный адрес и попробуй снова.');
    }
    setSavedPlaceSaving(true);
    try {
      const payload = {
        label,
        address: source.address.trim(),
        latitude,
        longitude
      };
      const result = existing
        ? await supabase.from('saved_places').update(payload)
            .eq('id', existing.id).eq('user_id', session.user.id)
            .select('id,label,address,latitude,longitude,created_at').single()
        : await supabase.from('saved_places').insert({ ...payload, user_id: session.user.id })
            .select('id,label,address,latitude,longitude,created_at').single();
      if (result.error) throw result.error;
      setSavedPlaces(current => existing
        ? current.map(place => place.id === existing.id ? result.data : place)
        : [result.data, ...current]);
      setSavedPlaceDrafts(current => ({ ...current, [result.data.id]: result.data.label }));
      setPendingSavePlace('');
      setSavedPlaceLabel('');
      Alert.alert('Адрес сохранён', 'Он появится в избранном при выборе точки маршрута.');
    } catch (error) {
      Alert.alert('Не удалось сохранить адрес', translateError(error));
    } finally {
      setSavedPlaceSaving(false);
    }
  };

  const saveSavedPlaceLabel = async place => {
    const label = String(savedPlaceDrafts[place.id] ?? place.label).trim().slice(0, 40);
    if (!label) return Alert.alert('Название не заполнено', 'Укажи название избранного адреса.');
    try {
      const { data, error } = await supabase.from('saved_places')
        .update({ label })
        .eq('id', place.id).eq('user_id', session.user.id)
        .select('id,label,address,latitude,longitude,created_at').single();
      if (error) throw error;
      setSavedPlaces(current => current.map(item => item.id === place.id ? data : item));
      setSavedPlaceDrafts(current => ({ ...current, [place.id]: data.label }));
    } catch (error) {
      Alert.alert('Не удалось переименовать адрес', translateError(error));
    }
  };

  const deleteSavedPlace = place => {
    Alert.alert('Удалить избранный адрес?', place.address, [
      { text: 'Оставить', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: async () => {
        const { error } = await supabase.from('saved_places')
          .delete().eq('id', place.id).eq('user_id', session.user.id);
        if (error) return Alert.alert('Не удалось удалить адрес', translateError(error));
        setSavedPlaces(current => current.filter(item => item.id !== place.id));
        setSavedPlaceDrafts(current => { const next = { ...current }; delete next[place.id]; return next; });
      }}
    ]);
  };

  // Keep the exact same normalized stop list for quote creation and final
  // order submission. The last selected stop is the final destination; only
  // preceding points belong in route_stops. The pricing service expects flat
  // latitude/longitude/address objects, never nested stop.point records.
  const quotedRouteStops = destinationStops.length
    ? [destination, ...destinationStops.slice(0, -1).map(stop => stop.point)]
        .map((point, index) => ({
          latitude: Number(point?.latitude),
          longitude: Number(point?.longitude),
          address: [destinationText, ...destinationStops.slice(0, -1).map(stop => stop.address)][index]
        }))
    : [];

  const quoteInputKey = JSON.stringify({
    pickup: pickup ? [Number(pickup.latitude), Number(pickup.longitude)] : null,
    destination: destination ? [Number(destination.latitude), Number(destination.longitude)] : null,
    stops: destinationStops.map(stop => ({
      point: stop?.point ? [Number(stop.point.latitude), Number(stop.point.longitude)] : null,
      address: String(stop?.address || '')
    })),
    tariff
  });

  useEffect(() => {
    let alive = true;
    const getQuote = async () => {
      if (!session?.user?.id || !session?.access_token || !pickup || !destination || !supabase) {
        setQuote(null);
        setQuoteError('');
        setRoute([]);
        setRouteInfo(null);
        return;
      }
      setQuote(null);
      setQuoteError('');
      setRoute([]);
      setRouteInfo(null);
      try {
        const { data, error } = await supabase.functions.invoke('pricing-service', {
          body: { action: 'quote', client_platform: Platform.OS === 'web' ? 'web' : 'native', tariff_id: tariff, points: [pickup, destination, ...destinationStops.map(stop => stop.point)], route_stops: quotedRouteStops }
        });
        if (error) throw error;
        if (!alive || !data?.price_token) {
          if (alive) setQuoteError(data?.error || 'Не удалось рассчитать маршрут.');
          return;
        }
        setQuote(data);
        setRoute(Array.isArray(data.route_points) ? data.route_points : []);
        const estimated = data.route_estimated === true || data.breakdown?.route_estimated === true;
        const km = Number(data.breakdown?.route_km);
        const minutes = Number(data.breakdown?.route_min);
        // MapPanel requests and renders the native Yandex driving route once per selected route.
        if (!estimated && Number.isFinite(km) && km > 0 && Number.isFinite(minutes) && minutes > 0) {
          setRouteInfo({ km: km.toFixed(1), minutes });
        } else if (estimated) {
          setQuoteError('Не удалось получить точный автомобильный маршрут. Заказ по приблизительной цене недоступен.');
        }
      } catch (error) {
        console.warn('LadyGo price quote request failed:', {
          message: error?.message || String(error),
          status: Number(error?.context?.status || error?.status || 0),
          code: error?.code || '',
          name: error?.name || ''
        });
        const detailedError = await unwrapFunctionError(error);
        if (alive) {
          setQuote(null);
          setRoute([]);
          setRouteInfo(null);
          const rawQuoteError = String(detailedError?.message || detailedError || '');
          setQuoteError(/permission denied|not allowed|forbidden|invalid jwt|jwt expired/i.test(rawQuoteError)
            ? 'Сервер расчёта: ' + rawQuoteError.slice(0, 220)
            : translateError(detailedError));
        }
      }
    };
    const quoteTimer = setTimeout(() => { void getQuote(); }, Platform.OS === 'web' ? 140 : 450);
    return () => {
      alive = false;
      clearTimeout(quoteTimer);
    };
  }, [quoteInputKey, quoteRefresh, session?.user?.id]);

  const createOrder = async () => {
    if (profile?.role !== 'passenger' || profile?.is_super_admin) {
      Alert.alert('Заказ недоступен', 'Создавать пассажирские заказы можно только из аккаунта пассажира.');
      return;
    }
    if (!session?.user?.id || !supabase) return;
    if (!pickup || !destination || !String(pickupText || '').trim() || !String(destinationText || '').trim() || destinationStops.some(stop => !stop.point || !stop.address)) {
      return Alert.alert('Укажи маршрут', 'Заполни все адреса по порядку и дождись расчёта маршрута.');
    }
    if (quote?.route_estimated === true || quote?.breakdown?.route_estimated === true) {
      return Alert.alert('Точный маршрут недоступен', 'Заказ не отправлен: система не смогла подтвердить автомобильный маршрут и точную стоимость. Попробуй позже.');
    }
    if (!pickupText || pickupText === 'Моё местоположение' || pickupText === 'Определяем адрес…') {
      return Alert.alert('Адрес подачи ещё определяется', 'Подожди завершения определения адреса или введи адрес подачи вручную.');
    }
    if (activeOrder && ['new','accepted','arrived','in_progress'].includes(activeOrder.status)) {
      setTab('orders');
      return Alert.alert('У тебя уже есть активный заказ', 'Сначала заверши или отмени текущую поездку.');
    }
    const scheduledDateValue=scheduleEnabled?parseLadyGoSchedule(scheduleDate,scheduleTime):null;
    if(scheduleEnabled&&(!scheduledDateValue||scheduledDateValue.getTime()<Date.now()+30*60000||scheduledDateValue.getTime()>Date.now()+3*86400000))return Alert.alert('Проверьте дату и время','Предзаказ доступен минимум за 30 минут и максимум за 3 дня. Формат даты: ДД.ММ.ГГГГ, время: ЧЧ:ММ.');
    const scheduledAt=scheduledDateValue?scheduledDateValue.toISOString():null;
    const amount = Number(quote?.amount_rub || quote?.price_rub);
    if (!quote?.price_token || !Number.isFinite(amount) || amount <= 0) {
      return Alert.alert('Не удалось рассчитать стоимость', 'Проверь маршрут и тариф. Заказ без рассчитанной стоимости не будет отправлен.');
    }
    const finalDestination = destinationStops.length ? destinationStops[destinationStops.length - 1].point : destination;
    const orderedDestinationAddress = [destinationText, ...destinationStops.map(stop => stop.address)].filter(Boolean).join(' → ');
    setBusy(true);
    try {
      // Create through the pricing service: it validates the quote owner,
      // expiry, tariff and exact route, then creates the order atomically.
      // Direct inserts here could bypass quote consumption and desync prices.
      const { data: result, error } = await supabase.functions.invoke('pricing-service', {
        body: {
          action: 'create_order',
          price_token: quote.price_token,
          pickup_lat: Number(pickup.latitude),
          pickup_lng: Number(pickup.longitude),
          destination_lat: Number(finalDestination.latitude),
          destination_lng: Number(finalDestination.longitude),
          pickup_address: pickupText,
          destination_address: orderedDestinationAddress,
          route_stops: quotedRouteStops,
          payment_method: payment,
          passenger_phone: phone.trim() || profile?.phone || '',
          scheduled_at: scheduledAt
        }
      });
      if (error) throw error;
      if (!result?.order?.id) throw new Error(result?.error || 'Заказ не подтверждён сервером.');
      const data = result.order;
      setActiveOrder(data);
      setTab('orders');
      await loadOrders();
      Alert.alert(scheduledAt?'Предзаказ создан':'Заказ отправлен',scheduledAt?'Поездка запланирована. Водители увидят время, маршрут и стоимость в разделе «Предзаказы».':'LadyGo ищет ближайшего свободного водителя. Когда водитель примет заказ, его имя, автомобиль и геопозиция появятся здесь.');
    } catch (error) {
      const message = String(error?.message || '');
      if (/orders_one_active_per_passenger|duplicate key|unique constraint/i.test(message)) {
        await loadOrders();
        setTab('orders');
        Alert.alert('У тебя уже есть активный заказ', 'Открой «Мои поездки», чтобы посмотреть его статус.');
      } else {
        Alert.alert('Не удалось отправить заказ', translateError(error));
      }
    } finally { setBusy(false); }
  };

  const signOut = async () => {
    if (signOutInFlightRef.current) return;
    signOutInFlightRef.current = true;
    setSigningOut(true);

    const tokenToUnregister = pushTokenRef.current;
    pushTokenRef.current = null;
    try {
      if (tokenToUnregister && supabase) {
        const unregisterRequest = Promise.resolve()
          .then(() => supabase.rpc('ladygo_unregister_push_token', {
            p_expo_push_token: tokenToUnregister
          }))
          .then(({ error }) => { if (error) throw error; });
        await Promise.race([
          unregisterRequest,
          new Promise(resolve => setTimeout(resolve, 900))
        ]);
      }
    } catch (error) {
      console.warn('LadyGo push token cleanup unavailable during sign-out:', error?.message || error);
    }

    let localSignOutVerified = !supabase;
    try {
      if (supabase) {
        // Wait for Supabase to remove the persisted local session. Do not let
        // a short timeout make the UI appear logged out while the browser still
        // has an admin refresh token saved in local storage.
        const result = await supabase.auth.signOut({ scope: 'local' });
        if (result?.error) throw result.error;

        let check = await supabase.auth.getSession();
        if (check?.error) throw check.error;

        // A web browser can retain a stale persisted auth entry after a
        // transient auth-lock/storage failure. Remove only this Supabase
        // client's own storage key, never every site's localStorage.
        if (check?.data?.session && Platform.OS === 'web') {
          const authStorage = supabase.auth?.storage;
          const authStorageKey = supabase.auth?.storageKey;
          if (authStorageKey && typeof authStorage?.removeItem === 'function') {
            await authStorage.removeItem(authStorageKey);
          }
          await supabase.auth.signOut({ scope: 'local' });
          check = await supabase.auth.getSession();
          if (check?.error) throw check.error;
        }

        localSignOutVerified = !check?.data?.session;
        if (!localSignOutVerified) {
          throw new Error('Локальная сессия не была удалена. Повторите выход.');
        }
      }
    } catch (error) {
      console.error('LadyGo sign-out could not verify local session removal:', error?.message || error);
      if (Platform.OS === 'web' && supabase) {
        // Last-resort removal of the exact Supabase auth key, if exposed by
        // the installed client. This keeps other browser data untouched.
        try {
          const key = supabase.auth?.storageKey;
          const storage = supabase.auth?.storage;
          if (key && typeof storage?.removeItem === 'function') {
            await storage.removeItem(key);
          }
          const check = await supabase.auth.getSession();
          localSignOutVerified = !check?.data?.session;
        } catch (cleanupError) {
          console.error('LadyGo persisted session cleanup failed:', cleanupError?.message || cleanupError);
        }
      }
    }

    if (!localSignOutVerified) {
      setSigningOut(false);
      signOutInFlightRef.current = false;
      Alert.alert('Не удалось выйти', 'Сессия ещё активна. Проверьте подключение и повторите выход.');
      return;
    }

    authEventSequenceRef.current += 1;
    profileLoadSequenceRef.current += 1;
    setSession(null);
    setProfile(null);
    setTab('ride');
    setRegister(false);
    setLoginWithEmail(false);
    setPasswordRecoveryMode(false);
    setNewPassword('');
    setConfirmNewPassword('');
    setPhoneDigitsInput('');
    setEmail('');
    setPassword('');
    setLegalAccepted(false);
    setLegalExpanded(false);
    setWebAccessMessage('');
    setProfileLoadError('');
    setAuthFinalizing(false);
    setBusy(false);
    setOrders([]);
    setActiveOrder(null);
    setDriverOrders([]);
    setAvailablePreorders([]);
    setSavedPlaces([]);
    setNotifications([]);
    setMyTickets([]);
    setAdminOrders([]);
    setAdminApplications([]);
    setAdminDrivers([]);
    setAdminTickets([]);
    setAdminAccounts([]);
    setChatMessages([]);
    setSigningOut(false);
    signOutInFlightRef.current = false;

    // On web, restart the SPA only after the stored Supabase session is
    // confirmed absent. The login screen then boots from a clean auth state.
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.location.replace(window.location.pathname + window.location.search);
    }
  };
  const cancelOrder = async order => {
    if (!order?.id || !session?.user?.id || busy || !supabase) return;
    const orderId = order.id;
    Alert.alert('Отменить поездку?', 'Заказ будет отменён. Если водитель уже назначен, он получит обновлённый статус.', [
      { text: 'Назад', style: 'cancel' },
      { text: 'Отменить поездку', style: 'destructive', onPress: async () => {
        setBusy(true);
        try {
          const { data, error } = await supabase.rpc('ladygo_cancel_my_order', { p_order_id: orderId });
          if (error) throw error;
          const returnedOrder = Array.isArray(data) ? data[0] : (data?.order || data?.data || data);
          const cancelled = returnedOrder && returnedOrder.id === orderId
            ? { ...order, ...returnedOrder, id: orderId, status: 'cancelled', cancelled_at: returnedOrder.cancelled_at || new Date().toISOString() }
            : { ...order, id: orderId, status: 'cancelled', cancelled_at: new Date().toISOString() };
          cancelledOrderIdsRef.current.add(orderId);
          activeOrderRef.current = cancelled;
          activeTripScreenRef.current = false;
          setActiveOrder(cancelled);
          setOrders(current => [cancelled, ...(Array.isArray(current) ? current : []).filter(item => item?.id !== orderId)]);
          setTab('orders');
          Alert.alert('Поездка отменена', 'Заказ больше не активен. Статус сохранён в истории поездок.');
          // Refresh is deliberately isolated: a failed follow-up read must not turn a
          // successful cancellation into an error path or trigger a second state transition.
          Promise.resolve().then(() => loadOrders()).catch(refreshError => {
            console.warn('LadyGo orders refresh after cancellation failed:', refreshError?.message || refreshError);
          });
        } catch (e) {
          Alert.alert('Не удалось отменить поездку', translateError(e));
          Promise.resolve().then(() => loadOrders()).catch(refreshError => {
            console.warn('LadyGo orders refresh after failed cancellation:', refreshError?.message || refreshError);
          });
        } finally { setBusy(false); }
      }}
    ]);
  };

  const loadTripMessages = useCallback(async orderId => {
    if (!orderId || !session?.user?.id || !supabase) return;
    const { data, error } = await supabase.from('trip_messages')
      .select('id,order_id,sender_id,message,created_at')
      .eq('order_id', orderId)
      .order('created_at', { ascending: true })
      .limit(100);
    if (error) {
      console.warn('LadyGo trip chat load failed:', error.message);
      return;
    }
    setChatMessages(data || []);
  }, [session?.user?.id]);

  const activeDriverChatOrder = profile?.role === 'driver'
    ? driverOrders.find(order => order.driver_id === session?.user?.id && ['accepted','arrived','in_progress'].includes(order.status))
    : null;
  const chatOrder = profile?.role === 'driver' ? activeDriverChatOrder : activeOrder;

  useEffect(() => {
    if (!chatOrder?.id || !session?.user?.id || !supabase ||
        !['accepted','arrived','in_progress'].includes(chatOrder.status)) {
      setChatMessages([]);
      setChatExpanded(false);
      return;
    }
    let alive = true;
    const refresh = async () => {
      const { data, error } = await supabase.from('trip_messages')
        .select('id,order_id,sender_id,message,created_at')
        .eq('order_id', chatOrder.id)
        .order('created_at', { ascending: true })
        .limit(100);
      if (error) {
        console.warn('LadyGo trip chat refresh failed:', error.message);
        return;
      }
      if (alive) setChatMessages(data || []);
    };
    refresh();
    const channel = supabase.channel('ladygo-trip-chat-' + chatOrder.id)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'trip_messages',
        filter: 'order_id=eq.' + chatOrder.id
      }, refresh)
      .subscribe();
    const poll = setInterval(refresh, 12000);
    return () => {
      alive = false;
      clearInterval(poll);
      supabase.removeChannel(channel);
    };
  }, [chatOrder?.id, chatOrder?.status, session?.user?.id]);

  const sendTripMessage = async () => {
    const message = chatDraft.trim();
    if (!message || message.length > 2000 || !chatOrder?.id || !session?.user?.id || chatSending) return;
    setChatSending(true);
    try {
      const { error } = await supabase.from('trip_messages').insert({
        order_id: chatOrder.id,
        sender_id: session.user.id,
        message
      });
      if (error) throw error;
      setChatDraft('');
      await loadTripMessages(chatOrder.id);
    } catch (error) {
      Alert.alert('Не удалось отправить сообщение', translateError(error));
    } finally {
      setChatSending(false);
    }
  };

  const renderTripChat = () => {
    if (!chatOrder?.id || !['accepted','arrived','in_progress'].includes(chatOrder.status)) return null;
    return <View style={{ marginTop: 12, padding: 12, borderRadius: 16, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, gap: 10 }}>
      <TouchableOpacity
        onPress={() => setChatExpanded(value => !value)}
        accessibilityRole="button"
        accessibilityLabel={chatExpanded ? 'Свернуть чат поездки' : 'Открыть чат поездки'}
        style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: P.ink, fontSize: 15, fontWeight: '900' }}>Чат поездки</Text>
          <Text style={{ color: P.muted, fontSize: 11 }}>Связь с {profile?.role === 'driver' ? 'пассажиром' : 'водителем'}</Text>
        </View>
        <Text style={{ color: P.green, fontWeight: '900' }}>{chatExpanded ? 'Свернуть ▲' : 'Открыть чат ▼'}</Text>
      </TouchableOpacity>
      {chatExpanded && <>
        <ScrollView style={{ maxHeight: 210 }} contentContainerStyle={{ gap: 8 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
          {chatMessages.length === 0
            ? <Text style={{ color: P.muted, fontSize: 12, paddingVertical: 10 }}>Сообщений пока нет. Напишите участнику поездки.</Text>
            : chatMessages.map(item => {
              const own = item.sender_id === session?.user?.id;
              return <View key={item.id} style={{
                alignSelf: own ? 'flex-end' : 'flex-start',
                maxWidth: '88%', paddingHorizontal: 11, paddingVertical: 8,
                borderRadius: 13, backgroundColor: own ? '#E6F5EC' : '#F3F5F3',
                borderWidth: 1, borderColor: own ? '#C8E8D4' : P.line
              }}>
                <Text style={{ color: P.ink, fontSize: 13 }}>{item.message}</Text>
                <Text style={{ color: P.muted, fontSize: 9, marginTop: 4 }}>
                  {own ? 'Вы' : profile?.role === 'driver' ? 'Пассажир' : 'Водитель'}
                  {item.created_at ? ' · ' + new Date(item.created_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : ''}
                </Text>
              </View>;
            })}
        </ScrollView>
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
          <TextInput
            value={chatDraft}
            onChangeText={setChatDraft}
            placeholder={profile?.role === 'driver' ? 'Сообщение пассажиру…' : 'Сообщение водителю…'}
            multiline
            maxLength={2000}
            style={{ flex: 1, minHeight: 44, maxHeight: 96, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 12, borderWidth: 1, borderColor: P.line, color: P.ink, backgroundColor: '#FFFFFF', textAlignVertical: 'center' }}
          />
          <TouchableOpacity
            onPress={sendTripMessage}
            disabled={!chatDraft.trim() || chatSending}
            accessibilityRole="button"
            accessibilityLabel="Отправить сообщение"
            style={{ minWidth: 48, minHeight: 48, borderRadius: 13, backgroundColor: !chatDraft.trim() || chatSending ? '#A7C9B4' : P.green, alignItems: 'center', justifyContent: 'center' }}
          >
            {chatSending ? <ActivityIndicator color="#FFFFFF" /> : <Text style={{ color: '#FFFFFF', fontSize: 19, fontWeight: '900' }}>➤</Text>}
          </TouchableOpacity>
        </View>
      </>}
    </View>;
  };

  // Only the server-issued quote is authoritative. Never show a separate
  // client-side preview formula as if it were the tariff price.
  const quotedFare = Number(quote?.amount_rub || quote?.price_rub || 0);
  const quoteEstimated = quote?.route_estimated === true || quote?.breakdown?.route_estimated === true;
  const quoteReady = Boolean(quote?.price_token && Number.isFinite(quotedFare) && quotedFare > 0 && !quoteEstimated);
  const authoritativeKm = Number(quote?.breakdown?.route_km) || Number(routeInfo?.km) || 0;
  const authoritativeMinutes = Number(quote?.breakdown?.route_min) || Number(routeInfo?.minutes) || 0;
  const arrivalLabel = authoritativeMinutes ? new Date(Date.now() + authoritativeMinutes * 60000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
  // Only nonterminal orders keep the trip-only screen; completed and cancelled orders always return to history.
  const passengerHasActiveTrip = Boolean(activeOrder && ['new','accepted','arrived','in_progress'].includes(activeOrder.status));
  // Driver accounts may switch to the passenger workspace without changing their server role.
  const passengerWorkspace = profile?.role === 'passenger' || (Platform.OS !== 'web' && profile?.role === 'driver' && tab !== 'driver');
  const waitingElapsedSeconds = activeOrder?.status === 'arrived' && activeOrder?.arrived_at
    ? Math.max(0, Math.floor((waitingClockNow - new Date(activeOrder.arrived_at).getTime()) / 1000)) : 0;
  const waitingElapsedMinutes = waitingElapsedSeconds / 60;
  // Show the live estimate while the driver waits; the server persists this same charge before trip start.
  const waitingChargeRub = activeOrder?.status === 'arrived' && !(Number(activeOrder?.pricing_breakdown?.wait_cost) > 0)
    ? Math.ceil(Math.max(0, waitingElapsedMinutes - 2)) * 7 : 0;
  const tripBaseFareRub = Math.max(0, Number(activeOrder?.price_rub ?? activeOrder?.estimated_price_rub ?? 0) || 0);
  const passengerDisplayedFare = tripBaseFareRub + waitingChargeRub;
  const historyRows = useMemo(() => {
    try {
      const source = profile?.role === 'driver'
        ? (Array.isArray(driverOrders) ? driverOrders.filter(item => String(item?.driver_id || '') === String(session?.user?.id || '')) : [])
        : (Array.isArray(adminOrders) ? adminOrders : []);
      return source.map(normalizeHistoryOrder).filter(Boolean)
        .filter(item => ['completed','cancelled','declined'].includes(item.status))
        .filter(item => historyFilter === 'all' || (historyFilter === 'cancelled' ? ['cancelled','declined'].includes(item.status) : item.status === historyFilter))
        .sort((a,b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0))
        .slice(0,100);
    } catch (error) {
      console.warn('LadyGo safe history render fallback:', error?.message || error);
      return [];
    }
  }, [profile?.role, driverOrders, adminOrders, session?.user?.id, historyFilter]);
  const passengerHistoryRows = useMemo(() => {
    try {
      return (Array.isArray(orders) ? orders : []).map(normalizeHistoryOrder).filter(Boolean)
        .filter(item => ['completed','cancelled','declined'].includes(item.status))
        .filter(item => historyFilter === 'all' || (historyFilter === 'cancelled' ? ['cancelled','declined'].includes(item.status) : item.status === historyFilter))
        .slice(0,50);
    } catch (error) {
      console.warn('LadyGo passenger history fallback:', error?.message || error);
      return [];
    }
  }, [orders, historyFilter]);
  const visibleHistoryRows = profile?.role === 'passenger' ? passengerHistoryRows : historyRows;


  if (mandatoryUpdate && Platform.OS !== 'web') return <SafeAreaView style={st.updateGate}>
    <StatusBar hidden={true} barStyle="dark-content" backgroundColor="#F3F7F4"/>
    <View style={st.updateCard}>
      <View style={st.updateIcon}><Text style={st.updateIconText}>↻</Text></View>
      <Text style={st.updateEyebrow}>ВАЖНОЕ ОБНОВЛЕНИЕ LADYGO</Text>
      <Text style={st.updateTitle}>{mandatoryUpdate.title}</Text>
      <Text style={st.updateMessage}>{mandatoryUpdate.message}</Text>
      <TouchableOpacity style={st.updateButton} onPress={async () => {
        try {
          await Linking.openURL(mandatoryUpdate.downloadUrl);
        } catch (error) {
          try {
            await Linking.openURL('https://ladygo-kav.ru/download.html');
          } catch {
            Alert.alert('Не удалось начать загрузку', 'Откройте https://ladygo-kav.ru/download.html. Для скачивания аккаунт GitHub не требуется.');
          }
        }
      }} accessibilityRole="button" accessibilityLabel="Скачать обновление LadyGo">
        <Text style={st.updateButtonText}>Обновить</Text>
      </TouchableOpacity>
      <Text style={st.updateFootnote}>Установите обновление, чтобы продолжить работу.</Text>
    </View>
  </SafeAreaView>;

  if (boot || authFinalizing) return <View style={st.loading}><ActivityIndicator size="large" color={P.green}/><Text style={st.muted}>Загружаем LadyGo…</Text></View>;
  if (!passwordRecoveryMode && session?.user?.id && profile?.id !== session.user.id) return <SafeAreaView style={st.loading}>
    <StatusBar hidden={true} barStyle="dark-content" backgroundColor="#F5F7F6"/>
    {profileLoadError ? <>
      <Text style={{color:P.ink,fontSize:18,fontWeight:'900',textAlign:'center'}}>Не удалось открыть профиль</Text>
      <Text style={[st.muted,{maxWidth:300}]}>{profileLoadError}</Text>
      <TouchableOpacity onPress={() => loadProfile(session.user).catch(error => console.warn('LadyGo profile retry failed:', error?.message || error))} style={[st.primaryBtn,{width:'82%',maxWidth:300,minHeight:48,marginTop:8}]}>
        <Text style={st.primaryText}>Повторить</Text>
      </TouchableOpacity>
    </> : <>
      <ActivityIndicator size="large" color={P.green}/>
      <Text style={st.muted}>Подготавливаем ваш профиль…</Text>
    </>}
  </SafeAreaView>;
  if (passwordRecoveryMode) return <SafeAreaView style={st.auth}>
    <StatusBar hidden={true} barStyle="dark-content" backgroundColor={P.white}/>
    <KeyboardAvoidingView style={st.authKeyboard} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={st.authScroll} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <View style={st.authLogo}>
          <View style={st.authBrandMark}><Text style={st.authBrandMarkText}>L</Text></View>
          <Text style={st.logo}>LadyGo</Text>
          <Text style={st.tagline}>Поездки с заботой</Text>
        </View>
        <View style={st.authCard}>
          <Text style={st.heading}>Новый пароль</Text>
          <Text style={{color:P.muted,fontSize:12,lineHeight:18}}>Придумай пароль не короче 8 символов и повтори его для подтверждения.</Text>
          <TextInput
            style={st.authInput}
            value={newPassword}
            onChangeText={setNewPassword}
            placeholder="Новый пароль"
            placeholderTextColor="#9AA19B"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="newPassword"
            autoComplete="new-password"
            maxLength={128}
          />
          <TextInput
            style={st.authInput}
            value={confirmNewPassword}
            onChangeText={setConfirmNewPassword}
            placeholder="Повтори новый пароль"
            placeholderTextColor="#9AA19B"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="newPassword"
            autoComplete="new-password"
            maxLength={128}
          />
          <TouchableOpacity style={[st.primaryBtn,busy&&st.disabled]} onPress={saveRecoveredPassword} disabled={busy}>
            {busy ? <ActivityIndicator color="#fff"/> : <Text style={st.primaryText}>Сохранить новый пароль</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={cancelPasswordRecovery}>
            <Text style={st.switchText}>Вернуться ко входу</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>;

  if (!session) return <SafeAreaView style={st.auth}><StatusBar hidden={true} barStyle="dark-content" backgroundColor={P.white}/>
    <KeyboardAvoidingView style={st.authKeyboard} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView contentContainerStyle={st.authScroll} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
    <View style={st.authLogo}><View style={st.authBrandMark}><Text style={st.authBrandMarkText}>L</Text></View><Text style={st.logo}>LadyGo</Text><Text style={st.tagline}>Поездки с заботой</Text><View style={st.authBrandPill}><View style={st.authBrandDot}/><Text style={st.authBrandPillText}>ЖЕНСКОЕ ТАКСИ · Кавказ</Text></View></View>
    <View style={st.authCard}>{Platform.OS === 'web' && webAccessMessage ? <Text style={{color:'#A24A2B',fontSize:12,lineHeight:18,textAlign:'center',marginBottom:10}}>{webAccessMessage}</Text> : null}<Text style={st.heading}>{register ? 'Создать аккаунт' : 'С возвращением'}</Text>
      {register ? <>
        <View style={{ gap: 7 }}>
          <Text style={{ color: P.muted, fontSize: 12, fontWeight: '700' }}>Введите номер телефона</Text>
          <View style={{ minHeight: 50, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: P.line, borderRadius: 14, backgroundColor: '#FFFFFF', paddingHorizontal: 14, gap: 12 }}>
            <Text style={{ color: P.ink, fontSize: 17, fontWeight: '900' }}>+7</Text>
            <View style={{ width: 1, height: 26, backgroundColor: P.line }}/>
            <TextInput
              value={phoneDigitsInput}
              onChangeText={value => setPhoneDigitsInput(normalizeRussianNationalPhone(value))}
              placeholder="(900) 000-00-00"
              placeholderTextColor="#9AA19B"
              keyboardType="phone-pad"
              textContentType="telephoneNumber"
              autoComplete="tel-national"
              maxLength={24}
              style={{ flex: 1, minHeight: 48, color: P.ink, fontSize: 15, paddingVertical: 8 }}
            />
          </View>
        </View>
        <TextInput style={st.authInput} value={email} onChangeText={setEmail} placeholder="Электронная почта" placeholderTextColor="#9AA19B" autoCapitalize="none" keyboardType="email-address" textContentType="emailAddress"/>
        <Text style={{ color: P.muted, fontSize: 11, lineHeight: 16 }}>Email используется для входа в аккаунт и служебных уведомлений.</Text>
      </> : loginWithEmail ? <View style={{ gap: 7 }}>
        <Text style={{ color: P.muted, fontSize: 12, fontWeight: '700' }}>Email аккаунта</Text>
        <TextInput
          style={st.authInput}
          value={email}
          onChangeText={setEmail}
          placeholder="name@example.com"
          placeholderTextColor="#9AA19B"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="username"
          autoComplete="email"
        />
      </View> : <View style={{ gap: 7 }}>
        <Text style={{ color: P.muted, fontSize: 12, fontWeight: '700' }}>Введите номер телефона</Text>
        <View style={{ minHeight: 50, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: P.line, borderRadius: 14, backgroundColor: '#FFFFFF', paddingHorizontal: 14, gap: 12 }}>
          <Text style={{ color: P.ink, fontSize: 17, fontWeight: '900' }}>+7</Text>
          <View style={{ width: 1, height: 26, backgroundColor: P.line }}/>
          <TextInput
            value={phoneDigitsInput}
            onChangeText={value => setPhoneDigitsInput(normalizeRussianNationalPhone(value))}
            placeholder="(900) 000-00-00"
            placeholderTextColor="#9AA19B"
            keyboardType="phone-pad"
            textContentType="telephoneNumber"
            autoComplete="tel-national"
            maxLength={24}
            style={{ flex: 1, minHeight: 48, color: P.ink, fontSize: 15, paddingVertical: 8 }}
          />
        </View>
      </View>}
      {!register && <TouchableOpacity
        onPress={() => { setLoginWithEmail(value => !value); Keyboard.dismiss(); }}
        disabled={busy}
        style={{ alignSelf: 'flex-start', paddingVertical: 3 }}
        accessibilityRole="button"
      >
        <Text style={{ color: P.green, fontSize: 12, fontWeight: '800' }}>
          {loginWithEmail ? 'Войти по номеру телефона' : 'Войти по email'}
        </Text>
      </TouchableOpacity>}
      <TextInput
        style={st.authInput}
        value={password}
        onChangeText={setPassword}
        placeholder="Пароль"
        placeholderTextColor="#9AA19B"
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        textContentType={register ? 'newPassword' : 'password'}
        autoComplete={register ? 'new-password' : 'current-password'}
        maxLength={128}
        accessibilityLabel={register ? 'Пароль для нового аккаунта' : 'Пароль аккаунта'}
        returnKeyType="done"
      />
      {!register && <TouchableOpacity onPress={loginWithEmail ? requestPasswordReset : requestPhonePasswordReset} disabled={busy} style={{alignSelf:'flex-start',paddingVertical:4}}>
        <Text style={{color:P.green,fontSize:12,fontWeight:'800'}}>Забыли пароль?</Text>
      </TouchableOpacity>}
      <TouchableOpacity onPress={() => setLegalAccepted(value => !value)} activeOpacity={0.8} accessibilityRole="checkbox" accessibilityState={{ checked: legalAccepted }} style={{flexDirection:'row',alignItems:'flex-start',gap:10,paddingVertical:10}}>
        <View style={{width:22,height:22,borderRadius:6,borderWidth:1.5,borderColor:legalAccepted?P.green:'#AAB5AC',backgroundColor:legalAccepted?P.green:'#FFFFFF',alignItems:'center',justifyContent:'center'}}><Text style={{color:'#FFFFFF',fontSize:15,fontWeight:'900'}}>{legalAccepted?'✓':''}</Text></View>
        <Text style={{flex:1,color:P.ink,fontSize:12,lineHeight:18}}>Я принимаю условия поездки и политику конфиденциальности LadyGo.</Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={() => setLegalExpanded(value => !value)} style={{paddingVertical:5}}><Text style={{color:P.green,fontSize:12,fontWeight:'800'}}>{legalExpanded?'Скрыть документы':'Прочитать условия поездки и конфиденциальности'}</Text></TouchableOpacity>
      {legalExpanded && <View style={{maxHeight:230,borderWidth:1,borderColor:P.line,borderRadius:12,padding:12,backgroundColor:'#F7FAF7',gap:8}}>
        <ScrollView nestedScrollEnabled showsVerticalScrollIndicator>
          <Text style={{color:P.ink,fontSize:13,fontWeight:'900'}}>Условия поездки</Text>
          <Text style={{color:P.muted,fontSize:11,lineHeight:17}}>1. Перед отправкой заказа пассажир видит рассчитанную стоимость маршрута и выбранный тариф. Сумма отображается в приложении на протяжении поездки.</Text>
          <Text style={{color:P.muted,fontSize:11,lineHeight:17}}>2. После нажатия водителем «Начать ожидание» первые 2 минуты ожидания бесплатны. Начиная с третьей минуты взимается 7 ₽ за каждую начатую минуту. Доплата рассчитывается сервером и включается в итоговую сумму до начала движения.</Text>
          <Text style={{color:P.muted,fontSize:11,lineHeight:17}}>3. Пассажир обязан указать корректные адреса, быть доступным по телефону и проверить автомобиль и водителя перед посадкой. Изменение маршрута согласуется с водителем и может изменить стоимость.</Text>
          <Text style={{color:P.muted,fontSize:11,lineHeight:17}}>4. Отмена заказа фиксируется в истории. Если заказ отменён, плата за ожидание не добавляется к стоимости завершённой поездки.</Text>
          <Text style={{color:P.ink,fontSize:13,fontWeight:'900',marginTop:4}}>Политика конфиденциальности</Text>
          <Text style={{color:P.muted,fontSize:11,lineHeight:17}}>LadyGo обрабатывает данные аккаунта, контакты, адреса, заказы и геолокацию для авторизации, подбора водителя, выполнения поездки, поддержки и безопасности. Необходимые сведения о заказе и точках маршрута доступны назначенному водителю и уполномоченным администраторам. Технические данные хранятся в инфраструктуре сервиса; пользователь может направить запрос по вопросам своих данных через поддержку.</Text>
          <Text style={{color:P.muted,fontSize:10}}>Версии документов: {LEGAL_TERMS_VERSION}.</Text>
        </ScrollView>
      </View>}
      <TouchableOpacity style={[st.primaryBtn,!legalAccepted&&st.disabled]} onPress={signIn} disabled={busy||!legalAccepted}>{busy ? <ActivityIndicator color="#fff"/> : <Text style={st.primaryText}>{register ? 'Зарегистрироваться' : 'Войти'}</Text>}</TouchableOpacity>
      <TouchableOpacity onPress={() => { setRegister(value => !value); setLoginWithEmail(false); Keyboard.dismiss(); }}><Text style={st.switchText}>{register ? 'Уже есть аккаунт? Войти' : 'Создать новый аккаунт'}</Text></TouchableOpacity>
    </View>
    <Text style={st.footnote}>Создано независимым автором · tg: @acyma</Text>
    </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>;

  const searchOverlay = searchField ? <AddressSearchModal
    key={searchField}
    searchField={searchField}
    pickup={pickup}
    destination={destination}
    pickupText={pickupText}
    destinationText={destinationText}
    savedPlaces={savedPlaces}
    savedPlacesLoading={savedPlacesLoading}
    savedPlaceDrafts={savedPlaceDrafts}
    onClose={() => setSearchField('')}
    onChooseSuggestion={chooseSuggestion}
    onChooseSavedPlace={chooseSavedPlace}
    onSavedPlaceDraftChange={(id, value) => setSavedPlaceDrafts(current => ({ ...current, [id]: value }))}
    onSaveSavedPlaceLabel={saveSavedPlaceLabel}
    onDeleteSavedPlace={deleteSavedPlace}
  /> : null;


  return <SafeAreaView style={st.screen}>
    {profile?.role === 'driver' && driverOnline && incomingOffer?.offer_id && incomingOffer?.offer_expires_at
      ? <DriverOfferAudio key={incomingOffer.offer_id} />
      : null}
    <StatusBar hidden={true} barStyle="dark-content" backgroundColor={P.white}/>
    <View style={[st.topbar, (profile?.role === 'driver' || profile?.role === 'admin' || profile?.is_super_admin) && st.topbarWithMode, tab === 'ride' && st.topbarOverlay]}><View style={st.brandBlock}><View style={st.topLogo}><Text style={st.topLogoText}>L</Text></View><View><Text style={st.logoSmall}>LadyGo</Text>{Platform.OS === 'web' ? <TouchableOpacity accessibilityRole="link" accessibilityLabel="Скачать приложение LadyGo для Android" onPress={() => window.location.assign('https://ladygo-kav.ru/download.html?autostart=1')} style={{alignSelf:'flex-start',marginTop:2,paddingHorizontal:8,paddingVertical:4,borderRadius:9,backgroundColor:'#E8F4EB'}}><Text style={{color:P.green,fontSize:10,fontWeight:'900'}}>Скачать приложение ↓</Text></TouchableOpacity> : <Text style={st.topSub}>Поездки с заботой</Text>}</View></View>
      {profile?.role === 'driver' && <View style={st.modeSwitch}>
        <TouchableOpacity onPress={() => setTab('ride')} style={[st.modeOption, tab !== 'driver' && st.modeOptionActive]}><View style={{flexDirection:'row',alignItems:'center',gap:5}}><LineIcon name="pin" size={16} color={tab !== 'driver' ? P.white : P.green}/><Text style={[st.modeText, tab !== 'driver' && st.modeTextActive]}>Пассажир</Text></View></TouchableOpacity>
        <TouchableOpacity onPress={() => { setTab('driver'); loadDriverOrders(); }} style={[st.modeOption, tab === 'driver' && st.modeOptionActive]}><View style={{flexDirection:'row',alignItems:'center',gap:5}}><LineIcon name="car" size={17} color={tab === 'driver' ? P.white : P.green}/><Text style={[st.modeText, tab === 'driver' && st.modeTextActive]}>Водитель</Text></View></TouchableOpacity>
      </View>}
      {isCurrentAdmin && <TouchableOpacity style={[st.adminTopButton, tab === 'admin' && st.adminTopButtonActive]} onPress={() => { setTab('admin'); loadAdminApplications(); loadAdminAccounts(); }}>
        <View style={{flexDirection:'row',alignItems:'center',gap:5}}><LineIcon name="gear" size={16} color={tab === 'admin' ? P.white : P.green}/><Text style={[st.adminTopButtonText, tab === 'admin' && st.adminTopButtonTextActive]}>Админ</Text></View>
      </TouchableOpacity>}
      <View style={st.headerActions}><TouchableOpacity style={st.headerAction} onPress={() => { setTab('notifications'); loadNotifications(); }} accessibilityRole="button" accessibilityLabel="Уведомления"><LineIcon name="bell" size={23}/></TouchableOpacity><TouchableOpacity style={st.headerAction} onPress={() => setTab('profile')} accessibilityRole="button" accessibilityLabel="Профиль"><LineIcon name="user" size={23}/></TouchableOpacity></View>
    </View>
    {tab === 'ride' && profile?.role === 'passenger' && !profile?.is_super_admin && !passengerHasActiveTrip && <View style={{ flex: 1, backgroundColor: '#F4F7F4' }}>
      <MapPanel pickup={pickup} destination={destination} destinationStops={destinationStops} route={route} onLocate={locate} onPickDestination={pickDestinationOnMap} pickingDestination={pickingDestination} mapHeight={mapHeight}/>
      <ScrollView ref={scheduleScrollRef} style={st.sheet} contentContainerStyle={[st.sheetContent,{paddingTop:14,paddingBottom:30,gap:16,flexGrow:1}]} nestedScrollEnabled scrollEnabled removeClippedSubviews={false} scrollEventThrottle={16} onContentSizeChange={() => { if (scheduleEnabled && scheduleScrollPendingRef.current) { scheduleScrollPendingRef.current = false; requestAnimationFrame(() => scheduleScrollRef.current?.scrollToEnd({ animated: true })); } }} keyboardShouldPersistTaps="always" automaticallyAdjustKeyboardInsets keyboardDismissMode="on-drag" showsVerticalScrollIndicator={false} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshCurrentScreen} colors={[P.green]} tintColor={P.green}/>}>
        <View style={{alignItems:'center',paddingTop:1,paddingBottom:5,gap:7,minHeight:30,justifyContent:'center'}}>
          <View {...mapPanResponder.panHandlers} accessibilityRole="button" accessibilityLabel="Потяните вниз, чтобы открыть карту" style={{width:'100%',minHeight:32,alignItems:'center',justifyContent:'center',gap:4}}>
            <View style={{width:42,height:5,borderRadius:4,backgroundColor:'#C9D8CE'}}/>
            <Text style={{color:'#718078',fontSize:10,fontWeight:'700'}}>Потяните вниз — открыть карту</Text>
          </View>
          <View style={{width:'100%',flexDirection:'row',alignItems:'center',justifyContent:'space-between'}}>
            <View>
              <Text style={{color:P.ink,fontSize:23,fontWeight:'900',letterSpacing:-0.5}}>Куда едем?</Text>
              <Text style={{color:P.muted,fontSize:12,marginTop:3}}>Закажите поездку по Кавказу</Text>
            </View>
            <View style={{backgroundColor:'#E8F4EB',paddingHorizontal:11,paddingVertical:7,borderRadius:20,flexDirection:'row',alignItems:'center',gap:6}}>
              <View style={{width:7,height:7,borderRadius:4,backgroundColor:P.green}}/>
              <Text style={{color:P.green,fontWeight:'800',fontSize:11}}>LadyGo</Text>
            </View>
          </View>
        </View>

        <View style={{backgroundColor:'#FFFFFF',borderRadius:24,padding:17,borderWidth:1,borderColor:'#E7EEE8',gap:5}}>
          <View style={{flexDirection:'row',alignItems:'center',gap:10}}>
            <View style={{width:25,alignItems:'center',gap:4}}>
              <View style={{width:10,height:10,borderRadius:5,borderWidth:2,borderColor:P.green,backgroundColor:'#FFFFFF'}}/>
              <View style={{width:2,height:24,backgroundColor:'#C8D9CD'}}/>
            </View>
            <TouchableOpacity activeOpacity={0.75} onPress={() => {setSearchField('pickup');}} style={{flex:1,minHeight:58,justifyContent:'center',borderBottomWidth:1,borderBottomColor:'#EEF2EF'}}>
              <Text style={{color:P.muted,fontSize:10,fontWeight:'800',letterSpacing:0.7}}>ОТКУДА</Text>
              <Text numberOfLines={1} style={{color:pickupText?P.ink:'#9AA59D',fontSize:15,fontWeight:'700',marginTop:4}}>{pickupText||'Укажите адрес подачи'}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={locate} accessibilityRole="button" accessibilityLabel="Моё местоположение" style={{width:42,height:42,borderRadius:14,backgroundColor:'#EFF6F0',alignItems:'center',justifyContent:'center'}}>
              <LineIcon name="navigation" size={19} color={P.green}/>
            </TouchableOpacity>
          </View>
          <View style={{flexDirection:'row',alignItems:'center',gap:10}}>
            <View style={{width:25,alignItems:'center'}}>
              <View style={{width:10,height:10,borderRadius:2,backgroundColor:P.green}}/>
            </View>
            <TouchableOpacity activeOpacity={0.75} onPress={() => {setSearchField('destination');}} style={{flex:1,minHeight:58,justifyContent:'center'}}>
              <Text style={{color:P.muted,fontSize:10,fontWeight:'800',letterSpacing:0.7}}>КУДА</Text>
              <Text numberOfLines={1} style={{color:destinationText?P.ink:'#9AA59D',fontSize:15,fontWeight:'700',marginTop:4}}>{destinationText||'Куда поедем?'}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => {const oldPickup=pickup,oldText=pickupText;setPickup(destination);setPickupText(destinationText);setDestination(oldPickup);setDestinationText(oldText);}} disabled={!pickup&&!destination} accessibilityRole="button" accessibilityLabel="Поменять адреса местами" style={{width:42,height:42,borderRadius:14,borderWidth:1,borderColor:P.line,alignItems:'center',justifyContent:'center',opacity:pickup||destination?1:0.35}}>
              <LineIcon name="swap" size={19} color={P.green}/>
            </TouchableOpacity>
          </View>
          {destinationStops.map((stop,index)=><View key={'destination-stop-'+index} style={{flexDirection:'row',alignItems:'center',gap:9,paddingLeft:35}}>
            <View style={{width:9,height:9,borderRadius:5,backgroundColor:'#E39A35'}}/>
            <TouchableOpacity onPress={()=>{setSearchField('stop:'+index);}} style={{flex:1,minHeight:43,justifyContent:'center',borderBottomWidth:1,borderBottomColor:'#EEF2EF'}}>
              <Text style={{color:P.muted,fontSize:10,fontWeight:'800'}}>ТОЧКА МАРШРУТА {index+2}</Text>
              <Text numberOfLines={1} style={{color:P.ink,fontSize:13,fontWeight:'700',marginTop:3}}>{stop.address || 'Выберите адрес'}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={()=>setDestinationStops(current=>current.filter((_,i)=>i!==index))} style={{padding:8}}><Text style={{color:'#D65B43',fontSize:20,fontWeight:'800'}}>×</Text></TouchableOpacity>
          </View>)}
          {destinationStops.length<4 && <TouchableOpacity accessibilityRole="button" accessibilityLabel="Добавить точку маршрута" onPress={()=>{setDestinationStops(current=>[...current,{point:null,address:''}]);setSearchField('stop:'+destinationStops.length);}} style={{alignSelf:'flex-start',marginLeft:35,paddingVertical:9,paddingHorizontal:12,borderRadius:11,backgroundColor:'#EFF6F0'}}>
            <Text style={{color:P.green,fontWeight:'900',fontSize:12}}>＋ Добавить точку маршрута</Text>
          </TouchableOpacity>}
        </View>

        {savedPlaces.length>0 && <View style={{gap:9}}>
          <View style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between'}}>
            <Text style={{color:P.ink,fontSize:14,fontWeight:'900'}}>Быстрые адреса</Text>
            <Text style={{color:P.muted,fontSize:11}}>Избранное</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{gap:9,paddingRight:4}}>
            {savedPlaces.slice(0,8).map(place=><TouchableOpacity key={place.id} onPress={()=>chooseSavedPlace(place)} style={{flexDirection:'row',alignItems:'center',gap:8,backgroundColor:'#FFFFFF',borderRadius:15,borderWidth:1,borderColor:'#E6EDE7',paddingHorizontal:12,paddingVertical:10,maxWidth:210}}>
              <View style={{width:32,height:32,borderRadius:11,backgroundColor:'#EAF4EC',alignItems:'center',justifyContent:'center'}}><LineIcon name={/дом|home/i.test(place.label)?"home":/работ|work/i.test(place.label)?"briefcase":"pin"} size={16} color={P.green}/></View>
              <View style={{flex:1,minWidth:0}}><Text style={{color:P.ink,fontWeight:'800',fontSize:12}} numberOfLines={1}>{place.label}</Text><Text style={{color:P.muted,fontSize:10,marginTop:2}} numberOfLines={1}>{place.address}</Text></View>
            </TouchableOpacity>)}
          </ScrollView>
        </View>}

        {pendingSavePlace && <View style={{padding:13,borderRadius:16,backgroundColor:'#FFFFFF',borderWidth:1,borderColor:P.line,gap:8}}>
          <Text style={{color:P.ink,fontWeight:'900',fontSize:13}}>Название избранного адреса</Text>
          <TextInput value={savedPlaceLabel} onChangeText={setSavedPlaceLabel} placeholder="Например, Дом или Работа" maxLength={40} style={st.phoneInput}/>
          <View style={{flexDirection:'row',gap:8}}>
            <TouchableOpacity onPress={saveCurrentPlace} disabled={savedPlaceSaving} style={{flex:1,minHeight:46,borderRadius:12,backgroundColor:P.green,alignItems:'center',justifyContent:'center'}}>{savedPlaceSaving?<ActivityIndicator color="#FFFFFF"/>:<Text style={{color:'#FFFFFF',fontWeight:'900'}}>Сохранить</Text>}</TouchableOpacity>
            <TouchableOpacity onPress={()=>setPendingSavePlace('')} style={{minHeight:46,paddingHorizontal:14,borderRadius:12,borderWidth:1,borderColor:P.line,justifyContent:'center'}}><Text style={{color:P.ink,fontWeight:'800'}}>Отмена</Text></TouchableOpacity>
          </View>
        </View>}

        {routeInfo && !quoteEstimated && <View style={{flexDirection:'row',alignItems:'center',gap:9,padding:12,borderRadius:15,backgroundColor:'#EAF4EC'}}>
          <LineIcon name="route" size={19} color={P.green}/>
          <View style={{flex:1}}><Text style={{color:P.green,fontSize:12,fontWeight:'900'}}>{(authoritativeKm||Number(routeInfo.km)).toFixed(1)} км · {Math.round(authoritativeMinutes||Number(routeInfo.minutes))} мин</Text><Text style={{color:'#66816E',fontSize:10,marginTop:2}}>Ориентировочное время в пути</Text></View>
          <Text style={{color:P.green,fontSize:12,fontWeight:'900'}}>~ {arrivalLabel}</Text>
        </View>}

        {!!quoteError && <View style={{padding:12,borderRadius:14,backgroundColor:'#FFF8E9',borderWidth:1,borderColor:'#F3E4C5',gap:8}}>
          <Text style={{color:'#755B2B',fontSize:12}}>{quoteError}</Text>
          <TouchableOpacity onPress={()=>setQuoteRefresh(value=>value+1)} accessibilityRole="button" style={{minHeight:44,borderRadius:11,backgroundColor:'#FFFFFF',alignItems:'center',justifyContent:'center'}}><Text style={{color:P.green,fontWeight:'900'}}>Повторить расчёт</Text></TouchableOpacity>
        </View>}

        <View style={{gap:10}}>
          <View style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between'}}>
            <View><Text style={{color:P.ink,fontSize:17,fontWeight:'900'}}>Выберите тариф</Text><Text style={{color:P.muted,fontSize:11,marginTop:3}}>Подходящий вариант поездки</Text></View>
            <Text style={{color:P.muted,fontSize:10}}>3 варианта</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{gap:10,paddingRight:4}}>
            {TARIFFS.map(t=><TouchableOpacity key={t.id} onPress={()=>setTariff(t.id)} accessibilityRole="button" accessibilityState={{selected:tariff===t.id}} style={{width:136,minHeight:112,borderRadius:17,padding:10,borderWidth:1.5,borderColor:tariff===t.id?P.green:'#E4EAE5',backgroundColor:tariff===t.id?'#F0F7F1':'#FFFFFF',justifyContent:'space-between'}}>
              <View style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between'}}>
                <View style={{width:38,height:38,borderRadius:13,backgroundColor:tariff===t.id?'#DCEFE1':'#F0F3F0',alignItems:'center',justifyContent:'center'}}><LineIcon name={t.icon} size={21} color={P.green}/></View>
                {tariff===t.id&&<View style={{width:21,height:21,borderRadius:11,backgroundColor:P.green,alignItems:'center',justifyContent:'center'}}><LineIcon name="check" size={13} color="#FFFFFF"/></View>}
              </View>
              <View><Text style={{color:P.ink,fontSize:14,fontWeight:'900'}}>{t.name}</Text><Text style={{color:P.muted,fontSize:10,marginTop:3}} numberOfLines={2}>{t.sub}</Text></View>
              <Text style={{color:tariff===t.id?P.green:P.muted,fontSize:14,fontWeight:'900'}}>{tariff===t.id?(quoteEstimated?'Нет маршрута':quoteReady?fmt(quotedFare):quoteError?'Недоступно':'Расчёт…'):'Выбрать'}</Text>
            </TouchableOpacity>)}
          </ScrollView>
        </View>

        <View style={{backgroundColor:'#FFFFFF',borderRadius:16,borderWidth:1,borderColor:'#E7EEE8',padding:13,gap:9}}><TouchableOpacity onPress={()=>setScheduleEnabled(v=>{const next=!v;scheduleScrollPendingRef.current=next;return next;})} style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between',minHeight:38}}><View style={{flex:1}}><Text style={{color:P.ink,fontSize:14,fontWeight:'900'}}>Запланировать поездку</Text><Text style={{color:P.muted,fontSize:11,marginTop:2}}>По городу и между городами · за 30 минут — до 3 дней</Text></View><View style={{width:48,height:28,borderRadius:15,backgroundColor:scheduleEnabled?P.green:'#DDE4DE',padding:3,justifyContent:'center',alignItems:scheduleEnabled?'flex-end':'flex-start'}}><View style={{width:22,height:22,borderRadius:12,backgroundColor:'#FFFFFF'}}/></View></TouchableOpacity>{scheduleEnabled&&<View style={{flexDirection:'row',gap:9}}><View style={{flex:1,gap:4}}><Text style={{color:P.muted,fontSize:10,fontWeight:'800'}}>ДАТА</Text><TextInput value={scheduleDate} onChangeText={value=>setScheduleDate(formatLadyGoDateInput(value))}  placeholder="ДД.ММ.ГГГГ" placeholderTextColor="#9AA59C" keyboardType="number-pad" maxLength={10} textContentType="none" style={{height:50,borderWidth:1,borderColor:P.line,borderRadius:11,paddingHorizontal:11,color:P.ink,fontWeight:'800',fontSize:16,backgroundColor:'#F7F9F6'}}/><Text style={{color:'#9AA59C',fontSize:10}}>Например, 25.12.2026</Text></View><View style={{width:112,gap:4}}><Text style={{color:P.muted,fontSize:10,fontWeight:'800'}}>ВРЕМЯ</Text><TextInput value={scheduleTime} onChangeText={value=>setScheduleTime(formatLadyGoTimeInput(value))}  placeholder="ЧЧ:ММ" placeholderTextColor="#9AA59C" keyboardType="number-pad" maxLength={5} textContentType="none" style={{height:50,borderWidth:1,borderColor:P.line,borderRadius:11,paddingHorizontal:11,color:P.ink,fontWeight:'800',fontSize:16,backgroundColor:'#F7F9F6'}}/><Text style={{color:'#9AA59C',fontSize:10}}>Например, 14:30</Text></View></View>}</View>

        {quoteReady && <View style={{backgroundColor:'#FFFFFF',borderRadius:18,borderWidth:1,borderColor:'#E7EEE8',padding:14,gap:10}}>
          <View style={{flexDirection:'row',justifyContent:'space-between',alignItems:'center'}}>
            <Text style={{color:P.ink,fontSize:14,fontWeight:'900'}}>Детали стоимости</Text>
            <Text style={{color:P.green,fontSize:18,fontWeight:'900'}}>{fmt(quotedFare)}</Text>
          </View>
          <View style={{height:1,backgroundColor:'#EDF1ED'}}/>
          <View style={{flexDirection:'row',justifyContent:'space-between'}}><Text style={{color:P.muted,fontSize:12}}>Тариф</Text><Text style={{color:P.ink,fontSize:12,fontWeight:'700'}}>{TARIFFS.find(t=>t.id===tariff)?.name||'Поездка'}</Text></View>
          <View style={{flexDirection:'row',justifyContent:'space-between'}}><Text style={{color:P.muted,fontSize:12}}>Расстояние</Text><Text style={{color:P.ink,fontSize:12,fontWeight:'700'}}>{authoritativeKm?authoritativeKm.toFixed(1)+' км':'—'}</Text></View>
          <View style={{flexDirection:'row',justifyContent:'space-between'}}><Text style={{color:P.muted,fontSize:12}}>Время в пути</Text><Text style={{color:P.ink,fontSize:12,fontWeight:'700'}}>{authoritativeMinutes?Math.round(authoritativeMinutes)+' мин':'—'}</Text></View>
          {String(quote?.breakdown?.route_provider||'').includes('Valhalla') && <TouchableOpacity onPress={()=>Linking.openURL('https://www.openstreetmap.org/copyright').catch(()=>{})}>
            <Text style={{color:P.muted,fontSize:10,lineHeight:15}}>Маршрут: Valhalla · дорожные данные © OpenStreetMap contributors</Text>
          </TouchableOpacity>}
          <Text style={{color:P.muted,fontSize:10,lineHeight:15}}>Стоимость подтверждена сервером и может измениться только по правилам тарифа при изменении маршрута.</Text>
        </View>}


        <View style={{gap:9}}>
          <Text style={{color:P.ink,fontSize:16,fontWeight:'900'}}>Способ оплаты</Text>
          <View style={{flexDirection:'row',gap:9}}>
            <TouchableOpacity onPress={()=>setPayment('cash')} style={{flex:1,minHeight:52,borderRadius:13,borderWidth:1.5,borderColor:payment==='cash'?P.green:'#E3EAE4',backgroundColor:payment==='cash'?'#EEF7F0':'#FFFFFF',paddingHorizontal:12,flexDirection:'row',alignItems:'center',gap:9}}>
              <LineIcon name="cash" size={21} color={P.green}/><View style={{flex:1}}><Text style={{color:P.ink,fontSize:12,fontWeight:'900'}}>Наличные</Text><Text style={{color:P.muted,fontSize:10,marginTop:2}}>Водителю</Text></View>{payment==='cash'&&<LineIcon name="check-circle" size={17} color={P.green}/>}
            </TouchableOpacity>
            <TouchableOpacity onPress={()=>setPayment('transfer_to_driver')} style={{flex:1,minHeight:52,borderRadius:13,borderWidth:1.5,borderColor:payment==='transfer_to_driver'?P.green:'#E3EAE4',backgroundColor:payment==='transfer_to_driver'?'#EEF7F0':'#FFFFFF',paddingHorizontal:12,flexDirection:'row',alignItems:'center',gap:9}}>
              <LineIcon name="credit-card" size={21} color={P.green}/><View style={{flex:1}}><Text style={{color:P.ink,fontSize:12,fontWeight:'900'}}>Перевод</Text><Text style={{color:P.muted,fontSize:10,marginTop:2}}>Водителю</Text></View>{payment==='transfer_to_driver'&&<LineIcon name="check-circle" size={17} color={P.green}/>}
            </TouchableOpacity>
          </View>
        </View>
        <View style={{paddingTop:14,paddingBottom:12,gap:8}}>
          <TouchableOpacity style={[st.primaryBtn,{minHeight:54,borderRadius:15,backgroundColor:P.green},(!pickup||!destination||!quoteReady||busy)&&st.disabled]} onPress={createOrder} disabled={!pickup||!destination||!quoteReady||busy} accessibilityRole="button">
            {busy?<ActivityIndicator color="#FFFFFF"/>:<View style={{flexDirection:'row',alignItems:'center',justifyContent:'center',gap:8}}><Text style={{color:'#FFFFFF',fontSize:15,fontWeight:'900'}}>{quoteReady?'Заказать поездку':'Укажите маршрут для расчёта'}</Text>{quoteReady&&<Text style={{color:'#FFFFFF',fontSize:16,fontWeight:'900'}}>· {fmt(quotedFare)}</Text>}</View>}
          </TouchableOpacity>
          <Text style={{color:P.muted,fontSize:10,lineHeight:15,textAlign:'center'}}>Водитель увидит детали заказа, стоимость пассажиру до завершения поездки не раскрывается.</Text>
        </View>
      </ScrollView>
    </View>}
    {(tab === 'orders' || (tab === 'ride' && passengerHasActiveTrip)) && passengerWorkspace && (!passengerHasActiveTrip ? <StatusScreenBoundary key="passenger-history-safe" screenLabel="passenger-history">
      <ScrollView contentContainerStyle={[st.pageContent,{flexGrow:1}]} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshCurrentScreen} colors={[P.green]} tintColor={P.green}/>}>
        <View style={{gap:5,marginBottom:16}}>
          <Text style={{color:P.green,fontSize:11,fontWeight:'900',letterSpacing:1}}>ПОЕЗДКИ LADYGO</Text>
          <Text style={{color:P.ink,fontSize:26,fontWeight:'900'}}>История</Text>
          <Text style={{color:P.muted,fontSize:12}}>Завершённые и отменённые поездки</Text>
        </View>
        {passengerHistoryRows.length ? passengerHistoryRows.map(item => {
          const created = item.created_at ? new Date(item.created_at) : null;
          const dateLabel = created && Number.isFinite(created.getTime()) ? created.toLocaleString('ru-RU',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : 'Дата не указана';
          const priceValue = Number(item.price_rub ?? item.estimated_price_rub ?? 0);
          return <View key={String(item.id)} style={[st.orderCard,{gap:7}]}>
            <View style={st.rowBetween}>
              <Text style={{color:item.status==='completed'?P.green:item.status==='cancelled'?'#E45B32':'#68766D',fontSize:12,fontWeight:'900'}}>{STATUS[item.status] || 'Поездка'}</Text>
              <Text style={st.orderDate}>{dateLabel}</Text>
            </View>
            <Text style={st.orderAddress}>● {historyText(item.pickup_address,'Адрес подачи не указан')}</Text>
            <Text style={st.orderAddress}>● {historyText(item.destination_address,'Адрес назначения не указан')}</Text>
            <Text style={st.orderPrice}>{fmt(Number.isFinite(priceValue)?priceValue:0)}</Text>
          </View>;
        }) : <View style={[st.emptyCard,{alignItems:'center',gap:10,marginTop:8}]}>
          <Text style={{color:P.green,fontSize:28,fontWeight:'900'}}>—</Text>
          <Text style={st.heading}>История пока пуста</Text>
          <Text style={[st.muted,{textAlign:'center'}]}>Раздел доступен сразу. Когда поездка завершится или будет отменена, запись появится здесь.</Text>
        </View>}
        <TouchableOpacity accessibilityRole="button" onPress={() => setTab('ride')} style={[st.primaryBtn,{width:'100%',minHeight:54,borderRadius:15,justifyContent:'center',marginTop:10}]}>
          <Text style={st.primaryText}>Заказать поездку</Text>
        </TouchableOpacity>
      </ScrollView>
    </StatusScreenBoundary>: <StatusScreenBoundary key={String(activeOrder?.id || 'empty') + ':' + String(activeOrder?.status || 'none')} screenLabel="active-trip"><ScrollView contentContainerStyle={st.pageContent} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshCurrentScreen} colors={[P.green]} tintColor={P.green}/>}>
      <ScreenHeader eyebrow={activeOrder ? "Текущая поездка" : "Личная поездка"} title={activeOrder ? "Ваша поездка" : "История поездок"} subtitle={activeOrder ? "Актуальный статус, водитель и маршрут" : "Завершённые и отменённые поездки"}/>
      {activeOrder && <View style={[st.activeTripHero,{borderColor:P.green}]}>
        <View style={st.rowBetween}>
          <StatusPill label={STATUS[activeOrder.status]||activeOrder.status} tone={activeOrder.status==='completed'?'success':activeOrder.status==='cancelled'?'danger':activeOrder.status==='new'?'warning':'neutral'}/>
          <Text style={st.orderDate}>{activeOrder.created_at?new Date(activeOrder.created_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}):''}</Text>
        </View>
        <Text style={st.activeTripTitle} accessibilityLiveRegion="polite">
          {activeOrder.status==='new' && activeOrder.driver_id && activeOrder.scheduled_at ? 'Водитель забронировал вашу поездку' : activeOrder.status==='new' ? 'Подбираем ближайшего водителя' : activeOrder.status==='accepted' ? 'Водитель уже едет к вам' : activeOrder.status==='arrived' ? 'Водитель ожидает у подачи' : activeOrder.status==='in_progress' ? 'Вы в пути' : activeOrder.status==='completed' ? 'Поездка завершена' : 'Поездка отменена'}
        </Text>
        <Text style={st.activeTripSub}>
          {activeOrder.status==='new' && activeOrder.driver_id && activeOrder.scheduled_at ? 'Предзаказ закреплён за водителем. В назначенное время он подтвердит выезд, и здесь появится его автомобиль и маршрут.' : activeOrder.status==='new' ? 'Как только водитель примет заказ, здесь появится время прибытия.' : activeOrder.status==='accepted' ? (driverEta?.orderId===activeOrder.id ? 'Прибытие примерно через '+etaRemainingMinutes+' мин' : 'Рассчитываем время прибытия водителя…') : activeOrder.status==='arrived' ? 'Проверьте автомобиль и номер перед посадкой.' : activeOrder.status==='in_progress' ? 'Следите за маршрутом и статусом поездки на карте.' : 'Детали поездки сохранены в истории.'}
        </Text>
        {activeOrder.scheduled_at && <Text style={{color:P.green,fontSize:12,fontWeight:'900',marginTop:7}}>Подача по расписанию: {new Date(activeOrder.scheduled_at).toLocaleString('ru-RU',{day:'2-digit',month:'long',hour:'2-digit',minute:'2-digit'})}</Text>}
        <View style={st.activeTripRoute}>
          <View style={st.activeTripRouteRail}><View style={st.activeTripDotStart}/><View style={st.activeTripRailLine}/><View style={st.activeTripDotEnd}/></View>
          <View style={st.activeTripRouteLabels}>
            <View style={st.activeTripRoutePoint}><Text style={st.activeTripRouteCaption}>ОТКУДА</Text><Text style={st.activeTripRouteAddress} numberOfLines={2}>{activeOrder.pickup_address}</Text></View>
            <View style={st.activeTripRoutePoint}><Text style={st.activeTripRouteCaption}>КУДА</Text><Text style={st.activeTripRouteAddress} numberOfLines={2}>{activeOrder.destination_address}</Text></View>
          </View>
        </View>
        <View style={st.activeTripProgress}>
          {TRIP_PROGRESS.map((step,index)=>{
            const currentIndex=TRIP_PROGRESS.findIndex(item=>item.status===activeOrder.status);
            const done=currentIndex>=index;
            return <View key={step.status} style={st.activeTripProgressItem}>
              <View style={[st.activeTripProgressDot,done&&st.activeTripProgressDotDone]}/>
              <Text style={[st.activeTripProgressText,done&&st.activeTripProgressTextDone]} numberOfLines={2}>{step.label}</Text>
            </View>;
          })}
        </View>
        <View style={st.rowBetween}>
          <Text style={st.activeTripPriceLabel}>{activeOrder.status==='completed'?'Итого':'Сумма поездки'}</Text>
          <Text style={st.orderPrice}>{fmt(passengerDisplayedFare)}</Text>
        </View>
        {['new','accepted','arrived','in_progress'].includes(activeOrder.status) && <TouchableOpacity onPress={()=>cancelOrder(activeOrder)} style={st.activeTripCancel}><Text style={st.cancelText}>Отменить поездку</Text></TouchableOpacity>}
      </View>}
      {activeOrder?.driver_id && ['accepted','arrived','in_progress'].includes(activeOrder.status) && <>
        <Text style={st.heading}>{activeOrder.status==='arrived'?'Водитель на месте':activeOrder.status==='in_progress'?'Поездка началась':'Водитель едет к вам'}</Text>
        {activeOrder.status === 'accepted' && <View style={{ backgroundColor: '#E8F5EC', borderColor: '#C8E6D2', borderWidth: 1, borderRadius: 18, padding: 16, gap: 5 }}>
          <Text style={{ color: P.green, fontSize: 22, fontWeight: '900' }}>
            {driverEta?.orderId === activeOrder.id ? 'Водитель будет около ' + new Date(driverEta.arrivalAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) + ' · через ' + etaRemainingMinutes + ' мин' : 'Уточняем время прибытия'}
          </Text>
          <Text style={{ color: P.muted, fontSize: 12 }}>
            {driverEta?.orderId === activeOrder.id ? 'Около ' + driverEta.distanceKm + ' км · расчёт обновлён ' + new Date(driverEta.updatedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : 'Время появится после получения актуальной геопозиции и дорожного маршрута'}
          </Text>
        </View>}
        {activeOrder.status === 'arrived' && <View style={{ backgroundColor: '#E8F5EC', borderRadius: 16, padding: 14, gap: 5 }}>
          <Text style={{ color: P.green, fontSize: 18, fontWeight: '900' }}>Водитель ожидает вас</Text>
          <Text style={{ color: P.ink, fontSize: 13, fontWeight: '800' }}>Ожидание: {Math.floor(waitingElapsedSeconds/60)}:{String(waitingElapsedSeconds%60).padStart(2,'0')}</Text>
          <Text style={{ color: P.muted, fontSize: 11 }}>Первые 2 минуты бесплатно · далее 7 ₽ за каждую начатую минуту.</Text>
          <Text style={{ color: P.green, fontSize: 13, fontWeight: '900' }}>Доплата за ожидание: {fmt(waitingChargeRub)}</Text>
        </View>}
        <View style={[st.orderCard,{backgroundColor:'#F4F8F5'}]}>
          <Text style={st.heading}>Отслеживание водителя</Text>
          <Text style={st.muted}>{driverLocation?.updated_at
            ? 'Последняя геопозиция получена в ' + new Date(driverLocation.updated_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})
            : 'Ожидаем актуальную геопозицию автомобиля. Статус поездки обновляется отдельно.'}</Text>
        </View>
        <View style={st.orderCard}>
          <View style={st.passengerDriverRow}>
            {driverVehicle?.driver_photo_signed_url ? <Image source={{ uri: driverVehicle.driver_photo_signed_url }} style={st.passengerDriverPhoto} /> : <View style={st.passengerDriverPlaceholder}><Text style={st.passengerDriverInitial}>{(driverVehicle?.display_name || 'В').slice(0,1).toUpperCase()}</Text></View>}
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={st.heading}>{driverVehicle?.display_name || 'Ваш водитель'}</Text>
              <Text style={st.passengerDriverRating}>★ {driverRatingStats[activeOrder.driver_id]?.average_rating ? Number(driverRatingStats[activeOrder.driver_id].average_rating).toFixed(1) : 'Новый'} · {driverRatingStats[activeOrder.driver_id]?.rating_count || 0} оценок</Text>
            </View>
          </View>
          {driverVehicle?.vehicle_photo_signed_url && <Image source={{ uri: driverVehicle.vehicle_photo_signed_url }} style={st.passengerVehiclePhoto} resizeMode="cover" />}
          <Text style={st.heading}>{[driverVehicle?.vehicle_color, driverVehicle?.vehicle_make, driverVehicle?.vehicle_model].filter(Boolean).join(' ') || 'Автомобиль водителя'}</Text>
          <Text style={st.orderAddress}>{driverVehicle?.vehicle_plate || 'Номер автомобиля не указан'}</Text>
          <Text style={st.muted}>{driverLocation ? (driverLocation.updated_at ? 'Местоположение обновлено в ' + new Date(driverLocation.updated_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}) : 'Геопозиция получена') : 'Ожидаем первую геопозицию автомобиля…'}</Text>
          {driverVehicle?.phone ? <TouchableOpacity onPress={() => { const phone = normalizeRussianPhoneForCall(driverVehicle.phone); if (phone) Linking.openURL('tel:' + phone); }} style={st.primaryBtn}><Text style={st.primaryText}>Позвонить водителю</Text></TouchableOpacity> : null}
        </View>
        {renderTripChat()}
      </>}
      {!activeOrder && (!Array.isArray(orders) || orders.length === 0) ? <View style={{ marginTop: 16, padding: 22, borderRadius: 18, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, alignItems: 'center', gap: 12 }}><Text style={{ color: P.green, fontSize: 28, fontWeight: '900' }}>—</Text><Text style={st.heading}>История поездок пока пуста</Text><Text style={[st.muted,{textAlign:'center'}]}>Сейчас у вас нет активного заказа. Закажите поездку — её статус появится здесь автоматически.</Text><TouchableOpacity style={st.primaryBtn} onPress={() => setTab('ride')}><Text style={st.primaryText}>Заказать поездку</Text></TouchableOpacity></View> :
        !activeOrder && (Array.isArray(orders) ? orders : []).filter(o => o && typeof o === 'object' && o.id).map(o => {
          const driverStats = o.driver_id ? driverRatingStats[o.driver_id] : null;
          const canRate = o.status === 'completed' && o.driver_id && !ratedOrderIds.includes(o.id);
          return <View key={o.id} style={st.orderCard}>
            <View style={st.rowBetween}><StatusPill label={STATUS[o.status] || historyText(o.status, 'Статус неизвестен')} tone={o.status==='completed'?'success':o.status==='cancelled'?'danger':o.status==='new'?'warning':'neutral'}/><Text style={st.orderDate}>{o.created_at && Number.isFinite(new Date(o.created_at).getTime()) ? new Date(o.created_at).toLocaleDateString('ru-RU') : 'Дата не указана'}</Text></View>
            <Text style={st.orderAddress}>● {String(o.pickup_address || 'Адрес подачи не указан')}</Text>
            <Text style={st.orderAddress}>● {String(o.destination_address || 'Адрес назначения не указан')}</Text>
            {o.driver_id ? <View style={{ backgroundColor: '#F3F8F4', borderRadius: 12, padding: 11, gap: 5 }}>
              <Text style={st.adminDetail}>Водитель: {o.driver_full_name || 'Данные водителя недоступны'}</Text>
              <Text style={st.adminDetail}>Автомобиль: {[o.vehicle_color, o.vehicle_make, o.vehicle_model].filter(Boolean).join(' ') || 'Не указан'}</Text>
              <Text style={st.adminDetail}>Госномер: {o.vehicle_plate || 'Не указан'}</Text>
              {o.driver_phone ? <TouchableOpacity onPress={() => { const phone = normalizeRussianPhoneForCall(o.driver_phone); if (phone) Linking.openURL('tel:' + phone).catch(() => Alert.alert('Не удалось позвонить', 'Проверьте доступность телефонного приложения.')); }} style={[st.primaryBtn, { marginTop: 4 }]}><Text style={st.primaryText}>Позвонить водителю</Text></TouchableOpacity> : <Text style={st.muted}>Телефон водителя не указан</Text>}
            </View> : null}
            <View style={st.rowBetween}>
              <Text style={st.orderPrice}>{fmt(o.price_rub || o.estimated_price_rub || 0)}</Text>
              {o.status === 'new' && <TouchableOpacity onPress={() => cancelOrder(o)}><Text style={st.cancelText}>Отменить</Text></TouchableOpacity>}
            </View>
            {o.driver_id && o.status === 'completed' && <Text style={st.ratingSummary}>Оценка водителя: ★ {driverStats?.average_rating ? Number(driverStats.average_rating).toFixed(1) : '—'} {driverStats?.rating_count ? '(' + driverStats.rating_count + ')' : ''}</Text>}
            {canRate && <View style={st.rateBox}>
              <Text style={st.rateTitle}>Оцени поездку</Text>
              <View style={st.rateStars}>{[1,2,3,4,5].map(value => <TouchableOpacity key={value} onPress={() => { setRatingOrderId(o.id); setRatingValue(value); }}><Text style={[st.rateStar, (ratingOrderId === o.id && ratingValue >= value) && st.rateStarActive]}>★</Text></TouchableOpacity>)}</View>
              {ratingOrderId === o.id && ratingValue > 0 && <TouchableOpacity style={st.rateSubmit} onPress={() => submitDriverRating(o)} disabled={ratingSaving}><Text style={st.rateSubmitText}>{ratingSaving ? 'Сохраняем…' : 'Отправить оценку'}</Text></TouchableOpacity>}
            </View>}
            {o.status === 'completed' && ratedOrderIds.includes(o.id) && <Text style={st.ratingThanks}>✓ Спасибо, поездка оценена</Text>}
          </View>;
        })}
    </ScrollView></StatusScreenBoundary>)}
    {tab === 'admin' && isCurrentAdmin && <ScrollView contentContainerStyle={st.pageContent}>
      <SurfaceCard style={st.adminHero}><ScreenHeader eyebrow="Панель управления LadyGo" title="Администрирование" subtitle="Заявки, водители и поездки — в одном месте" action={<TouchableOpacity style={st.adminRefresh} onPress={() => { if(adminSection==='orders')loadAdminOrders(); if(adminSection==='support')loadAdminTickets(); loadAdminApplications(); loadAdminDrivers(); loadAdminAccounts(); }}>{adminLoading ? <ActivityIndicator color={P.green}/> : <Text style={st.adminRefreshText}>↻</Text>}</TouchableOpacity>}/></SurfaceCard>
      <View style={st.adminStats}>
        <MetricCard value={adminApplications.filter(x=>x.status==='pending').length} label="Заявки на проверке" icon={<LineIcon name="user" size={16}/>}/>
        <MetricCard value={adminDrivers.filter(x=>x.is_on_line).length} label="Водителей на линии" icon={<LineIcon name="car" size={16}/>}/>
        <MetricCard value={adminDrivers.filter(x=>x.freeze).length} label="Заморожено" icon={<LineIcon name="gear" size={16}/>}/>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={st.adminTabs} keyboardShouldPersistTaps="handled">
        {[
          ['applications','Заявки',adminApplications.filter(x=>x.status==='pending').length],
          ['drivers','Водители',adminDrivers.filter(x=>x.is_on_line).length + ' на линии'],
          ['orders','Заказы',adminOrders.length],
          ['support','Поддержка',adminTickets.filter(x=>x.status==='open').length],
          ...(profile?.is_super_admin ? [['admins','Администраторы',adminAccounts.length]] : [])
        ].map(([id,label,count])=><TouchableOpacity key={id} onPress={()=>{
          setAdminSection(id);
          if(id==='applications')loadAdminApplications();
          if(id==='drivers')loadAdminDrivers();
          if(id==='orders')loadAdminOrders();
          if(id==='support')loadAdminTickets();
          if(id==='admins')loadAdminAccounts();
        }} style={[st.adminTab,adminSection===id&&st.adminTabActive]}>
          <Text style={[st.adminTabText,adminSection===id&&st.adminTabTextActive]}>{label} · {count}</Text>
        </TouchableOpacity>)}
      </ScrollView>
      {adminSection==='admins' && profile?.is_super_admin && <>
        <View style={st.rowBetween}><Text style={st.heading}>Управление администраторами</Text>{adminAccountsLoading&&<ActivityIndicator color={P.green}/>}</View>
        <Text style={st.muted}>Главный администратор назначает и снимает права. Максимум — 15 обычных администраторов. Пользователь должен сначала зарегистрироваться в LadyGo.</Text>
        {adminAccountsError ? <View style={{backgroundColor:'#FFF5E8',borderRadius:13,padding:12,gap:8}}>
          <Text style={{color:'#7A4B18',fontSize:12,fontWeight:'700'}}>Не удалось загрузить список: {adminAccountsError}</Text>
          <TouchableOpacity onPress={loadAdminAccounts} disabled={adminAccountsLoading} style={{alignSelf:'flex-start',backgroundColor:'#E8F4EB',paddingHorizontal:13,paddingVertical:9,borderRadius:10}}>
            <Text style={{color:P.green,fontWeight:'800'}}>{adminAccountsLoading ? 'Загрузка…' : 'Повторить'}</Text>
          </TouchableOpacity>
        </View> : null}
        {!adminAccountsLoading && !adminAccountsError && adminAccounts.length === 0 ? <View style={st.emptyCard}><Text style={st.muted}>Администраторы пока не найдены.</Text></View> : null}
        <TextInput style={st.phoneInput} value={adminEmailDraft} onChangeText={setAdminEmailDraft} placeholder="Email или телефон зарегистрированного пользователя" autoCapitalize="none" keyboardType="default" maxLength={254}/>
        <TouchableOpacity style={st.adminApprove} onPress={()=>changeAdminAccess(adminEmailDraft.trim(),true)}><Text style={st.adminActionText}>Назначить администратором</Text></TouchableOpacity>
        {adminAccounts.map(item=><View key={item.user_id} style={st.adminApplicationCard}>
          <View style={st.rowBetween}><Text style={st.adminApplicantName}>{item.email || 'Аккаунт без email'}</Text><Text style={st.adminStatus}>{item.is_super_admin?'Главный':'Обычный'}</Text></View>
          {item.is_super_admin ? <Text style={st.muted}>Полные права управления. Снять их через панель нельзя.</Text> : <TouchableOpacity style={st.adminReject} onPress={()=>changeAdminAccess(item.email,false)}><Text style={st.adminRejectText}>Снять права администратора</Text></TouchableOpacity>}
        </View>)}
      </>}
      {adminSection==='applications' && <>
        <View style={st.rowBetween}><Text style={st.heading}>Заявки на подключение</Text>{adminLoading&&<ActivityIndicator color={P.green}/>}</View>
        {adminApplicationsError ? <View style={{backgroundColor:'#FFF5E8',borderRadius:13,padding:12,gap:8}}>
          <Text style={{color:'#7A4B18',fontSize:12,fontWeight:'700'}}>Не удалось загрузить заявки: {adminApplicationsError}</Text>
          <TouchableOpacity onPress={loadAdminApplications} disabled={adminLoading} style={{alignSelf:'flex-start',backgroundColor:'#E8F4EB',paddingHorizontal:13,paddingVertical:9,borderRadius:10}}>
            <Text style={{color:P.green,fontWeight:'800'}}>{adminLoading ? 'Загрузка…' : 'Повторить'}</Text>
          </TouchableOpacity>
        </View> : null}
        {adminApplications.length===0 ? <View style={st.emptyCard}><IconTile size={56}><LineIcon name="user" size={25}/></IconTile><Text style={st.heading}>Заявок пока нет</Text><Text style={st.muted}>Новые анкеты кандидатов появятся здесь.</Text></View> :
          adminApplications.map(item=><View key={item.id} style={st.adminApplicationCard}>
            <View style={st.rowBetween}><Text style={st.adminApplicantName}>{item.full_name||'Без имени'}</Text><Text style={[st.adminStatus,item.status==='pending'?st.adminStatusPending:item.status==='approved'?st.adminStatusApproved:st.adminStatusRejected]}>{item.status==='pending'?'На проверке':item.status==='approved'?'Одобрена':'Отклонена'}</Text></View>
            <Text style={st.adminDetail}>Стаж: {item.experience||'Не указан'}</Text>
            <Text style={st.adminDetail}>Автомобиль: {[item.vehicle_make,item.vehicle_model,item.vehicle_color].filter(Boolean).join(' ')||'Не указан'}</Text>
            <Text style={st.adminDetail}>Номер: {item.vehicle_plate||'Не указан'}</Text>
            {item.license_photo_signed_url ? <View style={{gap:6}}><Text style={st.adminDetail}>Водительское удостоверение</Text><Image source={{uri:item.license_photo_signed_url}} style={st.adminCarPhoto} resizeMode="contain"/></View> : item.license_info ? <Text style={st.adminDetail}>Документы: {item.license_info}</Text> : <Text style={st.adminDetail}>Фото водительского удостоверения не приложено</Text>}
            <Text style={st.adminDate}>Подана: {new Date(item.created_at).toLocaleString('ru-RU')}</Text>
            <View style={st.adminPhotoRow}>
              {item.avatar_signed_url?<Image source={{uri:item.avatar_signed_url}} style={st.adminPhoto}/>:null}
              {item.vehicle_photo_signed_url?<Image source={{uri:item.vehicle_photo_signed_url}} style={st.adminCarPhoto}/>:null}
            </View>
            {item.status==='pending' && <View style={st.adminActionRow}>
              <TouchableOpacity style={st.adminApprove} onPress={()=>reviewDriverApplication(item,'approved')}><Text style={st.adminActionText}>✓ Одобрить</Text></TouchableOpacity>
              <TouchableOpacity style={st.adminReject} onPress={()=>reviewDriverApplication(item,'rejected')}><Text style={st.adminRejectText}>Отклонить</Text></TouchableOpacity>
            </View>}
            {(item.review_note||item.admin_note)&&<Text style={st.adminDate}>Комментарий: {item.review_note||item.admin_note}</Text>}
          </View>)}
      </>}
      {adminSection==='drivers' && <>
        <View style={st.rowBetween}><Text style={st.heading}>Водители и их смены</Text><Text style={st.muted}>{adminDrivers.filter(x=>x.is_on_line).length} на линии · {adminDrivers.length} всего</Text></View>
        <Text style={st.muted}>Откройте карточку, чтобы увидеть контакты, фотографии, документы, историю и заработок.</Text>
        {adminDriversError ? <View style={{backgroundColor:'#FFF5E8',borderRadius:13,padding:12,gap:8}}>
          <Text style={{color:'#7A4B18',fontSize:12,fontWeight:'700'}}>Не удалось загрузить водителей: {adminDriversError}</Text>
          <TouchableOpacity onPress={loadAdminDrivers} style={{alignSelf:'flex-start',backgroundColor:'#E8F4EB',paddingHorizontal:13,paddingVertical:9,borderRadius:10}}>
            <Text style={{color:P.green,fontWeight:'800'}}>Повторить</Text>
          </TouchableOpacity>
        </View> : null}
        <View style={st.adminPeriodRow}>
          {[['24h','24 часа'],['7d','Неделя'],['30d','Месяц'],['all','Всё время']].map(([key,label])=><TouchableOpacity key={key} onPress={()=>{setAdminPeriod(key);if(adminSelectedDriverId)loadAdminDriverDetails(adminSelectedDriverId,key);}} style={[st.adminPeriodChip,adminPeriod===key&&st.adminPeriodChipActive]}><Text style={[st.adminPeriodText,adminPeriod===key&&st.adminPeriodTextActive]}>{label}</Text></TouchableOpacity>)}
        </View>
        {adminDrivers.length===0?<View style={st.emptyCard}><Text style={st.heading}>Водителей пока нет</Text></View>:adminDrivers.map(d=>{
          const expanded = adminSelectedDriverId === d.driver_id;
          const detail = adminDriverDetails[d.driver_id] || d;
          const tripState = adminDriverOrders[d.driver_id];
          const driverTrips = tripState?.period === adminPeriod ? tripState.items : [];
          const completedTrips = driverTrips.filter(o=>o.status==='completed');
          const earnings = completedTrips.reduce((sum,o)=>sum+Number(o.price_rub||0),0);
          return <View key={d.driver_id} style={st.adminApplicationCard}>
            <TouchableOpacity activeOpacity={0.8} onPress={()=>{if(expanded){setAdminSelectedDriverId(null);}else{setAdminSelectedDriverId(d.driver_id);loadAdminDriverDetails(d.driver_id,adminPeriod);}}}>
              <View style={st.rowBetween}>
                <Text style={st.adminApplicantName}>{d.display_name||'Водитель LadyGo'}</Text>
                <Text style={[st.adminStatus,d.freeze?st.adminStatusRejected:d.is_on_line?st.adminStatusApproved:st.adminStatusPending]}>{d.freeze?'Заморожен':d.is_on_line?'На линии':'Не на линии'}</Text>
                <Text style={st.adminTabText}>{expanded?'Скрыть ▲':'Открыть профиль ▼'}</Text>
              </View>
              <Text style={st.adminDetail}>{d.phone?'Телефон: '+d.phone:'Телефон не указан'}</Text>
              <Text style={st.adminDetail}>{[d.vehicle_color,d.vehicle_make,d.vehicle_model].filter(Boolean).join(' ')||'Автомобиль не заполнен'} · {d.vehicle_plate||'Госномер не указан'}</Text>
              <Text style={[st.adminDetail,{color:P.green,fontWeight:'800'}]}>{tripState?.period===adminPeriod?`За период: ${fmt(earnings)} · Завершено: ${completedTrips.length} · Всего записей: ${driverTrips.length}`:'История и заработок загрузятся при открытии профиля'}</Text>
            </TouchableOpacity>
            {expanded && <View style={{marginTop:12,gap:11}}>
              <View style={st.adminPhotoRow}>
                {detail.avatar_signed_url?<Image source={{uri:detail.avatar_signed_url}} style={{width:96,height:96,borderRadius:18,backgroundColor:P.pale}}/>:<View style={st.adminPhotoPlaceholder}><Text style={st.muted}>Фото водителя нет</Text></View>}
                {detail.vehicle_photo_signed_url?<Image source={{uri:detail.vehicle_photo_signed_url}} style={{width:150,height:96,borderRadius:14,backgroundColor:P.pale}}/>:<View style={st.adminCarPhotoPlaceholder}><Text style={st.muted}>Фото машины нет</Text></View>}
              </View>
              <Text style={st.adminDetail}>Телефон водителя: {detail.phone||'Не указан'}</Text>
              <Text style={st.adminDetail}>Автомобиль: {[detail.vehicle_make,detail.vehicle_model,detail.vehicle_color].filter(Boolean).join(' ')||'Не указан'}</Text>
              <Text style={st.adminDetail}>Госномер: {detail.vehicle_plate||'Не указан'}</Text>
              <Text style={st.adminDetail}>Опыт: {detail.experience||'Не указан'}</Text>
              {adminDriverDetailsLoading[d.driver_id] ? <ActivityIndicator color={P.green}/> : null}
              {detail.license_photo_signed_url?<View style={{gap:6}}><Text style={st.adminDetail}>Фото водительского удостоверения</Text><Image source={{uri:detail.license_photo_signed_url}} style={{width:'100%',height:190,borderRadius:14,backgroundColor:P.pale}} resizeMode="contain"/></View>:<Text style={st.muted}>Фото прав не найдено в анкете водителя.</Text>}
              <View style={st.adminEarningsCard}>
                <Text style={st.adminEarningsTitle}>Заработок за выбранный период</Text>
                <Text style={st.adminEarningsValue}>{fmt(earnings)}</Text>
                <Text style={st.adminDetail}>Завершённых поездок: {completedTrips.length}</Text>
                <Text style={st.adminDetail}>Отменённых/отклонённых: {driverTrips.filter(o=>['cancelled','declined'].includes(o.status)).length}</Text>
              </View>
              <View style={st.adminActionRow}>
                {d.freeze?<TouchableOpacity style={st.adminApprove} onPress={()=>unfreezeAdminDriver(d)}><Text style={st.adminActionText}>Разморозить</Text></TouchableOpacity>:<TouchableOpacity style={st.adminReject} onPress={()=>freezeAdminDriver(d,24)}><Text style={st.adminRejectText}>Заморозить на 24 часа</Text></TouchableOpacity>}
                <TouchableOpacity style={[st.adminReject,{borderColor:'#E45B32'}]} onPress={()=>removeAdminDriver(d)}><Text style={{color:'#D94B27',fontWeight:'900',fontSize:12}}>Снять с должности</Text></TouchableOpacity>
              </View>
              <Text style={st.adminDetail}>История поездок за период</Text>
              {adminDriverDetailsLoading[d.driver_id] && !tripState ? <Text style={st.muted}>Загружаем историю поездок…</Text> : driverTrips.length===0?<Text style={st.muted}>Поездок за выбранный период нет.</Text>:driverTrips.map(o=><View key={o.id} style={{backgroundColor:P.pale,borderRadius:12,padding:11,gap:5}}>
                <View style={st.rowBetween}><Text style={[st.orderStatus,{color:o.status==='cancelled'?'#E45B32':P.green}]}>{STATUS[o.status]||o.status}</Text><Text style={st.orderDate}>{o.created_at?new Date(o.created_at).toLocaleString('ru-RU'):'Дата не указана'}</Text></View>
                <Text style={st.orderAddress}>● {o.pickup_address||'Место подачи не указано'}</Text><Text style={st.orderAddress}>● {o.destination_address||'Назначение не указано'}</Text>
                <View style={st.rowBetween}><Text style={st.orderPrice}>{o.status==='completed'?fmt(o.price_rub||0):'—'}</Text><Text style={st.muted}>ID: {String(o.id).slice(0,8)}</Text></View>
              </View>)}
            </View>}
          </View>;
        })}
      </>}
      {adminSection==='support' && <>
        <View style={[st.rowBetween, { flexWrap: 'wrap', alignItems: 'flex-start', rowGap: 6 }]}><Text style={[st.heading, { flex: 1, minWidth: 0, flexShrink: 1 }]}>Обращения пользователей</Text><TouchableOpacity style={{ flexShrink: 0, paddingLeft: 8 }} onPress={loadAdminTickets} disabled={adminTicketsLoading}><Text style={st.refreshText}>{adminTicketsLoading ? 'Загрузка…' : 'Обновить'}</Text></TouchableOpacity></View>
        {adminTicketsError ? <View style={{backgroundColor:'#FFF5E8',borderRadius:14,padding:13,gap:8}}>
          <Text style={{color:'#7A4B18',fontSize:13,fontWeight:'700'}}>Не удалось обновить обращения: {adminTicketsError}</Text>
          <TouchableOpacity onPress={loadAdminTickets} disabled={adminTicketsLoading} style={{alignSelf:'flex-start',backgroundColor:'#E8F4EB',paddingHorizontal:14,paddingVertical:9,borderRadius:10}}>
            <Text style={{color:P.green,fontWeight:'800'}}>{adminTicketsLoading ? 'Проверяем доступ…' : 'Повторить загрузку'}</Text>
          </TouchableOpacity>
        </View> : null}
        {adminTicketsLoading && adminTickets.length===0 ? <View style={st.emptyCard}><ActivityIndicator color={P.green}/><Text style={st.muted}>Загружаем обращения…</Text></View> : null}
        {!adminTicketsLoading && !adminTicketsError && adminTickets.length===0 ? <View style={st.emptyCard}><Text style={st.heading}>Обращений пока нет</Text></View> : null}
        {adminTickets.map(ticket=><View key={ticket.id} style={st.adminApplicationCard}>
          <View style={st.rowBetween}><Text style={st.adminApplicantName}>{ticket.subject}</Text><Text style={[st.adminStatus,ticket.status==='open'?st.adminStatusPending:st.adminStatusApproved]}>{ticket.status==='resolved'?'Закрыто':ticket.status==='in_progress'?'В работе':'Открыто'}</Text></View>
          <Text style={st.adminDate}>{new Date(ticket.created_at).toLocaleString('ru-RU')} · ID {String(ticket.user_id).slice(0,8)}</Text>
          <Text style={st.adminDetail}>Телефон отправителя: {ticket.sender_phone || 'Не указан в профиле'}</Text>
          {ticket.sender_name ? <Text style={st.adminDetail}>Пользователь: {ticket.sender_name}</Text> : null}
          {ticket.sender_email ? <Text style={st.adminDetail}>Email: {ticket.sender_email}</Text> : null}
          <Text style={st.adminDetail}>{ticket.message}</Text>
          <TextInput style={[st.phoneInput,{minHeight:72,textAlignVertical:'top'}]} value={adminReplyDrafts[ticket.id] ?? ticket.admin_reply ?? ''} onChangeText={value=>setAdminReplyDrafts(current=>({...current,[ticket.id]:value}))} placeholder="Ответ пользователю…" multiline maxLength={2000}/>
          <TouchableOpacity style={st.adminApprove} onPress={()=>saveSupportReply(ticket)}><Text style={st.adminActionText}>Сохранить ответ и закрыть</Text></TouchableOpacity>
          <TouchableOpacity style={ticket.status==='open'?st.adminReject:st.adminApprove} onPress={()=>setSupportTicketStatus(ticket,ticket.status==='resolved'?'open':'resolved')}><Text style={ticket.status==='open'?st.adminRejectText:st.adminActionText}>{ticket.status==='resolved'?'Открыть снова':'Закрыть без ответа'}</Text></TouchableOpacity>
        </View>)}
      </>}
      {adminSection==='orders' && <>
        <View style={st.rowBetween}><Text style={st.heading}>История всех поездок</Text><Text style={st.muted}>{adminOrders.length} всего</Text></View>
        <View style={st.adminPeriodRow}>{[['24h','24 часа'],['7d','Неделя'],['30d','Месяц'],['all','Всё время']].map(([key,label])=><TouchableOpacity key={key} onPress={()=>setAdminPeriod(key)} style={[st.adminPeriodChip,adminPeriod===key&&st.adminPeriodChipActive]}><Text style={[st.adminPeriodText,adminPeriod===key&&st.adminPeriodTextActive]}>{label}</Text></TouchableOpacity>)}</View>
        {(()=>{const cutoff=adminPeriod==='24h'?Date.now()-86400000:adminPeriod==='7d'?Date.now()-7*86400000:adminPeriod==='30d'?Date.now()-30*86400000:0;const rows=adminOrders.filter(o=>adminPeriod==='all'||new Date(o.completed_at||o.created_at||0).getTime()>=cutoff);const completed=rows.filter(o=>o.status==='completed');const total=completed.reduce((sum,o)=>sum+Number(o.price_rub||0),0);return <View style={st.adminEarningsCard}><Text style={st.adminEarningsTitle}>Общий заработок водителей за период</Text><Text style={st.adminEarningsValue}>{fmt(total)}</Text><Text style={st.adminDetail}>Завершено поездок: {completed.length} · Все записи: {rows.length}</Text></View>})()}
        {adminOrders.length===0?<View style={st.emptyCard}><Text style={st.heading}>Поездок пока нет</Text></View>:adminOrders.filter(o=>{const cutoff=adminPeriod==='24h'?Date.now()-86400000:adminPeriod==='7d'?Date.now()-7*86400000:adminPeriod==='30d'?Date.now()-30*86400000:0;return adminPeriod==='all'||new Date(o.completed_at||o.created_at||0).getTime()>=cutoff;}).map(o=><View key={o.id} style={st.orderCard}>
          <View style={st.rowBetween}><Text style={[st.orderStatus,{color:o.status==='cancelled'?'#E45B32':P.green}]}>{STATUS[o.status]||o.status}</Text><Text style={st.orderDate}>{new Date(o.created_at).toLocaleString('ru-RU')}</Text></View>
          <Text style={st.orderAddress}>● {o.pickup_address||'Место подачи не указано'}</Text>
          <Text style={st.orderAddress}>● {o.destination_address||'Назначение не указано'}</Text>
          <View style={{backgroundColor:P.pale,borderRadius:12,padding:11,marginTop:8,gap:5}}>
            <Text style={st.adminDetail}>Телефон пассажира: {o.passenger_contact_phone || 'Не указан'}</Text>
            <Text style={st.adminDetail}>Водитель: {o.driver_id ? o.driver_full_name : 'Не назначен'}</Text>
            {o.driver_id ? <Text style={st.adminDetail}>Автомобиль: {[o.driver_vehicle_color,o.driver_vehicle_make,o.driver_vehicle_model].filter(Boolean).join(' ')||'Данные не указаны'}</Text> : null}
            {o.driver_id ? <Text style={st.adminDetail}>Госномер: {o.driver_vehicle_plate||'Не указан'}</Text> : null}
          </View>
          <View style={st.rowBetween}><Text style={st.orderPrice}>{o.price_rub?fmt(o.price_rub):o.estimated_price_rub?fmt(o.estimated_price_rub):'Цена не указана'}</Text><Text style={st.muted}>ID: {String(o.id).slice(0,8)}</Text></View>
        </View>)}
      </>}
      </ScrollView>}
    {tab === 'notifications' && <ScrollView contentContainerStyle={st.pageContent}>
      <ScreenHeader eyebrow="Центр событий" title="Уведомления" subtitle="Обновления заказов и ответы поддержки" action={<TouchableOpacity onPress={loadNotifications} disabled={notificationsLoading} style={st.adminRefresh}>{notificationsLoading ? <ActivityIndicator color={P.green}/> : <Text style={st.adminRefreshText}>↻</Text>}</TouchableOpacity>}/>
      {notifications.some(item => !item.read_at) && <TouchableOpacity style={st.markAllRead} onPress={markAllNotificationsRead}><Text style={st.markAllReadText}>Отметить все прочитанными</Text></TouchableOpacity>}
      {notificationsLoading ? <ActivityIndicator color={P.green}/> : notifications.length === 0 ? <View style={st.emptyCard}><IconTile size={56}><LineIcon name="bell" size={25}/></IconTile><Text style={st.heading}>Пока нет уведомлений</Text><Text style={st.muted}>Здесь появятся обновления по заказам и ответы поддержки.</Text></View> : notifications.map(item => <TouchableOpacity key={item.id} activeOpacity={0.8} onPress={() => markNotificationRead(item)} style={[st.notificationCard, !item.read_at && st.notificationUnread]}>
        <View style={st.rowBetween}><Text style={st.notificationTitle}>{item.title || 'Уведомление LadyGo'}</Text>{!item.read_at && <View style={st.notificationUnreadDot}/>}</View>
        <Text style={st.notificationBody}>{item.body || ''}</Text>
        <Text style={st.notificationDate}>{item.created_at ? new Date(item.created_at).toLocaleString('ru-RU') : ''}</Text>
      </TouchableOpacity>)}
      <TouchableOpacity style={st.phoneOrderBtn} onPress={() => setTab('ride')}><Text style={st.phoneOrderText}>Вернуться к поездкам</Text></TouchableOpacity>
    </ScrollView>}
    {Platform.OS !== 'web' && tab === 'driver' && profile?.role === 'driver' && (() => {
      const mine = driverOrders.filter(o => o.driver_id === session.user.id);
      const active = mine.filter(o => ['accepted','arrived','in_progress'].includes(o.status));
      const available = driverOrders.filter(o => o.status === 'new' && !o.driver_id && !o.offer_id);
      const history = mine.filter(o => ['completed','cancelled','declined'].includes(o.status));
      const minePreorders=mine.filter(o=>o.status==='new'&&o.scheduled_at);
      const preorders=[...minePreorders,...availablePreorders.filter(o=>!minePreorders.some(m=>m.id===o.id))];
      const earnings = history.filter(o => o.status === 'completed').reduce((sum,o) => sum + Number(o.price_rub || 0), 0);
      const shown = active.length ? active : driverSection === 'available' ? available
        : driverSection === 'preorders' ? preorders
        : driverSection === 'active' ? active
        : driverSection === 'history' ? history
        : [...active, ...available];
      const tabs = [['overview','Обзор'],['available','Новые'],['preorders','Предзаказы'],['active','Активные'],['history','История']];
      return <StatusScreenBoundary key="driver-workspace" screenLabel="driver-history"><ScrollView contentContainerStyle={st.pageContent} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshCurrentScreen} colors={[P.green]} tintColor={P.green}/> }>
        {active[0] && <View style={st.driverNavigationCard}>
          <View style={st.rowBetween}>
            <View style={{ flex: 1 }}>
              <Text style={st.driverEyebrow}>НАВИГАЦИЯ ВОДИТЕЛЯ</Text>
              <Text style={st.heading}>{active[0].status === 'accepted' ? 'Маршрут к пассажиру' : active[0].status === 'arrived' ? 'Пассажир ожидает' : 'Маршрут поездки'}</Text>
              <Text style={st.muted}>{driverRouteError || (driverRouteInfo ? `${driverRouteInfo.km} км · около ${driverRouteInfo.minutes} мин · ${driverRouteInfo.label}` : 'Строим маршрут…')}</Text>

              {driverRouteError && <TouchableOpacity onPress={() => setDriverRouteRefresh(value => value + 1)} accessibilityRole="button" style={{ minHeight: 48, justifyContent: 'center', alignSelf: 'flex-start', paddingHorizontal: 12 }}>
                <Text style={{ color: P.green, fontWeight: '900' }}>Повторить построение маршрута</Text>
              </TouchableOpacity>}
            </View>
            <TouchableOpacity style={st.driverRefresh} onPress={() => loadDriverOrders()}><Text style={st.driverRefreshText}>↻</Text></TouchableOpacity>
          </View>
          <Text style={st.muted}>{active[0].pickup_address} → {active[0].destination_address}</Text>
          {active[0].status !== 'arrived' && <TouchableOpacity
            style={[st.primaryBtn, { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9 }]}
            accessibilityRole="button"
            accessibilityLabel={active[0].status === 'accepted' ? 'Открыть маршрут к пассажиру в Яндекс Навигаторе' : 'Открыть маршрут поездки в Яндекс Навигаторе'}
            onPress={() => openLadyGoNavigator(active[0], driverLocation)}
          >
            <LineIcon name="navigation" size={19} color="#FFFFFF"/>
            <Text style={st.primaryText}>Открыть в Яндекс Навигаторе</Text>
          </TouchableOpacity>}
        </View>}
        {active[0] && renderTripChat()}
        <ScreenHeader eyebrow="Рабочее пространство" title={active[0] ? "Текущая поездка" : "Панель водителя"} subtitle={active[0] ? "Управление текущим заказом" : "Смена, предложения и автомобиль"} action={<TouchableOpacity style={st.driverRefresh} onPress={loadDriverOrders} disabled={driverLoading}>{driverLoading ? <ActivityIndicator color={P.green}/> : <Text style={st.driverRefreshText}>↻</Text>}</TouchableOpacity>}/>
        {!active[0] && <View style={[st.driverModeHint, { backgroundColor: driverOnline ? '#EAF8F1' : '#F0F6F1', borderColor: driverOnline ? '#B9E5D0' : P.line }]}>
          <View style={st.driverModeIcon}><LineIcon name="car" size={25}/></View>
          <View style={{flex:1}}>
            <Text style={st.driverModeTitle}>{driverOnline ? 'Вы на линии' : 'Вы не на линии'}</Text>
            <Text style={st.driverModeSub}>{driverOnline ? 'Получаем предложения ближайших поездок' : 'Включите режим, чтобы получать заказы'}</Text>
          </View>
          <TouchableOpacity onPress={toggleDriverShift} disabled={driverPresenceLoading || Boolean(driverFreeze && !driverOnline)}
            style={{backgroundColor:driverOnline?'#FFFFFF':driverFreeze?'#E7ECE9':P.green,borderRadius:12,paddingHorizontal:14,paddingVertical:11}}>
            {driverPresenceLoading ? <ActivityIndicator color={driverOnline?P.green:P.white}/> :
              <Text style={{color:driverOnline?P.green:driverFreeze?P.muted:P.white,fontWeight:'900'}}>{driverOnline?'Завершить смену':driverFreeze?'Заблокировано':'Выйти на линию'}</Text>}
          </TouchableOpacity>
        </View>}
        {driverFreeze && <View style={{marginTop:10,padding:14,borderRadius:14,backgroundColor:'#FFF7E8',borderWidth:1,borderColor:'#F0D8A8'}}>
          <Text style={{color:'#805A16',fontWeight:'900',fontSize:14}}>Выход на линию временно ограничен</Text>
          <Text style={{color:'#805A16',fontSize:12,marginTop:5}}>Причина: {driverFreeze.reason || 'Ограничение администратора'}</Text>
          <Text style={{color:'#805A16',fontSize:12,marginTop:3}}>До: {new Date(driverFreeze.expires_at).toLocaleString('ru-RU')}</Text>
        </View>}
        {!active[0] && <>
          <View style={st.adminStats}>
            <MetricCard value={driverOrders.filter(o=>o.offer_id).length} label="Новые предложения" icon={<LineIcon name="navigation" size={16}/>}/>
            <MetricCard value={driverOrders.filter(o=>['accepted','arrived','in_progress'].includes(o.status)).length} label="Активные поездки" icon={<LineIcon name="car" size={16}/>}/>
          </View>
          <View style={{ marginTop:10, padding:16, borderRadius:18, backgroundColor:'#EAF8F1', borderWidth:1, borderColor:'#B9E5D0', flexDirection:'row', alignItems:'center', justifyContent:'space-between', gap:12 }}>
            <View style={{ flex:1, gap:4 }}>
              <Text style={{ color:P.ink, fontSize:12, fontWeight:'900' }}>Заработано за сутки</Text>
              <Text style={{ color:P.muted, fontSize:11 }}>Сброс ежедневно в 00:00 МСК</Text>
            </View>
            <Text style={{ color:P.green, fontSize:24, fontWeight:'900' }}>{fmt(driverEarnings.amount_rub || 0)}</Text>
          </View>
        </>}
        {!active[0] && <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={st.adminTabs} keyboardShouldPersistTaps="handled">
          {tabs.map(([id,label])=><TouchableOpacity key={id} onPress={()=>setDriverSection(id)} style={[st.adminTab,driverSection===id&&st.adminTabActive]}>
            <Text style={[st.adminTabText,driverSection===id&&st.adminTabTextActive]}>{label}</Text>
          </TouchableOpacity>)}
        </ScrollView>}
        {shown.length===0 ? <View style={st.emptyCard}>
          <IconTile size={56}><LineIcon name="car" size={26}/></IconTile>
          <Text style={st.heading}>{driverSection==='available'?'Пока нет предложений':driverSection==='preorders'?'Нет доступных предзаказов':driverSection==='active'?'Нет активных поездок':driverSection==='history'?'История пока пуста':'Ожидаем заказы'}</Text>
          <Text style={st.muted}>{driverOnline?'Когда рядом появится заказ, предложение отобразится здесь.':'Выйдите на линию, чтобы начать получать заказы.'}</Text>
        </View> : shown.map(order=><View key={order.id} style={st.orderCard}>
          <View style={st.rowBetween}>
            <StatusPill label={order.offer_id?'Новое предложение':STATUS[order.status]||order.status} tone={order.offer_id?'warning':order.status==='completed'?'success':'neutral'}/>
            <Text style={st.orderDate}>{order.created_at?new Date(order.created_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}):''}</Text>
          </View>
          <Text style={st.orderAddress}>● {historyText(order.pickup_address, 'Адрес подачи не указан')}</Text>
          <Text style={st.orderAddress}>● {historyText(order.destination_address, 'Адрес назначения не указан')}</Text>
          {!!order.scheduled_at&&<View style={{backgroundColor:'#EEF7F0',borderRadius:11,padding:10,marginTop:5}}><Text style={{color:P.green,fontWeight:'900',fontSize:13}}>ПОДАЧА: {new Date(order.scheduled_at).toLocaleString('ru-RU',{day:'2-digit',month:'long',hour:'2-digit',minute:'2-digit'})}</Text></View>}
          {order.driver_id === session.user.id && order.status === 'completed' && order.price_rub != null && <View style={{ flexDirection:'row', alignItems:'center', justifyContent:'space-between', paddingVertical:9, paddingHorizontal:12, marginTop:5, marginBottom:4, borderRadius:12, backgroundColor:'#E8F5EC' }}><Text style={{ color:P.ink, fontSize:12, fontWeight:'800' }}>Взять с пассажира</Text><Text style={{ color:P.green, fontSize:20, fontWeight:'900' }}>{fmt(order.price_rub)}</Text></View>}
          <Text style={st.muted}>{order.offer_expires_at && historyDate(order.offer_expires_at) ? 'Предложение до ' + new Date(order.offer_expires_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}) : 'ID ' + String(order.id).slice(0,8)}</Text>
          {order.driver_id === session.user.id && ['accepted','arrived','in_progress'].includes(order.status) && <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingVertical: 8, borderTopWidth: 1, borderTopColor: P.line, marginTop: 4 }}>
            <View style={{ flex: 1, gap: 3 }}>
              <Text style={{ color: P.ink, fontWeight: '900', fontSize: 13 }}>{driverPassengerContact?.full_name || 'Пассажир'}</Text>
              <Text style={{ color: P.muted, fontSize: 11 }}>{driverPassengerContact?.phone ? 'Контакт доступен' : 'Контакт пока недоступен'}</Text>
            </View>
            {driverPassengerContact?.phone && <TouchableOpacity onPress={() => Linking.openURL('tel:' + String(driverPassengerContact.phone).replace(/[^+0-9]/g, ''))} style={{ minHeight: 44, paddingHorizontal: 14, borderRadius: 12, backgroundColor: '#E8F5EC', alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: P.green, fontWeight: '900' }}>Позвонить</Text>
            </TouchableOpacity>}
          </View>}
          {order.scheduled_at&&!order.driver_id&&<TouchableOpacity onPress={()=>reservePreorder(order)} disabled={busy} style={[st.primaryBtn,{marginTop:9}]}><Text style={st.primaryText}>Забронировать предзаказ</Text></TouchableOpacity>}
          {order.scheduled_at&&order.driver_id===session.user.id&&order.status==='new'&&<View style={{gap:8,marginTop:9}}><Text style={{color:P.muted,fontSize:11}}>Предзаказ закреплён за вами. Подтвердить выезд можно за час до подачи.</Text><TouchableOpacity onPress={()=>startPreorder(order)} disabled={busy||new Date(order.scheduled_at).getTime()>Date.now()+60*60000} style={[st.primaryBtn,{opacity:new Date(order.scheduled_at).getTime()>Date.now()+60*60000?0.45:1}]}><Text style={st.primaryText}>Подтвердить выезд</Text></TouchableOpacity><TouchableOpacity onPress={()=>releasePreorder(order)} disabled={busy} style={{padding:11,alignItems:'center'}}><Text style={{color:'#C24D35',fontWeight:'900'}}>Отменить бронь</Text></TouchableOpacity></View>}
          {order.offer_id && <View style={{flexDirection:'row',gap:8,marginTop:10}}>
            <TouchableOpacity onPress={()=>acceptDriverOrder(order)} disabled={busy} style={{flex:1,backgroundColor:P.green,borderRadius:12,padding:13,alignItems:'center'}}>
              <Text style={{color:P.white,fontWeight:'900'}}>Принять заказ</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={()=>declineDriverOrder(order)} style={{borderWidth:1,borderColor:P.line,borderRadius:12,padding:13,alignItems:'center'}}>
              <Text style={{color:P.ink,fontWeight:'800'}}>Отказаться</Text>
            </TouchableOpacity>
          </View>}
          {order.status==='accepted' && <TouchableOpacity onPress={()=>updateDriverStatus(order,'arrived')} style={[st.primaryBtn,{width:'100%',alignSelf:'stretch',paddingHorizontal:12}]} accessibilityRole="button" accessibilityLabel="Начать ожидание пассажира"><Text style={[st.primaryText,{fontSize:14,lineHeight:18,flexShrink:1,width:'100%',textAlign:'center'}]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.65}>Начать ожидание</Text></TouchableOpacity>}
          {order.status==='arrived' && <View style={{backgroundColor:'#EAF8F1',borderColor:'#B9E5D0',borderWidth:1,borderRadius:15,padding:14,marginTop:8,gap:7}}>
            <Text style={{color:P.muted,fontSize:11,fontWeight:'900',letterSpacing:0.7}}>ВРЕМЯ ОЖИДАНИЯ ПАССАЖИРА</Text>
            <Text style={{color:P.green,fontSize:34,lineHeight:40,fontWeight:'900',fontVariant:['tabular-nums']}}>{Math.floor(getWaitingMetrics(order.arrived_at,driverWaitingClockNow).seconds/60)}:{String(getWaitingMetrics(order.arrived_at,driverWaitingClockNow).seconds%60).padStart(2,'0')}</Text>
            <Text style={{color:P.muted,fontSize:12}}>Отсчёт идёт каждую секунду. Первые 2 минуты бесплатно.</Text>
            <View style={{height:1,backgroundColor:'#CFE6D7',marginVertical:2}}/>
            <View style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8}}>
              <Text style={{color:P.ink,fontSize:12,fontWeight:'800'}}>Доплата за ожидание</Text>
              <Text style={{color:P.green,fontSize:17,fontWeight:'900'}}>{fmt(getWaitingMetrics(order.arrived_at,driverWaitingClockNow).chargeRub)}</Text>
            </View>
            <Text style={{color:P.muted,fontSize:11}}>После бесплатных 2 минут — 7 ₽ за каждую начатую минуту.</Text>
          </View>}
          {order.status==='arrived' && <TouchableOpacity onPress={()=>updateDriverStatus(order,'in_progress')} style={st.primaryBtn}><Text style={st.primaryText}>Начать поездку</Text></TouchableOpacity>}
          {order.status==='in_progress' && <TouchableOpacity onPress={()=>updateDriverStatus(order,'completed')} style={st.primaryBtn}><Text style={st.primaryText}>Завершить поездку</Text></TouchableOpacity>}
        </View>)}
        {!active[0] && <><View style={st.vehicleEditorCard}>
          <View style={st.rowBetween}><Text style={st.heading}>Фото водителя</Text><Text style={st.vehicleEditorHint}>Для карточки поездки</Text></View>
          <View style={st.driverPhotoEditorRow}>
            {driverPhotoPreview ? <Image source={{ uri: driverPhotoPreview }} style={st.driverPhotoPreview} /> : <View style={st.driverPhotoPlaceholder}><LineIcon name="user" size={30}/></View>}
            <View style={{ flex: 1, gap: 8 }}>
              <Text style={st.vehicleEditorHint}>Пассажир увидит это фото вместе с именем и рейтингом водителя</Text>
              <TouchableOpacity style={st.vehiclePhotoButton} onPress={chooseDriverPhoto} disabled={driverPhotoUploading}>
                {driverPhotoUploading ? <ActivityIndicator color={P.green}/> : <Text style={st.vehiclePhotoButtonText}>{driverPhotoPreview ? 'Изменить фото водителя' : 'Добавить фото водителя'}</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
        <View style={st.vehicleEditorCard}>
          <View style={st.rowBetween}><Text style={st.heading}>Мой автомобиль</Text><Text style={st.vehicleEditorHint}>Данные для пассажира</Text></View>
          {vehiclePhotoPreview ? <Image source={{ uri: vehiclePhotoPreview }} style={st.vehiclePhotoPreview} resizeMode="cover" /> : <View style={st.vehiclePhotoPlaceholder}><LineIcon name="car" size={30}/><Text style={st.vehiclePhotoPlaceholderText}>Добавь фото своего автомобиля</Text></View>}
          <TouchableOpacity style={st.vehiclePhotoButton} onPress={chooseVehiclePhoto} disabled={vehicleUploading}>
            {vehicleUploading ? <ActivityIndicator color={P.green}/> : <Text style={st.vehiclePhotoButtonText}>{vehiclePhotoPreview ? 'Изменить фото машины' : 'Добавить фото машины'}</Text>}
          </TouchableOpacity>
          <TextInput style={st.phoneInput} value={vehicleForm.display_name} onChangeText={v=>setVehicleForm(p=>({...p,display_name:v}))} placeholder="Имя водителя (как увидит пассажир)" maxLength={120}/>
          <View style={st.vehicleInputRow}>
            <TextInput style={[st.phoneInput,{flex:1}]} value={vehicleForm.vehicle_make} onChangeText={v=>setVehicleForm(p=>({...p,vehicle_make:v}))} placeholder="Марка (например, Kia)" maxLength={60}/>
            <TextInput style={[st.phoneInput,{flex:1}]} value={vehicleForm.vehicle_model} onChangeText={v=>setVehicleForm(p=>({...p,vehicle_model:v}))} placeholder="Модель" maxLength={60}/>
          </View>
          <View style={st.vehicleInputRow}>
            <TextInput style={[st.phoneInput,{flex:1}]} value={vehicleForm.vehicle_color} onChangeText={v=>setVehicleForm(p=>({...p,vehicle_color:v}))} placeholder="Цвет" maxLength={40}/>
          </View>
          <TextInput style={st.phoneInput} value={vehicleForm.vehicle_plate} onChangeText={v=>setVehicleForm(p=>({...p,vehicle_plate:v.toUpperCase()}))} placeholder="Государственный номер" maxLength={24} autoCapitalize="characters"/>
          <TouchableOpacity style={st.vehicleSaveButton} onPress={saveVehicleProfile} disabled={vehicleSaving || vehicleUploading}>
            {vehicleSaving ? <ActivityIndicator color={P.white}/> : <Text style={st.vehicleSaveText}>Сохранить данные автомобиля</Text>}
          </TouchableOpacity>
        </View>
        <Text style={st.footnote}>Заказы поступают только одобренным водителям, находящимся на линии и передающим актуальную геопозицию.</Text></>}
      </ScrollView></StatusScreenBoundary>;
    })()}
    {tab === 'history' && (profile?.role === 'passenger' || profile?.role === 'driver' || profile?.role === 'admin' || profile?.is_super_admin) && <StatusScreenBoundary key="shared-history-safe" screenLabel="shared-history">
      <ScrollView contentContainerStyle={[st.pageContent,{flexGrow:1}]} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={profile?.role === 'driver' ? loadDriverOrders : profile?.role === 'passenger' ? loadOrders : loadAdminOrders} colors={[P.green]} tintColor={P.green}/>}>
        <View style={{gap:5,marginBottom:14}}>
          <Text style={{color:P.green,fontSize:11,fontWeight:'900',letterSpacing:1}}>ПОЕЗДКИ LADYGO</Text>
          <Text style={{color:P.ink,fontSize:26,fontWeight:'900'}}>История</Text>
          <Text style={{color:P.muted,fontSize:12}}>Завершённые и отменённые поездки</Text>
        </View>
        <View style={{flexDirection:'row',gap:8,marginTop:8,marginBottom:14}}>
          {[['all','Все'],['completed','Завершённые'],['cancelled','Отменённые']].map(([id,label])=><TouchableOpacity key={id} onPress={()=>setHistoryFilter(id)} style={{flex:1,minHeight:42,paddingHorizontal:8,borderRadius:12,alignItems:'center',justifyContent:'center',backgroundColor:historyFilter===id?P.green:'#FFFFFF',borderWidth:1,borderColor:historyFilter===id?P.green:P.line}}>
            <Text style={{fontSize:12,fontWeight:'800',color:historyFilter===id?'#FFFFFF':P.ink}}>{label}</Text>
          </TouchableOpacity>)}
        </View>
        {visibleHistoryRows.length ? visibleHistoryRows.map(item => {
          const created = item.created_at ? new Date(item.created_at) : null;
          const dateLabel = created && Number.isFinite(created.getTime()) ? created.toLocaleString('ru-RU',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : 'Дата не указана';
          return <View key={String(item.id)} style={[st.orderCard,{gap:7}]}>
            <View style={st.rowBetween}>
              <Text style={{color:item.status==='completed'?P.green:item.status==='cancelled'?'#E45B32':'#68766D',fontSize:12,fontWeight:'900'}}>{STATUS[item.status] || 'Поездка'}</Text>
              <Text style={st.orderDate}>{dateLabel}</Text>
            </View>
            <Text style={st.orderAddress}>● {historyText(item.pickup_address,'Адрес подачи не указан')}</Text>
            <Text style={st.orderAddress}>● {historyText(item.destination_address,'Адрес назначения не указан')}</Text>
            {(profile?.role === 'driver' || profile?.role === 'passenger') && item.status === 'completed' && item.price_rub != null && <Text style={{color:P.green,fontWeight:'900',fontSize:18,marginTop:5}}>{fmt(item.price_rub)}</Text>}
          </View>;
        }) : <View style={[st.emptyCard,{marginTop:4,alignItems:'center',gap:10}]}>
          <Text style={{color:P.green,fontSize:28,fontWeight:'900'}}>—</Text>
          <Text style={st.heading}>{historyFilter==='completed'?'Завершённых поездок пока нет':historyFilter==='cancelled'?'Отменённых поездок пока нет':'История пока пуста'}</Text>
          <Text style={[st.muted,{textAlign:'center'}]}>История доступна даже без заказов. Когда появятся поездки, они отобразятся здесь автоматически.</Text>
        </View>}
      </ScrollView>
    </StatusScreenBoundary>}
    {Platform.OS !== 'web' && tab === 'apply' && profile?.role === 'passenger' && <ScrollView contentContainerStyle={st.pageContent} keyboardShouldPersistTaps="handled">
      <ScreenHeader eyebrow="Подключение к LadyGo" title="Анкета водителя" subtitle="Заполни данные — администратор проверит заявку"/>
      <SurfaceCard style={st.formSurface}>
      <Text style={st.formIntro}>Заполни поля по порядку. Звёздочкой отмечены обязательные данные. После отправки заявку проверит администратор.</Text>
      <Text style={st.formLabel}>ФИО полностью *</Text>
      <TextInput style={st.authInput} placeholder="Например: Иванов Иван Иванович" placeholderTextColor="#8A8377" value={application.full_name} onChangeText={v=>setApplication(p=>({...p,full_name:v}))} autoCapitalize="words" returnKeyType="next"/>
      <Text style={st.formLabel}>Номер телефона *</Text>
      <TextInput style={st.authInput} placeholder="+7 999 123-45-67" placeholderTextColor="#8A8377" keyboardType="phone-pad" value={application.phone} onChangeText={v=>setApplication(p=>({...p,phone:v}))}/>
      <Text style={st.formLabel}>Стаж вождения</Text>
      <TextInput style={st.authInput} placeholder="Например: 5 лет" placeholderTextColor="#8A8377" value={application.experience} onChangeText={v=>setApplication(p=>({...p,experience:v}))}/>
      <Text style={st.sectionTitle}>Автомобиль</Text>
      <Text style={st.formLabel}>Марка автомобиля *</Text>
      <TextInput style={st.authInput} placeholder="Например: Kia" placeholderTextColor="#8A8377" value={application.vehicle_make} onChangeText={v=>setApplication(p=>({...p,vehicle_make:v}))}/>
      <Text style={st.formLabel}>Модель автомобиля *</Text>
      <TextInput style={st.authInput} placeholder="Например: Rio" placeholderTextColor="#8A8377" value={application.vehicle_model} onChangeText={v=>setApplication(p=>({...p,vehicle_model:v}))}/>
      <Text style={st.formLabel}>Цвет автомобиля</Text>
      <TextInput style={st.authInput} placeholder="Например: белый" placeholderTextColor="#8A8377" value={application.vehicle_color} onChangeText={v=>setApplication(p=>({...p,vehicle_color:v}))}/>
      <Text style={st.formLabel}>Государственный номер</Text>
      <TextInput style={st.authInput} placeholder="Например: А123ВС 26" placeholderTextColor="#8A8377" value={application.vehicle_plate} onChangeText={v=>setApplication(p=>({...p,vehicle_plate:v.toUpperCase()}))} autoCapitalize="characters"/>
      <Text style={st.sectionTitle}>Фотографии</Text>
      <View style={st.adminPhotoRow}>
        <TouchableOpacity style={st.applicationPhotoButton} onPress={()=>uploadApplicationPhoto('avatar')}><Text style={st.applicationPhotoText}>{applicationAvatar?'✓ Фото профиля добавлено':'+ Сделать фото профиля'}</Text></TouchableOpacity>
        <TouchableOpacity style={st.applicationPhotoButton} onPress={()=>uploadApplicationPhoto('vehicle')}><Text style={st.applicationPhotoText}>{applicationVehiclePhoto?'✓ Фото машины добавлено':'+ Сфотографировать машину'}</Text></TouchableOpacity>
        <TouchableOpacity style={st.applicationPhotoButton} onPress={()=>uploadApplicationPhoto('license')}><Text style={st.applicationPhotoText}>{applicationLicensePhoto?'✓ Фото водительского удостоверения добавлено':'+ Сфотографировать водительское удостоверение'}</Text></TouchableOpacity>
      </View>
      <TouchableOpacity style={st.adultConfirm} onPress={()=>setApplicationAdult(v=>!v)}><Text style={st.adultConfirmText}>{applicationAdult?'☑':'□'} Мне исполнилось 18 лет</Text></TouchableOpacity>
      <TouchableOpacity style={[st.primaryBtn,(!applicationAdult||applicationSaving)&&st.disabled]} onPress={submitDriverApplication} disabled={!applicationAdult||applicationSaving}>
        {applicationSaving?<ActivityIndicator color={P.white}/>:<Text style={st.primaryText}>Отправить анкету</Text>}
      </TouchableOpacity>
      </SurfaceCard>
      <Text style={st.footnote}>К работе допускаются только совершеннолетние кандидаты после проверки документов администратором.</Text>
    </ScrollView>}
    {tab === 'settings' && <ScrollView contentContainerStyle={st.pageContent}>
      <ScreenHeader eyebrow="Настройки LadyGo" title="Настройки" subtitle="Разрешения и работа приложения на этом устройстве" action={<View style={{flexDirection:'row',gap:7}}><TouchableOpacity style={st.adminRefresh} onPress={() => setTab('profile')}><Text style={st.adminRefreshText}>‹</Text></TouchableOpacity><TouchableOpacity style={st.adminRefresh} onPress={() => setSettingsRefresh(value => value + 1)} disabled={settingsLoading}>{settingsLoading ? <ActivityIndicator color={P.green}/> : <Text style={st.adminRefreshText}>↻</Text>}</TouchableOpacity></View>}/>
      {settingsLoading && <ActivityIndicator color={P.green}/>}
      <SurfaceCard style={st.settingsCard}>
        <View style={st.settingsRow}>
          <IconTile><LineIcon name="bell" size={22}/></IconTile>
          <View style={{flex:1,minWidth:0,gap:3}}>
            <Text style={st.settingsTitle}>Уведомления</Text>
            <Text style={st.settingsDescription}>Новые заказы, назначение водителя и ответы поддержки</Text>
          </View>
          <StatusPill label={appSettings.notifications === 'granted' ? 'Включены' : appSettings.notifications === 'denied' ? 'Запрещены' : 'Не настроены'} tone={appSettings.notifications === 'granted' ? 'success' : appSettings.notifications === 'denied' ? 'warning' : 'neutral'}/>
        </View>
        <TouchableOpacity style={st.settingsAction} onPress={requestNotificationPermission}><Text style={st.settingsActionText}>{appSettings.notifications === 'granted' ? 'Проверить разрешение' : 'Разрешить уведомления'}</Text></TouchableOpacity>
      </SurfaceCard>
      <SurfaceCard style={st.settingsCard}>
        <View style={st.settingsRow}>
          <IconTile><LineIcon name="navigation" size={22}/></IconTile>
          <View style={{flex:1,minWidth:0,gap:3}}>
            <Text style={st.settingsTitle}>Местоположение</Text>
            <Text style={st.settingsDescription}>Подача автомобиля, карта и сопровождение поездки</Text>
          </View>
          <StatusPill label={appSettings.location === 'granted' ? 'Разрешено' : appSettings.location === 'denied' ? 'Запрещено' : 'Не настроено'} tone={appSettings.location === 'granted' ? 'success' : appSettings.location === 'denied' ? 'warning' : 'neutral'}/>
        </View>
        <TouchableOpacity style={st.settingsAction} onPress={requestLocationPermission}><Text style={st.settingsActionText}>{appSettings.location === 'granted' ? 'Проверить разрешение' : 'Разрешить геолокацию'}</Text></TouchableOpacity>
      </SurfaceCard>
      {Platform.OS !== 'web' && <SurfaceCard style={st.settingsCard}>
        <View style={st.settingsRow}>
          <IconTile><LineIcon name="user" size={22}/></IconTile>
          <View style={{flex:1,minWidth:0,gap:3}}>
            <Text style={st.settingsTitle}>Камера</Text>
            <Text style={st.settingsDescription}>Используется только по нажатию «Сделать фото» в анкете водителя</Text>
          </View>
          <StatusPill label={appSettings.camera === 'granted' ? 'Разрешено' : appSettings.camera === 'denied' ? 'Запрещено' : 'По запросу'} tone={appSettings.camera === 'granted' ? 'success' : appSettings.camera === 'denied' ? 'warning' : 'neutral'}/>
        </View>
        <Text style={st.settingsDescription}>Камера не запрашивается автоматически. Разрешение появится при первом создании фото.</Text>
      </SurfaceCard>}
      <SurfaceCard style={st.settingsCard}>
        <Text style={st.settingsTitle}>Сведения о приложении</Text>
        <View style={st.rowBetween}><Text style={st.settingsDescription}>Версия</Text><Text style={st.settingsValue}>{Constants.expoConfig?.version || Constants.nativeApplicationVersion || '—'}</Text></View>
        <View style={st.rowBetween}><Text style={st.settingsDescription}>Картографический сервис</Text><Text style={st.settingsValue}>Яндекс Карты</Text></View>
        <View style={st.rowBetween}><Text style={st.settingsDescription}>Регион сервиса</Text><Text style={st.settingsValue}>Кавказ</Text></View>
        <TouchableOpacity style={st.settingsAction} onPress={() => Platform.OS === 'web' ? Alert.alert('Настройки браузера', 'Измените разрешение геолокации или уведомлений через настройки сайта в адресной строке браузера.') : Linking.openSettings()}><Text style={st.settingsActionText}>Открыть системные настройки LadyGo</Text></TouchableOpacity>
      </SurfaceCard>
    </ScrollView>}
    {tab === 'support' && <ScrollView contentContainerStyle={st.pageContent} keyboardShouldPersistTaps="handled">
      <ScreenHeader eyebrow="Мы на связи" title="Поддержка" subtitle="Опиши вопрос — обращение попадёт в систему"/>
      <SurfaceCard style={st.formSurface}>
        <Text style={st.formLabel}>Позвонить в поддержку</Text>
        <Text style={st.formIntro}>Выберите номер для прямого звонка в службу поддержки LadyGo.</Text>
        <TouchableOpacity style={[st.primaryBtn, { marginBottom: 8 }]} onPress={() => Linking.openURL('tel:+79911121227').catch(() => Alert.alert('Не удалось позвонить', 'Проверьте доступность телефонного приложения.'))}><Text style={st.primaryText}>Позвонить в поддержку · +7 991 112-12-27</Text></TouchableOpacity>
        <TouchableOpacity style={[st.primaryBtn, { marginBottom: 10 }]} onPress={() => Linking.openURL('tel:+79287654333').catch(() => Alert.alert('Не удалось позвонить', 'Проверьте доступность телефонного приложения.'))}><Text style={st.primaryText}>Позвонить в поддержку · +7 928 765-43-33</Text></TouchableOpacity>
      <Text style={st.formIntro}>Сначала укажи тему, затем подробно опиши вопрос. Обращение сохранится в системе и будет доступно администратору.</Text>
      <Text style={st.formLabel}>Тема обращения</Text>
      <TextInput style={st.authInput} value={supportSubject} onChangeText={setSupportSubject} placeholder="Например: Не могу войти в аккаунт" placeholderTextColor="#8A8377" maxLength={120} returnKeyType="next"/>
      <Text style={st.formLabel}>Описание проблемы</Text>
      <TextInput style={[st.authInput,st.formMultiline]} value={supportMessage} onChangeText={setSupportMessage} placeholder="Что произошло? На каком экране? Что показывает приложение? Укажи шаги, после которых возникла ошибка." placeholderTextColor="#8A8377" multiline maxLength={4000}/>
      <TouchableOpacity style={[st.primaryBtn, supportSending&&st.disabled]} onPress={submitSupportTicket} disabled={supportSending}>{supportSending?<ActivityIndicator color={P.white}/>:<Text style={st.primaryText}>Отправить обращение</Text>}</TouchableOpacity>
      </SurfaceCard>
      <SectionHeader title="Мои обращения" subtitle="История запросов и ответов команды" action={<TouchableOpacity onPress={loadMyTickets}><Text style={st.refreshText}>Обновить</Text></TouchableOpacity>}/>
      {myTickets.length === 0 ? <View style={st.emptyCard}><IconTile size={54}><LineIcon name="chat" size={25}/></IconTile><Text style={st.heading}>Обращений пока нет</Text><Text style={st.muted}>Отправь вопрос через форму выше — ответ появится здесь.</Text></View> : myTickets.map(ticket=><View key={ticket.id} style={st.adminApplicationCard}>
        <View style={st.rowBetween}><Text style={st.adminApplicantName}>{ticket.subject}</Text><Text style={[st.adminStatus,ticket.status==='open'?st.adminStatusPending:st.adminStatusApproved]}>{ticket.status==='open'?'Открыто':'Закрыто'}</Text></View>
        <Text style={st.adminDate}>{new Date(ticket.created_at).toLocaleString('ru-RU')}</Text>
        <Text style={st.adminDetail}>{ticket.message}</Text>
        {ticket.admin_reply ? <Text style={st.adminDetail}>Ответ поддержки: {ticket.admin_reply}</Text> : <Text style={st.muted}>Ожидает ответа</Text>}
      </View>)}
    </ScrollView>}
    {tab === 'profile' && <ScrollView contentContainerStyle={st.pageContent}><ScreenHeader eyebrow="Личный кабинет" title="Профиль" subtitle="Данные аккаунта и настройки сервиса"/>
      <SurfaceCard style={st.profileCard}><View style={st.profileAvatar}><Text style={st.profileAvatarText}>{(profile?.phone || profile?.email || 'L').slice(0,1).toUpperCase()}</Text></View><Text style={st.heading}>{profile?.phone || profile?.email || 'Аккаунт LadyGo'}</Text><StatusPill label={profile?.role === 'driver' ? 'Водитель' : (profile?.role === 'admin' || profile?.is_super_admin) ? 'Администратор' : 'Пассажир'} tone="success"/></SurfaceCard>
      <TouchableOpacity style={st.profileRow} onPress={() => { setTab(profile?.role === 'passenger' ? 'history' : 'orders'); if (profile?.role === 'passenger') loadOrders(); else loadDriverOrders(); }}><View style={st.profileRowIcon}><LineIcon name="clock" size={22}/></View><Text style={st.profileRowText}>История поездок</Text><Text style={st.chevron}>›</Text></TouchableOpacity>
      <TouchableOpacity style={st.profileRow} onPress={() => { setSearchField('pickup'); }}><View style={st.profileRowIcon}><LineIcon name="pin" size={22}/></View><Text style={st.profileRowText}>Избранные адреса</Text><Text style={st.chevron}>›</Text></TouchableOpacity>
      <TouchableOpacity style={st.profileRow} onPress={() => setTab('settings')}><View style={st.profileRowIcon}><LineIcon name="gear" size={22}/></View><View style={{flex:1}}><Text style={st.profileRowText}>Настройки приложения</Text><Text style={st.muted}>Разрешения, уведомления и доступ к геолокации</Text></View><Text style={st.chevron}>›</Text></TouchableOpacity>
      {(profile?.role === 'admin' || profile?.is_super_admin) && <TouchableOpacity style={st.profileRow} onPress={() => { setTab('admin'); loadAdminApplications(); loadAdminAccounts(); }}><View style={st.profileRowIcon}><LineIcon name="gear" size={22}/></View><Text style={st.profileRowText}>Панель администратора</Text><Text style={st.chevron}>›</Text></TouchableOpacity>}
      {Platform.OS !== 'web' && profile?.role === 'passenger' && (myApplication?.status === 'pending'
        ? <View style={st.applicationStatusCard}><Text style={st.applicationStatusTitle}>Заявка водителя на проверке</Text><Text style={st.muted}>Повторно отправлять анкету не нужно. Администратор рассмотрит её и обновит статус здесь.</Text></View>
        : <TouchableOpacity style={st.profileRow} onPress={() => setTab('apply')}><View style={st.profileRowIcon}><LineIcon name="car" size={22}/></View><View style={{flex:1}}><Text style={st.profileRowText}>{myApplication?.status === 'rejected' ? 'Подать заявку водителя повторно' : 'Стать водителем LadyGo'}</Text><Text style={st.muted}>{myApplication?.status === 'rejected' ? (myApplication.review_note || myApplication.admin_note || 'Можно отправить новую заявку') : 'Подключиться к сервису и принимать заказы'}</Text></View><Text style={st.chevron}>›</Text></TouchableOpacity>)}

      <TouchableOpacity style={st.profileRow} onPress={() => { setTab('support'); loadMyTickets(); }}><View style={st.profileRowIcon}><LineIcon name="support" size={22}/></View><Text style={st.profileRowText}>Поддержка и обращения</Text><Text style={st.chevron}>›</Text></TouchableOpacity>
      <TouchableOpacity style={[st.logout, signingOut && st.disabled]} onPress={signOut} disabled={signingOut} accessibilityRole="button"><Text style={st.logoutText}>{signingOut ? 'Выходим из аккаунта…' : 'Выйти из аккаунта'}</Text></TouchableOpacity>
      <Text style={st.footnote}>LadyGo · версия {Constants.expoConfig?.version || Constants.nativeApplicationVersion || '—'}</Text>
    </ScrollView>}
    <View style={st.bottomNav}>
      {(profile?.role === 'driver'
        ? [
            ['driver','car','Заказы',() => { setTab('driver'); loadDriverOrders(); }],
            ['history','clock','История',() => { setHistoryFilter('all'); setTab('history'); loadDriverOrders(); }],
            ['notifications','bell','Уведомления',() => { setTab('notifications'); loadNotifications(); }],
            ['support','chat','Поддержка',() => { setTab('support'); loadMyTickets(); }],
            ['profile','user','Профиль',() => setTab('profile')]
          ]
        : (profile?.role === 'admin' || profile?.is_super_admin)
          ? [
              ['admin','gear','Панель',() => { setTab('admin'); loadAdminApplications(); loadAdminAccounts(); }],
              ['history','clock','История',() => { setHistoryFilter('all'); setTab('history'); loadAdminOrders(); }],
              ['notifications','bell','Уведомления',() => { setTab('notifications'); loadNotifications(); }],
              ['support','chat','Поддержка',() => { setTab('support'); loadMyTickets(); }],
              ['profile','user','Профиль',() => setTab('profile')]
            ]
          : passengerHasActiveTrip
            ? [
                ['orders','car','Поездка',() => setTab('orders')],
                ['history','clock','История',() => { setHistoryFilter('all'); setTab('history'); loadOrders(); }],
                ['notifications','bell','Уведомления',() => { setTab('notifications'); loadNotifications(); }],
                ['support','chat','Поддержка',() => { setTab('support'); loadMyTickets(); }],
                ['profile','user','Профиль',() => setTab('profile')]
              ]
            : [
                ['ride','pin','Заказать',() => setTab('ride')],
                ['history','clock','История',() => { setHistoryFilter('all'); setTab('history'); void loadOrders(); }],
                ['notifications','bell','Уведомления',() => { setTab('notifications'); loadNotifications(); }],
                ['support','chat','Поддержка',() => { setTab('support'); loadMyTickets(); }],
                ['profile','user','Профиль',() => setTab('profile')]
              ]
      ).map(([id,icon,label,action]) => {
        const selected = tab === id || (id === 'ride' && tab === 'orders' && activeOrder && ['new','accepted','arrived','in_progress'].includes(activeOrder.status));
        return <TouchableOpacity key={id} style={st.navItem} onPress={action} accessibilityRole="button" accessibilityState={{ selected }}>
          <View style={[st.navIcon, selected && st.navIconActive]}><LineIcon name={icon} size={22} color={selected ? P.green : '#87938A'}/></View>
          <Text style={[st.navLabel, selected && st.navActive]} numberOfLines={1}>{label}</Text>
        </TouchableOpacity>;
      })}
    </View>
    {incomingOffer && profile?.role === 'driver' && <View style={st.offerOverlay}>
      <View style={st.offerCard}>
        <View style={st.offerTopRow}>
          <View style={{flex:1}}>
            <Text style={st.offerEyebrow}>LADYGO · НОВОЕ ПРЕДЛОЖЕНИЕ</Text>
            <Text style={st.offerTitle}>Новый заказ</Text>
          </View>
          <View style={st.offerTimer}>
            <Text style={st.offerTimerNumber}>{offerSecondsLeft}</Text>
            <Text style={st.offerTimerCaption}>секунд</Text>
          </View>
        </View>
        <View style={st.offerRouteRow}>
          <View style={st.offerRouteRail}><View style={st.offerRouteDot}/><View style={st.offerRouteLine}/><View style={st.offerRouteDotEnd}/></View>
          <View style={{flex:1,gap:12}}>
            <View><Text style={st.offerRouteLabel}>ОТКУДА</Text><Text style={st.offerAddress}>{incomingOffer.pickup_address || 'Адрес подачи не указан'}</Text></View>
            <View><Text style={st.offerRouteLabel}>КУДА</Text><Text style={st.offerAddress}>{incomingOffer.destination_address || 'Адрес назначения не указан'}</Text></View>
          </View>
        </View>
        <Text style={st.offerSwipeHint}>Проведите зелёную кнопку вправо, чтобы принять</Text>
        <View style={st.offerSliderTrack}>
          <Text style={st.offerSliderText}>ПРИНЯТЬ ЗАКАЗ</Text>
          <Animated.View {...offerPanResponder.panHandlers} style={[st.offerSliderThumb,{transform:[{translateX:offerSlideX}]}]}>
            <Text style={st.offerSliderArrow}>›</Text>
          </Animated.View>
        </View>
        <TouchableOpacity style={st.offerDeclineButton} onPress={()=>declineDriverOrder(incomingOffer)}>
          <Text style={st.offerDeclineText}>Отклонить заказ</Text>
        </TouchableOpacity>
      </View>
    </View>}
      {searchOverlay}
</SafeAreaView>;
}

const IS_NARROW_SCREEN = Dimensions.get('window').width < 370;

const st = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F5F7F6' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, backgroundColor: '#F5F7F6' },
  updateGate: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, paddingVertical: 28, backgroundColor: '#F3F7F4' },
  updateCard: { width: '100%', maxWidth: 430, alignItems: 'center', paddingHorizontal: 25, paddingVertical: 30, borderRadius: 28, borderWidth: 1, borderColor: '#DCE9DF', backgroundColor: '#FFFFFF', gap: 13, elevation: 10, shadowColor: '#173A27', shadowOpacity: 0.12, shadowRadius: 25, shadowOffset: { width: 0, height: 10 } },
  updateIcon: { width: 68, height: 68, borderRadius: 23, alignItems: 'center', justifyContent: 'center', backgroundColor: '#E8F5EC' },
  updateIconText: { color: '#13834B', fontSize: 43, lineHeight: 50, fontWeight: '700' },
  updateEyebrow: { color: '#13834B', fontSize: 10, letterSpacing: 1.2, fontWeight: '900', textAlign: 'center' },
  updateTitle: { color: '#183D2A', fontSize: 25, lineHeight: 31, fontWeight: '900', textAlign: 'center' },
  updateMessage: { color: '#65736A', fontSize: 14, lineHeight: 21, fontWeight: '600', textAlign: 'center' },
  updateButton: { width: '100%', minHeight: 54, alignItems: 'center', justifyContent: 'center', marginTop: 6, borderRadius: 16, backgroundColor: '#13834B' },
  updateButtonText: { color: '#FFFFFF', fontSize: 16, fontWeight: '900' },
  updateFootnote: { color: '#89958D', fontSize: 11, lineHeight: 16, textAlign: 'center' },
  auth: { flex: 1, backgroundColor: '#F5F7F6' },
  authKeyboard: { flex: 1 },
  authScroll: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 22, paddingVertical: 24 },
  authLogo: { alignItems: 'center', marginBottom: 22 },
  authBrandMark: { width: 76, height: 76, borderRadius: 24, marginBottom: 10, backgroundColor: '#13834B', alignItems: 'center', justifyContent: 'center' },
  authBrandMarkText: { color: '#FFFFFF', fontSize: 44, fontWeight: '900', letterSpacing: -2 },
  authBrandPill: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 13, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 20, backgroundColor: '#E8F5EC' },
  authBrandDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: P.green },
  authBrandPillText: { color: P.green, fontSize: 9, lineHeight: 13, fontWeight: '900', letterSpacing: 0.9 },
  logo: { color: P.green, fontSize: 48, fontWeight: '900', letterSpacing: -2.6 },
  tagline: { color: P.muted, fontSize: 14, lineHeight: 20, marginTop: 6, fontWeight: '600', letterSpacing: 0.2 },
  authCard: { gap: 15, backgroundColor: P.white, borderRadius: 24, padding: 21, borderWidth: 1, borderColor: '#E3EAE5', shadowColor: '#173A27', shadowOpacity: 0.045, shadowRadius: 18, shadowOffset: { width: 0, height: 7 }, elevation: 2 },
  heading: { color: P.ink, fontSize: 22, lineHeight: 29, fontWeight: '900', letterSpacing: -0.45, flexShrink: 1 },
  authInput: { borderWidth: 1, borderColor: '#DDE7E0', borderRadius: 13, paddingHorizontal: 13, paddingVertical: 11, minHeight: 50, fontSize: 15, color: P.ink, backgroundColor: '#FFFFFF' },
  formIntro: { color: P.muted, fontSize: 14, lineHeight: 22, marginBottom: 6 },
  formSurface: { padding: 14, gap: 9, borderRadius: 19, borderColor: '#E1EAE4' },
  settingsCard: { padding: 18, gap: 14, borderRadius: 22 },
  settingsRow: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  settingsTitle: { color: P.ink, fontSize: 15, lineHeight: 20, fontWeight: '900' },
  settingsDescription: { color: P.muted, fontSize: 11, lineHeight: 16, flexShrink: 1 },
  settingsValue: { color: P.ink, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  settingsAction: { minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: '#DCE8E0', backgroundColor: '#F3F8F4', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 },
  settingsActionText: { color: P.green, fontSize: 12, fontWeight: '900' },
  formLabel: { color: P.ink, fontSize: 15, fontWeight: '800', marginTop: 8, marginBottom: 0 },
  formMultiline: { minHeight: 148, textAlignVertical: 'top', paddingTop: 16 },
  markAllRead: { alignSelf: 'flex-end', paddingVertical: 8, paddingHorizontal: 4 },
  markAllReadText: { color: P.green, fontWeight: '800', fontSize: 13 },
  notificationCard: { borderWidth: 1, borderColor: '#E1EAE4', borderRadius: 21, padding: 17, backgroundColor: '#FFFFFF', gap: 10, shadowColor: '#14251B', shadowOpacity: 0.04, shadowRadius: 11, shadowOffset: { width: 0, height: 4 }, elevation: 1 },
  notificationUnread: { backgroundColor: '#F1F8F3', borderColor: '#B9DCC8' },
  notificationTitle: { color: P.ink, fontWeight: '900', fontSize: 15, flex: 1 },
  notificationBody: { color: P.ink, fontSize: 15, lineHeight: 23 },
  notificationDate: { color: P.muted, fontSize: 11 },
  notificationUnreadDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: P.green },
  primaryBtn: { width: '100%', alignSelf: 'stretch', backgroundColor: P.green, minHeight: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 13, marginTop: 2, shadowColor: P.green, shadowOpacity: 0.1, shadowRadius: 4, shadowOffset: { width: 0, height: 2 }, elevation: 1 },
  primaryText: { color: '#FFFFFF', fontSize: 15, fontWeight: '900', textAlign: 'center', lineHeight: 21, letterSpacing: 0.1 },
  phoneOrderBtn: { minHeight: 50, borderRadius: 14, borderWidth: 1.5, borderColor: P.green, backgroundColor: P.white, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  phoneOrderText: { color: P.green, fontSize: 15, fontWeight: '800' },
  switchText: { color: P.green, textAlign: 'center', fontWeight: '700', padding: 12 },
  footnote: { color: P.muted, fontSize: 11, textAlign: 'center', marginTop: 20 },
  topbar: { height: 68, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: P.white, borderBottomWidth: 1, borderBottomColor: '#EEF2EF', zIndex: 12, elevation: 0 },
  topbarWithMode: { height: 132, alignItems: 'flex-start', paddingTop: 10, paddingBottom: 55 },
  topbarOverlay: { position: 'absolute', top: 0, left: 0, right: 0, backgroundColor: 'transparent', borderBottomWidth: 0, elevation: 0, zIndex: 40 },
  brandBlock: { flexDirection: 'row', alignItems: 'center', gap: 9, flexShrink: 1, minWidth: 0, backgroundColor: '#FFFFFF', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 17, borderWidth: 1, borderColor: '#E5ECE7', elevation: 3 },
  topLogo: { width: 40, height: 40, borderRadius: 13, borderWidth: 0, backgroundColor: '#13834B', alignItems: 'center', justifyContent: 'center' },
  topLogoText: { color: '#FFFFFF', fontSize: 26, lineHeight: 30, fontWeight: '900' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 9, flexShrink: 0 },
  headerAction: { width: 42, height: 42, borderRadius: 13, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#E4EBE6', elevation: 1 },
  headerActionIcon: { color: P.green, fontSize: 23, fontWeight: '700' },
  notificationDot: { position: 'absolute', top: 7, right: 7, width: 8, height: 8, borderRadius: 4, backgroundColor: P.gold, borderWidth: 1, borderColor: P.white },
  logoSmall: { color: P.green, fontSize: 22, lineHeight: 27, fontWeight: '900', letterSpacing: -0.65 },
  topSub: { color: P.muted, fontSize: 12, lineHeight: 17, marginTop: 1 },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center' },
  modeSwitch: { position: 'absolute', left: 16, right: 16, bottom: 8, flexDirection: 'row', backgroundColor: '#FFFFFF', borderRadius: 17, padding: 4, gap: 5, borderWidth: 1, borderColor: '#E3EBE5', elevation: 3 },
  modeOption: { flex: 1, minWidth: 0, minHeight: 46, paddingHorizontal: 10, paddingVertical: 9, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  modeOptionActive: { backgroundColor: P.green, elevation: 2, shadowColor: P.green, shadowOpacity: 0.2, shadowRadius: 5, shadowOffset: { width: 0, height: 2 } },
  modeText: { color: P.muted, fontSize: 13, lineHeight: 18, fontWeight: '900', flexShrink: 1, textAlign: 'center' },
  modeTextActive: { color: P.white },
  adminTopButton: { position: 'absolute', left: 12, right: 12, bottom: 6, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 9, borderRadius: 13, backgroundColor: P.pale, borderWidth: 1, borderColor: '#E1E9E3' },
  adminTopButtonActive: { backgroundColor: P.green, borderColor: P.green },
  adminTopButtonText: { color: P.green, fontSize: 12, fontWeight: '900' },
  adminTopButtonTextActive: { color: P.white },
  adminRefresh: { width: 42, height: 42, borderRadius: 14, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center' },
  adminRefreshText: { color: P.green, fontSize: 25, fontWeight: '900' },
  adminStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  adminStat: { flexGrow: 1, flexBasis: '30%', minWidth: 92, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, borderRadius: 18, padding: 14, gap: 7 },
  adminStatValue: { color: P.green, fontSize: 23, lineHeight: 29, fontWeight: '900', flexWrap: 'wrap' },
  adminStatLabel: { color: P.muted, fontSize: 11, lineHeight: 16, fontWeight: '800' },
  adminHero: { flexDirection: 'row', alignItems: 'center', gap: 13, backgroundColor: '#EAF5EE', borderWidth: 1, borderColor: '#D9E9DF', borderRadius: 23, padding: 19 },
  adminEyebrow: { color:P.green, fontSize:9, fontWeight:'900', letterSpacing:1.2, marginBottom:5 },
  adminTabs: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 5, paddingHorizontal: 1 },
  adminTab: { flexShrink: 0, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 12, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E1EAE4', minHeight: 44, justifyContent: 'center' },
  adminTabActive: { backgroundColor:P.green, borderColor:P.green },
  adminTabText: { color: P.muted, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  adminTabTextActive: { color:P.white },
  adminApplicationCard: { backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E2EAE5', borderRadius: 18, padding: 14, gap: 9, shadowColor: '#172B1F', shadowOpacity: 0.045, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 1 },
  adminApplicantName: { color:P.ink, fontSize:16, fontWeight:'900', flexShrink:1 },
  adminDetail: { color: P.ink, fontSize: 14, lineHeight: 21 },
  adminDate: { color:P.muted, fontSize:10 },
  adminStatus: { overflow:'hidden', borderRadius:20, paddingHorizontal:9, paddingVertical:6, fontSize:10, fontWeight:'900' },
  adminStatusPending: { backgroundColor:'#EAF3EC', color:'#16834B' },
  adminStatusApproved: { backgroundColor:'#E5F6EC', color:'#247448' },
  adminStatusRejected: { backgroundColor:'#F0F6F1', color:'#16834B' },
  adminPhotoRow: { flexDirection:'row', gap:10, flexWrap:'wrap', alignItems:'center' },
  adminPhoto: { width:64, height:64, borderRadius:15, backgroundColor:P.pale },
  adminCarPhoto: { width:132, height:82, borderRadius:13, backgroundColor:P.pale },
  adminPeriodRow: { flexDirection:'row', flexWrap:'wrap', gap:7, marginVertical:7 },
  adminPeriodChip: { paddingHorizontal:13, paddingVertical:9, borderRadius:18, borderWidth:1, borderColor:'#DCE7DF', backgroundColor:'#FFFFFF' },
  adminPeriodChipActive: { backgroundColor:'#E8F5EC', borderColor:P.green },
  adminPeriodText: { color:P.muted, fontSize:11, fontWeight:'800' },
  adminPeriodTextActive: { color:P.green },
  adminEarningsCard: { backgroundColor:'#EAF5EE', borderRadius:16, padding:14, borderWidth:1, borderColor:'#D7E9DE', gap:5 },
  adminEarningsTitle: { color:P.muted, fontSize:11, fontWeight:'800' },
  adminEarningsValue: { color:P.green, fontSize:25, fontWeight:'900' },
  adminPhotoPlaceholder: { width:96, height:96, borderRadius:18, backgroundColor:P.pale, alignItems:'center', justifyContent:'center', padding:8 },
  adminCarPhotoPlaceholder: { width:150, height:96, borderRadius:14, backgroundColor:P.pale, alignItems:'center', justifyContent:'center', padding:8 },
  adminActionRow: { flexDirection:'row', flexWrap:'wrap', gap:9, marginTop:4 },
  adminApprove: { flex: 1, minWidth: 126, minHeight: 46, borderRadius: 13, backgroundColor: P.green, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  adminReject: { flex: 1, minWidth: 126, minHeight: 46, borderRadius: 13, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  adminActionText: { color:'#FFFFFF', fontWeight:'900', fontSize:12 },
  adminRejectText: { color:'#10432F', fontWeight:'900', fontSize:12 },
  applicationStatusCard: { backgroundColor: '#F0F6F1', borderRadius: 19, padding: 18, gap: 10, borderWidth: 1, borderColor: P.line },
  applicationStatusTitle: { color:P.green, fontWeight:'900', fontSize:14 },
  applicationPhotoButton: { flex: 1, minHeight: 50, padding: 11, borderRadius: 13, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center' },
  applicationPhotoText: { color:P.green, fontSize:11, fontWeight:'900', textAlign:'center' },
  adultConfirm: { padding: 17, borderRadius: 17, backgroundColor: '#F0F6F1', borderWidth: 1, borderColor: P.line },
  adultConfirmText: { color:P.ink, fontSize:13, fontWeight:'800' },
  offerOverlay: { position:'absolute', top:0, left:0, right:0, bottom:0, zIndex:1000, elevation:40, backgroundColor:'rgba(16,35,25,0.58)', justifyContent:'center', paddingHorizontal:18, paddingVertical:24 },
  offerCard: { backgroundColor: '#FFFFFF', borderRadius: 28, padding: 22, gap: 17, borderWidth: 1, borderColor: '#DDE9E1', elevation: 18 },
  offerTopRow: { flexDirection:'row', alignItems:'center', justifyContent:'space-between', gap:12 },
  offerEyebrow: { color:P.green, fontSize:9, fontWeight:'900', letterSpacing:1.1, marginBottom:5 },
  offerTitle: { color:P.ink, fontSize:25, fontWeight:'900' },
  offerTimer: { width: 66, height: 66, borderRadius: 22, backgroundColor: '#EEF6F0', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: P.line },
  offerTimerNumber: { color:'#16834B', fontSize:24, fontWeight:'900', lineHeight:27 },
  offerTimerCaption: { color:'#16834B', fontSize:9, fontWeight:'800' },
  offerPriceRow: { backgroundColor: '#EEF6F0', borderRadius: 17, padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: P.line },
  offerPrice: { color:P.green, fontSize:25, fontWeight:'900' },
  offerPriceCaption: { color:P.muted, fontSize:11, fontWeight:'700' },
  offerRouteRow: { flexDirection:'row', gap:12, paddingVertical:4 },
  offerRouteRail: { width:13, alignItems:'center', paddingTop:5 },
  offerRouteDot: { width:10, height:10, borderRadius:5, backgroundColor:P.green },
  offerRouteLine: { width:2, height:31, backgroundColor:'#C7DDCE' },
  offerRouteDotEnd: { width:10, height:10, borderRadius:5, backgroundColor:P.gold },
  offerRouteLabel: { color:P.muted, fontSize:9, fontWeight:'900', letterSpacing:0.8, marginBottom:3 },
  offerAddress: { color: P.ink, fontSize: 14, fontWeight: '700', lineHeight: 22 },
  offerSwipeHint: { color:P.muted, fontSize:11, fontWeight:'700', textAlign:'center' },
  offerSliderTrack: { height: 66, borderRadius: 19, backgroundColor: '#EEF6F0', justifyContent: 'center', alignItems: 'center', overflow: 'hidden', paddingHorizontal: 6, borderWidth: 1, borderColor: P.line },
  offerSliderText: { color:P.green, fontSize:12, fontWeight:'900', letterSpacing:0.7 },
  offerSliderThumb: { position:'absolute', left:6, top:6, width:46, height:46, borderRadius:14, backgroundColor:P.green, alignItems:'center', justifyContent:'center', elevation:5 },
  offerSliderArrow: { color:P.white, fontSize:36, fontWeight:'900', lineHeight:39 },
  offerDeclineButton: { minHeight:46, borderRadius:15, borderWidth:1, borderColor:'#E1E9E3', backgroundColor:'#FFFFFF', alignItems:'center', justifyContent:'center' },
  offerDeclineText: { color:P.ink, fontSize:13, fontWeight:'900' },
  driverNavigationCard: { backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E1EAE4', borderRadius: 23, padding: 17, gap: 13, overflow: 'hidden', shadowColor: '#14251B', shadowOpacity: 0.05, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 2 },
  driverHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, justifyContent: 'space-between', paddingTop: 2 },
  driverEyebrow: { color: P.green, fontSize: 9, fontWeight: '900', letterSpacing: 1.3, marginBottom: 5 },
  driverSubtitle: { color: P.muted, fontSize: 14, lineHeight: 21, marginTop: 1 },
  driverRefresh: { width: 44, height: 44, borderRadius: 16, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center' },
  driverRefreshText: { color: P.green, fontSize: 26, fontWeight: '900' },
  driverModeHint: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 13, padding: 17, borderRadius: 22, backgroundColor: '#EAF5EE', borderWidth: 1, borderColor: '#D8E9DE' },
  driverModeIcon: { fontSize: 24 },
  driverModeTitle: { color: P.ink, fontSize: 15, lineHeight: 21, fontWeight: '900' },
  driverModeSub: { color: P.muted, fontSize: 12, lineHeight: 18, marginTop: 4 },
  driverOnlineDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: P.green },
  shiftButton: { minHeight: 50, borderRadius: 14, backgroundColor: P.green, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18, elevation: 2 },
  shiftButtonOff: { backgroundColor: P.green },
  shiftButtonText: { color: P.white, fontSize: 16, lineHeight: 22, fontWeight: '900', textAlign: 'center' },
  driverStatsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 9 },
  driverStatCard: { flex: 1, minWidth: 92, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, borderRadius: 16, padding: 13, gap: 7 },
  driverStatValue: { color: P.green, fontSize: 25, lineHeight: 31, fontWeight: '900', flexShrink: 1 },
  driverStatLabel: { color: P.muted, fontSize: 11, lineHeight: 16, fontWeight: '800' },
  driverEarningsCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#17231C', borderRadius: 18, padding: 16 },
  driverEarningsLabel: { color: '#E1E9E3', fontSize: 9, fontWeight: '900', letterSpacing: 0.7 },
  driverEarningsValue: { color: P.white, fontSize: 25, fontWeight: '900', marginTop: 5 },
  driverEarningsNote: { color: '#68756D', fontSize: 10, marginTop: 2 },
  driverEarningsIcon: { color: '#16834B', fontSize: 36, fontWeight: '900', paddingHorizontal: 8 },
  driverTabs: { flexDirection: 'row', gap: 8, paddingVertical: 5 },
  driverTab: { paddingHorizontal: 13, paddingVertical: 10, borderRadius: 12, backgroundColor: '#F0F6F1', borderWidth: 1, borderColor: '#F0F6F1', minHeight: 44, justifyContent: 'center' },
  driverTabActive: { backgroundColor: P.green, borderColor: P.green },
  driverTabText: { color: P.muted, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  driverTabTextActive: { color: P.white },
  driverSecondaryBtn: { paddingHorizontal: 16, paddingVertical: 12, borderRadius: 14, backgroundColor: '#F0F6F1', borderWidth: 1, borderColor: P.line, marginTop: 5 },
  driverSecondaryText: { color: P.green, fontSize: 12, fontWeight: '900' },
  driverOrderCard: { borderWidth: 1, borderColor: '#E1EAE4', borderRadius: 21, padding: 17, gap: 13, backgroundColor: '#FFFFFF' },
  driverStatusPill: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: 20, borderWidth: 1, borderColor: P.line, backgroundColor: '#F0F6F1' },
  driverStatusNew: { backgroundColor: '#F0F6F1' },
  driverStatusActive: { backgroundColor: '#EAF3EC' },
  driverStatusDone: { backgroundColor: '#E4F3E9' },
  driverStatusText: { color: P.ink, fontSize: 10, fontWeight: '900' },
  driverRouteBlock: { flexDirection: 'row', gap: 13, paddingVertical: 10, backgroundColor: '#F4F8F5', borderRadius: 17, paddingHorizontal: 12 },
  driverRouteRail: { width: 12, alignItems: 'center', paddingVertical: 3 },
  driverRouteDotStart: { width: 9, height: 9, borderRadius: 5, backgroundColor: P.green },
  driverRouteLine: { width: 1, height: 24, backgroundColor: '#D5E6DA' },
  driverRouteDotEnd: { width: 9, height: 9, borderRadius: 5, backgroundColor: P.green },
  driverRouteCaption: { color: P.muted, fontSize: 9, fontWeight: '900', letterSpacing: 0.8, marginBottom: 3 },
  driverRouteAddress: { color: P.ink, fontSize: 14, lineHeight: 22, fontWeight: '600', flexShrink: 1 },
  driverOrderMeta: { flexDirection: 'row', justifyContent: 'space-between', borderTopWidth: 1, borderColor: '#F0F6F1', paddingTop: 11 },
  driverOrderPrice: { color: P.green, fontSize: 17, fontWeight: '900' },
  driverOrderPayment: { color: P.ink, fontSize: 12, fontWeight: '800' },
  driverActions: { gap: 8 },
  chatCard: { backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: P.line, borderRadius: 18, padding: 15, gap: 12 },
  chatHint: { color: P.muted, fontSize: 10, fontWeight: '700' },
  chatMessages: { maxHeight: 280, minHeight: 110 },
  chatEmpty: { color: P.muted, fontSize: 13, textAlign: 'center', padding: 18, lineHeight: 19 },
  chatBubble: { maxWidth: '86%', borderRadius: 18, padding: 13, marginVertical: 5, gap: 5, borderWidth: 1, borderColor: P.line },
  chatMine: { alignSelf: 'flex-end', backgroundColor: '#EAF3EC', borderBottomRightRadius: 5, borderColor: '#DCEBE0' },
  chatOther: { alignSelf: 'flex-start', backgroundColor: '#F5F8F6', borderBottomLeftRadius: 5 },
  chatSender: { color: P.green, fontSize: 10, fontWeight: '900' },
  chatMessage: { color: P.ink, fontSize: 14, lineHeight: 19 },
  chatTime: { color: P.muted, fontSize: 9, textAlign: 'right' },
  chatComposer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  chatInput: { flex: 1, minHeight: 50, maxHeight: 120, borderWidth: 1, borderColor: P.line, borderRadius: 16, paddingHorizontal: 15, paddingVertical: 12, color: P.ink, backgroundColor: P.white, fontSize: 15 },
  chatSend: { width: 46, height: 46, borderRadius: 13, backgroundColor: P.green, alignItems: 'center', justifyContent: 'center', elevation: 2 },
  chatSendText: { color: P.white, fontSize: 19, fontWeight: '900' },
  avatarText: { color: P.green, fontWeight: '900', fontSize: 16 },
  map: { flexShrink: 0, backgroundColor: '#EDF4EF', zIndex: 0, elevation: 0, overflow: 'hidden' },
  mapControls: { position: 'absolute', right: 14, bottom: 36, gap: 8, alignItems: 'flex-end' },
  locateButton: { width: 46, height: 46, borderRadius: 17, backgroundColor: '#FFFFFF', justifyContent: 'center', alignItems: 'center', elevation: 4, shadowColor: '#17231C', shadowOpacity: 0.10, shadowRadius: 6, shadowOffset: { width: 0, height: 2 } },
  locateButtonText: { color: P.green, fontSize: 22, fontWeight: '900' },
  mapControlRow: { flexDirection: 'column', gap: 6, alignItems: 'center' },
  mapControl: { width: 40, height: 40, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.98)', alignItems: 'center', justifyContent: 'center', elevation: 3, shadowColor: '#17231C', shadowOpacity: 0.08, shadowRadius: 4, shadowOffset: { width: 0, height: 1 } },
  mapControlActive: { backgroundColor: P.green },
  mapControlText: { color: P.ink, fontSize: 21, lineHeight: 27, fontWeight: '800' },
  mapControlTextActive: { color: P.white },
  locateText: { color: P.green, fontSize: 22, fontWeight: '800' },
  mapLabel: { position: 'absolute', top: 12, left: 12, flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: '#FFFFFF', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 16, elevation: 2, borderWidth: 1, borderColor: P.line },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: P.green },
  mapLabelText: { color: P.ink, fontSize: 12, fontWeight: '700' },
  sheet: { flex: 1, minHeight: 0, backgroundColor: P.white, borderTopLeftRadius: 26, borderTopRightRadius: 26, marginTop: -26, zIndex: 20, shadowColor: '#102C1D', shadowOpacity: 0.075, shadowRadius: 22, shadowOffset: { width: 0, height: -7 }, elevation: 12, overflow: 'hidden' },
  sheetContent: { paddingHorizontal: IS_NARROW_SCREEN ? 12 : 16, paddingTop: 8, paddingBottom: 12, gap: 8 },
  sheetIntro: { paddingTop: 2, paddingBottom: 3, gap: 3 },
  sheetTitle: { color: P.ink, fontSize: 28, lineHeight: 34, fontWeight: '900', letterSpacing: -0.9, marginTop: 3 },
  sheetSubtitle: { color: P.muted, fontSize: 13, lineHeight: 18, fontWeight: '500' },
  sheetHandleWrap: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingBottom: 3, zIndex: 21, elevation: 2 },
  sheetHandleHint: { display: 'none' },
  sheetHandle: { width: 38, height: 4, borderRadius: 4, backgroundColor: '#D5DED8', alignSelf: 'center', marginBottom: 3 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', columnGap: 10, rowGap: 8 },
  cityPill: { backgroundColor: P.pale, paddingHorizontal: 11, paddingVertical: 6, borderRadius: 20 },
  cityPillText: { color: P.green, fontSize: 11, fontWeight: '800' },
  field: { minHeight: 74, flexDirection: 'row', alignItems: 'center', gap: 13, paddingHorizontal: 15, paddingVertical: 12, backgroundColor: P.white, borderWidth: 1, borderColor: P.line, borderRadius: LadyGoTheme.radius.lg },
  fieldIconWrap: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  fieldIconPickup: { backgroundColor: LadyGoTheme.colors.brand.soft },
  fieldIconDestination: { backgroundColor: LadyGoTheme.colors.surface.tinted },
  fieldChevron: { color: P.muted, fontSize: 24, lineHeight: 28, fontWeight: '300', paddingLeft: 2 },
  fieldPlaceholder: { color: LadyGoTheme.colors.text.muted },
  fieldIcon: { color: P.green, fontSize: 16, fontWeight: '900' },
  fieldLabel: { color: P.muted, fontSize: 11, lineHeight: 15, fontWeight: '700', letterSpacing: 0.25 },
  fieldInput: { color: P.ink, fontSize: 15, lineHeight: 21, padding: 0, marginTop: 3, minHeight: 22, fontWeight: '700' },
  connector: { height: 7, width: 1, backgroundColor: '#D5E6DA', marginLeft: 23, marginTop: -12, marginBottom: -12, zIndex: 2 },
  locateRow: { flexDirection: 'row', alignItems: 'center', gap: 9, paddingVertical: 5 },
  locateRowIcon: { color: P.green, fontSize: 18 },
  locateRowText: { color: P.green, fontSize: 13, fontWeight: '700' },
  routeMeta: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#EFF7F1', padding: 15, borderRadius: 18, minHeight: 60, borderWidth: 1, borderColor: '#DDEBE2' },
  routeMetaText: { color: P.muted, fontSize: 13, lineHeight: 20, fontWeight: '700', flexShrink: 1 },
  sectionTitle: { color: P.ink, fontSize: 17, lineHeight: 24, fontWeight: '900', marginTop: 10, marginBottom: 3 },
  tariffs: { flexDirection: 'row', alignItems: 'stretch', gap: 10, paddingRight: 4, paddingVertical: 2 },
  tariff: { width: 146, minHeight: 112, borderWidth: 1, borderColor: '#E4EAE6', borderRadius: 19, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 9, paddingVertical: 9, gap: 5, backgroundColor: P.white },
  tariffSelected: { borderColor: P.green, backgroundColor: '#F1F8F3', borderWidth: 1.7, elevation: 2, shadowColor: P.green, shadowOpacity: 0.055, shadowRadius: 7, shadowOffset: { width: 0, height: 3 } },
  tariffIcon: { color: P.green, fontSize: 22, fontWeight: '900' },
  tariffName: { color: P.ink, fontSize: 13, lineHeight: 17, fontWeight: '900', textAlign: 'center', flexShrink: 1 },
  tariffSub: { color: P.muted, fontSize: 10, lineHeight: 14, textAlign: 'center', flexShrink: 1 },
  tariffPrice: { color: P.green, fontSize: 10, lineHeight: 14, fontWeight: '900', textAlign: 'center' },
  tariffChoose: { color: P.muted, fontSize: 10, lineHeight: 14, fontWeight: '800', textAlign: 'center' },
  quickPlacesBlock: { gap: 9, marginTop: 2 },
  quickPlacesRow: { gap: 9, paddingRight: 4 },
  quickPlaceChip: { flexDirection: 'row', alignItems: 'center', gap: 9, minWidth: 190, maxWidth: 245, padding: 9, borderRadius: 17, borderWidth: 1, borderColor: '#E0E9E3', backgroundColor: '#FFFFFF' },
  quickPlaceName: { color: P.ink, fontSize: 12, lineHeight: 16, fontWeight: '900' },
  quickPlaceAddress: { color: P.muted, fontSize: 10, lineHeight: 14, marginTop: 2 },
  tariffIconWrap: { width: 44, height: 44, borderRadius: 15, backgroundColor: '#EEF6F0', alignItems: 'center', justifyContent: 'center' },
  tariffIconWrapSelected: { backgroundColor: '#DDF0E4' },
  priceCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#EAF5EE', borderRadius: 21, padding: 18, gap: 13, borderWidth: 1, borderColor: '#D8E9DE' },
  priceTitle: { color: P.ink, fontWeight: '800', fontSize: 15, lineHeight: 21 },
  priceHint: { color: P.muted, fontSize: 12, lineHeight: 18, marginTop: 5 },
  priceValue: { color: P.green, fontWeight: '900', fontSize: 21, lineHeight: 28 },
  payRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 11 },
  payOption: { flex: 1, minWidth: 132, borderWidth: 1, borderColor: '#E0E9E3', borderRadius: 18, padding: 14, alignItems: 'center', gap: 8, minHeight: 82, justifyContent: 'center', backgroundColor: '#FFFFFF' },
  paySelected: { borderColor: P.green, backgroundColor: P.pale },
  payIcon: { color: P.green, fontSize: 18, fontWeight: '900' },
  payText: { color: P.ink, fontSize: 13, lineHeight: 18, fontWeight: '700', textAlign: 'center' },
  phoneInput: { borderWidth: 1, borderColor: '#DDE7E0', borderRadius: 13, paddingHorizontal: 13, paddingVertical: 10, fontSize: 15, color: P.ink, minHeight: 50, backgroundColor: '#FFFFFF' },
  disabled: { opacity: 0.45 },
  bottomNav: { minHeight: Platform.OS === 'android' ? 78 : 74, flexDirection: 'row', borderTopWidth: 1, borderColor: '#E2EAE4', backgroundColor: '#FFFFFF', paddingHorizontal: 5, paddingBottom: Platform.OS === 'android' ? 6 : 4, paddingTop: 4, zIndex: 30, elevation: 16, shadowColor: '#173A27', shadowOpacity: 0.06, shadowRadius: 12, shadowOffset: { width: 0, height: -4 } },
  navItem: { flex: 1, minWidth: 0, alignItems: 'center', justifyContent: 'center', gap: 2, minHeight: 64, paddingHorizontal: 2, paddingVertical: 3 },
  navIcon: { width: 46, height: 36, borderRadius: 13, alignItems: 'center', justifyContent: 'center', color: '#87938A', fontSize: 24, fontWeight: '800' },
  navIconActive: { backgroundColor: '#E8F5EC' },
  navLabel: { color: '#87938A', fontSize: IS_NARROW_SCREEN ? 9 : 10, lineHeight: 14, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  navActive: { color: P.green },
  searchScreen: { flex: 1, backgroundColor: '#FFFFFF' },
  searchTop: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 13, gap: 8, minHeight: 56, borderBottomWidth: 1, borderColor: P.line },
  searchInputShell: { flex: 1, minHeight: 50, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 13, borderRadius: 15, backgroundColor: '#F2F4F2', borderWidth: 1, borderColor: '#E8ECE9' },
  searchRouteContext: { minHeight: 66, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 22, paddingVertical: 11, backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: '#EEF1EF' },
  searchRouteContextDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: P.green },
  searchRouteContextLabel: { color: P.muted, fontSize: 9, letterSpacing: 1, fontWeight: '900' },
  searchRouteContextAddress: { color: P.ink, fontSize: 14, fontWeight: '700', marginTop: 3 },
  back: { color: P.green, fontSize: 34, lineHeight: 38 },
  searchInput: { flex: 1, fontSize: 17, color: P.ink, paddingVertical: 15, minHeight: 52 },
  clear: { color: P.muted, fontSize: 26, paddingHorizontal: 5 },
  suggestion: { flexDirection: 'row', gap: 10, alignItems: 'center', paddingHorizontal: 14, paddingVertical: 11, borderBottomWidth: 1, borderColor: '#EDF2EE', minHeight: 62, backgroundColor: '#FFFFFF' },
  suggestionIcon: { width: 44, height: 44, borderRadius: 15, backgroundColor: '#EAF5EE', alignItems: 'center', justifyContent: 'center' },
  suggestionTitle: { color: P.ink, fontSize: 16, lineHeight: 22, fontWeight: '700', flexShrink: 1 },
  suggestionSub: { color: P.muted, fontSize: 13, lineHeight: 18, marginTop: 4 },
  empty: { color: P.muted, textAlign: 'center', padding: 25, lineHeight: 21 },
  pageContent: { paddingHorizontal: IS_NARROW_SCREEN ? 12 : 15, paddingTop: 10, gap: 9, paddingBottom: 34 },
  pageTitle: { color: P.ink, fontSize: 24, lineHeight: 30, fontWeight: '900', marginBottom: 4, letterSpacing: -0.65, flexShrink: 1 },
  emptyCard: { alignItems: 'center', padding: 28, backgroundColor: P.white, borderWidth: 1, borderColor: '#E1EAE4', borderRadius: 24, gap: 14, shadowColor: '#14251B', shadowOpacity: 0.04, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 1 },
  emptyIcon: { color: P.green, fontSize: 38 },
  muted: { color: P.muted, fontSize: 14, lineHeight: 22, textAlign: 'center' },
  orderCard: { borderWidth: 1, borderColor: '#DFE9E2', borderRadius: 16, padding: 12, gap: 8, backgroundColor: P.white, shadowColor: '#14251B', shadowOpacity: 0.035, shadowRadius: 10, shadowOffset: { width: 0, height: 3 }, elevation: 1 },
  activeTripHero: { borderWidth: 1.5, borderRadius: 21, padding: 15, gap: 10, backgroundColor: '#FFFFFF', shadowColor: '#173A27', shadowOpacity: 0.07, shadowRadius: 18, shadowOffset: { width: 0, height: 6 }, elevation: 3 },
  activeTripTitle: { color: P.ink, fontSize: 22, lineHeight: 28, fontWeight: '900', letterSpacing: -0.5 },
  activeTripSub: { color: P.muted, fontSize: 13, lineHeight: 19, fontWeight: '600', marginTop: -7 },
  activeTripRoute: { flexDirection: 'row', gap: 12, paddingVertical: 7 },
  activeTripRouteRail: { width: 16, alignItems: 'center', paddingTop: 4, paddingBottom: 5 },
  activeTripDotStart: { width: 10, height: 10, borderRadius: 5, backgroundColor: P.green },
  activeTripRailLine: { flex: 1, minHeight: 25, width: 2, backgroundColor: '#C8DCCF', marginVertical: 4 },
  activeTripDotEnd: { width: 10, height: 10, borderRadius: 2, backgroundColor: '#183D2A' },
  activeTripRouteLabels: { flex: 1, gap: 13 },
  activeTripRoutePoint: { gap: 3 },
  activeTripRouteCaption: { color: P.muted, fontSize: 9, letterSpacing: 1, fontWeight: '900' },
  activeTripRouteAddress: { color: P.ink, fontSize: 14, lineHeight: 20, fontWeight: '700' },
  activeTripProgress: { flexDirection: 'row', gap: 4, paddingVertical: 5 },
  activeTripProgressItem: { flex: 1, gap: 6, alignItems: 'center' },
  activeTripProgressDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: '#DDE6E0' },
  activeTripProgressDotDone: { backgroundColor: P.green },
  activeTripProgressText: { color: P.muted, fontSize: 9, lineHeight: 12, fontWeight: '600', textAlign: 'center' },
  activeTripProgressTextDone: { color: P.green, fontWeight: '900' },
  activeTripPriceLabel: { color: P.muted, fontSize: 12, fontWeight: '700' },
  activeTripCancel: { minHeight: 46, justifyContent: 'center', alignItems: 'center', borderRadius: 14, backgroundColor: '#F5F8F6' },
  orderStatus: { color: P.green, fontSize: 14, lineHeight: 20, fontWeight: '900' },
  orderDate: { color: P.muted, fontSize: 12, lineHeight: 17 },
  orderAddress: { color: P.ink, fontSize: 15, lineHeight: 23, flexShrink: 1 },
  orderPrice: { color: P.ink, fontSize: 18, lineHeight: 24, fontWeight: '900' },
  cancelText: { color: P.green, fontSize: 14, lineHeight: 20, fontWeight: '800' },
  profileCard: { alignItems: 'center', backgroundColor: '#EAF5EE', borderWidth: 1, borderColor: '#D7E8DE', borderRadius: 25, padding: 27, gap: 11 },
  profileAvatar: { width: 76, height: 76, borderRadius: 38, backgroundColor: P.white, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  profileAvatarText: { color: P.green, fontSize: 28, fontWeight: '900' },
  profileRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 11, paddingHorizontal: 12, backgroundColor: P.white, borderWidth: 1, borderColor: '#E2EAE5', borderRadius: 15, minHeight: 60 },
  profileRowIcon: { color: P.green, fontSize: 19, width: 26, alignItems: 'center', justifyContent: 'center' },
  profileRowText: { flex: 1, color: P.ink, fontSize: 16, lineHeight: 22, fontWeight: '700', flexShrink: 1 },
  chevron: { color: P.muted, fontSize: 22 },
  logout: { alignItems: 'center', padding: 19, marginTop: 12, minHeight: 58, justifyContent: 'center' },
  logoutText: { color: P.green, fontSize: 14, fontWeight: '800' },
  refreshText: { color: P.green, fontSize: 13, fontWeight: '800', marginBottom: 10 },
  ratingSummary: { color: P.green, fontSize: 12, fontWeight: '800' },
  rateBox: { backgroundColor: '#F0F6F1', borderWidth: 1, borderColor: P.line, borderRadius: 18, padding: 16, gap: 11 },
  rateTitle: { color: P.ink, fontSize: 13, fontWeight: '800' },
  rateStars: { flexDirection: 'row', gap: 10 },
  rateStar: { color: '#D5E6DA', fontSize: 30 },
  rateStarActive: { color: P.gold },
  rateSubmit: { backgroundColor: P.green, paddingVertical: 11, borderRadius: 12, alignItems: 'center' },
  rateSubmitText: { color: P.white, fontSize: 13, fontWeight: '900' },
  ratingThanks: { color: P.green, fontSize: 12, fontWeight: '800' },
  ratingDriverCard: { backgroundColor: '#F0F6F1', borderColor: '#E1E9E3', borderWidth: 1, borderRadius: 16, padding: 14, gap: 5 },
  ratingDriverLabel: { color: P.muted, fontSize: 9, fontWeight: '900', letterSpacing: 1 },
  ratingDriverValue: { color: P.green, fontSize: 24, fontWeight: '900' },
  ratingDriverCount: { color: P.muted, fontSize: 12, fontWeight: '700' },
  vehicleEditorCard: { backgroundColor: '#FFFFFF', borderColor: '#E1EAE4', borderWidth: 1, borderRadius: 23, padding: 18, gap: 14, shadowColor: '#14251B', shadowOpacity: 0.045, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 1 },
  vehicleEditorHint: { color: P.muted, fontSize: 10, fontWeight: '700' },
  vehiclePhotoPreview: { width: '100%', height: 190, borderRadius: 17, backgroundColor: P.pale },
  vehiclePhotoPlaceholder: { width: '100%', height: 130, borderRadius: 14, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center', gap: 8 },
  vehiclePhotoIcon: { fontSize: 36 },
  vehiclePhotoPlaceholderText: { color: P.muted, fontSize: 12, fontWeight: '700' },
  vehiclePhotoButton: { borderWidth: 1, borderColor: P.green, borderRadius: 13, padding: 12, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  vehiclePhotoButtonText: { color: P.green, fontSize: 13, fontWeight: '800' },
  vehicleInputRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 11 },
  vehicleSaveButton: { backgroundColor: P.green, borderRadius: 13, padding: 12, minHeight: 50, alignItems: 'center', justifyContent: 'center' },
  vehicleSaveText: { color: P.white, fontSize: 13, fontWeight: '900' },
  passengerDriverRow: { flexDirection: 'row', alignItems: 'center', gap: 13, marginBottom: 12 },
  passengerDriverPhoto: { width: 62, height: 62, borderRadius: 31, backgroundColor: P.pale },
  passengerDriverPlaceholder: { width: 62, height: 62, borderRadius: 31, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center' },
  passengerDriverInitial: { color: P.green, fontSize: 25, fontWeight: '900' },
  passengerDriverRating: { color: P.gold, fontSize: 13, fontWeight: '900' },
  driverPhotoEditorRow: { flexDirection: 'row', alignItems: 'center', gap: 17, flexWrap: 'wrap' },
  driverPhotoPreview: { width: 92, height: 92, borderRadius: 46, backgroundColor: P.pale },
  driverPhotoPlaceholder: { width: 92, height: 92, borderRadius: 46, backgroundColor: P.pale, alignItems: 'center', justifyContent: 'center' },
  driverPhotoPlaceholderText: { fontSize: 34 },
  passengerVehiclePhoto: { width: '100%', height: 180, borderRadius: 14, marginBottom: 10, backgroundColor: P.pale }
});
