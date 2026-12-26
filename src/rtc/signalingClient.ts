import {
  MEETING_CONTROL_PROTOCOL_VERSION,
  type ClientCapabilities,
  type CreateRoomMeetingOptions,
  type CreateRoomResponse,
  type HeartbeatResponse,
  type JoinRoomResponse,
  type MeetingControlSnapshot,
  type NetworkPolicyPublic,
  type PeerSnapshot,
  type PollSignalsResponse,
  type PreflightResponse,
  type RefreshIceResponse,
  type RoomControlResponse,
  type SaveNetworkConfigRequest,
  type SignalPayload,
  type SignalType,
  type WaitingRoomJoinResponse,
  type WaitingStatusResponse,
} from "./types";

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export class SignalingHttpError extends Error {
  public readonly status: number;
  public readonly errorCode: string;
  public readonly payload: Record<string, unknown> | null;

  constructor(
    message: string,
    status: number,
    errorCode: string,
    payload: Record<string, unknown> | null = null
  ) {
    super(message);
    this.name = "SignalingHttpError";
    this.status = status;
    this.errorCode = errorCode;
    this.payload = payload;
  }
}

export class SignalingTimeoutError extends Error {
  public readonly timeoutMs: number;

  constructor(path: string, timeoutMs: number) {
    super(`Signaling request timed out after ${timeoutMs}ms (${path})`);
    this.name = "SignalingTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export interface SignalingClientOptions {
  apiBaseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class SignalingClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly defaultTimeoutMs: number;

  constructor(options: SignalingClientOptions) {
    this.baseUrl = options.apiBaseUrl.replace(/\/+$/, "");
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.defaultTimeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  }

  public async preflight(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<PreflightResponse> {
    const { status, data } = await this.fetchJsonWithTimeout<PreflightResponse>(
      `${this.baseUrl}/preflight.php`,
      { method: "GET" },
      options?.signal,
      options?.timeoutMs
    );
    if (!data) {
      throw new SignalingHttpError(`HTTP ${status}`, status, "PREFLIGHT_ERROR");
    }
    return data;
  }

  public async getNetworkConfig(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<NetworkPolicyPublic> {
    return this.request<NetworkPolicyPublic>("index.php?action=get_network_config", {
      method: "GET",
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  public async saveNetworkConfig(
    payload: SaveNetworkConfigRequest,
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
    }
  ): Promise<NetworkPolicyPublic> {
    const { admin_secret, setup_token, ...rest } = payload;
    return this.request<NetworkPolicyPublic>("index.php?action=save_network_config", {
      method: "POST",
      adminSecret: admin_secret,
      setupToken: setup_token,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      body: rest as unknown as Record<string, unknown>,
    });
  }

  public async refreshIce(params: {
    roomId: string;
    peerId: string;
    token: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<RefreshIceResponse> {
    return this.request<RefreshIceResponse>("index.php?action=refresh_ice", {
      method: "POST",
      token: params.token,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        peer_id: params.peerId,
      },
    });
  }

  public async createRoom(params: {
    title?: string;
    passcode?: string;
    maxPeers?: number;
    roomId?: string;
    meetingOptions?: CreateRoomMeetingOptions;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<CreateRoomResponse> {
    return this.request<CreateRoomResponse>("index.php?action=create_room", {
      method: "POST",
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        title: params.title ?? "",
        passcode: params.passcode,
        max_peers: params.maxPeers,
        room_id: params.roomId,
        meeting_options: params.meetingOptions,
      },
    });
  }

  public async requestJoin(params: {
    roomId: string;
    displayName: string;
    passcode?: string;
    hostSecret?: string;
    recoveryIdempotencyKey?: string;
    clientCapabilities?: ClientCapabilities;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<JoinRoomResponse | WaitingRoomJoinResponse> {
    return this.request<JoinRoomResponse | WaitingRoomJoinResponse>("index.php?action=request_join", {
      method: "POST",
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        display_name: params.displayName,
        passcode: params.passcode,
        host_secret: params.hostSecret,
        ...(params.recoveryIdempotencyKey ? { recovery_idempotency_key: params.recoveryIdempotencyKey } : {}),
        client_capabilities: params.clientCapabilities ?? {
          meeting_control_version: MEETING_CONTROL_PROTOCOL_VERSION,
        },
      },
    });
  }

  public async joinRoom(params: {
    roomId: string;
    displayName: string;
    passcode?: string;
    hostSecret?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<JoinRoomResponse> {
    const res = await this.requestJoin(params);
    if ("admission_status" in res && res.admission_status === "waiting") {
      throw new SignalingHttpError(
        "Waiting for host admission",
        403,
        "WAITING_FOR_ADMISSION",
        res as unknown as Record<string, unknown>
      );
    }
    return res as JoinRoomResponse;
  }

  public async waitingStatus(params: {
    roomId: string;
    requestId: string;
    waitingToken: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<WaitingStatusResponse> {
    const q = new URLSearchParams({
      action: "waiting_status",
      room_id: params.roomId,
      request_id: params.requestId,
    });
    return this.request<WaitingStatusResponse>(`index.php?${q.toString()}`, {
      method: "GET",
      token: params.waitingToken,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
    });
  }

  public async cancelJoin(params: {
    roomId: string;
    requestId: string;
    waitingToken: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; admission_status: string; server_time: number }> {
    return this.request("index.php?action=cancel_join", {
      method: "POST",
      token: params.waitingToken,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        request_id: params.requestId,
      },
    });
  }

  public async ackWaitingHandoff(params: {
    roomId: string;
    requestId: string;
    waitingToken: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; acked: boolean; server_time: number }> {
    return this.request("index.php?action=ack_waiting_handoff", {
      method: "POST",
      token: params.waitingToken,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        request_id: params.requestId,
      },
    });
  }

  public async redeemAdmission(params: {
    roomId: string;
    requestId: string;
    waitingToken: string;
    idempotencyKey?: string;
    clientCapabilities?: ClientCapabilities;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<JoinRoomResponse> {
    return this.request<JoinRoomResponse>("index.php?action=redeem_admission", {
      method: "POST",
      token: params.waitingToken,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        request_id: params.requestId,
        ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
        client_capabilities: params.clientCapabilities ?? {
          meeting_control_version: MEETING_CONTROL_PROTOCOL_VERSION,
        },
      },
    });
  }

  public async getMeetingPolicy(params: {
    roomId: string;
    peerId: string;
    token: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; policy_revision?: string; meeting_policy_revision?: number; meeting_control: MeetingControlSnapshot; peers: PeerSnapshot[]; auth_lease_ttl_sec?: number; server_time: number }> {
    const q = new URLSearchParams({
      action: "get_meeting_policy",
      room_id: params.roomId,
      peer_id: params.peerId,
    });
    return this.request(`index.php?${q.toString()}`, {
      method: "GET",
      token: params.token,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
    });
  }

  public async leaveRoom(
    roomId: string,
    peerId: string,
    token: string,
    keepalive = false,
    transferToPeerId?: string
  ): Promise<void> {
    await this.request("index.php?action=leave_room", {
      method: "POST",
      token,
      keepalive,
      body: {
        room_id: roomId,
        peer_id: peerId,
        ...(transferToPeerId ? { transfer_to_peer_id: transferToPeerId } : {}),
      },
    });
  }

  public async roomControl(params: {
    roomId: string;
    peerId: string;
    token: string;
    command: string;
    targetPeerId?: string;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<RoomControlResponse> {
    return this.request<RoomControlResponse>("index.php?action=room_control", {
      method: "POST",
      token: params.token,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        ...(params.extra ?? {}),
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
    clientSignalId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; signal_id: number; deduplicated?: boolean; server_time: number }> {
    return this.request("signal.php?action=send", {
      method: "POST",
      token: params.token,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        from_peer_id: params.fromPeerId,
        to_peer_id: params.toPeerId,
        type: params.type,
        payload: params.payload,
        ...(params.clientSignalId ? { client_signal_id: params.clientSignalId } : {}),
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
    timeoutMs?: number;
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
      timeoutMs: params.timeoutMs,
    });
  }

  public async heartbeat(params: {
    roomId: string;
    peerId: string;
    token: string;
    afterId: number;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<HeartbeatResponse> {
    return this.request<HeartbeatResponse>("signal.php?action=heartbeat", {
      method: "POST",
      token: params.token,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      body: {
        room_id: params.roomId,
        peer_id: params.peerId,
        after_id: params.afterId,
      },
    });
  }

  /**
   * P2-01: Keeps both the deadline timer AND caller AbortSignal active across BOTH
   * fetch() header reception AND full JSON response body reading.
   */
  private async fetchJsonWithTimeout<T>(
    url: string,
    init: RequestInit,
    callerSignal?: AbortSignal,
    timeoutOverrideMs?: number
  ): Promise<{ ok: boolean; status: number; data: T | null }> {
    if (init.keepalive) {
      const res = await this.fetchFn(url, { ...init, signal: callerSignal });
      const data = (await res.json().catch(() => null)) as T | null;
      return { ok: res.ok, status: res.status, data };
    }

    const timeoutMs = Math.max(50, timeoutOverrideMs ?? this.defaultTimeoutMs);
    const controller = new AbortController();
    let timedOut = false;

    const guardPromise = new Promise<never>((_resolve, reject) => {
      const abortWith = (reason: Error) => {
        if (!controller.signal.aborted) {
          controller.abort();
        }
        reject(reason);
      };

      const onCallerAbort = () => {
        abortWith(new DOMException("The operation was aborted.", "AbortError"));
      };

      if (callerSignal) {
        if (callerSignal.aborted) {
          onCallerAbort();
          return;
        }
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        abortWith(new SignalingTimeoutError(url, timeoutMs));
      }, timeoutMs);

      controller.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
          }
        },
        { once: true }
      );
    });
    // Prevent unhandled rejection warning if work finishes before guard
    guardPromise.catch(() => {});

    const workPromise = (async () => {
      const res = await this.fetchFn(url, { ...init, signal: controller.signal });
      const rawText = await res.text();
      let data: T | null = null;
      if (rawText.trim().length > 0) {
        try {
          data = JSON.parse(rawText) as T;
        } catch {
          data = null;
        }
      }
      return { ok: res.ok, status: res.status, data };
    })();

    try {
      return await Promise.race([workPromise, guardPromise]);
    } catch (err) {
      if (timedOut) {
        throw new SignalingTimeoutError(url, timeoutMs);
      }
      throw err;
    } finally {
      // Aborting controller in finally clears the timer and detaches callerSignal listener cleanly
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
  }

  private async request<T>(
    path: string,
    init: {
      method: "GET" | "POST";
      token?: string;
      adminSecret?: string;
      setupToken?: string;
      body?: Record<string, unknown>;
      signal?: AbortSignal;
      keepalive?: boolean;
      timeoutMs?: number;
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
    if (init.adminSecret) {
      headers["X-MeetDX-Admin-Secret"] = init.adminSecret;
    }
    if (init.setupToken) {
      headers["X-MeetDX-Setup-Token"] = init.setupToken;
    }

    const { ok, status, data } = await this.fetchJsonWithTimeout<
      Record<string, unknown> & { ok?: boolean; error?: string; message?: string }
    >(
      `${this.baseUrl}/${path}`,
      {
        method: init.method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        keepalive: init.keepalive,
      },
      init.signal,
      init.timeoutMs
    );

    if (!ok || !data || data.ok === false) {
      throw new SignalingHttpError(
        String(data?.message ?? `HTTP ${status}`),
        status,
        String(data?.error ?? "HTTP_ERROR"),
        data ?? null
      );
    }

    return data as T;
  }
}
