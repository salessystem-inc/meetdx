import type {
  CreateRoomResponse,
  HeartbeatResponse,
  JoinRoomResponse,
  PollSignalsResponse,
  PreflightResponse,
  SignalPayload,
  SignalType,
} from "./types";

export class SignalingHttpError extends Error {
  public readonly status: number;
  public readonly errorCode: string;

  constructor(message: string, status: number, errorCode: string) {
    super(message);
    this.name = "SignalingHttpError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

export interface SignalingClientOptions {
  apiBaseUrl: string;
  fetchImpl?: typeof fetch;
}

export class SignalingClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: SignalingClientOptions) {
    this.baseUrl = options.apiBaseUrl.replace(/\/+$/, "");
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  public async preflight(): Promise<PreflightResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/preflight.php`, {
      method: "GET",
    });
    const data = (await res.json().catch(() => null)) as PreflightResponse | null;
    if (!data) {
      throw new SignalingHttpError(`HTTP ${res.status}`, res.status, "PREFLIGHT_ERROR");
    }
    return data;
  }

  public async createRoom(params: {
    title?: string;
    passcode?: string;
    maxPeers?: number;
    roomId?: string;
  }): Promise<CreateRoomResponse> {
    return this.request<CreateRoomResponse>("index.php?action=create_room", {
      method: "POST",
      body: {
        title: params.title ?? "",
        passcode: params.passcode,
        max_peers: params.maxPeers,
        room_id: params.roomId,
      },
    });
  }

  public async joinRoom(params: {
    roomId: string;
    displayName: string;
    passcode?: string;
    hostSecret?: string;
  }): Promise<JoinRoomResponse> {
    return this.request<JoinRoomResponse>("index.php?action=join_room", {
      method: "POST",
      body: {
        room_id: params.roomId,
        display_name: params.displayName,
        passcode: params.passcode,
        host_secret: params.hostSecret,
      },
    });
  }

  public async leaveRoom(
    roomId: string,
    peerId: string,
    token: string,
    keepalive = false
  ): Promise<void> {
    await this.request("index.php?action=leave_room", {
      method: "POST",
      token,
      keepalive,
      body: { room_id: roomId, peer_id: peerId },
    });
  }

  public async roomControl(params: {
    roomId: string;
    peerId: string;
    token: string;
    command: "lock" | "unlock" | "kick";
    targetPeerId?: string;
  }): Promise<{ ok: true; locked?: boolean; kicked_peer_id?: string; server_time: number }> {
    return this.request("index.php?action=room_control", {
      method: "POST",
      token: params.token,
      body: {
        room_id: params.roomId,
        peer_id: params.peerId,
        command: params.command,
        target_peer_id: params.targetPeerId,
      },
    });
  }

  public async sendSignal(params: {
    roomId: string;
    fromPeerId: string;
    token: string;
    toPeerId: string;
    type: SignalType;
    payload: SignalPayload;
  }): Promise<{ ok: true; signal_id: number; server_time: number }> {
    return this.request("signal.php?action=send", {
      method: "POST",
      token: params.token,
      body: {
        room_id: params.roomId,
        from_peer_id: params.fromPeerId,
        to_peer_id: params.toPeerId,
        type: params.type,
        payload: params.payload,
      },
    });
  }

  public async pollSignals(params: {
    roomId: string;
    peerId: string;
    token: string;
    afterId: number;
    ackId: number;
    signal?: AbortSignal;
  }): Promise<PollSignalsResponse> {
    const qs = new URLSearchParams({
      action: "poll",
      room_id: params.roomId,
      peer_id: params.peerId,
      after_id: String(params.afterId),
      ack_id: String(params.ackId),
    });
    return this.request<PollSignalsResponse>(`signal.php?${qs.toString()}`, {
      method: "GET",
      token: params.token,
      signal: params.signal,
    });
  }

  public async heartbeat(params: {
    roomId: string;
    peerId: string;
    token: string;
    afterId: number;
    signal?: AbortSignal;
  }): Promise<HeartbeatResponse> {
    return this.request<HeartbeatResponse>("signal.php?action=heartbeat", {
      method: "POST",
      token: params.token,
      signal: params.signal,
      body: {
        room_id: params.roomId,
        peer_id: params.peerId,
        after_id: params.afterId,
      },
    });
  }

  private async request<T>(
    path: string,
    init: {
      method: "GET" | "POST";
      token?: string;
      body?: Record<string, unknown>;
      signal?: AbortSignal;
      keepalive?: boolean;
    }
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (init.token) {
      headers["Authorization"] = `Bearer ${init.token}`;
      headers["X-MeetDX-Token"] = init.token;
    }

    const res = await this.fetchFn(`${this.baseUrl}/${path}`, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
      keepalive: init.keepalive,
    });

    const data = (await res.json().catch(() => null)) as
      | (Record<string, unknown> & { ok?: boolean; error?: string; message?: string })
      | null;

    if (!res.ok || !data || data.ok === false) {
      throw new SignalingHttpError(
        String(data?.message ?? `HTTP ${res.status}`),
        res.status,
        String(data?.error ?? "HTTP_ERROR")
      );
    }

    return data as T;
  }
}
