import 'react-native-url-polyfill/auto';

import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';

// Use the verified Cloudflare edge router: its service binding reaches the
// Supabase Worker and was confirmed healthy from production network checks.
const DEFAULT_SUPABASE_URL = 'https://ladygo-edge-router.nasral08-16.workers.dev/api/supabase';
export const SUPABASE_URL = (
  process.env.EXPO_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL
).replace(/\/+$/, '');
const SUPABASE_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || 'sb_publishable_4JdUP9EAqd9GPrywdL6F1w_J1Ha8p5Z';
const SUPABASE_BACKUP_BASE_URLS = [
  'https://api.ladygo-kav.ru/supabase',
  'https://api-gateway.ladygo-kav.ru/supabase',
  'https://ladygo-api.nasral08-16.workers.dev/supabase',
  'https://ladygo-kav.ru/api/supabase',
  'https://ladygo.pages.dev/supabase',
  'https://itlzvcklnxznrtaqjttc.supabase.co'
];
const SUPABASE_API_BASE_URLS = [...new Set([SUPABASE_URL, ...SUPABASE_BACKUP_BASE_URLS])];
const SUPABASE_REQUEST_TIMEOUT_MS = 18000;
const SUPABASE_SAFE_READ_TIMEOUT_MS = 2800;
const SUPABASE_STORAGE_TIMEOUT_MS = 45000;
const SUPABASE_PHONE_LOGIN_TIMEOUT_MS = 18000;
const SUPABASE_SIGNUP_TIMEOUT_MS = 10000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 500, 502, 503, 504, 520, 522, 523, 524]);
// These POST RPCs are read-only operations. Mutating RPCs and all other writes
// are deliberately excluded to prevent accidental duplicate orders/actions.
const SAFE_READ_RPC_NAMES = new Set([
  'ladygo_list_admins',
  'ladygo_admin_list_live_drivers',
  'ladygo_admin_list_support_tickets',
  'ladygo_get_assigned_passenger_contact',
  'ladygo_get_driver_earnings',
  'ladygo_get_driver_orders',
  'ladygo_get_passenger_trip_driver_contacts'
]);
const SAFE_READ_FUNCTION_ACTIONS = new Map([
  ['pricing-service', new Set(['quote', 'route'])]
]);

const SUPABASE_FAILED_ROUTE_COOLDOWN_MS = 60000;
const failedSupabaseApiRoutes = new Map();
let preferredSupabaseApiBaseUrl = SUPABASE_URL;

function getSupabaseRequestTargets(requestUrl, retryable) {
  if (!retryable) return [requestUrl];
  const configuredBase = SUPABASE_URL.replace(/\/+$/, '');
  if (!requestUrl.startsWith(configuredBase)) return [requestUrl];
  const suffix = requestUrl.slice(configuredBase.length);
  if (!/^\/(?:auth|rest|storage|functions|realtime)\/v1(?:\/|$)/.test(suffix)) {
    return [requestUrl];
  }
  const bases = [...new Set([preferredSupabaseApiBaseUrl, SUPABASE_URL, ...SUPABASE_BACKUP_BASE_URLS])];
  const now = Date.now();
  const availableBases = bases.filter(base => (failedSupabaseApiRoutes.get(base) || 0) <= now);
  const selectedBases = availableBases.length ? availableBases : [preferredSupabaseApiBaseUrl || SUPABASE_URL];
  return selectedBases.map(base => base.replace(/\/+$/, '') + suffix);
}

function getSupabaseBaseForTarget(requestUrl, targetUrl) {
  const configuredBase = SUPABASE_URL.replace(/\/+$/, '');
  if (!requestUrl.startsWith(configuredBase)) return null;
  const suffix = requestUrl.slice(configuredBase.length);
  if (!targetUrl.endsWith(suffix)) return null;
  return targetUrl.slice(0, targetUrl.length - suffix.length).replace(/\/+$/, '');
}

function markSupabaseRouteFailed(requestUrl, targetUrl) {
  const base = getSupabaseBaseForTarget(requestUrl, targetUrl);
  if (!base) return;
  failedSupabaseApiRoutes.set(base, Date.now() + SUPABASE_FAILED_ROUTE_COOLDOWN_MS);
  if (preferredSupabaseApiBaseUrl === base) preferredSupabaseApiBaseUrl = SUPABASE_URL;
}

function rememberSupabaseRoute(requestUrl, targetUrl) {
  const base = getSupabaseBaseForTarget(requestUrl, targetUrl);
  if (!base) return;
  failedSupabaseApiRoutes.delete(base);
  preferredSupabaseApiBaseUrl = base;
}

const fetchWithTimeoutRequest = async (input, init = {}) => {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const method = String(init?.method || (isRequest ? input.method : input?.method) || 'GET').toUpperCase();
  const requestUrl = String(isRequest ? input.url : input?.url || input || '');
  const safePasswordLogin = method === 'POST'
    && /\/auth\/v1\/token\?grant_type=password(?:&|$)/i.test(requestUrl);
  // Phone login is a read-only authentication exchange. Retry it through the
  // remaining official gateways when one route times out or returns 5xx.
  const safePhonePasswordLogin = method === 'POST'
    && /\/functions\/v1\/phone-password-login(?:\?|$)/i.test(requestUrl);
  // Auth signup is idempotent for a normalized email: Auth will return the
  // existing-account response rather than create a second user. Allow only
  // this Auth endpoint to fail over; all business mutations stay single-route.
  const safeSignUp = method === 'POST'
    && /\/auth\/v1\/signup(?:\?|$)/i.test(requestUrl);
  const rpcMatch = method === 'POST'
    ? requestUrl.match(/\/rest\/v1\/rpc\/([a-z0-9_]+)(?:\?|$)/i)
    : null;
  const safeReadRpc = Boolean(rpcMatch && SAFE_READ_RPC_NAMES.has(rpcMatch[1].toLowerCase()));
  const functionMatch = method === 'POST'
    ? requestUrl.match(/\/functions\/v1\/([a-z0-9_-]+)(?:\?|$)/i)
    : null;
  let functionAction = null;
  const functionBody = typeof init?.body === 'string' ? init.body
    : (init?.body && typeof init.body === 'object' && !Array.isArray(init.body) ? init.body : null);
  if (typeof functionBody === 'string') {
    try { functionAction = JSON.parse(functionBody)?.action || null; } catch (_) {}
  } else if (functionBody) {
    functionAction = functionBody.action || null;
  } else if (isRequest && functionMatch) {
    try {
      const requestBody = await input.clone().text();
      functionAction = requestBody ? JSON.parse(requestBody)?.action || null : null;
    } catch (_) {}
  }
  const allowedFunctionActions = functionMatch
    ? SAFE_READ_FUNCTION_ACTIONS.get(functionMatch[1].toLowerCase())
    : null;
  const safeReadFunction = Boolean(allowedFunctionActions && allowedFunctionActions.has(functionAction));
  const safeReadRequest = ['GET', 'HEAD', 'OPTIONS'].includes(method) || safeReadRpc || safeReadFunction;
  const retryable = safeReadRequest || safePasswordLogin || safePhonePasswordLogin || safeSignUp;
  // Any Auth POST may receive an HTML page from a failing gateway. Allow
  // alternate official gateways for that case, but do not replay token refresh
  // POSTs on ordinary network errors or transient HTTP failures.
  const safeAuthHtmlFallback = method === 'POST' && /\/auth\/v1\//i.test(requestUrl);
  const targets = getSupabaseRequestTargets(requestUrl, retryable || safeAuthHtmlFallback);
  const retryBudgetMs = safePhonePasswordLogin ? 16000
    : safePasswordLogin ? 16000
      : safeSignUp ? 12000
        : safeAuthHtmlFallback ? 12000
          : safeReadRequest ? 7000 : SUPABASE_REQUEST_TIMEOUT_MS;
  const retryStartedAt = Date.now();
  let gatewayHtmlSeen = false;
  const externalSignal = init?.signal || (isRequest ? input.signal : null);
  const isStorageRequest = /\/storage\/v1\/object(?:\/|$)/.test(requestUrl);
  let lastError = null;

  for (let attempt = 0; attempt < targets.length; attempt += 1) {
    const targetUrl = targets[attempt];
    const remainingBudgetMs = retryBudgetMs - (Date.now() - retryStartedAt);
    if (remainingBudgetMs <= 0) break;
    const configuredTimeoutMs = isStorageRequest
      ? SUPABASE_STORAGE_TIMEOUT_MS
      : safePhonePasswordLogin
        ? Math.max(2500, SUPABASE_PHONE_LOGIN_TIMEOUT_MS - attempt * 1800)
        : safePasswordLogin
          ? Math.max(3000, 14000 - attempt * 2000)
          : safeSignUp
            ? Math.max(2500, SUPABASE_SIGNUP_TIMEOUT_MS - attempt * 1500)
            : safeAuthHtmlFallback
              ? 5000
              : safeReadRequest
                ? Math.max(1100, SUPABASE_SAFE_READ_TIMEOUT_MS - attempt * 500)
                : SUPABASE_REQUEST_TIMEOUT_MS;
    const timeoutMs = Math.max(1000, Math.min(configuredTimeoutMs, remainingBudgetMs));
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener?.('abort', abortFromCaller, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const requestInput = isRequest ? new Request(targetUrl, input.clone()) : targetUrl;
      const response = await fetch(requestInput, { ...init, signal: controller.signal });
      // Auth endpoints must return JSON. A proxy/CDN error page (including
      // HTTP 200 HTML) is a routing failure, not an Auth response. Try the
      // remaining official gateways instead of letting supabase-js parse HTML
      // as JSON and report "Unexpected token <".
      const isAuthEndpoint = /\/auth\/v1\//i.test(requestUrl);
      const isAuthExchange = isAuthEndpoint || safePhonePasswordLogin;
      const isSafeRead = ['GET', 'HEAD', 'OPTIONS'].includes(method);
      const responseContentType = String(response.headers.get('content-type') || '').toLowerCase();
      // A broken proxy can return an HTML 403/404 page for a profile GET.
      // Inspect safe reads as well as Auth exchanges and fail over before the
      // Supabase SDK tries to parse the gateway page as JSON.
      let htmlBodyResponse = false;
      // Supabase JSON reads can contain large order/admin datasets. Reading a
      // cloned copy of every response before returning it doubled download and
      // parse work on the hot path. Inspect only ambiguous/HTML content types;
      // ordinary application/json responses are already unambiguous.
      const needsBodyInspection = isAuthExchange
        || (isSafeRead && (!responseContentType || responseContentType.includes('text/html') || responseContentType.includes('text/plain')));
      if (needsBodyInspection) {
        try {
          const preview = (await response.clone().text()).slice(0, 512);
          htmlBodyResponse = /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(preview);
        } catch (_) {}
      }
      const gatewayHtmlResponse = (isAuthExchange || isSafeRead)
        && (responseContentType.includes('text/html') || htmlBodyResponse);
      if (gatewayHtmlResponse) gatewayHtmlSeen = true;
      // A JSON 401/403/404 can be a real application/auth/RLS response.
      // Never send an authenticated request to another backend just because
      // the active backend correctly denied access or reported a missing RPC.
      // Only gateway HTML and transient infrastructure failures are failover
      // signals; this preserves the original Supabase authorization response.
      const retryableTransientResponse = RETRYABLE_HTTP_STATUSES.has(response.status)
        && !(safeSignUp && response.status === 500);
      const shouldFailOver = gatewayHtmlResponse
        || (retryable && retryableTransientResponse);
      if (shouldFailOver) markSupabaseRouteFailed(requestUrl, targetUrl);
      if (shouldFailOver && attempt < targets.length - 1) {
        try { await response.body?.cancel?.(); } catch (_) {}
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }
      if (gatewayHtmlResponse) {
        try { await response.body?.cancel?.(); } catch (_) {}
        return new Response(JSON.stringify({
          message: 'Сервер авторизации вернул HTML вместо JSON. Все резервные маршруты подключения недоступны.'
        }), {
          status: 502,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
      }
      if (response.status < 500 && !gatewayHtmlResponse) rememberSupabaseRoute(requestUrl, targetUrl);
      return response;
    } catch (error) {
      markSupabaseRouteFailed(requestUrl, targetUrl);
      lastError = error;
      if (externalSignal?.aborted || !retryable || attempt >= targets.length - 1) throw error;
      try {
        const host = new URL(targetUrl).host;
        console.warn('LadyGo API endpoint failed; trying the next route:', host, error?.message || error);
      } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
    } finally {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener?.('abort', abortFromCaller);
    }
  }

  if (gatewayHtmlSeen) {
    return new Response(JSON.stringify({
      message: 'Все маршруты авторизации вернули HTML вместо JSON. Повторите вход через несколько секунд.'
    }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }
  throw lastError || new Error('All LadyGo API routes are unavailable');
};


let activeLadyGoWebApiRequests = 0;
let ladyGoWebApiShowTimer = null;
let ladyGoWebApiHideTimer = null;

function beginLadyGoWebApiActivity() {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return () => {};
  activeLadyGoWebApiRequests += 1;
  clearTimeout(ladyGoWebApiHideTimer);
  if (activeLadyGoWebApiRequests === 1) {
    ladyGoWebApiShowTimer = setTimeout(() => {
      if (activeLadyGoWebApiRequests > 0) document.documentElement?.setAttribute('data-ladygo-network-pending', 'true');
    }, 140);
  }
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    activeLadyGoWebApiRequests = Math.max(0, activeLadyGoWebApiRequests - 1);
    if (activeLadyGoWebApiRequests === 0) {
      clearTimeout(ladyGoWebApiShowTimer);
      ladyGoWebApiHideTimer = setTimeout(() => {
        if (activeLadyGoWebApiRequests === 0) document.documentElement?.removeAttribute('data-ladygo-network-pending');
      }, 180);
    }
  };
}

const fetchWithTimeout = async (input, init = {}) => {
  const finishActivity = beginLadyGoWebApiActivity();
  try {
    return await fetchWithTimeoutRequest(input, init);
  } finally {
    finishActivity();
  }
};

export const isConfigured =
  typeof SUPABASE_URL === 'string' &&
  SUPABASE_URL.startsWith('https://') &&
  typeof SUPABASE_KEY === 'string' &&
  (SUPABASE_KEY.startsWith('sb_publishable_') || SUPABASE_KEY.startsWith('eyJ'));

export const supabase = isConfigured
  ? createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: {
        storage: Platform.OS === 'web' ? undefined : AsyncStorage,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: Platform.OS === 'web',
        flowType: 'pkce'
      },
      global: { fetch: fetchWithTimeout }
    })
  : null;

// Keep Supabase token refresh tied to the foreground lifecycle on Android/iOS.
// Handle rejected refresh operations so a transient auth/network error cannot
// become an unhandled promise rejection during application startup or resume.
if (supabase) {
  const syncAuthRefreshWithAppState = state => {
    try {
      const operation = state === 'active'
        ? supabase.auth.startAutoRefresh()
        : supabase.auth.stopAutoRefresh();
      Promise.resolve(operation).catch(error => {
        console.warn('LadyGo auth refresh lifecycle update failed:', error?.message || error);
      });
    } catch (error) {
      console.warn('LadyGo auth refresh lifecycle update failed:', error?.message || error);
    }
  };

  try {
    if (Platform.OS !== 'web') {
      syncAuthRefreshWithAppState(AppState.currentState || 'active');
      AppState.addEventListener('change', syncAuthRefreshWithAppState);
    }
  } catch (error) {
    console.warn('LadyGo auth lifecycle listener could not start:', error?.message || error);
  }
}
