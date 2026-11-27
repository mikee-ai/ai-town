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
