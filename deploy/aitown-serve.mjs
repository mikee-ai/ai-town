#!/usr/bin/env node
/**
 * Static file server + `/admin-api/*` reverse proxy for the built AI Town frontend.
 * Serves `dist/` with SPA fallback, dynamic OG cards, `/admin` no-store SPA entry,
 * and authenticated `/admin-api/*` forwarding to the local Convex HTTP actions server.
 */
import { createServer } from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompress, gzip } from 'node:zlib';
import { promisify } from 'node:util';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);
const META_TTL_MS = 60_000;
const MAX_ADMIN_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_VOICE_BODY_BYTES = 4 * 1024; // one short spoken line
const VOICE_RATE_WINDOW_MS = 60_000;
const VOICE_RATE_MAX_PER_IP = 20;
const VOICE_RATE_MAX_ALL = 180;
const DEFAULT_CANONICAL_ORIGIN = 'https://aitown.tv';
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
};

function resolveCanonicalOrigin(raw) {
  const candidate = String(raw ?? '').trim() || DEFAULT_CANONICAL_ORIGIN;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_CANONICAL_ORIGIN;
}

let Resvg = null;
try {
  ({ Resvg } = await import('@resvg/resvg-js'));
} catch {
  console.warn('[og] @resvg/resvg-js not installed; PNG cards disabled');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
};

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseChannelFromUrl(url) {
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    return null;
  }
  const qCh = Number(url.searchParams.get('ch'));
  if (Number.isFinite(qCh) && qCh >= 1 && qCh <= 1620) return Math.floor(qCh);
  const m = url.pathname.match(/^\/(?:ch|channel)\/(\d+)(?:\/)?$/i);
  if (m) {
    const pCh = Number(m[1]);
    if (Number.isFinite(pCh) && pCh >= 1 && pCh <= 1620) return Math.floor(pCh);
  }
  return null;
}

function buildMetaTags(ch, meta, origin) {
  const chPad = String(ch).padStart(4, '0');
  const title = meta
    ? `${meta.name} (CH ${chPad}) - ${meta.activity} in ${meta.townName} | AI Town TV`
    : `CH ${chPad} Live | AI Town TV · Carolinas`;
  const desc = meta
    ? `${meta.name} (${meta.age}, ${meta.role}) is currently ${meta.activity} at ${meta.location} in ${meta.townName}${meta.weather ? ` (${meta.weather})` : ''}. Watch live on AI Town TV.`
    : `Watch Channel ${chPad} live on AI Town TV · Carolinas - 1,620 autonomous AI residents.`;
  const pageUrl = `${origin}/?ch=${ch}`;
  const ogImage = `${origin}/og-card/${ch}.png?v=${Math.floor(Date.now() / 300000)}`;

  return [
    `<title>${escHtml(title)}</title>`,
    `<meta name="description" content="${escHtml(desc)}" />`,
    `<meta property="og:type" content="profile" />`,
    `<meta property="og:site_name" content="AI Town TV · Carolinas" />`,
    `<meta property="og:title" content="${escHtml(title)}" />`,
    `<meta property="og:description" content="${escHtml(desc)}" />`,
    `<meta property="og:url" content="${escHtml(pageUrl)}" />`,
    `<meta property="og:image" content="${escHtml(ogImage)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${escHtml(title)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escHtml(title)}" />`,
    `<meta name="twitter:description" content="${escHtml(desc)}" />`,
    `<meta name="twitter:image" content="${escHtml(ogImage)}" />`,
  ].join('\n    ');
}

function renderOgCardSvg(ch, meta, origin, faceHref) {
  const chPad = String(ch).padStart(4, '0');
  const accent = meta?.color || '#d8ff3e';
  const name = escHtml(meta?.name || `Channel ${chPad}`);
  const role = escHtml(meta ? `${meta.role} · Age ${meta.age}` : 'Carolinas Resident');
  const archetype = escHtml((meta?.archetype || 'live').replace(/_/g, ' ').toUpperCase());
  const activity = escHtml(meta?.activity || 'Live on AI Town TV');
  const location = escHtml(meta ? `${meta.location} · ${meta.townName}` : 'Carolinas Network');
  const weather = escHtml(meta?.weather || '');
  const traits = (meta?.traits ?? []).slice(0, 4);
  const faceUrl = escHtml(faceHref || `${origin}/faces/${ch}.jpg`);
  const initials = escHtml(
    (meta?.name || `CH${ch}`)
      .split(/\s+/)
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase(),
  );

  const traitPills = traits
    .map((t, i) => {
      const x = 420 + i * 175;
      return `<g transform="translate(${x}, 470)">
        <rect width="160" height="38" rx="19" fill="#171d2b" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
        <text x="80" y="24" text-anchor="middle" fill="#e6edf7" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="600">${escHtml(t)}</text>
      </g>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090c12"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <clipPath id="avatarClip">
      <rect x="72" y="135" width="290" height="360" rx="24"/>
    </clipPath>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect x="28" y="28" width="1144" height="574" rx="28" fill="#0d121c" stroke="#242e42" stroke-width="2"/>
  <rect x="72" y="64" width="170" height="40" rx="20" fill="${accent}"/>
  <circle cx="98" cy="84" r="6" fill="#090c12"/>
  <text x="114" y="90" fill="#090c12" font-family="monospace" font-size="18" font-weight="800">CH ${chPad} · LIVE</text>
  <rect x="256" y="64" width="210" height="40" rx="20" fill="#161e2e" stroke="#2c3852" stroke-width="1.5"/>
  <text x="361" y="90" text-anchor="middle" fill="#9fb0cc" font-family="monospace" font-size="15" font-weight="700">${archetype}</text>
  <text x="1128" y="90" text-anchor="end" fill="#6f82a3" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="700">AI TOWN TV · CAROLINAS</text>

  <rect x="72" y="135" width="290" height="360" rx="24" fill="#182032" stroke="${accent}" stroke-width="3"/>
  <text x="217" y="335" text-anchor="middle" fill="${accent}" font-family="system-ui, -apple-system, sans-serif" font-size="88" font-weight="800">${initials}</text>
  <image href="${faceUrl}" x="72" y="135" width="290" height="360" preserveAspectRatio="xMidYMid slice" clip-path="url(#avatarClip)"/>

  <text x="420" y="195" fill="#f8fafc" font-family="system-ui, -apple-system, sans-serif" font-size="56" font-weight="800">${name}</text>
  <text x="420" y="238" fill="${accent}" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="600">${role}</text>

  <rect x="420" y="274" width="708" height="162" rx="18" fill="#131a29" stroke="#253047" stroke-width="1.5"/>
  <text x="448" y="314" fill="#7c8ea8" font-family="monospace" font-size="15" font-weight="700">CURRENTLY DOING</text>
  <text x="448" y="352" fill="#f1f5f9" font-family="system-ui, -apple-system, sans-serif" font-size="28" font-weight="700">${activity}</text>
  <text x="448" y="404" fill="#94a3b8" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="500">${location}${meta?.localTime ? `  ·  ${escHtml(meta.localTime)}` : ''}${weather ? `  ·  ${weather}` : ''}</text>

  ${traitPills}
</svg>`;
}

function cacheControlFor(file, ext) {
  if (file.includes('/assets/')) return 'public, max-age=31536000, immutable';
  if (file.includes('/faces/') || file.includes('/realview/')) {
    if (ext === '.json') return 'public, max-age=3600, stale-while-revalidate=86400';
    return 'public, max-age=604800, stale-while-revalidate=2592000';
  }
  if (ext === '.ico' || ext === '.png' || ext === '.jpg' || ext === '.webp' || ext === '.svg') {
    return 'public, max-age=604800, stale-while-revalidate=2592000';
  }
  return 'no-cache';
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 2 MiB limit');
  }
}

async function readBoundedBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export function createAitownServer(options = {}) {
  const root = resolve(options.root ?? process.argv[2] ?? 'dist');
  const adminProxyTimeoutMs = options.adminProxyTimeoutMs ?? 90_000;
  const canonicalOrigin = resolveCanonicalOrigin(
    options.canonicalOrigin ??
      process.env.AITOWN_CANONICAL_ORIGIN ??
      process.env.CANONICAL_ORIGIN,
  );
  const convexHttpUrl = String(
    options.convexHttpUrl ?? process.env.CONVEX_HTTP_URL ?? 'http://127.0.0.1:3211',
  ).replace(/\/$/, '');
  const convexSiteUrl = String(
    options.convexSiteUrl ??
      process.env.CONVEX_SITE_URL ??
      (process.env.VITE_CONVEX_URL?.includes('.convex.cloud')
        ? process.env.VITE_CONVEX_URL.replace('.convex.cloud', '.convex.site')
        : convexHttpUrl),
  ).replace(/\/$/, '');

  const metaCache = new Map();
  const fileCache = new Map();
  const pngCache = new Map();
  let cachedIndexHtml = null;
  let cachedIndexMtimeMs = -1;

  async function faceDataUri(ch) {
    try {
      const buf = await readFile(join(root, 'faces', `${ch}.jpg`));
      return `data:image/jpeg;base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }

  async function fetchChannelMeta(ch) {
    if (!convexSiteUrl || !ch) return null;
    const hit = metaCache.get(ch);
    if (hit && Date.now() - hit.at < META_TTL_MS) return hit.data;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 450);
      const res = await fetch(`${convexSiteUrl}/channel-meta?ch=${ch}`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return hit?.data ?? null;
      const data = await res.json();
      metaCache.set(ch, { at: Date.now(), data });
      if (metaCache.size > 500) metaCache.delete(metaCache.keys().next().value);
      return data;
    } catch {
      return hit?.data ?? null;
    }
  }

  async function sendPayload(req, res, buf, ext, cacheControl, status = 200) {
    const headers = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': cacheControl,
      ...SECURITY_HEADERS,
    };
    let out = buf;
    if (COMPRESSIBLE.has(ext) && buf.length >= 1024) {
      const ae = String(req.headers['accept-encoding'] ?? '');
      headers['Vary'] = 'Accept-Encoding';
      if (ae.includes('br')) {
        out = await brotliAsync(buf);
        headers['Content-Encoding'] = 'br';
      } else if (ae.includes('gzip')) {
        out = await gzipAsync(buf);
        headers['Content-Encoding'] = 'gzip';
      }
    }
    headers['Content-Length'] = out.length;
    res.writeHead(status, headers);
    res.end(out);
  }

  async function send(req, res, file, status = 200, cacheControlOverride = null) {
    const ext = extname(file).toLowerCase();
    const cacheControl = cacheControlOverride ?? cacheControlFor(file, ext);
    const ae = String(req.headers['accept-encoding'] ?? '');
    const enc = COMPRESSIBLE.has(ext)
      ? ae.includes('br')
        ? 'br'
        : ae.includes('gzip')
          ? 'gzip'
          : 'raw'
      : 'raw';
    const cacheable = !cacheControlOverride && (file.includes('/assets/') || ext === '.json');
    const cacheKey = `${file}:${enc}`;

    if (cacheable) {
      const hit = fileCache.get(cacheKey);
      if (hit) {
        const headers = {
          'Content-Type': MIME[ext] ?? 'application/octet-stream',
          'Cache-Control': hit.cacheControl,
          ...SECURITY_HEADERS,
          'Content-Length': hit.buf.length,
        };
        if (hit.encoding) {
          headers['Content-Encoding'] = hit.encoding;
          headers['Vary'] = 'Accept-Encoding';
        }
        res.writeHead(status, headers);
        res.end(hit.buf);
        return;
      }
    }

    const body = await readFile(file);
    if (cacheable && COMPRESSIBLE.has(ext) && body.length >= 1024) {
      let out = body;
      let encoding = null;
      if (enc === 'br') {
        out = await brotliAsync(body);
        encoding = 'br';
      } else if (enc === 'gzip') {
        out = await gzipAsync(body);
        encoding = 'gzip';
      }
      if (fileCache.size < 120) {
        fileCache.set(cacheKey, { buf: out, ext, cacheControl, encoding });
      }
      const headers = {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': cacheControl,
        ...SECURITY_HEADERS,
        'Content-Length': out.length,
      };
      if (encoding) {
        headers['Content-Encoding'] = encoding;
        headers['Vary'] = 'Accept-Encoding';
      }
      res.writeHead(status, headers);
      res.end(out);
      return;
    }

    await sendPayload(req, res, body, ext, cacheControl, status);
  }

  // A second gate in front of Convex: per-caller and a shared ceiling, so one
  // script cannot spend the voice key for the whole town.
  const voiceHitsByIp = new Map();
  let voiceHitsAll = [];
  function voiceRateOk(ip, now = Date.now()) {
    voiceHitsAll = voiceHitsAll.filter((at) => now - at < VOICE_RATE_WINDOW_MS);
    const recent = (voiceHitsByIp.get(ip) ?? []).filter((at) => now - at < VOICE_RATE_WINDOW_MS);
    if (recent.length >= VOICE_RATE_MAX_PER_IP || voiceHitsAll.length >= VOICE_RATE_MAX_ALL) {
      voiceHitsByIp.set(ip, recent);
      return false;
    }
    recent.push(now);
    voiceHitsByIp.set(ip, recent);
    voiceHitsAll.push(now);
    if (voiceHitsByIp.size > 500) {
      for (const [key, hits] of voiceHitsByIp) {
        if (!hits.some((at) => now - at < VOICE_RATE_WINDOW_MS)) voiceHitsByIp.delete(key);
      }
    }
    return true;
  }

  function voiceCors(req) {
    const origin = String(req.headers.origin ?? '');
    const allowed =
      !origin ||
      origin === canonicalOrigin ||
      origin === 'https://aitown.tv' ||
      origin === 'https://www.aitown.tv' ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    return {
      allowed,
      headers: {
        ...(origin && allowed ? { 'Access-Control-Allow-Origin': origin } : {}),
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
      },
    };
  }

  async function proxyVoiceTts(req, res) {
    const cors = voiceCors(req);
    if (!cors.allowed) {
      const msg = Buffer.from(JSON.stringify({ error: 'origin_not_allowed' }));
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        ...cors.headers,
        'Content-Length': msg.length,
      });
      res.end(msg);
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        ...cors.headers,
      });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      const msg = Buffer.from(JSON.stringify({ error: 'method_not_allowed' }));
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'POST, OPTIONS',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        ...cors.headers,
        'Content-Length': msg.length,
      });
      res.end(msg);
      return;
    }

    let bodyBuf;
    try {
      bodyBuf = await readBoundedBody(req, MAX_VOICE_BODY_BYTES);
    } catch (err) {
      const tooLarge = err instanceof PayloadTooLargeError;
      const msg = Buffer.from(
        JSON.stringify({ error: tooLarge ? 'payload_too_large' : 'invalid_body' }),
      );
      res.writeHead(tooLarge ? 413 : 400, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        ...cors.headers,
        'Content-Length': msg.length,
      });
      res.end(msg);
      return;
    }

    const clientIp =
      String(req.headers['cf-connecting-ip'] ?? '').trim() ||
      String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() ||
      req.socket.remoteAddress ||
      'local';
    if (!voiceRateOk(clientIp)) {
      const msg = Buffer.from(JSON.stringify({ error: 'rate_limited' }));
      res.writeHead(429, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '60',
        ...SECURITY_HEADERS,
        ...cors.headers,
        'Content-Length': msg.length,
      });
      res.end(msg);
      return;
    }

    const forwardHeaders = {
      'Content-Type': String(req.headers['content-type'] ?? 'application/json'),
      Accept: 'audio/mpeg',
      'x-forwarded-for': clientIp,
      'x-real-ip': clientIp,
    };
    if (process.env.MIKEE_VOICE_PROXY_SECRET) {
      forwardHeaders['x-aitown-proxy'] = process.env.MIKEE_VOICE_PROXY_SECRET;
    }
    if (req.headers.origin) forwardHeaders.Origin = String(req.headers.origin);

    try {
      const upstreamRes = await fetch(`${convexHttpUrl}/voice/tts`, {
        method: 'POST',
        headers: forwardHeaders,
        body: bodyBuf,
        signal: AbortSignal.timeout(20_000),
      });
      const outBuf = Buffer.from(await upstreamRes.arrayBuffer());
      const contentType = upstreamRes.headers.get('content-type') ?? 'application/json';
      res.writeHead(upstreamRes.status, {
        'Content-Type': contentType,
        'Cache-Control':
          upstreamRes.status === 200 ? 'public, max-age=3600' : 'no-store',
        ...SECURITY_HEADERS,
        ...cors.headers,
        'Content-Length': outBuf.length,
      });
      res.end(outBuf);
    } catch {
      const msg = Buffer.from(JSON.stringify({ error: 'voice_backend_unavailable' }));
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        ...cors.headers,
        'Content-Length': msg.length,
      });
      res.end(msg);
    }
  }

  async function proxyAdminApi(req, res, url) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Cache-Control': 'no-store',
        Allow: 'GET, POST, DELETE, OPTIONS',
        ...SECURITY_HEADERS,
      });
      res.end();
      return;
    }

    let bodyBuf;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        bodyBuf = await readBoundedBody(req, MAX_ADMIN_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          const msg = Buffer.from(
            JSON.stringify({ ok: false, error: 'Request payload exceeds 2 MiB limit' }),
          );
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...SECURITY_HEADERS,
            'Content-Length': msg.length,
          });
          res.end(msg);
          return;
        }
        throw err;
      }
    }

    const forwardHeaders = { Accept: 'application/json' };
    if (req.headers['authorization']) {
      forwardHeaders['Authorization'] = String(req.headers['authorization']);
    }
    if (req.headers['x-admin-token']) {
      forwardHeaders['X-Admin-Token'] = String(req.headers['x-admin-token']);
    }
    if (req.headers['content-type']) {
      forwardHeaders['Content-Type'] = String(req.headers['content-type']);
    }

    try {
      const upstreamUrl = `${convexHttpUrl}${url.pathname}${url.search}`;
      const upstreamRes = await fetch(upstreamUrl, {
        method: req.method ?? 'GET',
        headers: forwardHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
        signal: AbortSignal.timeout(adminProxyTimeoutMs),
      });
      const outBuf = Buffer.from(await upstreamRes.arrayBuffer());
      res.writeHead(upstreamRes.status, {
        'Content-Type':
          upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        'Content-Length': outBuf.length,
      });
      res.end(outBuf);
    } catch {
      const msg = Buffer.from(
        JSON.stringify({ ok: false, error: 'Admin backend upstream unavailable' }),
      );
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        'Content-Length': msg.length,
      });
      res.end(msg);
    }
  }

  return createServer(async (req, res) => {
    try {
      if (req.url === '/healthz') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          ...SECURITY_HEADERS,
        });
        res.end('ok');
        return;
      }

      let url;
      try {
        url = new URL(req.url ?? '/', canonicalOrigin);
      } catch {
        res.writeHead(400, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          ...SECURITY_HEADERS,
        });
        res.end('Bad Request: invalid URL');
        return;
      }

      if (url.pathname === '/admin-api' || url.pathname.startsWith('/admin-api/')) {
        await proxyAdminApi(req, res, url);
        return;
      }

      if (url.pathname === '/voice/tts') {
        await proxyVoiceTts(req, res);
        return;
      }

      const calMatch = url.pathname.match(/^\/calendar\/(?:ch)?(\d{1,4})\.ics$/i);
      if (calMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const ch = Number(calMatch[1]);
        if (ch < 1 || ch > 1620) {
          res.writeHead(400, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            ...SECURITY_HEADERS,
          });
          res.end('Invalid channel number');
          return;
        }
        const days = url.searchParams.get('days');
        const qs = days ? `?ch=${ch}&days=${encodeURIComponent(days)}` : `?ch=${ch}`;
        try {
          const upstreamRes = await fetch(`${convexHttpUrl}/calendar-ics${qs}`, {
            method: req.method ?? 'GET',
            signal: AbortSignal.timeout(10_000),
          });
          const outBuf = Buffer.from(await upstreamRes.arrayBuffer());
          res.writeHead(upstreamRes.status, {
            'Content-Type':
              upstreamRes.headers.get('content-type') ?? 'text/calendar; charset=utf-8',
            'Content-Disposition':
              upstreamRes.headers.get('content-disposition') ??
              `inline; filename="aitown-ch${String(ch).padStart(4, '0')}.ics"`,
            'Cache-Control': 'public, max-age=300',
            ...SECURITY_HEADERS,
            'Content-Length': outBuf.length,
          });
          res.end(req.method === 'HEAD' ? undefined : outBuf);
        } catch {
          res.writeHead(502, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            ...SECURITY_HEADERS,
          });
          res.end('Calendar backend unavailable');
        }
        return;
      }

      const origin = canonicalOrigin;

      const ogMatch = url.pathname.match(/^\/og-card\/(\d+)\.(svg|png)$/i);
      if (ogMatch) {
        const ch = Math.max(1, Math.min(1620, Number(ogMatch[1]) || 1));
        const wantPng = ogMatch[2].toLowerCase() === 'png' && Resvg;
        if (wantPng) {
          const hit = pngCache.get(ch);
          let buf = hit && Date.now() - hit.at < 60_000 ? hit.buf : null;
          if (!buf) {
            const meta = await fetchChannelMeta(ch);
            const svg = renderOgCardSvg(ch, meta, origin, await faceDataUri(ch));
            buf = new Resvg(svg, {
              fitTo: { mode: 'width', value: 1200 },
              font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' },
            })
              .render()
              .asPng();
            pngCache.set(ch, { at: Date.now(), buf });
            if (pngCache.size > 400) pngCache.delete(pngCache.keys().next().value);
          }
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=60',
            ...SECURITY_HEADERS,
          });
          res.end(buf);
          return;
        }
        const meta = await fetchChannelMeta(ch);
        const svg = renderOgCardSvg(ch, meta, origin);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': Buffer.byteLength(svg),
          'Cache-Control': 'public, max-age=30',
          ...SECURITY_HEADERS,
        });
        res.end(svg);
        return;
      }

      const indexPath = join(root, 'index.html');
      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
        await send(req, res, indexPath, 200, 'no-store');
        return;
      }

      let decodedPath;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        res.writeHead(400, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          ...SECURITY_HEADERS,
        });
        res.end('Bad Request: malformed URL path');
        return;
      }

      let path = normalize(decodedPath).replace(/^(\.\.(\/|\\|$))+/, '');
      if (path === '/' || path === '') path = '/index.html';
      const file = join(root, path);
      const rootPrefix = root.endsWith(sep) ? root : root + sep;
      if (file !== root && !file.startsWith(rootPrefix)) {
        res.writeHead(403, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          ...SECURITY_HEADERS,
        });
        res.end('forbidden');
        return;
      }
      try {
        const s = await stat(file);
        if (s.isFile() && path !== '/index.html') {
          await send(req, res, file);
          return;
        }
      } catch {
        const reqExt = extname(path).toLowerCase();
        if (
          path.startsWith('/assets/') ||
          ['.js', '.mjs', '.css', '.wasm', '.map'].includes(reqExt)
        ) {
          res.writeHead(404, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            ...SECURITY_HEADERS,
          });
          res.end('Not Found');
          return;
        }
      }

      const ch = parseChannelFromUrl(url);
      if (ch) {
        const idxStat = await stat(indexPath);
        if (!cachedIndexHtml || cachedIndexMtimeMs !== idxStat.mtimeMs) {
          cachedIndexHtml = await readFile(indexPath, 'utf-8');
          cachedIndexMtimeMs = idxStat.mtimeMs;
        }
        let html = cachedIndexHtml;
        const meta = await fetchChannelMeta(ch);
        const tags = buildMetaTags(ch, meta, origin);
        html = html
          .replace(/<title>[\s\S]*?<\/title>/i, '')
          .replace(/<meta\s+name="description"[\s\S]*?\/>/i, '')
          .replace(/<meta\s+property="og:[^"]*"[\s\S]*?\/>/gi, '')
          .replace(/<meta\s+name="twitter:[^"]*"[\s\S]*?\/>/gi, '')
          .replace('</head>', `    ${tags}\n  </head>`);
        await sendPayload(req, res, Buffer.from(html, 'utf-8'), '.html', 'no-cache', 200);
        return;
      }

      await send(req, res, indexPath);
    } catch (e) {
      console.error('[aitown-serve] internal error:', e);
      res.writeHead(500, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      });
      res.end('internal server error');
    }
  });
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
})();

if (isDirectEntry) {
  const root = resolve(process.argv[2] ?? 'dist');
  const port = Number(process.env.PORT ?? 8808);
  createAitownServer({ root }).listen(port, '127.0.0.1', () => {
    console.log(`ai-town static server on http://127.0.0.1:${port} (root ${root})`);
  });
}
