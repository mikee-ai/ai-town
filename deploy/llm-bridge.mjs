#!/usr/bin/env node
/**
 * Loopback TCP bridge for self-hosted Spark LLM tunnels (RadixArk/Qwen3.8-Flash-Next-NVFP4).
 *
 * Containers on the Docker bridge reach host services via 172.17.0.1 (or
 * host.docker.internal), while Spark SSH tunnels bind 127.0.0.1:18888.
 * Supports multi-route forwarding via `LLM_BRIDGE_ROUTES` and refuses wildcard
 * `0.0.0.0` / `::` listeners unless `ALLOW_PUBLIC_BRIDGE=1` is set.
 */
import net from 'node:net';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BRIDGE_ROUTE = '172.17.0.1:18889->127.0.0.1:18888';

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

function parseIpv6Hextets(ip) {
  const pctIdx = ip.indexOf('%');
  const bare = pctIdx === -1 ? ip : ip.slice(0, pctIdx);
  if (!net.isIPv6(bare)) return null;

  let working = bare.toLowerCase();
  const dotIdx = working.lastIndexOf('.');
  let ipv4Hextets = null;
  if (dotIdx !== -1) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = working.slice(lastColon + 1);
    const octets = v4.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    ipv4Hextets = [
      ((octets[0] << 8) | octets[1]).toString(16),
      ((octets[2] << 8) | octets[3]).toString(16),
    ];
    working = working.slice(0, lastColon + 1);
    if (working.endsWith(':') && !working.endsWith('::')) {
      working = working.slice(0, -1);
    }
  }

  const dblIdx = working.indexOf('::');
  let parts;
  if (dblIdx !== -1) {
    const leftRaw = working.slice(0, dblIdx);
    const rightRaw = working.slice(dblIdx + 2);
    const left = leftRaw ? leftRaw.split(':').filter((x) => x.length > 0) : [];
    const right = rightRaw ? rightRaw.split(':').filter((x) => x.length > 0) : [];
    if (ipv4Hextets) right.push(...ipv4Hextets);
    const fillCount = 8 - (left.length + right.length);
    if (fillCount < 1) return null;
    parts = [...left, ...Array(fillCount).fill('0'), ...right];
  } else {
    parts = working ? working.split(':') : [];
    if (ipv4Hextets) parts.push(...ipv4Hextets);
  }
  if (parts.length !== 8) return null;
  const nums = parts.map((h) => Number.parseInt(h, 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

export function isWildcardHost(host) {
  let normalized = String(host ?? '')
    .trim()
    .replace(/^\[(.*)\]$/, '$1')
    .toLowerCase();
  const pctIdx = normalized.indexOf('%');
  if (pctIdx !== -1) {
    normalized = normalized.slice(0, pctIdx);
  }
  if (normalized === '0.0.0.0') return true;
  const hextets = parseIpv6Hextets(normalized);
  if (!hextets) return false;
  if (hextets.every((h) => h === 0)) return true;
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff &&
    hextets[6] === 0 &&
    hextets[7] === 0
  ) {
    return true;
  }
  return false;
}

function parseHostPort(raw, { allowPortZero = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) {
    throw new Error('Bridge endpoint must not be empty');
  }

  let host;
  let portStr;
  if (text.startsWith('[')) {
    const closeIdx = text.indexOf(']');
    if (closeIdx === -1 || text[closeIdx + 1] !== ':') {
      throw new Error(`Invalid bracketed endpoint: ${text}`);
    }
    host = text.slice(1, closeIdx).trim();
    portStr = text.slice(closeIdx + 2).trim();
  } else {
    const colonIdx = text.lastIndexOf(':');
    if (colonIdx <= 0) {
      throw new Error(`Endpoint must be host:port (received ${text})`);
    }
    host = text.slice(0, colonIdx).trim();
    portStr = text.slice(colonIdx + 1).trim();
  }

  if (!host) {
    throw new Error(`Missing host in endpoint: ${text}`);
  }
  const port = Number(portStr);
  const minPort = allowPortZero ? 0 : 1;
  if (!Number.isInteger(port) || port < minPort || port > 65535) {
    throw new Error(`Invalid port in endpoint: ${text}`);
  }
  return { host, port };
}

export function parseBridgeRoutes(env = process.env, options = {}) {
  const allowPublic = Boolean(
    options.allowPublic ?? isTruthy(env.ALLOW_PUBLIC_BRIDGE),
  );
  const rawRoutes = String(env.LLM_BRIDGE_ROUTES ?? '').trim();

  let routes;
  if (rawRoutes) {
    routes = rawRoutes
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const parts = entry.split('->');
        if (parts.length !== 2) {
          throw new Error(
            `Invalid bridge route "${entry}" (expected listenHost:listenPort->targetHost:targetPort)`,
          );
        }
        const listen = parseHostPort(parts[0], { allowPortZero: true });
        const target = parseHostPort(parts[1], { allowPortZero: false });
        return {
          listenHost: listen.host,
          listenPort: listen.port,
          targetHost: target.host,
          targetPort: target.port,
        };
      });
    if (routes.length === 0) {
      throw new Error('LLM_BRIDGE_ROUTES produced zero valid routes');
    }
  } else if (
    env.BRIDGE_HOST !== undefined ||
    env.BRIDGE_PORT !== undefined ||
    env.LLM_HOST !== undefined ||
    env.LLM_PORT !== undefined
  ) {
    const listenHost = String(env.BRIDGE_HOST ?? '172.17.0.1').trim();
    const listenPort = Number(env.BRIDGE_PORT ?? 18889);
    const targetHost = String(env.LLM_HOST ?? '127.0.0.1').trim();
    const targetPort = Number(env.LLM_PORT ?? 18888);
    if (!listenHost || !targetHost) {
      throw new Error('BRIDGE_HOST and LLM_HOST must be non-empty');
    }
    if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
      throw new Error(`Invalid BRIDGE_PORT: ${env.BRIDGE_PORT}`);
    }
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new Error(`Invalid LLM_PORT: ${env.LLM_PORT}`);
    }
    routes = [{ listenHost, listenPort, targetHost, targetPort }];
  } else {
    const [listenPart, targetPart] = DEFAULT_BRIDGE_ROUTE.split('->');
    const listen = parseHostPort(listenPart, { allowPortZero: true });
    const target = parseHostPort(targetPart, { allowPortZero: false });
    routes = [
      {
        listenHost: listen.host,
        listenPort: listen.port,
        targetHost: target.host,
        targetPort: target.port,
      },
    ];
  }

  for (const route of routes) {
    if (!allowPublic && isWildcardHost(route.listenHost)) {
      throw new Error(
        `Refusing wildcard bind host "${route.listenHost}" without ALLOW_PUBLIC_BRIDGE=1`,
      );
    }
  }
  return routes;
}

function listenRoute(route, sockets) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      const upstream = net.connect({
        port: route.targetPort,
        host: route.targetHost,
        allowHalfOpen: true,
      });
      sockets.add(client);
      sockets.add(upstream);

      const abortBoth = () => {
        sockets.delete(client);
        sockets.delete(upstream);
        if (!client.destroyed) client.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };

      client.on('error', abortBoth);
      upstream.on('error', abortBoth);
      client.on('end', () => {
        if (!upstream.writableEnded && !upstream.destroyed) {
          upstream.end();
        }
      });
      upstream.on('end', () => {
        if (!client.writableEnded && !client.destroyed) {
          client.end();
        }
      });
      client.on('close', () => {
        sockets.delete(client);
        if (!upstream.destroyed) upstream.destroy();
      });
      upstream.on('close', (hadError) => {
        sockets.delete(upstream);
        if (hadError && !client.destroyed) {
          client.destroy();
        } else if (!client.writableEnded && !client.destroyed) {
          client.end();
        }
      });
      client.pipe(upstream);
      upstream.pipe(client);
    });

    const onError = (err) => {
      rejectPromise(err);
    };
    server.once('error', onError);
    server.listen(route.listenPort, route.listenHost, () => {
      server.off('error', onError);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : route.listenPort;
      resolvePromise({
        server,
        route: { ...route, listenPort: boundPort },
      });
    });
  });
}

export async function startLlmBridge(options = {}) {
  const routes = options.routes ?? parseBridgeRoutes(options.env ?? process.env, options);
  const sockets = new Set();
  const active = [];

  try {
    for (const route of routes) {
      const started = await listenRoute(route, sockets);
      active.push(started);
    }
  } catch (err) {
    await Promise.all(
      active.map(
        ({ server }) =>
          new Promise((done) => server.close(() => done())),
      ),
    );
    for (const sock of sockets) {
      if (!sock.destroyed) sock.destroy();
    }
    throw err;
  }

  let closingPromise = null;
  const close = () => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      for (const sock of sockets) {
        if (!sock.destroyed) sock.destroy();
      }
      sockets.clear();
      await Promise.all(
        active.map(
          ({ server }) =>
            new Promise((done) => server.close(() => done())),
        ),
      );
    })();
    return closingPromise;
  };

  return {
    routes: active.map((a) => a.route),
    servers: active.map((a) => a.server),
    close,
  };
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(resolve(process.argv[1]))
    );
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
})();

if (isDirectEntry) {
  startLlmBridge()
    .then((bridge) => {
      for (const r of bridge.routes) {
        console.log(
          `llm bridge ${r.listenHost}:${r.listenPort} -> ${r.targetHost}:${r.targetPort}`,
        );
      }
      const shutdown = async () => {
        await bridge.close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(`[llm-bridge] failed to start: ${err.message}`);
      process.exit(1);
    });
}
