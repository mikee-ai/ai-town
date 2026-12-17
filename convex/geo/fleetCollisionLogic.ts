import { maskIpAddress, parseSocks5Endpoint } from './androidDevicesLogic';

/**
 * Fleet-Wide IP, Subnet, and Proxy Collision Firewall (P8).
 *
 * Prevents two unrelated characters from accidentally sharing the same residential `/24`
 * subnet, pinned exit IP, or SOCKS5 proxy gateway, which would correlate their Google
 * accounts. Two characters living at the exact same normalized `homeAddress` (household
 * members) are permitted to share a home gateway.
 */

export interface FleetNetworkPeer {
  channelNumber: number;
  characterName?: string;
  homeAddress?: string;
  pinnedExitIp?: string;
  stickyIpCidr?: string;
  proxyEndpoint?: string;
}

export interface FleetCollisionVerdict {
  ok: boolean;
  reason?: string;
  conflictingChannel?: number;
}

export function normalizeHouseholdKey(homeAddress?: string | null): string {
  if (!homeAddress) return '';
  return homeAddress
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

export function normalizeProxyGatewayKey(proxyEndpoint?: string | null): string {
  if (!proxyEndpoint || !proxyEndpoint.trim()) return '';
  const parsed = parseSocks5Endpoint(proxyEndpoint);
  if (!parsed) return proxyEndpoint.trim().toLowerCase();
  return `${parsed.host.toLowerCase()}:${parsed.port}:${parsed.username ?? ''}`;
}

export function checkFleetNetworkCollision(opts: {
  targetChannel: number;
  targetHomeAddress?: string;
  pinnedExitIp?: string;
  stickyIpCidr?: string;
  proxyEndpoint?: string;
  peers: FleetNetworkPeer[];
}): FleetCollisionVerdict {
  const targetHome = normalizeHouseholdKey(opts.targetHomeAddress);
  const cleanIp = opts.pinnedExitIp?.trim() || undefined;
  const cleanCidr = opts.stickyIpCidr?.trim() || undefined;
  const cleanProxyKey = normalizeProxyGatewayKey(opts.proxyEndpoint);

  for (const peer of opts.peers) {
    if (peer.channelNumber === opts.targetChannel) continue;
    const peerHome = normalizeHouseholdKey(peer.homeAddress);
    if (targetHome && peerHome && targetHome === peerHome) {
      continue;
    }

    const peerChLabel = `CH ${String(peer.channelNumber).padStart(4, '0')}`;
    if (cleanIp && peer.pinnedExitIp && peer.pinnedExitIp.trim() === cleanIp) {
      return {
        ok: false,
        conflictingChannel: peer.channelNumber,
        reason: `Fleet Correlation Firewall (P8): pinnedExitIp ${maskIpAddress(cleanIp)} is already bound to ${peerChLabel}`,
      };
    }
    if (cleanCidr && peer.stickyIpCidr && peer.stickyIpCidr.trim() === cleanCidr) {
      return {
        ok: false,
        conflictingChannel: peer.channelNumber,
        reason: `Fleet Correlation Firewall (P8): stickyIpCidr ${cleanCidr} is already bound to ${peerChLabel} (different residence)`,
      };
    }
    if (cleanProxyKey && peer.proxyEndpoint) {
      if (normalizeProxyGatewayKey(peer.proxyEndpoint) === cleanProxyKey) {
        return {
          ok: false,
          conflictingChannel: peer.channelNumber,
          reason: `Fleet Correlation Firewall (P8): proxyEndpoint gateway is already bound to ${peerChLabel}`,
        };
      }
    }
  }

  return { ok: true };
}
