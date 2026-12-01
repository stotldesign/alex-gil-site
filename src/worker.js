// Entry point when the site runs as a Cloudflare Worker.
// /api/videos uses the same code as the Pages function; everything else is a static file
// (with security headers from public/_headers).
import { onRequestGet, securityHeaders } from "../functions/api/videos.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/videos") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: Object.assign({ Allow: "GET, HEAD" }, securityHeaders) });
      }
      // rate limit per visitor (binding LIMITER in wrangler.jsonc); the page itself asks once a minute
      if (env.LIMITER) {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const { success } = await env.LIMITER.limit({ key: ip });
        if (!success) return new Response("Too many requests", { status: 429, headers: Object.assign({ "Retry-After": "60" }, securityHeaders) });
      }
      return onRequestGet({ request, env, waitUntil: (p) => ctx.waitUntil(p) });
    }
    if (url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404, headers: securityHeaders });
    }
    return env.ASSETS.fetch(request);
  }
};
