import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const REPO = "ladygo-kav/LadyGo";
const API = "https://api.github.com/repos/" + REPO + "/releases/latest";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, X-LadyGo-Version, X-LadyGo-Asset-Name",
  "Vary": "Origin",
};

function text(message: string, status: number) {
  return new Response(message, {
    status,
    headers: {
      ...cors,
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "GET" && req.method !== "HEAD") return text("Method not allowed", 405);

  try {
    const releaseResponse = await fetch(API, {
      headers: {
        "Accept": "application/vnd.github+json",
        "User-Agent": "LadyGo-APK-Download",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    if (!releaseResponse.ok) return text("Не удалось получить последний релиз LadyGo", 502);

    const release = await releaseResponse.json();
    if (release?.draft || release?.prerelease || !Array.isArray(release?.assets)) {
      return text("Последний стабильный APK пока недоступен", 503);
    }
    const version = String(release.tag_name || "").replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      return text("Некорректный номер версии последнего релиза", 502);
    }
    const isUsableApk = (item: any) =>
      item?.state === "uploaded"
      && Number(item?.size) > 0
      && typeof item?.browser_download_url === "string"
      && item.browser_download_url.startsWith("https://");
    // Prefer the versioned asset. The stable alias remains a compatibility fallback.
    const asset = release.assets.find((item: any) =>
      item?.name === `LadyGo.${version}.apk` && isUsableApk(item)
    ) || release.assets.find((item: any) =>
      item?.name === "LadyGo.apk" && isUsableApk(item)
    );
    if (!asset) return text("В последнем стабильном релизе нет APK", 404);

    const baseHeaders = {
      ...cors,
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": `attachment; filename="LadyGo.${version}.apk"; filename*=UTF-8''LadyGo.${version}.apk`,
      "Content-Length": String(asset.size),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "X-LadyGo-Version": version,
      "X-LadyGo-Asset-Name": `LadyGo.${version}.apk`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    if (req.method === "HEAD") return new Response(null, { status: 200, headers: baseHeaders });

    const requestHeaders = new Headers({
      "User-Agent": "LadyGo-APK-Download",
      "Accept": "application/octet-stream",
    });
    const range = req.headers.get("Range");
    if (range) requestHeaders.set("Range", range);

    const fileResponse = await fetch(asset.browser_download_url, {
      method: "GET",
      headers: requestHeaders,
      redirect: "follow",
      signal: AbortSignal.timeout(120000),
    });
    if (!fileResponse.ok && fileResponse.status !== 206) {
      return text("Не удалось получить APK из официального релиза", 502);
    }
    const headers = new Headers(baseHeaders);
    const contentRange = fileResponse.headers.get("Content-Range");
    if (contentRange) headers.set("Content-Range", contentRange);
    const contentLength = fileResponse.headers.get("Content-Length");
    if (contentLength) headers.set("Content-Length", contentLength);
    return new Response(fileResponse.body, { status: fileResponse.status, headers });
  } catch (error) {
    console.error("LadyGo APK download failed:", error instanceof Error ? error.message : "unknown error");
    return text("Ошибка при подготовке загрузки LadyGo", 502);
  }
});
