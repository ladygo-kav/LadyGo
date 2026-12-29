const UPSTREAM = "https://itlzvcklnxznrtaqjttc.supabase.co";
const PREFIX = "/supabase";
const ALLOWED = /^\/(?:auth|rest|storage|functions|realtime)\/v1(?:\/|$)/;
const ALLOW_HEADERS = "authorization, apikey, content-type, x-client-info, x-supabase-api-version, accept-profile, content-profile, prefer, range, x-upsert, if-none-match, if-modified-since, cache-control, x-requested-with, accept";
const ALLOWED_ORIGINS = new Set(["https://ladygo.pages.dev", "https://ladygo-kav.ru", "https://www.ladygo-kav.ru"]);
const YANDEX_GEOCODER_URL = "https://geocode-maps.yandex.ru/v1/";
const YANDEX_SUGGEST_URL = "https://suggest-maps.yandex.ru/v1/suggest";
const YANDEX_ROUTER_URL = "https://api.routing.yandex.net/v2/route";
const yandexRouteRequests = new Map();

const APP_STATIC_PREFIX = "/app-static/";
const APP_STATIC_UPSTREAM = "https://raw.githubusercontent.com/ladygo-kav/LadyGo/main/";

async function proxyAppStatic(request, incoming) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response("Method not allowed", { status: 405, headers: { "cache-control": "no-store" } });
  }

  let assetPath;
  try {
    assetPath = decodeURIComponent(incoming.pathname.slice(APP_STATIC_PREFIX.length));
  } catch {
    return new Response("Invalid asset path", { status: 400, headers: { "cache-control": "no-store" } });
  }
  if (!(assetPath.startsWith("_expo/static/") || assetPath.startsWith("assets/assets/"))
    || assetPath.split("/").some(part => !part || part === "." || part === "..")
    || !/^[A-Za-z0-9._/-]+$/.test(assetPath)) {
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  let upstream;
  try {
    upstream = await fetch(APP_STATIC_UPSTREAM + assetPath, {
      method: request.method,
      headers: { "accept": "*/*" }
    });
  } catch {
    return new Response("LadyGo app asset is temporarily unavailable", {
      status: 502,
      headers: { "cache-control": "no-store", "retry-after": "5" }
    });
  }

  if (!upstream.ok) {
    return new Response(request.method === "HEAD" ? null : await upstream.text(), {
      status: upstream.status,
      headers: { "cache-control": "no-store" }
    });
  }

  const extension = assetPath.split(".").pop().toLowerCase();
  const contentTypes = {
    js: "application/javascript; charset=utf-8",
    css: "text/css; charset=utf-8",
    map: "application/json; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    svg: "image/svg+xml",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    wav: "audio/wav",
    mp3: "audio/mpeg"
  };
  const headers = new Headers(upstream.headers);
  headers.set("content-type", contentTypes[extension] || headers.get("content-type") || "application/octet-stream");
  headers.set("cache-control", "public, max-age=31536000, s-maxage=31536000, immutable");
  headers.set("access-control-allow-origin", "*");
  headers.set("x-content-type-options", "nosniff");
  headers.delete("content-encoding");
  headers.delete("content-length");

  const response = new Response(request.method === "HEAD" ? null : upstream.body, {
    status: 200,
    headers
  });
  return response;
}

function cors(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": ALLOW_HEADERS,
    "Access-Control-Expose-Headers": "content-range, content-length, content-disposition, etag, location, accept-ranges",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}

function copyAllowedParams(source, target, allowed) {
  for (const key of allowed) {
    const value = source.searchParams.get(key);
    if (value !== null && value !== "") target.searchParams.set(key, value);
  }
}

async function proxyYandex(request, incoming, env, corsHeaders, kind) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, corsHeaders);

  const isGeocoder = kind === "geocode";
  const apiKey = isGeocoder ? env.YANDEX_GEOCODER_API_KEY : env.YANDEX_SUGGEST_API_KEY;
  if (!apiKey) {
    return json({
      error: isGeocoder ? "Yandex Geocoder key is not configured on the server" : "Yandex Geosuggest key is not configured on the server",
      code: isGeocoder ? "YANDEX_GEOCODER_KEY_MISSING" : "YANDEX_SUGGEST_KEY_MISSING"
    }, 503, corsHeaders);
  }

  const source = incoming.searchParams;
  const target = new URL(isGeocoder ? YANDEX_GEOCODER_URL : YANDEX_SUGGEST_URL);
  target.searchParams.set("apikey", apiKey);
  target.searchParams.set("lang", source.get("lang") || "ru_RU");

  if (isGeocoder) {
    copyAllowedParams(incoming, target, ["geocode", "uri", "kind", "results", "skip", "ll", "spn", "bbox", "rspn"]);
    target.searchParams.set("format", "json");
    target.searchParams.set("results", String(Math.max(1, Math.min(10, Number(source.get("results") || 8)))));
    if (!source.has("geocode") && !source.has("uri")) {
      return json({ error: "Missing geocode or uri parameter", code: "YANDEX_QUERY_REQUIRED" }, 400, corsHeaders);
    }
    const queryValue = source.get("geocode") || "";
    if (queryValue.length > 700) return json({ error: "Address query is too long" }, 414, corsHeaders);
  } else {
    copyAllowedParams(incoming, target, ["text", "results", "highlight", "ll", "spn", "bbox", "ull", "strict_bounds", "countries", "types", "print_address", "org_address_kind", "attrs"]);
    target.searchParams.set("results", String(Math.max(1, Math.min(10, Number(source.get("results") || 8)))));
    target.searchParams.set("types", source.get("types") || "geo");
    target.searchParams.set("print_address", "1");
    target.searchParams.set("attrs", "uri");
    if (!source.get("text")) return json({ error: "Missing text parameter", code: "YANDEX_QUERY_REQUIRED" }, 400, corsHeaders);
    if (source.get("text").length > 500) return json({ error: "Address query is too long" }, 414, corsHeaders);
  }

  try {
    const upstream = await fetch(target.toString(), {
      method: "GET",
      headers: {
        "accept": "application/json",
        // Yandex validates domain-restricted API keys against Referer.
        // The Worker is the HTTP caller, so forward the canonical LadyGo origin explicitly.
        "referer": "https://ladygo-kav.ru/",
        "origin": "https://ladygo-kav.ru"
      }
    });
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: {
        ...corsHeaders,
        "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer"
      }
    });
  } catch (error) {
    return json({
      error: "Yandex address service is temporarily unavailable",
      code: "YANDEX_UPSTREAM_UNAVAILABLE"
    }, 502, corsHeaders);
  }
}


function allowYandexRouteRequest(request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  const windowMs = 60_000;
  const maxRequests = 120;
  const current = yandexRouteRequests.get(ip);
  if (!current || now - current.startedAt >= windowMs) {
    yandexRouteRequests.set(ip, { startedAt: now, count: 1 });
    if (yandexRouteRequests.size > 4000) {
      for (const [key, value] of yandexRouteRequests) {
        if (now - value.startedAt >= windowMs) yandexRouteRequests.delete(key);
      }
    }
    return true;
  }
  if (current.count >= maxRequests) return false;
  current.count += 1;
  return true;
}

async function requestFreeValhallaRoute(normalized, corsHeaders) {
  const endpoint = "https://valhalla1.openstreetmap.de/route";
  const locations = normalized.map(pair => {
    const [lat, lon] = pair.split(",").map(Number);
    return { lat, lon, type: "break" };
  });

  const upstream = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json",
      // FOSSGIS asks public applications to identify themselves on the demo server.
      "X-Client-Id": "LadyGo (https://ladygo-kav.ru)"
    },
    body: JSON.stringify({
      locations,
      costing: "auto",
      units: "kilometers",
      format: "osrm",
      shape_format: "geojson",
      directions_type: "maneuvers",
      alternates: 0
    }),
    signal: AbortSignal.timeout(18000)
  });

  const body = await upstream.text();
  let payload;
  try { payload = body ? JSON.parse(body) : {}; }
  catch (_) { payload = {}; }

  if (!upstream.ok) {
    throw new Error("Бесплатный сервис маршрутизации временно недоступен (" + upstream.status + ").");
  }

  const route = Array.isArray(payload?.routes) ? payload.routes[0] : null;
  if (!route || !Array.isArray(route.legs) || route.legs.length !== normalized.length - 1) {
    throw new Error("Бесплатный сервис не вернул полный автомобильный маршрут.");
  }

  const legs = route.legs.map(leg => {
    const steps = (Array.isArray(leg?.steps) ? leg.steps : []).map(step => {
      const geometry = step?.geometry;
      const rawCoordinates = Array.isArray(geometry?.coordinates)
        ? geometry.coordinates
        : Array.isArray(geometry) ? geometry : [];
      const points = rawCoordinates
        .filter(pair => Array.isArray(pair) && pair.length >= 2)
        .map(pair => [Number(pair[1]), Number(pair[0])])
        .filter(pair => Number.isFinite(pair[0]) && Number.isFinite(pair[1])
          && Math.abs(pair[0]) <= 90 && Math.abs(pair[1]) <= 180);
      return {
        mode: "driving",
        length: Number(step?.distance),
        duration: Number(step?.duration),
        polyline: { points }
      };
    }).filter(step => Number.isFinite(step.length) && step.length >= 0
      && Number.isFinite(step.duration) && step.duration >= 0
      && step.polyline.points.length >= 2);
    return { status: "OK", steps };
  });

  if (legs.some(leg => !leg.steps.length)) {
    throw new Error("Бесплатный сервис вернул неполную геометрию маршрута.");
  }

  return {
    route: { legs, flags: {} },
    route_provider: "Valhalla / OpenStreetMap",
    route_attribution: "Маршрутизация Valhalla · дорожные данные © OpenStreetMap contributors"
  };
}

async function proxyYandexRoute(request, incoming, env, corsHeaders) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (request.method !== "GET") return json({ error: "Method not allowed", code: "YANDEX_ROUTE_METHOD" }, 405, corsHeaders);
  if (!allowYandexRouteRequest(request)) {
    return json({ error: "Слишком много запросов маршрутизации. Повтори попытку позже.", code: "YANDEX_ROUTE_RATE_LIMIT" }, 429, corsHeaders);
  }

  const source = incoming.searchParams;
  const rawWaypoints = String(source.get("waypoints") || "");
  const waypoints = rawWaypoints.split("|").map(value => value.trim()).filter(Boolean);
  if (waypoints.length < 2 || waypoints.length > 50) {
    return json({ error: "Для маршрута требуется от двух до пятидесяти точек.", code: "YANDEX_ROUTE_POINTS" }, 400, corsHeaders);
  }
  const normalized = [];
  for (const pair of waypoints) {
    const values = pair.split(",").map(Number);
    const latitude = values[0], longitude = values[1];
    if (values.length !== 2 || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return json({ error: "Координаты маршрута некорректны.", code: "YANDEX_ROUTE_COORDINATES" }, 400, corsHeaders);
    }
    normalized.push(latitude.toFixed(6) + "," + longitude.toFixed(6));
  }
  const mode = source.get("mode") || "driving";
  if (mode !== "driving") {
    return json({ error: "Для расчёта LadyGo поддерживается только автомобильный маршрут.", code: "YANDEX_ROUTE_MODE" }, 400, corsHeaders);
  }

  // Use Yandex Router only when a dedicated Router API key is configured.
  // A Geocoder key is not a Router key and must never be treated as one.
  const apiKey = env.YANDEX_ROUTING_API_KEY;
  if (apiKey) {
    const target = new URL(YANDEX_ROUTER_URL);
    target.searchParams.set("apikey", apiKey);
    target.searchParams.set("waypoints", normalized.join("|"));
    target.searchParams.set("mode", "driving");
    const traffic = source.get("traffic");
    if (traffic === "disabled" || traffic === "enabled") target.searchParams.set("traffic", traffic);
    if (source.get("avoid_tolls") === "true") target.searchParams.set("avoid_tolls", "true");

    try {
      const upstream = await fetch(target.toString(), {
        method: "GET",
        headers: {
          "accept": "application/json",
          "referer": "https://ladygo-kav.ru/",
          "origin": "https://ladygo-kav.ru"
        },
        signal: AbortSignal.timeout(12000)
      });
      const body = await upstream.text();
      let payload;
      try { payload = body ? JSON.parse(body) : {}; }
      catch (_) { payload = {}; }
      if (upstream.ok) {
        payload.route_provider = "Yandex Router API";
        return json(payload, 200, corsHeaders);
      }
      console.warn("LadyGo Yandex Router rejected route; trying free Valhalla fallback", upstream.status);
    } catch (error) {
      console.warn("LadyGo Yandex Router unavailable; trying free Valhalla fallback");
    }
  }

  try {
    const fallback = await requestFreeValhallaRoute(normalized, corsHeaders);
    return json(fallback, 200, corsHeaders);
  } catch (error) {
    console.error("LadyGo free routing fallback failed:", error?.message || error);
    return json({
      error: "Бесплатный сервис построения маршрута временно недоступен. Повтори расчёт позже.",
      code: "FREE_ROUTING_UNAVAILABLE",
      route_provider: "Valhalla / OpenStreetMap"
    }, 503, corsHeaders);
  }
}

export default {
  async fetch(request, env) {
    return handle(request, env);
  }
};

async function handle(request, env) {
  const originalUrl = new URL(request.url);
  const incoming = new URL(originalUrl.href);
  // Serve the full API through the same LadyGo hostname on a dedicated
  // /api/* route. This removes a separate api.* DNS lookup and browser CORS.
  if (incoming.pathname.startsWith("/api/")) {
    incoming.pathname = incoming.pathname.slice(4);
  }
  const origin = request.headers.get("origin");
  const corsHeaders = cors(origin);

  // CORS is enforced by withholding Access-Control-Allow-Origin for origins
  // outside the allowlist. Do not return an HTTP 403 from this gateway: browsers
  // mislabelled it as a Supabase permission/account failure. Supabase JWT + RLS
  // remain the actual authorization controls.

  if (incoming.pathname === "/healthz") {
    return new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  }
  if (incoming.pathname.startsWith(APP_STATIC_PREFIX)) return proxyAppStatic(request, incoming);
  if (incoming.pathname === "/yandex/geocode") return proxyYandex(request, incoming, env, corsHeaders, "geocode");
  if (incoming.pathname === "/yandex/suggest") return proxyYandex(request, incoming, env, corsHeaders, "suggest");
  if (incoming.pathname === "/yandex/route") return proxyYandexRoute(request, incoming, env, corsHeaders);
  if (incoming.pathname === PREFIX || incoming.pathname === PREFIX + "/") return new Response("LadyGo API gateway");
  if (!incoming.pathname.startsWith(PREFIX + "/")) return new Response("Not found", { status: 404 });

  const path = incoming.pathname.slice(PREFIX.length);
  if (!ALLOWED.test(path)) return new Response("Not found", { status: 404 });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return new Response("Method not allowed", { status: 405, headers: corsHeaders });
  }

  const upstreamUrl = UPSTREAM + path + incoming.search;
  try {
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return await fetch(new Request(upstreamUrl, request));
    }
    const headers = new Headers(request.headers);
    for (const name of ["host", "content-length", "cf-connecting-ip", "cf-ray", "cf-visitor"]) headers.delete(name);
    const upstreamRequest = new Request(upstreamUrl, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual"
    });
    const upstream = await fetch(upstreamRequest);
    const responseHeaders = new Headers(upstream.headers);
    for (const [key, value] of Object.entries(corsHeaders)) responseHeaders.set(key, value);
    responseHeaders.set("cache-control", "no-store");
    responseHeaders.set("x-content-type-options", "nosniff");
    responseHeaders.set("referrer-policy", "no-referrer");
    responseHeaders.set("x-frame-options", "DENY");
    responseHeaders.set("strict-transport-security", "max-age=31536000");
    const location = responseHeaders.get("location");
    if (location) {
      try {
        const parsed = new URL(location);
        if (parsed.origin === UPSTREAM) responseHeaders.set("location", incoming.origin + PREFIX + parsed.pathname + parsed.search + parsed.hash);
      } catch {}
    }
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  } catch (error) {
    return new Response(JSON.stringify({ message: "LadyGo API upstream connection failed", code: "LADYGO_UPSTREAM_UNAVAILABLE" }), {
      status: 502,
      headers: { ...corsHeaders, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
    });
  }
}
