/**
 * 浮世青衫的音乐空间 · 多源高可用音乐后端代理 (Cloudflare Pages Functions)
 * 架构：
 *   - 网易云音乐 (netease)：直连官方 music.163.com（搜索/歌单/直链/歌词/封面），并内置 Meting 镜像与 GD 音乐台多级降级
 *   - 酷我音乐 (kuwo)：直连官方 search.kuwo.cn / mobi.kuwo.cn / m.kuwo.cn / artistpicserver.kuwo.cn
 *   - 其他音源 (joox / bilibili 等)：转发上游聚合 API
 *   - 内置 Cloudflare Cache API 边缘缓存（仅缓存有效非空结果，音频直链不缓存以防过期）
 */

const DEFAULT_API_BASE_URL = "https://music-api.gdstudio.xyz/api.php";
const KUWO_HOST_PATTERN = /(^|\.)kuwo\.cn$/i;
const SAFE_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "accept-ranges",
  "content-length",
  "content-range",
  "etag",
  "last-modified",
  "expires",
];

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const NETEASE_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_UA,
  "Referer": "https://music.163.com/",
  "Origin": "https://music.163.com",
  "Accept": "application/json, text/plain, */*",
  "X-Real-IP": "118.88.88.88",
  "X-Forwarded-For": "118.88.88.88",
};

function createCorsHeaders(init?: Headers): Headers {
  const headers = new Headers();
  if (init) {
    for (const [key, value] of init.entries()) {
      if (SAFE_RESPONSE_HEADERS.includes(key.toLowerCase())) {
        headers.set(key, value);
      }
    }
  }
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "X-Cache-Status, X-Upstream-Source");
  return headers;
}

function jsonResponse(
  data: unknown,
  options: { status?: number; cacheControl?: string; upstreamSource?: string; cacheStatus?: string } = {}
): Response {
  const { status = 200, cacheControl = "no-store", upstreamSource = "direct", cacheStatus = "MISS" } = options;
  const headers = createCorsHeaders();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", cacheControl);
  headers.set("X-Cache-Status", cacheStatus);
  headers.set("X-Upstream-Source", upstreamSource);
  return new Response(JSON.stringify(data), { status, headers });
}

function handleOptions(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Max-Age": "86400",
    },
  });
}

function decodeHtmlEntities(input: string): string {
  if (!input) return "";
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .trim();
}

function preferHttps(url: string): string {
  if (!url) return "";
  return url.replace(/^http:\/\//i, "https://");
}

function formatLrcTimestamp(secondsInput: string | number): string {
  const sec = Number(secondsInput);
  if (!Number.isFinite(sec) || sec < 0) return "[00:00.00]";
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.floor((rem - whole) * 100);
  return `[${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}]`;
}

async function fetchWithTimeout(input: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isAllowedKuwoHost(hostname: string): boolean {
  if (!hostname) return false;
  return KUWO_HOST_PATTERN.test(hostname);
}

function normalizeKuwoUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (!isAllowedKuwoHost(parsed.hostname)) {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.protocol = "http:";
    return parsed;
  } catch {
    return null;
  }
}

async function proxyKuwoAudio(targetUrl: string, request: Request): Promise<Response> {
  const normalized = normalizeKuwoUrl(targetUrl);
  if (!normalized) {
    return new Response("Invalid target", { status: 400 });
  }

  const init: RequestInit = {
    method: request.method,
    headers: {
      "User-Agent": request.headers.get("User-Agent") ?? DESKTOP_UA,
      "Referer": "https://www.kuwo.cn/",
    },
  };

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    (init.headers as Record<string, string>)["Range"] = rangeHeader;
  }

  const upstream = await fetchWithTimeout(normalized.toString(), init, 15000);
  const headers = createCorsHeaders(upstream.headers);
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "public, max-age=3600");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/* ─── 网易云音乐 (NetEase) 直连适配 ──────────────────────────────────── */

async function neteaseSearch(keyword: string, count: number, page: number): Promise<any[] | null> {
  const offset = Math.max(0, (page - 1) * count);

  // 1. 优先 cloudsearch/pc（返回完整专辑封面 al.picUrl）
  try {
    const body = new URLSearchParams({
      s: keyword,
      type: "1",
      limit: String(count),
      offset: String(offset),
    });
    const resp = await fetchWithTimeout(
      "https://music.163.com/api/cloudsearch/pc",
      {
        method: "POST",
        headers: {
          ...NETEASE_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      },
      7000
    );
    if (resp.ok) {
      const data: any = await resp.json();
      const songs = data?.result?.songs;
      if (Array.isArray(songs) && songs.length > 0) {
        return songs.map((song: any) => ({
          id: String(song.id),
          name: song.name || "",
          artist: Array.isArray(song.ar)
            ? song.ar.map((a: any) => a?.name).filter(Boolean)
            : [],
          album: song.al?.name || "",
          pic_id: song.al?.picUrl ? preferHttps(song.al.picUrl) : String(song.id),
          url_id: String(song.id),
          lyric_id: String(song.id),
          source: "netease",
        }));
      }
    }
  } catch {
    // 继续降级
  }

  // 2. 降级 search/get/web
  try {
    const webUrl = `https://music.163.com/api/search/get/web?s=${encodeURIComponent(keyword)}&type=1&limit=${count}&offset=${offset}`;
    const resp = await fetchWithTimeout(webUrl, { headers: NETEASE_HEADERS }, 7000);
    if (resp.ok) {
      const data: any = await resp.json();
      const songs = data?.result?.songs;
      if (Array.isArray(songs) && songs.length > 0) {
        return songs.map((song: any) => ({
          id: String(song.id),
          name: song.name || "",
          artist: Array.isArray(song.artists)
            ? song.artists.map((a: any) => a?.name).filter(Boolean)
            : [],
          album: song.album?.name || "",
          pic_id: song.album?.picUrl ? preferHttps(song.album.picUrl) : String(song.id),
          url_id: String(song.id),
          lyric_id: String(song.id),
          source: "netease",
        }));
      }
    }
  } catch {
    // 交给上层降级
  }

  return null;
}

async function neteasePlaylist(playlistId: string, limit: number): Promise<any | null> {
  try {
    const resp = await fetchWithTimeout(
      `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(playlistId)}&n=${limit}`,
      { headers: NETEASE_HEADERS },
      8000
    );
    if (resp.ok) {
      const data: any = await resp.json();
      if (data?.playlist && Array.isArray(data.playlist.tracks) && data.playlist.tracks.length > 0) {
        return {
          code: 200,
          playlist: {
            id: data.playlist.id,
            name: data.playlist.name,
            tracks: data.playlist.tracks.slice(0, limit),
          },
        };
      }
    }
  } catch {
    // 降级
  }
  return null;
}

async function resolveRedirectLocation(url: string, headers: Record<string, string> = {}): Promise<string> {
  try {
    const resp = await fetchWithTimeout(
      url,
      {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": DESKTOP_UA,
          ...headers,
        },
      },
      6000
    );
    const location = resp.headers.get("Location") || resp.headers.get("location") || "";
    if (location && /^https?:\/\//i.test(location) && !location.includes("/404")) {
      return preferHttps(location);
    }
  } catch {
    // 忽略单个镜像失败
  }
  return "";
}

async function neteaseSongUrl(id: string, br: string): Promise<{ url: string; br: number; size: number } | null> {
  const numericBr = Number(br) || 320;
  const targetBr = numericBr >= 999 ? 999000 : numericBr * 1000;
  let fallbackTrial: { url: string; br: number; size: number } | null = null;

  // 1. 直连网易云官方播放接口
  try {
    const resp = await fetchWithTimeout(
      `https://music.163.com/api/song/enhance/player/url?ids=${encodeURIComponent(`[${id}]`)}&br=${targetBr}`,
      { headers: NETEASE_HEADERS },
      7000
    );
    if (resp.ok) {
      const data: any = await resp.json();
      const item = Array.isArray(data?.data) ? data.data[0] : null;
      if (item && typeof item.url === "string" && item.url.startsWith("http")) {
        const resolved = {
          url: preferHttps(item.url),
          br: Math.round((Number(item.br) || targetBr) / 1000),
          size: Number(item.size) || 0,
        };
        if (!item.freeTrialInfo) {
          return resolved;
        }
        fallbackTrial = resolved;
      }
    }
  } catch {
    // 继续尝试镜像
  }

  // 2. 公开 Meting 镜像降级（部分曲目可解直链）
  const mirrors = [
    `https://api.qijieya.cn/meting/?server=netease&type=url&id=${encodeURIComponent(id)}`,
    `https://api.injahow.cn/meting/?server=netease&type=url&id=${encodeURIComponent(id)}`,
    `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(id)}.mp3`,
  ];
  for (const mirror of mirrors) {
    const loc = await resolveRedirectLocation(mirror, { Referer: "https://music.163.com/" });
    if (loc) {
      return { url: loc, br: numericBr, size: 0 };
    }
  }

  return fallbackTrial;
}

async function neteaseLyric(id: string): Promise<{ lyric: string; tlyric: string } | null> {
  try {
    const resp = await fetchWithTimeout(
      `https://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=1&tv=1`,
      { headers: NETEASE_HEADERS },
      7000
    );
    if (resp.ok) {
      const data: any = await resp.json();
      return {
        lyric: data?.lrc?.lyric || "",
        tlyric: data?.tlyric?.lyric || "",
      };
    }
  } catch {
    // 降级
  }
  return null;
}

async function neteasePic(picIdOrSongId: string): Promise<{ url: string } | null> {
  if (/^https?:\/\//i.test(picIdOrSongId)) {
    const clean = preferHttps(picIdOrSongId);
    const withSize = clean.includes("?") ? clean : `${clean}?param=300y300`;
    return { url: withSize };
  }
  if (/^\d+$/.test(picIdOrSongId)) {
    try {
      const resp = await fetchWithTimeout(
        `https://music.163.com/api/song/detail/?ids=${encodeURIComponent(`[${picIdOrSongId}]`)}`,
        { headers: NETEASE_HEADERS },
        6000
      );
      if (resp.ok) {
        const data: any = await resp.json();
        const picUrl = data?.songs?.[0]?.album?.picUrl;
        if (typeof picUrl === "string" && picUrl.startsWith("http")) {
          return { url: `${preferHttps(picUrl)}?param=300y300` };
        }
      }
    } catch {
      // 降级
    }
  }
  return null;
}

/* ─── 酷我音乐 (Kuwo) 直连适配 ───────────────────────────────────────── */

async function kuwoSearch(keyword: string, count: number, page: number): Promise<any[] | null> {
  const pn = Math.max(0, page - 1);
  try {
    const searchUrl =
      `https://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}` +
      `&ft=music&client=kt&cluster=0&strategy=2012&encoding=utf8&rformat=json&mobi=1&issubtitle=1&vipver=1` +
      `&pn=${pn}&rn=${count}`;
    const resp = await fetchWithTimeout(searchUrl, { headers: { "User-Agent": DESKTOP_UA } }, 7000);
    if (resp.ok) {
      const data: any = await resp.json();
      const list = data?.abslist;
      if (Array.isArray(list) && list.length > 0) {
        return list
          .map((item: any) => {
            const rid =
              String(item.DC_TARGETID || "").trim() ||
              String(item.MUSICRID || "").replace(/^MUSIC_/i, "").trim();
            if (!rid) return null;
            const artistStr = decodeHtmlEntities(item.ARTIST || "");
            return {
              id: rid,
              name: decodeHtmlEntities(item.NAME || item.SONGNAME || ""),
              artist: artistStr ? artistStr.split(/&|、|\//).map((s) => s.trim()).filter(Boolean) : [],
              album: decodeHtmlEntities(item.ALBUM || ""),
              pic_id: rid,
              url_id: rid,
              lyric_id: rid,
              source: "kuwo",
            };
          })
          .filter(Boolean);
      }
    }
  } catch {
    // 降级
  }
  return null;
}

async function kuwoSongUrl(rid: string, br: string): Promise<{ url: string; br: number; size: number } | null> {
  const brMap: Record<string, string[]> = {
    "999": ["2000kflac", "320kmp3", "192kmp3", "128kmp3"],
    "320": ["320kmp3", "192kmp3", "128kmp3"],
    "192": ["192kmp3", "128kmp3"],
    "128": ["128kmp3"],
  };
  const candidates = brMap[br] || ["320kmp3", "128kmp3"];

  for (const kwBr of candidates) {
    try {
      const url =
        `https://mobi.kuwo.cn/mobi.s?f=web&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk` +
        `&type=convert_url_with_sign&rid=${encodeURIComponent(rid)}&br=${kwBr}`;
      const resp = await fetchWithTimeout(url, { headers: { "User-Agent": "okhttp/3.10.0" } }, 7000);
      if (resp.ok) {
        const data: any = await resp.json();
        const audioUrl = data?.data?.url;
        if (typeof audioUrl === "string" && audioUrl.startsWith("http")) {
          return {
            url: audioUrl,
            br: Number(data?.data?.bitrate) || Number(br) || 320,
            size: 0,
          };
        }
      }
    } catch {
      // 尝试下一档音质
    }
  }
  return null;
}

async function kuwoLyric(rid: string): Promise<{ lyric: string; tlyric: string } | null> {
  try {
    const resp = await fetchWithTimeout(
      `https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(rid)}`,
      { headers: { "User-Agent": DESKTOP_UA } },
      7000
    );
    if (resp.ok) {
      const data: any = await resp.json();
      const list = data?.data?.lrclist;
      if (Array.isArray(list) && list.length > 0) {
        const lrc = list
          .map((item: any) => `${formatLrcTimestamp(item.time)}${item.lineLyric || ""}`)
          .join("\n");
        return { lyric: lrc, tlyric: "" };
      }
    }
  } catch {
    // 降级
  }
  return null;
}

async function kuwoPic(rid: string): Promise<{ url: string } | null> {
  if (/^https?:\/\//i.test(rid)) {
    return { url: preferHttps(rid) };
  }
  try {
    const resp = await fetchWithTimeout(
      `https://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid=${encodeURIComponent(rid)}`,
      { headers: { "User-Agent": DESKTOP_UA } },
      6000
    );
    if (resp.ok) {
      const picUrl = (await resp.text()).trim();
      if (/^https?:\/\//i.test(picUrl)) {
        return { url: preferHttps(picUrl) };
      }
    }
  } catch {
    // 尝试 songinfoandlrc 兜底
  }

  try {
    const resp = await fetchWithTimeout(
      `https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(rid)}`,
      { headers: { "User-Agent": DESKTOP_UA } },
      6000
    );
    if (resp.ok) {
      const data: any = await resp.json();
      const pic = data?.data?.songinfo?.pic;
      if (typeof pic === "string" && pic.startsWith("http")) {
        return { url: preferHttps(pic) };
      }
    }
  } catch {
    // 降级
  }
  return null;
}

/* ─── GD 音乐台聚合上游降级 ──────────────────────────────────────────── */

async function fetchGdStudioFallback(url: URL, apiBaseUrl: string): Promise<Response> {
  const apiUrl = new URL(apiBaseUrl);
  url.searchParams.forEach((value, key) => {
    if (key === "target" || key === "callback" || key === "s" || key === "nocache") {
      return;
    }
    apiUrl.searchParams.set(key, value);
  });

  const upstream = await fetchWithTimeout(
    apiUrl.toString(),
    {
      headers: {
        "User-Agent": "Meting/1.5.0",
        "Accept": "application/json",
      },
    },
    8000
  );

  const responseText = await upstream.text();
  const headers = createCorsHeaders(upstream.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  headers.set("X-Cache-Status", "MISS");
  headers.set("X-Upstream-Source", "gdstudio");
  return new Response(responseText, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/* ─── 主代理路由与边缘缓存 ───────────────────────────────────────────── */

async function proxyApiRequest(
  url: URL,
  request: Request,
  waitUntil?: (promise: Promise<any>) => void,
  apiBaseUrl: string = DEFAULT_API_BASE_URL
): Promise<Response> {
  const types = (url.searchParams.get("types") || "").trim().toLowerCase();
  if (!types) {
    return new Response("Missing types", { status: 400 });
  }

  const source = (url.searchParams.get("source") || "netease").trim().toLowerCase();
  const bypassCache = url.searchParams.get("nocache") === "true" || types === "url";
  const cache = caches.default;

  const cacheUrl = new URL(url.toString());
  cacheUrl.searchParams.delete("s");
  cacheUrl.searchParams.delete("nocache");
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  if (request.method === "GET" && !bypassCache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitResp = new Response(cached.body, cached);
        hitResp.headers.set("X-Cache-Status", "HIT");
        hitResp.headers.set("Access-Control-Expose-Headers", "X-Cache-Status, X-Upstream-Source");
        return hitResp;
      }
    } catch {
      // 忽略缓存读取异常
    }
  }

  let resultData: unknown = null;
  let upstreamSource = "";

  if (types === "search") {
    const keyword = (url.searchParams.get("name") || "").trim();
    const count = Math.max(1, Math.min(50, Number(url.searchParams.get("count")) || 20));
    const page = Math.max(1, Number(url.searchParams.get("pages")) || 1);
    if (!keyword) {
      return jsonResponse([], { cacheControl: "no-store", upstreamSource: "empty" });
    }
    if (source === "netease") {
      resultData = await neteaseSearch(keyword, count, page);
      if (resultData) upstreamSource = "netease-direct";
    } else if (source === "kuwo") {
      resultData = await kuwoSearch(keyword, count, page);
      if (resultData) upstreamSource = "kuwo-direct";
    }
  } else if (types === "playlist") {
    const playlistId = (url.searchParams.get("id") || "3778678").trim();
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 20));
    resultData = await neteasePlaylist(playlistId, limit);
    if (resultData) upstreamSource = "netease-direct";
  } else if (types === "url") {
    const id = (url.searchParams.get("id") || "").trim();
    const br = (url.searchParams.get("br") || "320").trim();
    if (id) {
      if (source === "netease") {
        resultData = await neteaseSongUrl(id, br);
        if (resultData) upstreamSource = "netease-direct";
      } else if (source === "kuwo") {
        resultData = await kuwoSongUrl(id, br);
        if (resultData) upstreamSource = "kuwo-direct";
      }
    }
  } else if (types === "lyric") {
    const id = (url.searchParams.get("id") || "").trim();
    if (id) {
      if (source === "netease") {
        resultData = await neteaseLyric(id);
        if (resultData) upstreamSource = "netease-direct";
      } else if (source === "kuwo") {
        resultData = await kuwoLyric(id);
        if (resultData) upstreamSource = "kuwo-direct";
      }
    }
  } else if (types === "pic") {
    const id = (url.searchParams.get("id") || "").trim();
    if (id) {
      if (source === "netease") {
        resultData = await neteasePic(id);
        if (resultData) upstreamSource = "netease-direct";
      } else if (source === "kuwo") {
        resultData = await kuwoPic(id);
        if (resultData) upstreamSource = "kuwo-direct";
      }
    }
  }

  let response: Response;
  let shouldCache = false;

  if (resultData !== null) {
    const isEmptyArray = Array.isArray(resultData) && resultData.length === 0;
    shouldCache = request.method === "GET" && !bypassCache && !isEmptyArray;
    response = jsonResponse(resultData, {
      status: 200,
      cacheControl: shouldCache ? "public, s-maxage=300, max-age=300" : "no-store, no-cache, must-revalidate",
      upstreamSource,
      cacheStatus: "MISS",
    });
  } else {
    // 直连无结果或属于 joox/bilibili 等第三方源时，降级至 GD 音乐台上游
    try {
      response = await fetchGdStudioFallback(url, apiBaseUrl);
      const text = await response.clone().text();
      const isEmptyResult = text.trim() === "[]" || text.trim() === "";
      const isError = text.includes('"error"') || text.includes('"status":0') || text.includes('"detail"');
      shouldCache = response.status === 200 && request.method === "GET" && !bypassCache && !isError && !(types === "search" && isEmptyResult);
      if (shouldCache) {
        response.headers.set("Cache-Control", "public, s-maxage=300, max-age=300");
      } else {
        response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      }
    } catch {
      return jsonResponse(
        { error: "Upstream music service unavailable" },
        { status: 502, cacheControl: "no-store", upstreamSource: "error" }
      );
    }
  }

  if (shouldCache && waitUntil) {
    waitUntil(cache.put(cacheKey, response.clone()));
  }

  return response;
}

export async function onRequest({
  request,
  waitUntil,
  env,
}: {
  request: Request;
  waitUntil: (promise: Promise<any>) => void;
  env: any;
}): Promise<Response> {
  const apiBaseUrl =
    typeof env?.API_BASE_URL === "string" && env.API_BASE_URL ? env.API_BASE_URL : DEFAULT_API_BASE_URL;

  if (request.method === "OPTIONS") {
    return handleOptions();
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const target = url.searchParams.get("target");

  if (target) {
    return proxyKuwoAudio(target, request);
  }

  return proxyApiRequest(url, request, waitUntil, apiBaseUrl);
}
