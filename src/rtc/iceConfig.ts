import type { CandidateRouteClass, IceTransportPolicyMode, NetworkRoutingMode } from "./types";

function iceUrlPriority(url: string): number {
  const lower = url.trim().toLowerCase();
  if (lower.startsWith("stun:") || lower.startsWith("stuns:")) {
    return 0;
  }
  if (lower.startsWith("turns:")) {
    return 30;
  }
  if (lower.startsWith("turn:")) {
    if (lower.includes("transport=tcp")) {
      return 20;
    }
    return 10;
  }
  return 40;
}

export function sortIceUrls(urls: string | string[]): string[] {
  const list = Array.isArray(urls) ? urls : [urls];
  const unique = Array.from(
    new Set(list.map((u) => u.trim()).filter((u) => u.length > 0))
  );
  return unique.sort((a, b) => iceUrlPriority(a) - iceUrlPriority(b));
}

export function normalizeIceServers(servers: RTCIceServer[]): RTCIceServer[] {
  const normalized: RTCIceServer[] = [];
  for (const server of servers) {
    const sorted = sortIceUrls(server.urls);
    if (sorted.length === 0) continue;
    normalized.push({
      ...server,
      urls: sorted,
    });
  }
  return normalized.sort((a, b) => {
    const firstA = Array.isArray(a.urls) ? a.urls[0] ?? "" : a.urls;
    const firstB = Array.isArray(b.urls) ? b.urls[0] ?? "" : b.urls;
    return iceUrlPriority(firstA) - iceUrlPriority(firstB);
  });
}

export async function inspectCandidateRoute(
  pc: RTCPeerConnection
): Promise<{ routeClass: CandidateRouteClass; rttMs: number | null }> {
  try {
    const stats = await pc.getStats();
    let transportSelectedPairId: string | null = null;
    let selectedPair: Record<string, unknown> | null = null;
    let fallbackSucceededPair: Record<string, unknown> | null = null;
    const candidatePairs = new Map<string, Record<string, unknown>>();
    const localCandidates = new Map<string, Record<string, unknown>>();
    const remoteCandidates = new Map<string, Record<string, unknown>>();

    stats.forEach((report) => {
      const rec = report as unknown as Record<string, unknown>;
      if (rec.type === "local-candidate" && typeof rec.id === "string") {
        localCandidates.set(rec.id, rec);
      } else if (rec.type === "remote-candidate" && typeof rec.id === "string") {
        remoteCandidates.set(rec.id, rec);
      } else if (
        rec.type === "transport" &&
        typeof rec.selectedCandidatePairId === "string" &&
        rec.selectedCandidatePairId.length > 0
      ) {
        transportSelectedPairId = rec.selectedCandidatePairId;
      } else if (rec.type === "candidate-pair") {
        if (typeof rec.id === "string") {
          candidatePairs.set(rec.id, rec);
        }
        if (
          rec.selected === true ||
          (rec.nominated === true && rec.state === "succeeded")
        ) {
          selectedPair = rec;
        } else if (rec.state === "succeeded") {
          // R910-01 (v0.9.11): Never confirm an unselected, un-nominated zero-byte connectivity check as the active route!
          const curBytes =
            Number(rec.bytesReceived ?? 0) + Number(rec.bytesSent ?? 0);
          if (curBytes > 0) {
            const prevBytes =
              Number(fallbackSucceededPair?.bytesReceived ?? 0) +
              Number(fallbackSucceededPair?.bytesSent ?? 0);
            if (!fallbackSucceededPair || curBytes > prevBytes) {
              fallbackSucceededPair = rec;
            }
          }
        }
      }
    });

    const activePair: Record<string, unknown> | null =
      (transportSelectedPairId ? candidatePairs.get(transportSelectedPairId) ?? null : null) ??
      selectedPair ??
      fallbackSucceededPair;

    if (!activePair) {
      return { routeClass: "unknown", rttMs: null };
    }

    const pair = activePair;

    const local =
      typeof pair.localCandidateId === "string"
        ? localCandidates.get(pair.localCandidateId)
        : undefined;
    const remote =
      typeof pair.remoteCandidateId === "string"
        ? remoteCandidates.get(pair.remoteCandidateId)
        : undefined;

    const localType = String(local?.candidateType ?? "");
    const remoteType = String(remote?.candidateType ?? "");

    let routeClass: CandidateRouteClass = "unknown";
    if (localType === "relay" || remoteType === "relay") {
      routeClass = "turn-relay";
    } else if (
      localType === "srflx" ||
      remoteType === "srflx" ||
      localType === "prflx" ||
      remoteType === "prflx"
    ) {
      routeClass = "stun-p2p";
    } else if (localType === "host" && remoteType === "host") {
      routeClass = "direct-host";
    }

    const rttSec =
      typeof pair.currentRoundTripTime === "number"
        ? pair.currentRoundTripTime
        : null;
    const rttMs = rttSec !== null ? Math.round(rttSec * 1000) : null;

    return { routeClass, rttMs };
  } catch {
    return { routeClass: "unknown", rttMs: null };
  }
}


/**
 * Filters and normalizes ICE servers according to the active WebRTC iceTransportPolicy.
 * In `relay` mode (Closed Intranet forced TURN relay), strictly strips non-TURN entries so
 * no STUN server is ever queried even as a fallback.
 */
export function filterIceServersForPolicy(
  servers: RTCIceServer[],
  policy: IceTransportPolicyMode = "all"
): RTCIceServer[] {
  const normalized = normalizeIceServers(servers);
  if (policy !== "relay") {
    return normalized;
  }

  const relayOnly: RTCIceServer[] = [];
  for (const server of normalized) {
    const rawList = Array.isArray(server.urls) ? server.urls : [server.urls];
    const turnUrls = rawList.filter((u) => {
      const lower = u.trim().toLowerCase();
      return lower.startsWith("turn:") || lower.startsWith("turns:");
    });
    if (turnUrls.length > 0) {
      relayOnly.push({
        ...server,
        urls: turnUrls,
      });
    }
  }
  return relayOnly;
}

export function buildPhpConfigSnippet(params: {
  mode: NetworkRoutingMode;
  stunUrls: string[];
  turnEnabled: boolean;
  turnUrls: string[];
  turnTtlSec: number;
  forceTurnRelay: boolean;
}): string {
  const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const uniqueStuns = Array.from(
    new Set(params.stunUrls.map((u) => u.trim()).filter((u) => u.length > 0))
  );
  const stunLines =
    params.mode === "standard"
      ? Array.from(new Set(["stun:stun.l.google.com:19302", ...uniqueStuns])).map(
          (u) => `'${esc(u)}'`
        )
      : params.mode === "private"
        ? uniqueStuns.map((u) => `'${esc(u)}'`)
        : [];

  const iceBlock =
    stunLines.length === 0
      ? "    'ice_servers' => [],"
      : `    'ice_servers' => [\n        ['urls' => [\n${stunLines.map((u) => `            ${u},`).join("\n")}\n        ]],\n    ],`;

  const turnUrlsBlock =
    params.turnUrls.length === 0
      ? "        'urls'          => [],"
      : `        'urls'          => [\n${params.turnUrls.map((u) => `            '${esc(u)}',`).join("\n")}\n        ],`;

  const forceRelayBool = params.mode === "closed" && params.forceTurnRelay ? "true" : "false";
  const turnEnabledBool = params.turnEnabled && params.turnUrls.length > 0 ? "true" : "false";

  return [
    "<?php",
    "declare(strict_types=1);",
    "",
    "return [",
    `    'network_mode'     => '${params.mode}',`,
    `    'force_turn_relay' => ${forceRelayBool},`,
    "",
    iceBlock,
    "",
    "    'turn' => [",
    `        'enabled'       => ${turnEnabledBool},`,
    turnUrlsBlock,
    turnEnabledBool === "true"
      ? "        'shared_secret' => 'REPLACE_WITH_24+_CHAR_RANDOM_SECRET',"
      : "        'shared_secret' => '',",
    `        'ttl_sec'       => ${Math.max(60, Math.min(86400, Math.round(params.turnTtlSec || 600)))},`,
    "    ],",
    "];",
    "",
  ].join("\n");
}


/**
 * P2-04 (v0.4.5): Computes proportional pre-expiry lead time (seconds) for ephemeral TURN credentials.
 * Ensures short TTLs (e.g., 60s) refresh at ~75% of TTL (45s) instead of spinning every 1s.
 */
export function computeTurnRefreshLeadSec(ttlSec: number): number {
  const safeTtl = Math.max(10, Math.floor(Number.isFinite(ttlSec) ? ttlSec : 600));
  return Math.max(10, Math.min(60, Math.floor(safeTtl * 0.25)));
}

/**
 * P2-04 (v0.4.5): Computes next proactive TURN refresh delay in milliseconds.
 * - TTL=60s   -> ~45,000 ms (never 1,000 ms!)
 * - TTL=120s  -> ~90,000 ms
 * - TTL=600s  -> ~450,000 ms
 * - TTL=3600s -> ~2,700,000 ms
 */
export function computeTurnRefreshDelayMs(
  remainingSec: number,
  ttlSec: number
): number {
  const safeTtl = Math.max(60, Math.floor(Number.isFinite(ttlSec) ? ttlSec : 600));
  const safeRemaining = Math.max(0, Math.floor(Number.isFinite(remainingSec) ? remainingSec : 0));
  const leadSec = computeTurnRefreshLeadSec(safeTtl);
  const targetSec = Math.min(
    Math.floor(safeRemaining * 0.75),
    safeRemaining - leadSec
  );
  // Enforce at least 5s minimum delay on proactive scheduling so short TTLs never spam the server
  return Math.max(5_000, targetSec * 1000);
}

/**
 * P2-04 (v0.4.5): Exponential backoff with jitter for transient TURN credential refresh failures.
 * Respects remaining validity window while avoiding tight retry loops.
 */
export function computeTurnRetryBackoffMs(
  failureCount: number,
  remainingSec: number,
  rand: () => number = Math.random
): number {
  const step = Math.max(0, Math.min(Math.floor(failureCount) - 1, 4));
  const baseMs = Math.min(30_000, 2_000 * Math.pow(2, step));
  const jitterFactor = 0.8 + Math.max(0, Math.min(1, rand())) * 0.4;
  let delayMs = Math.round(baseMs * jitterFactor);
  if (Number.isFinite(remainingSec) && remainingSec > 0) {
    const remainingCapMs = Math.max(2_000, Math.floor((remainingSec * 1000) / 2));
    delayMs = Math.min(delayMs, remainingCapMs);
  }
  return Math.max(2_000, delayMs);
}
