/**
 * MeetDX v0.8.0 — Unified 4-Stream Media Composer
 *
 * Strictly separates:
 *   1. rawCapture (owned by CallMediaController)
 *   2. effectiveVideo (VideoEffectsEngine output when video processing is needed, or raw video when safe)
 *   3. effectiveMic (MicAudioProcessor output or raw mic when DSP is off/standard — at most ONE audio track)
 *   4. composed outbound / recording MediaStream (never mixes raw + processed mic or leaks raw camera pixels)
 */

export interface EffectiveMediaCompositionInput {
  rawStream: MediaStream | null;
  effectiveVideoStream: MediaStream | null;
  effectiveMicTrack: MediaStreamTrack | null;
  videoProcessingRequired: boolean;
  backgroundPrivacyRequired: boolean;
  videoMuted: boolean;
  audioMuted: boolean;
}

export interface EffectiveMediaCompositionResult {
  stream: MediaStream | null;
  videoTrack: MediaStreamTrack | null;
  audioTrack: MediaStreamTrack | null;
  usedFallbackAudioOnly: boolean;
  videoPrivacyProtected: boolean;
}

/**
 * Selects the single authoritative effective microphone track (at most 1 track).
 * Prefers a live `effectiveMicTrack` from `MicAudioProcessor`; falls back to the first live raw audio track.
 * Enforces `audioMuted` synchronously on the chosen track so DSP/mode transitions never unmute.
 */
export function resolveEffectiveMicTrack(params: {
  rawStream: MediaStream | null;
  effectiveMicTrack: MediaStreamTrack | null;
  audioMuted?: boolean;
}): MediaStreamTrack | null {
  const { rawStream, effectiveMicTrack, audioMuted } = params;
  const liveEffective =
    effectiveMicTrack && effectiveMicTrack.readyState === "live" ? effectiveMicTrack : null;
  const liveRaw =
    rawStream?.getAudioTracks().find((tr) => tr.readyState === "live") ??
    rawStream?.getAudioTracks()[0] ??
    null;
  const chosen = liveEffective ?? liveRaw;
  if (chosen && audioMuted === true && chosen.enabled) {
    chosen.enabled = false;
  }
  return chosen;
}

/**
 * Builds an outbound or recording MediaStream containing:
 *  - Permitted effective video track (NEVER leaking raw video when backgroundPrivacyRequired === true)
 *  - At most ONE effective microphone audio track (NEVER duplicating raw + processed mic)
 */
export function composeEffectiveCameraStream(
  input: EffectiveMediaCompositionInput
): EffectiveMediaCompositionResult {
  const audioTrack = resolveEffectiveMicTrack({
    rawStream: input.rawStream,
    effectiveMicTrack: input.effectiveMicTrack,
    audioMuted: input.audioMuted,
  });

  const liveProcessedVideo =
    input.effectiveVideoStream?.getVideoTracks().find((tr) => tr.readyState === "live") ?? null;
  const liveRawVideo =
    input.rawStream?.getVideoTracks().find((tr) => tr.readyState === "live") ?? null;

  let videoTrack: MediaStreamTrack | null = null;
  let usedFallbackAudioOnly = false;

  if (input.videoProcessingRequired) {
    if (liveProcessedVideo) {
      videoTrack = liveProcessedVideo;
    } else if (input.backgroundPrivacyRequired) {
      // Fail-closed privacy: strip ALL raw video tracks; audio-only continues safely
      videoTrack = null;
      usedFallbackAudioOnly = true;
    } else {
      // Non-privacy visual enhancement failure (e.g. appearance/low-light only) may safely fall back to raw video
      videoTrack = liveRawVideo;
    }
  } else {
    videoTrack = liveRawVideo;
  }

  if (videoTrack && input.videoMuted && videoTrack.enabled) {
    videoTrack.enabled = false;
  }

  if (!videoTrack && !audioTrack) {
    return {
      stream: null,
      videoTrack: null,
      audioTrack: null,
      usedFallbackAudioOnly,
      videoPrivacyProtected: input.backgroundPrivacyRequired,
    };
  }

  if (typeof MediaStream === "undefined") {
    return {
      stream: input.effectiveVideoStream ?? input.rawStream,
      videoTrack,
      audioTrack,
      usedFallbackAudioOnly,
      videoPrivacyProtected: input.backgroundPrivacyRequired,
    };
  }

  const tracks: MediaStreamTrack[] = [];
  if (videoTrack) tracks.push(videoTrack);
  if (audioTrack) tracks.push(audioTrack);

  return {
    stream: new MediaStream(tracks),
    videoTrack,
    audioTrack,
    usedFallbackAudioOnly,
    videoPrivacyProtected: input.backgroundPrivacyRequired,
  };
}

/**
 * Ensures an existing MediaStream holds the exact target video/audio tracks with diff-only mutations
 * so MediaRecorder / RTCRtpSender see zero spurious removeTrack/addTrack events.
 */
export function syncStreamTracksDiffOnly(
  target: MediaStream,
  desiredTracks: ReadonlyArray<MediaStreamTrack>
): void {
  const current = target.getTracks();
  if (
    current.length === desiredTracks.length &&
    current.every((tr, idx) => tr === desiredTracks[idx])
  ) {
    return;
  }
  const desiredSet = new Set(desiredTracks);
  for (const oldTr of current) {
    if (!desiredSet.has(oldTr)) {
      target.removeTrack(oldTr);
    }
  }
  const remainingSet = new Set(target.getTracks());
  for (const nextTr of desiredTracks) {
    if (!remainingSet.has(nextTr)) {
      target.addTrack(nextTr);
    }
  }
}

/**
 * Lightweight monotonic generation guard shared across async media/DSP operations.
 */
export class MediaOperationEpoch {
  private seq = 0;

  public next(): number {
    this.seq += 1;
    return this.seq;
  }

  public get current(): number {
    return this.seq;
  }

  public isCurrent(token: number): boolean {
    return this.seq === token;
  }

  public invalidate(): number {
    return this.next();
  }
}
