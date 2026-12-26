# MeetDX v0.6.0 Meeting Control Specification

* **Version:** `v0.6.0`
* **Last Updated:** 2026-12-26
* **Distribution:** Free MIT-licensed OSS (self-hosted PHP 8.2+ / SQLite WAL / WebRTC P2P; zero external services required)

---

## 1. Overview & Design Principles

MeetDX v0.6.0 introduces **Meeting Control** for secure, self-hosted online meetings without requiring Node.js daemons, Redis, or cloud subscriptions.

1. **Server-Authoritative Security:** Roles, waiting-room admission, and moderation policies are validated exclusively on the PHP/SQLite server with a monotonically increasing `meeting_policy_revision`.
2. **Consent-First Privacy:** Hosts and Co-hosts never forcibly turn on a participant's microphone or camera. Unmute and camera activation are sent as consent prompts requiring explicit user approval.
3. **Lightweight Architecture:** Policy snapshots synchronize over existing signaling/heartbeat loops, using lightweight DataChannel `control_sync` hints solely to trigger immediate server re-fetches (never trusting DataChannel messages alone to alter roles or policies).

---

## 2. Waiting Room

* **Toggleable:** Configurable before room creation (collapsible lobby options) and in-meeting via the Security modal. Upgrading existing rooms never alters existing settings automatically.
* **Strict Isolation:** Waiting applicants receive an isolated `waiting_token` (`wt_...`) only. Prior to admission, the server blocks access to peer lists, ICE/TURN credentials, WebRTC signaling (`poll` / `send` / `heartbeat`), and moderation commands.
* **Single-Use Redemption (`redeem_admission`):** Approved requests must be redeemed within 60 seconds and are atomically burned upon use. Replay, cross-room use, and redemption after `end_meeting` are rejected.
* **Limits & Lock Consistency:** Waiting requests expire after 30 minutes (90s idle cleanup, max 50 waiting per room). `approve_all_waiting` respects `max_peers`. Admitting while locked requires `allow_locked_override: true`. Turning off the waiting room never auto-admits waiting applicants.

---

## 3. Roles & Permissions Matrix

| Action | Host (`host`) | Co-host (`cohost`) | Participant (`participant`) |
| :--- | :---: | :---: | :---: |
| Join meeting | Yes | Yes | Yes |
| View/admit/deny Waiting Room | Yes | Yes | No |
| Mute All | Yes (excl. self) | Yes (participants only) | No |
| Individual mute / ask unmute / camera control | Yes | Yes (participants only) | No |
| Individual screen share / chat override | Yes | Yes (participants only) | No |
| Move to Waiting Room / Remove (`kick`) | Yes | Yes (participants only) | No |
| Lock meeting / update policies | Yes | Yes | No |
| Assign / revoke Co-host | Yes | No (`HOST_REQUIRED`) | No |
| Transfer Host | Yes | No (`HOST_REQUIRED`) | No |
| End Meeting for All | Yes | No (`HOST_REQUIRED`) | No |

### Host Transfer & Secret Rotation
* `transfer_host` atomically promotes the target peer to `host`, demotes the previous host to `cohost` (default) or `participant`, and rotates `rooms.host_secret_hash` so the prior `host_secret` is permanently invalidated.
* If the host leaves or times out, only the earliest `cohost` is auto-promoted (regular participants are never silently promoted).

---

## 4. Media, Screen Share & Chat Enforcement

* **Audio Moderation:** `CallMediaController.applyModerationPolicy()` enforces host mute and blocks self-unmute (including across automatic device recovery) when `self_unmute_allowed === false`.
* **Camera Restriction:** `MeetClient.setCameraPolicyAllowed(false)` integrates with v0.5 synchronous transmit-clone shutdown and processed-video allowlisting to stop both raw and processed video immediately without auto-enabling when lifted.
* **Screen Share Restriction:** `ScreenShareController` verifies permission before and after `getDisplayMedia()`, immediately stopping active shares or discarding late picker streams if revoked mid-selection.
* **Chat Restriction:** Verified on both sender (`MeetClient.sendChat()`) and receiver (`handleIncomingDcRaw()`) against server-authenticated peer permissions; existing P2P file transfer remains unaffected.

---

## 5. SQLite Schema & Non-Destructive Migration

`SignalingService::initSchema()` idempotently adds columns to `rooms` and `peers` via `ALTER TABLE` while preserving all existing rooms, settings, and network policies, and creates `waiting_room_requests`, `peer_revocations` (5-minute one-time handoff), and `meeting_control_events` (minimal audit trail storing timestamp, room, actor, target, action, outcome only — zero media/chat/tokens/secrets; auto-pruned at 7 days / 5,000 rows).

---

## 6. P2P Security Scope & Known Limitations

Because MeetDX uses WebRTC P2P media without mandatory server media decryption, honest clients enforce server-verified permissions on both send and receive paths and drop unauthorized/revoked peers. However, no client-side application alone can prevent two modified clients from communicating outside the app or block OS-level/external-hardware screen capture. For high-confidentiality deployments, pair Meeting Control with MeetDX's **Closed Intranet Mode**, dedicated **Forced TURN Relay**, and corporate firewall policies.
