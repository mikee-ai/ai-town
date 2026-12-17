import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAitownServer } from './aitown-serve.mjs';

function listenEphemeral(server) {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise(addr.port);
    });
  });
}

test('aitown-serve proxies /admin-api/* with auth headers, body limit, no-store, and serves /admin SPA', async (t) => {
  const distDir = await mkdtemp(join(tmpdir(), 'aitown-dist-'));
  await writeFile(join(distDir, 'index.html'), '<!doctype html><html><head><title>AI Town</title></head><body><div id="root"></div></body></html>');

  const received = [];
  const mockConvexHttp = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf-8');
    received.push({
      method: req.method,
      url: req.url,
      authorization: req.headers['authorization'] ?? null,
      xAdminToken: req.headers['x-admin-token'] ?? null,
      body,
    });

    if (req.url === '/admin-api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'aitown-admin-backend' }));
      return;
    }
    if (req.url === '/calendar-ics?ch=110') {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n');
      return;
    }
    if (req.headers['authorization'] !== 'Bearer valid-op-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Admin token rejected' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, echoed: JSON.parse(body || '{}') }));
  });

  const upstreamPort = await listenEphemeral(mockConvexHttp);
  const appServer = createAitownServer({
    root: distDir,
    convexHttpUrl: `http://127.0.0.1:${upstreamPort}`,
  });
  const appPort = await listenEphemeral(appServer);

  t.after(async () => {
    appServer.close();
    mockConvexHttp.close();
    await rm(distDir, { recursive: true, force: true });
  });

  // 1. Health check proxy + Cache-Control: no-store
  const healthRes = await fetch(`http://127.0.0.1:${appPort}/admin-api/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await healthRes.json(), { ok: true, service: 'aitown-admin-backend' });

  // 2. Unauthorized request preserves 401
  const unauthRes = await fetch(`http://127.0.0.1:${appPort}/admin-api/overview`);
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get('cache-control'), 'no-store');

  // 3. Authenticated POST forwards Authorization header, query string, and JSON payload
  const postRes = await fetch(`http://127.0.0.1:${appPort}/admin-api/characters/esim?ch=110`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid-op-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ channelNumber: 110, carrier: 'US Mobile', phoneNumber: '+17045550244' }),
  });
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.ok, true);
  assert.equal(postJson.echoed.channelNumber, 110);
  assert.equal(received.at(-1).url, '/admin-api/characters/esim?ch=110');
  assert.equal(received.at(-1).authorization, 'Bearer valid-op-token');

  // 4. Oversized payload (> 2 MiB) rejected with 413 before hitting upstream
  const hugePayload = JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024 + 1024) });
  const oversizeRes = await fetch(`http://127.0.0.1:${appPort}/admin-api/pool/import`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid-op-token',
      'Content-Type': 'application/json',
    },
    body: hugePayload,
  });
  assert.equal(oversizeRes.status, 413);

  // 5. /admin?ch=110 serves SPA index.html with Cache-Control: no-store (never OG rewrite)
  const adminPageRes = await fetch(`http://127.0.0.1:${appPort}/admin?ch=110`);
  assert.equal(adminPageRes.status, 200);
  assert.equal(adminPageRes.headers.get('cache-control'), 'no-store');
  const html = await adminPageRes.text();
  assert.match(html, /<div id="root"><\/div>/);

  // 6. /calendar/ch0110.ics proxies public iCalendar feed to /calendar-ics?ch=110
  const calRes = await fetch(`http://127.0.0.1:${appPort}/calendar/ch0110.ics`);
  assert.equal(calRes.status, 200);
  assert.match(calRes.headers.get('content-type') ?? '', /text\/calendar/);
  assert.match(await calRes.text(), /BEGIN:VCALENDAR/);
});

test('aitown-serve honors options.adminProxyTimeoutMs (defaulting to 90_000ms for live IMAPS/SMTPS probes)', async (t) => {
  const distDir = await mkdtemp(join(tmpdir(), 'aitown-timeout-'));
  await writeFile(join(distDir, 'index.html'), '<!doctype html><html><body></body></html>');

  const slowUpstream = createServer(async (_req, res) => {
    await new Promise((r) => setTimeout(r, 150));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listenEphemeral(slowUpstream);

  const shortTimeoutServer = createAitownServer({
    root: distDir,
    convexHttpUrl: `http://127.0.0.1:${upstreamPort}`,
    adminProxyTimeoutMs: 40,
  });
  const shortPort = await listenEphemeral(shortTimeoutServer);

  const defaultTimeoutServer = createAitownServer({
    root: distDir,
    convexHttpUrl: `http://127.0.0.1:${upstreamPort}`,
  });
  const defaultPort = await listenEphemeral(defaultTimeoutServer);

  t.after(async () => {
    shortTimeoutServer.close();
    defaultTimeoutServer.close();
    slowUpstream.close();
    await rm(distDir, { recursive: true, force: true });
  });

  const timedOutRes = await fetch(`http://127.0.0.1:${shortPort}/admin-api/health`);
  assert.equal(timedOutRes.status, 502);

  const okRes = await fetch(`http://127.0.0.1:${defaultPort}/admin-api/health`);
  assert.equal(okRes.status, 200);
});


test('invalidates cached ?ch= index.html on rebuild and returns 404 for missing /assets/*', async (t) => {
  const distDir = await mkdtemp(join(tmpdir(), 'aitown-rebuild-'));
  const indexPath = join(distDir, 'index.html');
  await writeFile(indexPath, '<!doctype html><html><head><title>AI Town</title></head><body><script type="module" src="/assets/index-old111.js"></script></body></html>');

  const mockUpstream = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'Luca Floyd', age: 57, role: 'bartender', activity: 'working', location: 'Bar', townName: 'Ballantyne' }));
  });
  const upPort = await listenEphemeral(mockUpstream);
  const srv = createAitownServer({ root: distDir, convexHttpUrl: `http://127.0.0.1:${upPort}` });
  const port = await listenEphemeral(srv);

  t.after(async () => {
    srv.close();
    mockUpstream.close();
    await rm(distDir, { recursive: true, force: true });
  });

  const r1 = await fetch(`http://127.0.0.1:${port}/?ch=110`);
  assert.equal(r1.status, 200);
  assert.match(await r1.text(), /index-old111\.js/);

  // Simulate Vite rebuild updating index.html with a new bundle hash
  await new Promise((r) => setTimeout(r, 25));
  await writeFile(indexPath, '<!doctype html><html><head><title>AI Town</title></head><body><script type="module" src="/assets/index-new222.js"></script></body></html>');

  const r2 = await fetch(`http://127.0.0.1:${port}/?ch=110`);
  assert.equal(r2.status, 200);
  const html2 = await r2.text();
  assert.match(html2, /index-new222\.js/);
  assert.doesNotMatch(html2, /index-old111\.js/);

  // Missing /assets/*.js chunk returns 404 Not Found with no-store, NEVER 200 text/html SPA fallback
  const missRes = await fetch(`http://127.0.0.1:${port}/assets/MapCanvas-missing.js`);
  assert.equal(missRes.status, 404);
  assert.equal(missRes.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(missRes.headers.get('content-type') ?? '', /text\/html/);
});

test('aitown-serve enforces canonical origin, returns 400 on malformed URI, sets security headers, and sanitizes 500s', async (t) => {
  const distDir = await mkdtemp(join(tmpdir(), 'aitown-hardening-'));
  const indexPath = join(distDir, 'index.html');
  await writeFile(indexPath, '<!doctype html><html><head><title>AI Town</title></head><body><div id="root"></div></body></html>');

  const mockUpstream = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'Luca Floyd', age: 57, role: 'bartender', activity: 'working', location: 'Bar', townName: 'Ballantyne' }));
  });
  const upPort = await listenEphemeral(mockUpstream);

  const defaultOriginServer = createAitownServer({
    root: distDir,
    convexHttpUrl: `http://127.0.0.1:${upPort}`,
  });
  const defaultPort = await listenEphemeral(defaultOriginServer);

  const customOriginServer = createAitownServer({
    root: distDir,
    convexHttpUrl: `http://127.0.0.1:${upPort}`,
    canonicalOrigin: 'https://staging.aitown.tv/',
  });
  const customPort = await listenEphemeral(customOriginServer);

  const missingDist = await mkdtemp(join(tmpdir(), 'aitown-missing-dist-'));
  const brokenServer = createAitownServer({
    root: missingDist,
    convexHttpUrl: `http://127.0.0.1:${upPort}`,
  });
  const brokenPort = await listenEphemeral(brokenServer);

  t.after(async () => {
    defaultOriginServer.close();
    customOriginServer.close();
    brokenServer.close();
    mockUpstream.close();
    await rm(distDir, { recursive: true, force: true });
    await rm(missingDist, { recursive: true, force: true });
  });

  const assertSecurityHeaders = (res) => {
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'same-origin');
  };

  // 1. Untrusted X-Forwarded-Host / X-Forwarded-Proto cannot poison OG tags or SVG cards
  const htmlRes = await fetch(`http://127.0.0.1:${defaultPort}/?ch=110`, {
    headers: {
      'X-Forwarded-Proto': 'http',
      'X-Forwarded-Host': 'evil.attacker.test',
    },
  });
  assert.equal(htmlRes.status, 200);
  assertSecurityHeaders(htmlRes);
  const html = await htmlRes.text();
  assert.doesNotMatch(html, /evil\.attacker\.test/);
  assert.match(html, /https:\/\/aitown\.tv\/\?ch=110/);
  assert.match(html, /https:\/\/aitown\.tv\/og-card\/110\.png/);

  const svgRes = await fetch(`http://127.0.0.1:${customPort}/og-card/110.svg`, {
    headers: { 'X-Forwarded-Host': 'evil.attacker.test' },
  });
  assert.equal(svgRes.status, 200);
  assertSecurityHeaders(svgRes);
  const svg = await svgRes.text();
  assert.doesNotMatch(svg, /evil\.attacker\.test/);
  assert.match(svg, /https:\/\/staging\.aitown\.tv\/faces\/110\.jpg/);

  // 2. Malformed percent-encoding returns HTTP 400 (never 500) with security headers
  const badPctRes = await fetch(`http://127.0.0.1:${defaultPort}/%E0%A4%A`);
  assert.equal(badPctRes.status, 400);
  assertSecurityHeaders(badPctRes);

  // 3. Static SPA HTML and 404 responses carry security headers
  const adminRes = await fetch(`http://127.0.0.1:${defaultPort}/admin`);
  assert.equal(adminRes.status, 200);
  assertSecurityHeaders(adminRes);

  const notFoundRes = await fetch(`http://127.0.0.1:${defaultPort}/assets/nonexistent.js`);
  assert.equal(notFoundRes.status, 404);
  assertSecurityHeaders(notFoundRes);

  // 4. Unhandled 500 error is sanitized (never leaks filesystem path or ENOENT)
  const errRes = await fetch(`http://127.0.0.1:${brokenPort}/`);
  assert.equal(errRes.status, 500);
  assertSecurityHeaders(errRes);
  const errBody = await errRes.text();
  assert.equal(errBody, 'internal server error');
  assert.doesNotMatch(errBody, /ENOENT/);
  assert.doesNotMatch(errBody, new RegExp(missingDist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('aitown-serve proxies /voice/tts to the Convex HTTP action', async (t) => {
  const distDir = await mkdtemp(join(tmpdir(), 'aitown-voice-dist-'));
  await writeFile(join(distDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');

  const received = [];
  const mockConvexHttp = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push({
      method: req.method,
      url: req.url,
      body: Buffer.concat(chunks).toString('utf-8'),
      forwarded: req.headers['x-forwarded-for'] ?? null,
      origin: req.headers.origin ?? null,
    });
    if (req.url === '/voice/tts' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from([0x49, 0x44, 0x33, 0x04]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const upstreamPort = await listenEphemeral(mockConvexHttp);
  const appServer = createAitownServer({
    root: distDir,
    convexHttpUrl: `http://127.0.0.1:${upstreamPort}`,
  });
  const appPort = await listenEphemeral(appServer);

  t.after(async () => {
    appServer.close();
    mockConvexHttp.close();
    await rm(distDir, { recursive: true, force: true });
  });

  const preflight = await fetch(`http://127.0.0.1:${appPort}/voice/tts`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://aitown.tv' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://aitown.tv');

  const wwwPreflight = await fetch(`http://127.0.0.1:${appPort}/voice/tts`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://www.aitown.tv' },
  });
  assert.equal(wwwPreflight.status, 204);
  assert.equal(wwwPreflight.headers.get('access-control-allow-origin'), 'https://www.aitown.tv');

  const wwwSpoken = await fetch(`http://127.0.0.1:${appPort}/voice/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://www.aitown.tv' },
    body: JSON.stringify({ text: 'Hello from www.', voiceId: 'mikee' }),
  });
  assert.equal(wwwSpoken.status, 200);
  assert.equal(wwwSpoken.headers.get('access-control-allow-origin'), 'https://www.aitown.tv');

  const spoken = await fetch(`http://127.0.0.1:${appPort}/voice/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://aitown.tv' },
    body: JSON.stringify({ text: 'Good evening.', voiceId: 'mikee' }),
  });
  assert.equal(spoken.status, 200);
  assert.match(spoken.headers.get('content-type') ?? '', /audio\/mpeg/);
  assert.equal(spoken.headers.get('cache-control'), 'public, max-age=3600');
  assert.deepEqual([...Buffer.from(await spoken.arrayBuffer())], [0x49, 0x44, 0x33, 0x04]);
  assert.equal(received.at(-1).url, '/voice/tts');
  assert.match(received.at(-1).body, /Good evening/);
  assert.ok(received.at(-1).forwarded);

  const blocked = await fetch(`http://127.0.0.1:${appPort}/voice/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.test' },
    body: JSON.stringify({ text: 'Nope.' }),
  });
  assert.equal(blocked.status, 403);

  const oversized = await fetch(`http://127.0.0.1:${appPort}/voice/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(5000) }),
  });
  assert.equal(oversized.status, 413);
});
