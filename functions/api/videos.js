// GET /api/videos — live stats for every video in the "edited" playlist.
// Runs on Cloudflare. Needs the secret YT_API_KEY (set in Cloudflare → Settings → Variables).
// Results are cached for CACHE_SECONDS so YouTube is asked at most every few minutes.

const DEFAULT_PLAYLIST = "PLUp31RSSTci0";
const CACHE_SECONDS = 300;
const CATCHUP_HOURS = 56; // pace of the catch-up: ~95% of a jump is shown within a week (3 x 56h)
const API = "https://www.googleapis.com/youtube/v3/";

export async function onRequestGet(context) {
  const { env, request } = context;
  const playlist = env.YT_PLAYLIST_ID || DEFAULT_PLAYLIST;
  const now = Date.now();

  // With a KV store (binding STATS) we keep the last snapshot there. That also lets us
  // measure views per second between refreshes, which the homepage uses to tick the counter.
  const kv = env.STATS;
  const kvKey = "snap:" + playlist;
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/videos?playlist=" + playlist, request.url).toString());

  // The free plan allows about 10ms of CPU per request, so the common case (a fresh snapshot)
  // sends the stored text straight back without parsing it; the time it was made rides along
  // as KV metadata.
  // Edge cache first (works on alex-gil.com): repeat visits within a minute never reach KV or YouTube.
  const edge = await cache.match(cacheKey).catch(() => null);
  if (edge) return edge;
  const remember = (res) => { context.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {})); return res; };

  let snap = null;
  if (kv) {
    const { value, metadata } = await kv.getWithMetadata(kvKey, "text");
    const fresh = value && metadata && metadata.updated && now - Date.parse(metadata.updated) < CACHE_SECONDS * 1000;
    if (fresh) return remember(rawJson(value, 60));
    if (value) { try { snap = JSON.parse(value); } catch (e) { snap = null; } }
  }

  if (!env.YT_API_KEY) return snap ? json(snap, 200, 60) : json({ error: "Live numbers aren't set up" }, 503, 0);

  try {
    const videos = await loadPlaylist(env.YT_API_KEY, playlist);
    const channels = await loadChannels(env.YT_API_KEY, videos).catch(() => (snap && snap.channels) || []);
    const total = videos.reduce((s, v) => s + v.views, 0);
    const brands = await loadBrands(env.YT_API_KEY).catch(() => (snap && snap.brands) || []);
    const body = { updated: new Date(now).toISOString(), source: "live", total, rate: 0, brands, channels, videos };

    // Rate = median of the last 12 measurements (~1 hour). A sudden step (a video added, a
    // viral spike) shows up in one reading and is ignored here; the catch-up below spreads it
    // out instead. A sustained surge moves the median within ~30 minutes.
    body.rates = (snap && snap.rates) || [];
    if (snap) {
      const secs = (now - Date.parse(snap.updated)) / 1000;
      if (secs >= 120 && secs <= 6 * 3600 && total >= snap.total) {
        body.rates = body.rates.concat((total - snap.total) / secs).slice(-12);
      }
    }
    body.rate = Math.round(median(body.rates) * 1000) / 1000;

    // Catch-up: the homepage shows `shown`, climbing at `showRate`. When the real total jumps
    // (a new video, a viral day), the shown number doesn't leap; it climbs faster until it catches
    // up (about 1/3 of the remaining gap per CATCHUP_HOURS, so ~95% within a week). Never more than real.
    const prevShown = snap && snap.shown != null
      ? Math.min(snap.shown + (snap.showRate || 0) * ((now - Date.parse(snap.updated)) / 1000), total)
      : total;
    const gap = Math.max(0, total - prevShown);
    body.shown = Math.floor(prevShown);
    body.showRate = Math.round((body.rate + gap / (CATCHUP_HOURS * 3600)) * 1000) / 1000;

    if (kv) {
      const text = JSON.stringify(body);
      context.waitUntil(kv.put(kvKey, text, { metadata: { updated: body.updated } }));
      return remember(rawJson(text, 60));
    }
    return remember(json(body, 200, CACHE_SECONDS));
  } catch (err) {
    if (snap) return json(snap, 200, 60);
    return json({ error: "Couldn't reach YouTube right now" }, 502, 0); // details stay server-side
  }
}

async function yt(path, params, key) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", key);
  const r = await fetch(url, { headers: { Referer: "https://alex-gil.com/" } });
  if (!r.ok) throw new Error("YouTube " + path + " " + r.status);
  return r.json();
}

export async function loadPlaylist(key, playlist) {
  const ids = [];
  let pageToken = "";
  do {
    // `fields` keeps YouTube's replies small: parsing full snippets (descriptions, tags) was most of the CPU time
    const params = { part: "contentDetails", maxResults: "50", playlistId: playlist, fields: "nextPageToken,items/contentDetails/videoId" };
    if (pageToken) params.pageToken = pageToken;
    const j = await yt("playlistItems", params, key);
    for (const it of j.items || []) ids.push(it.contentDetails.videoId);
    pageToken = j.nextPageToken || "";
  } while (pageToken);

  const videos = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await yt("videos", { part: "snippet,statistics,contentDetails", id: ids.slice(i, i + 50).join(","), fields: "items(id,snippet(title,channelTitle,channelId,publishedAt),statistics/viewCount,contentDetails/duration)" }, key);
    for (const v of j.items || []) {
      videos.push({
        id: v.id,
        title: v.snippet.title,
        channel: tidyName(v.snippet.channelTitle),
        channelId: v.snippet.channelId,
        published: v.snippet.publishedAt,
        views: Number(v.statistics.viewCount || 0),
        len: duration(v.contentDetails.duration)
      });
    }
  }
  videos.sort((a, b) => b.views - a.views);
  return videos;
}

// Brands Alex has edited for. They lead the "edited for" line, with the brand's own YouTube
// profile picture, and link to the work. Add more here as { name, username|handle, url }.
export const BRANDS = [
  { name: "Fanta", username: "fanta", url: "https://www.youtube.com/watch?v=JznJvd_G6ps" }
];
export async function loadBrands(key) {
  const out = [];
  for (const b of BRANDS) {
    const q = b.handle ? { forHandle: b.handle } : { forUsername: b.username };
    const j = await yt("channels", Object.assign({ part: "snippet", fields: "items/snippet/thumbnails/default/url" }, q), key).catch(() => ({}));
    const c = (j.items || [])[0];
    const th = (c && c.snippet.thumbnails) || {};
    out.push({ name: b.name, url: b.url, brand: true, avatar: (th.default || th.medium || {}).url || "" });
  }
  return out;
}

// Channel name, subscriber count and small profile picture for every creator in the playlist.
export async function loadChannels(key, videos) {
  const ids = [...new Set(videos.map((v) => v.channelId).filter(Boolean))];
  const channels = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await yt("channels", { part: "snippet,statistics", id: ids.slice(i, i + 50).join(","), fields: "items(id,snippet(title,customUrl,thumbnails/default/url),statistics(subscriberCount,hiddenSubscriberCount))" }, key);
    for (const c of j.items || []) {
      const th = c.snippet.thumbnails || {};
      channels.push({
        id: c.id,
        name: tidyName(c.snippet.title),
        url: c.snippet.customUrl ? "https://www.youtube.com/" + c.snippet.customUrl : "https://www.youtube.com/channel/" + c.id,
        subs: c.statistics.hiddenSubscriberCount ? 0 : Number(c.statistics.subscriberCount || 0),
        avatar: (th.default || th.medium || {}).url || ""
      });
    }
  }
  channels.sort((a, b) => b.subs - a.subs);
  return channels;
}

// "MADS LUDVIG" → "Mads Ludvig" so all-caps channel names match the rest of the credits
export function tidyName(name) {
  if (!name || name !== name.toUpperCase() || !/[A-Z]/.test(name)) return name;
  return name.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase());
}

function median(xs) {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function duration(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "") || [];
  const h = +m[1] || 0, mi = +m[2] || 0, s = +m[3] || 0;
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${String(mi).padStart(2, "0")}:${ss}` : `${mi}:${ss}`;
}

// Same idea as public/_headers, for the API's own responses. No Access-Control-Allow-Origin on
// purpose: only alex-gil.com's own pages can read this from a browser.
export const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin"
};

function rawJson(text, maxAge) {
  return new Response(text, {
    headers: Object.assign({ "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${maxAge}` }, securityHeaders)
  });
}

function json(body, status, maxAge) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store"
    }, securityHeaders)
  });
}
