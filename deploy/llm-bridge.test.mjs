import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import {
  DEFAULT_BRIDGE_ROUTE,
  isWildcardHost,
  parseBridgeRoutes,
  startLlmBridge,
} from './llm-bridge.mjs';

function startEchoServer(tag) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.on('data', (chunk) => {
        sock.write(`${tag}:${chunk.toString('utf8')}`);
      });
    });
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({ server, port: addr.port });
    });
  });
}

function sendTcpMessage(host, port, message) {
  return new Promise((resolvePromise, rejectPromise) => {
    const client = net.connect(port, host, () => {
      client.write(message);
    });
    client.once('error', rejectPromise);
    client.once('data', (chunk) => {
      const text = chunk.toString('utf8');
      client.destroy();
      resolvePromise(text);
    });
  });
}

test('parseBridgeRoutes defaults to Qwen3.8-Flash route on 172.17.0.1:18889->127.0.0.1:18888 (never :18081)', () => {
  assert.equal(DEFAULT_BRIDGE_ROUTE, '172.17.0.1:18889->127.0.0.1:18888');
  const routes = parseBridgeRoutes({});
  assert.deepEqual(routes, [
    {
      listenHost: '172.17.0.1',
      listenPort: 18889,
      targetHost: '127.0.0.1',
      targetPort: 18888,
    },
  ]);
  assert.notEqual(routes[0].targetPort, 18081);
});

test('parseBridgeRoutes refuses wildcard 0.0.0.0 and :: (including non-canonical IPv6) unless ALLOW_PUBLIC_BRIDGE=1', () => {
  assert.equal(isWildcardHost('0.0.0.0'), true);
  assert.equal(isWildcardHost('::'), true);
  assert.equal(isWildcardHost('[::]'), true);
  assert.equal(isWildcardHost('0::'), true);
  assert.equal(isWildcardHost('[0::]'), true);
  assert.equal(isWildcardHost('0:0::0'), true);
  assert.equal(isWildcardHost('0000::0'), true);
  assert.equal(isWildcardHost('0000:0000:0000:0000:0000:0000:0000:0000'), true);
  assert.equal(isWildcardHost('::ffff:0.0.0.0'), true);
  assert.equal(isWildcardHost('127.0.0.1'), false);
  assert.equal(isWildcardHost('::1'), false);

  assert.throws(
    () => parseBridgeRoutes({ LLM_BRIDGE_ROUTES: '0.0.0.0:18889->127.0.0.1:18888' }),
    /wildcard/i,
  );
  assert.throws(
    () => parseBridgeRoutes({ LLM_BRIDGE_ROUTES: '[::]:18889->127.0.0.1:18888' }),
    /wildcard/i,
  );
  assert.throws(
    () => parseBridgeRoutes({ LLM_BRIDGE_ROUTES: '[0::]:0->127.0.0.1:18888' }),
    /wildcard/i,
  );
  assert.throws(
    () => parseBridgeRoutes({ LLM_BRIDGE_ROUTES: '[0:0::0]:18889->127.0.0.1:18888' }),
    /wildcard/i,
  );
  assert.throws(
    () => parseBridgeRoutes({ BRIDGE_HOST: '0.0.0.0', BRIDGE_PORT: '18889' }),
    /wildcard/i,
  );

  const allowed = parseBridgeRoutes({
    LLM_BRIDGE_ROUTES: '0.0.0.0:18889->127.0.0.1:18888',
    ALLOW_PUBLIC_BRIDGE: '1',
  });
  assert.equal(allowed[0].listenHost, '0.0.0.0');
});

test('parseBridgeRoutes supports backward-compatible single-route BRIDGE_*/LLM_* env fallback', () => {
  const routes = parseBridgeRoutes({
    BRIDGE_HOST: '127.0.0.1',
    BRIDGE_PORT: '19001',
    LLM_HOST: '127.0.0.1',
    LLM_PORT: '19002',
  });
  assert.deepEqual(routes, [
    {
      listenHost: '127.0.0.1',
      listenPort: 19001,
      targetHost: '127.0.0.1',
      targetPort: 19002,
    },
  ]);
});

test('startLlmBridge forwards multiple LLM_BRIDGE_ROUTES concurrently and shuts down cleanly', async (t) => {
  const upA = await startEchoServer('A');
  const upB = await startEchoServer('B');

  const bridge = await startLlmBridge({
    env: {
      LLM_BRIDGE_ROUTES: `127.0.0.1:0->127.0.0.1:${upA.port}, 127.0.0.1:0->127.0.0.1:${upB.port}`,
    },
  });

  t.after(async () => {
    await bridge.close();
    await new Promise((r) => upA.server.close(r));
    await new Promise((r) => upB.server.close(r));
  });

  assert.equal(bridge.routes.length, 2);
  const [resA, resB] = await Promise.all([
    sendTcpMessage('127.0.0.1', bridge.routes[0].listenPort, 'ping1'),
    sendTcpMessage('127.0.0.1', bridge.routes[1].listenPort, 'ping2'),
  ]);
  assert.equal(resA, 'A:ping1');
  assert.equal(resB, 'B:ping2');

  await bridge.close();
  await assert.rejects(
    sendTcpMessage('127.0.0.1', bridge.routes[0].listenPort, 'after-close'),
  );
});

test('startLlmBridge preserves half-closed TCP connections until upstream finishes responding', async (t) => {
  const upstream = net.createServer({ allowHalfOpen: true }, (sock) => {
    const chunks = [];
    sock.on('error', () => {});
    sock.on('data', (chunk) => chunks.push(chunk));
    sock.on('end', () => {
      const req = Buffer.concat(chunks).toString('utf8');
      setTimeout(() => {
        sock.end(`RESP:${req}`);
      }, 25);
    });
  });

  await new Promise((resolvePromise, rejectPromise) => {
    upstream.once('error', rejectPromise);
    upstream.listen(0, '127.0.0.1', resolvePromise);
  });
  const upPort = upstream.address().port;

  const bridge = await startLlmBridge({
    env: {
      LLM_BRIDGE_ROUTES: `127.0.0.1:0->127.0.0.1:${upPort}`,
    },
  });

  t.after(async () => {
    await bridge.close();
    await new Promise((r) => upstream.close(r));
  });

  const received = await new Promise((resolvePromise, rejectPromise) => {
    const client = net.connect(bridge.routes[0].listenPort, '127.0.0.1', () => {
      client.write('REQ');
      client.end();
    });
    const out = [];
    client.on('error', rejectPromise);
    client.on('data', (chunk) => out.push(chunk));
    client.on('end', () => resolvePromise(Buffer.concat(out).toString('utf8')));
  });

  assert.equal(received, 'RESP:REQ');
});
