const PAGES_UPSTREAM = "https://ladygo.pages.dev";
const API_HOSTS = new Set(["api.ladygo-kav.ru", "api-gateway.ladygo-kav.ru"]);
const HOP_HEADERS = ["host", "content-length", "cf-connecting-ip", "cf-ray", "cf-visitor"];

function addRouterHeaders(source, mode) {
  const headers = new Headers(source);
  headers.set("x-ladygo-edge-router", mode);
  headers.set("x-content-type-options", "nosniff");
  return headers;
}

async function proxyApi(request, incoming, upstreamPath, publicPrefix, env) {
  const target = "https://ladygo-api.internal" + upstreamPath + incoming.search;
  const headers = new Headers(request.headers);
  for (const name of HOP_HEADERS) headers.delete(name);

  try {
    const upstreamRequest = new Request(target, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual"
    });
    const upstream = await env.LADYGO_API.fetch(upstreamRequest);
    const responseHeaders = addRouterHeaders(upstream.headers, "api");
    const location = responseHeaders.get("location");
    if (location) {
      try {
        const parsed = new URL(location);
        if (parsed.hostname === "ladygo-api.internal" || parsed.hostname === "ladygo-api.nasral08-16.workers.dev") {
          responseHeaders.set(
            "location",
            incoming.origin + publicPrefix + parsed.pathname + parsed.search + parsed.hash
          );
        }
      } catch {}
    }
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  } catch {
    return new Response(JSON.stringify({
      message: "LadyGo API gateway is temporarily unavailable",
      code: "LADYGO_ROUTER_UPSTREAM_UNAVAILABLE"
    }), {
      status: 502,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-ladygo-edge-router": "api-error"
      }
    });
  }
}

async function proxyPages(request, incoming) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response("Method not allowed", {
      status: 405,
      headers: { "cache-control": "no-store", "x-ladygo-edge-router": "method-not-allowed" }
    });
  }

  const target = PAGES_UPSTREAM + incoming.pathname + incoming.search;
  const headers = new Headers(request.headers);
  for (const name of HOP_HEADERS) headers.delete(name);
  try {
    const upstream = await fetch(new Request(target, {
      method: request.method,
      headers,
      redirect: "manual"
    }));
    const responseHeaders = addRouterHeaders(upstream.headers, "pages");
    const location = responseHeaders.get("location");
    if (location) {
      try {
        const parsed = new URL(location);
        if (parsed.hostname === "ladygo.pages.dev") {
          responseHeaders.set(
            "location",
            incoming.origin + parsed.pathname + parsed.search + parsed.hash
          );
        }
      } catch {}
    }
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  } catch {
    return new Response("LadyGo website is temporarily unavailable", {
      status: 502,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": "5",
        "x-ladygo-edge-router": "pages-error"
      }
    });
  }
}

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const host = incoming.hostname.toLowerCase();
    const isApiHostname = API_HOSTS.has(host);
    const hasApiPrefix = incoming.pathname === "/api" || incoming.pathname.startsWith("/api/");
    const isDirectApiPath = incoming.pathname.startsWith("/supabase/")
      || incoming.pathname.startsWith("/yandex/")
      || incoming.pathname.startsWith("/app-static/");

    if (incoming.pathname === "/healthz" || incoming.pathname === "/api/healthz") {
      return new Response("ok", {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-ladygo-edge-router": "health"
        }
      });
    }

    if (isApiHostname || hasApiPrefix || isDirectApiPath) {
      let upstreamPath = incoming.pathname;
      if (hasApiPrefix) upstreamPath = incoming.pathname.slice(4) || "/";
      return proxyApi(request, incoming, upstreamPath, hasApiPrefix ? "/api" : "", env);
    }

    return proxyPages(request, incoming);
  }
};
