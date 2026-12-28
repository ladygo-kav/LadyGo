const UPSTREAM = "https://itlzvcklnxznrtaqjttc.supabase.co";
const PREFIX = "/supabase";
const ALLOWED = /^\/(?:auth|rest|storage|functions|realtime)\/v1(?:\/|$)/;
const ALLOW_HEADERS = "authorization, apikey, content-type, x-client-info, x-supabase-api-version, accept-profile, content-profile, prefer, range, x-upsert, if-none-match, if-modified-since, cache-control, x-requested-with, accept";
const ALLOWED_ORIGINS = new Set(["https://ladygo.pages.dev", "https://ladygo-kav.ru", "https://www.ladygo-kav.ru"]);
const YANDEX_GEOCODER_URL = "https://geocode-maps.yandex.ru/v1/";
const YANDEX_SUGGEST_URL = "https://suggest-maps.yandex.ru/v1/suggest";

const APP_STATIC_PREFIX = "/app-static/";
const APP_STATIC_UPSTREAM = "https://raw.githubusercontent.com/ladygo-kav/LadyGo/main/";

async function proxyAppStatic(request, incoming, ctx) {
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

  const cacheKey = new Request(incoming.origin + incoming.pathname);
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  if (request.method === "GET" && edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) return cached;
    } catch {}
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
  if (request.method === "GET" && edgeCache) {
    try { ctx?.waitUntil?.(edgeCache.put(cacheKey, response.clone())); } catch {}
  }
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

export default {
  async fetch(request, env, ctx) {
    return handle(request, env, ctx);
  }
};

async function handle(request, env, ctx) {
  const incoming = new URL(request.url);
  const origin = request.headers.get("origin");
  const corsHeaders = cors(origin);

  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return new Response("Origin not allowed", {
      status: 403,
      headers: { "cache-control": "no-store", "vary": "Origin" }
    });
  }

  if (incoming.pathname === "/healthz") {
    return new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  }
  if (incoming.pathname.startsWith(APP_STATIC_PREFIX)) return proxyAppStatic(request, incoming, ctx);
  if (incoming.pathname === "/yandex/geocode") return proxyYandex(request, incoming, env, corsHeaders, "geocode");
  if (incoming.pathname === "/yandex/suggest") return proxyYandex(request, incoming, env, corsHeaders, "suggest");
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
