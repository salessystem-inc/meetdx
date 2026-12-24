import { SignalingClient, SignalingHttpError } from "./signalingClient";
import type {
  NetworkPolicyCorruptInfo,
  NetworkPolicyPublic,
  SaveNetworkConfigRequest,
} from "./types";

export type NetworkPolicyVerificationStatus =
  | "idle"
  | "verified"
  | "unverified"
  | "corrupt";

export interface NetworkPolicySyncState {
  policy: NetworkPolicyPublic | null;
  corruptInfo: NetworkPolicyCorruptInfo | null;
  verificationStatus: NetworkPolicyVerificationStatus;
  loading: boolean;
  saving: boolean;
  error: string;
}

export interface NetworkPolicySyncClient {
  getNetworkConfig: (options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }) => Promise<NetworkPolicyPublic>;
  saveNetworkConfig: (
    payload: SaveNetworkConfigRequest,
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
    }
  ) => Promise<NetworkPolicyPublic>;
}

/**
 * P2-03 (v0.4.3) & P2-05 (v0.4.5): Unified generation-guarded state coordinator for
 * network policy `refresh()`, `save()`, and `setApiBaseUrl()`.
 *
 * Guarantees:
 *  - Starting `save()` immediately increments the shared epoch and aborts any in-flight `refresh()`.
 *  - Changing `apiBaseUrl` immediately increments the shared epoch, aborts in-flight requests,
 *    and discards any late response from the previous server.
 *  - After `save()` succeeds on server S, authoritatively re-fetches from S under the same epoch:
 *      * 200 OK -> `verificationStatus: "verified"`
 *      * 503 NETWORK_POLICY_CORRUPT / NETWORK_POLICY_IO_ERROR -> NEVER swallowed! Clears `policy: null`,
 *        surfaces `corruptInfo` + `verificationStatus: "corrupt"`, and throws so UI stays fail-closed.
 *      * Transient non-503 verification failure -> marks `verificationStatus: "unverified"` explicitly.
 */
export class NetworkPolicySyncController {
  private readonly createClient: (apiBaseUrl: string) => NetworkPolicySyncClient;
  private readonly onStateChange: (state: NetworkPolicySyncState) => void;

  private epoch = 0;
  private currentUrl = "";
  private activeAbort: AbortController | null = null;
  private state: NetworkPolicySyncState = {
    policy: null,
    corruptInfo: null,
    verificationStatus: "idle",
    loading: false,
    saving: false,
    error: "",
  };

  constructor(options: {
    onStateChange: (state: NetworkPolicySyncState) => void;
    createClient?: (apiBaseUrl: string) => NetworkPolicySyncClient;
  }) {
    this.onStateChange = options.onStateChange;
    this.createClient =
      options.createClient ??
      ((apiBaseUrl) => new SignalingClient({ apiBaseUrl }));
  }

  public get snapshot(): NetworkPolicySyncState {
    return this.state;
  }

  public setApiBaseUrl(rawUrl: string): void {
    const normalized = rawUrl.trim();
    if (normalized === this.currentUrl) {
      return;
    }
    this.epoch += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.currentUrl = normalized;
    this.emit({
      policy: null,
      corruptInfo: null,
      verificationStatus: "idle",
      loading: false,
      saving: false,
      error: "",
    });
  }

  public applyServerPolicy(rawUrl: string, policy: NetworkPolicyPublic): void {
    const normalized = rawUrl.trim();
    if (normalized !== this.currentUrl) {
      return;
    }
    this.emit({
      ...this.state,
      policy,
      corruptInfo: null,
      verificationStatus: "verified",
      error: "",
    });
  }

  public async refresh(rawUrl: string): Promise<NetworkPolicyPublic | null> {
    const targetUrl = rawUrl.trim();
    this.currentUrl = targetUrl;
    const myEpoch = ++this.epoch;
    this.activeAbort?.abort();

    if (!targetUrl) {
      this.activeAbort = null;
      this.emit({
        policy: null,
        corruptInfo: null,
        verificationStatus: "idle",
        loading: false,
        saving: false,
        error: "",
      });
      return null;
    }

    const abortCtrl = new AbortController();
    this.activeAbort = abortCtrl;
    this.emit({
      ...this.state,
      loading: true,
    });

    try {
      const api = this.createClient(targetUrl);
      const policy = await api.getNetworkConfig({
        signal: abortCtrl.signal,
        timeoutMs: 6000,
      });
      if (this.epoch !== myEpoch || this.currentUrl !== targetUrl) {
        return null;
      }
      this.emit({
        policy,
        corruptInfo: null,
        verificationStatus: "verified",
        loading: false,
        saving: false,
        error: "",
      });
      return policy;
    } catch (err) {
      if (this.epoch !== myEpoch || this.currentUrl !== targetUrl) {
        return null;
      }
      const corruptInfo = extractCorruptInfo(err);
      if (corruptInfo) {
        this.emit({
          policy: null,
          corruptInfo,
          verificationStatus: "corrupt",
          loading: false,
          saving: false,
          error: corruptInfo.message,
        });
        return null;
      }
      this.emit({
        policy: null,
        corruptInfo: null,
        verificationStatus: "idle",
        loading: false,
        saving: false,
        error: "",
      });
      return null;
    } finally {
      if (this.activeAbort === abortCtrl) {
        this.activeAbort = null;
      }
    }
  }

  public async save(
    rawUrl: string,
    payload: SaveNetworkConfigRequest
  ): Promise<NetworkPolicyPublic> {
    const targetUrl = rawUrl.trim();
    if (!targetUrl) {
      throw new Error("API URL is required.");
    }
    this.currentUrl = targetUrl;
    const myEpoch = ++this.epoch;
    this.activeAbort?.abort();
    const abortCtrl = new AbortController();
    this.activeAbort = abortCtrl;

    this.emit({
      ...this.state,
      loading: false,
      saving: true,
      error: "",
    });

    try {
      const api = this.createClient(targetUrl);
      const saved = await api.saveNetworkConfig(payload, {
        signal: abortCtrl.signal,
      });
      if (this.epoch !== myEpoch || this.currentUrl !== targetUrl) {
        throw new Error("Target server changed while saving network configuration.");
      }

      try {
        const verified = await api.getNetworkConfig({
          signal: abortCtrl.signal,
          timeoutMs: 6000,
        });
        if (this.epoch !== myEpoch || this.currentUrl !== targetUrl) {
          throw new Error("Target server changed while verifying saved network configuration.");
        }
        this.emit({
          policy: verified,
          corruptInfo: null,
          verificationStatus: "verified",
          loading: false,
          saving: false,
          error: "",
        });
        return verified;
      } catch (verifyErr) {
        if (this.epoch !== myEpoch || this.currentUrl !== targetUrl) {
          throw new Error("Target server changed while verifying saved network configuration.");
        }

        const corruptInfo = extractCorruptInfo(verifyErr);
        if (corruptInfo) {
          this.emit({
            policy: null,
            corruptInfo,
            verificationStatus: "corrupt",
            loading: false,
            saving: false,
            error: corruptInfo.message,
          });
          throw verifyErr;
        }

        const verifyMsg =
          verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
        this.emit({
          policy: saved,
          corruptInfo: null,
          verificationStatus: "unverified",
          loading: false,
          saving: false,
          error: verifyMsg,
        });
        return saved;
      }
    } catch (err) {
      if (this.epoch === myEpoch && this.currentUrl === targetUrl) {
        const corruptInfo = extractCorruptInfo(err);
        const msg = err instanceof Error ? err.message : String(err);
        if (corruptInfo) {
          this.emit({
            policy: null,
            corruptInfo,
            verificationStatus: "corrupt",
            loading: false,
            saving: false,
            error: corruptInfo.message,
          });
        } else {
          this.emit({
            ...this.state,
            loading: false,
            saving: false,
            error: msg,
          });
        }
      }
      throw err;
    } finally {
      if (this.activeAbort === abortCtrl) {
        this.activeAbort = null;
      }
    }
  }

  public dispose(): void {
    this.epoch += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  private emit(next: NetworkPolicySyncState): void {
    this.state = next;
    this.onStateChange(next);
  }
}

function extractCorruptInfo(err: unknown): NetworkPolicyCorruptInfo | null {
  if (!(err instanceof SignalingHttpError)) {
    return null;
  }
  if (
    err.errorCode !== "NETWORK_POLICY_CORRUPT" &&
    err.errorCode !== "NETWORK_POLICY_IO_ERROR"
  ) {
    return null;
  }
  const p = err.payload ?? {};
  return {
    error: err.errorCode,
    message: err.message,
    policy_state: err.errorCode === "NETWORK_POLICY_IO_ERROR" ? "io_error" : "corrupt",
    ui_editable: Boolean(p.ui_editable),
    ui_disabled_reason:
      (p.ui_disabled_reason as NetworkPolicyCorruptInfo["ui_disabled_reason"]) ?? null,
    admin_configured: Boolean(p.admin_configured),
    admin_managed_by_config: Boolean(p.admin_managed_by_config),
    admin_setup_available: Boolean(p.admin_setup_available),
  };
}
