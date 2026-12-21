import type { CandidateRouteClass } from "./types";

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
    let selectedPair: Record<string, unknown> | null = null;
    const localCandidates = new Map<string, Record<string, unknown>>();
    const remoteCandidates = new Map<string, Record<string, unknown>>();

    stats.forEach((report) => {
      const rec = report as unknown as Record<string, unknown>;
      if (rec.type === "local-candidate" && typeof rec.id === "string") {
        localCandidates.set(rec.id, rec);
      } else if (rec.type === "remote-candidate" && typeof rec.id === "string") {
        remoteCandidates.set(rec.id, rec);
      } else if (
        rec.type === "candidate-pair" &&
        (rec.selected === true ||
          (rec.nominated === true && rec.state === "succeeded"))
      ) {
        selectedPair = rec;
      }
    });

    if (!selectedPair) {
      return { routeClass: "unknown", rttMs: null };
    }

    const pair = selectedPair as Record<string, unknown>;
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
