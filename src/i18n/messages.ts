export type BuiltinLocale = "ja" | "en";
export type Locale = string;

export const MESSAGES = {
  ja: {
    appTitle: "MeetDX",
    brandTagline: "オンライン会議を、もっと軽く、もっと自由に。",
    previewStudioTitle: "カメラ・マイク事前チェック",
    joinCardTitle: "会議に参加・作成",
    themeSwitchDark: "ダークモードへ切替",
    themeSwitchLight: "ライトモードへ切替",
    themeLightTitle: "ライトモード",
    themeDarkTitle: "ダークモード",
    langMenuAriaLabel: "言語メニュー",
    langMenuAddJson: "言語ファイルを追加 (JSON)...",
    langMenuExportTemplate: "言語テンプレートを出力 (JSON)...",
    langMenuOpenFolder: "言語フォルダを開く",
    langMenuReload: "言語リストを再読込",
    langAddedNotice: "言語ファイルを追加しました: {name} ({code})",
    langTemplateExportedNotice: "言語テンプレートを出力しました: {path}",
    langReloadedNotice: "言語リストを再読込しました（利用可能: {count} 言語）",
    langFolderOpenedNotice: "言語フォルダを開きました: {path}",
    langWebFolderHint: "Web 版では追加した言語 JSON をブラウザ内に保存します。「言語ファイルを追加 (JSON)...」から直接読み込めます。",
    langImportError: "言語ファイルの読み込みに失敗しました: {detail}",
    copiedBadge: "コピー済み",
    toggleChatBtn: "チャット",
    emptyChatHint: "メッセージや最大 512 MiB のファイルを P2P で直接共有できます。",
    devicesSectionTitle: "使用デバイス",
    editionWeb: "Web 版",
    editionDesktop: "デスクトップ版 {version}",
    portableTag: "ポータブル",
    apiUrlLabel: "シグナリング API URL",
    desktopServerHint: "初回は Web 版をアップロードしたサーバーの API URL（例: https://example.com/meet/api）を入力してください。",
    displayNameLabel: "表示名",
    roomIdLabel: "ルームID（空欄で新規作成可）",
    passcodeLabel: "パスコード（任意）",
    cameraLabel: "カメラ",
    micLabel: "マイク",
    speakerLabel: "スピーカー",
    defaultDevice: "システム既定",
    micLevelLabel: "マイク入力確認",
    joinMutedAudio: "マイクをミュートして参加",
    joinMutedVideo: "カメラをオフにして参加",
    createRoom: "新規ルーム作成",
    joinRoom: "会議に参加",
    copyInvite: "招待URLコピー",
    inviteCopied: "招待URLをコピーしました",
    checkServer: "サーバー診断",
    serverReady: "サーバー接続OK（PHP {php} / SQLite WAL）",
    serverNotReady: "サーバー未準備または接続エラー: {detail}",
    roomCreatedNotice: "会議室 {roomId} を作成しました。そのまま参加できます。",
    missingFieldsError: "API URL・ルームID・表示名を入力してください。",
    deviceFallbackNotice: "選択したカメラ・マイクが利用できないため、代替デバイスに切り替えました。",
    recordingAutoStoppedNotice: "録画を自動終了しました ({reason}): {location}",
    recordingSavedNotice: "録画を保存しました: {location} ({sizeMb} MB)",
    recordingDownloadStartedNotice: "録画データのダウンロードを開始しました（ブラウザ側で保存完了をご確認ください）: {location} ({sizeMb} MB)",
    recordingPartialDownloadStartedNotice: "部分録画データのダウンロードを開始しました（{reason}・ブラウザ側で保存完了をご確認ください）: {location} ({sizeMb} MB)",
    recordingSalvageBanner: "録画ファイルを回収しています（回収待ち: {count}件）",
    recordingRecheckBtn: "保存状況を確認",
    recordingRetainedLabel: "Web録画データ（{kind}）: {filename} ({sizeMb} MB)",
    recordingKindFull: "完全",
    recordingKindPartial: "部分録画",
    recordingRedownloadBtn: "再ダウンロード",
    recordingDismissBtn: "解放",
    recordingPartialNotice: "録画を部分保存しました ({reason}): {location} ({sizeMb} MB)",
    recordingPendingSalvageNotice: "ディスク処理完了後に部分録画を自動回収します ({reason})。必要に応じて再起動時に復旧されます。",
    recordingFailedError: "録画の保存に失敗しました: {reason}",
    recordingFailedRecoverableError: "録画ファイルの確定に失敗しましたが、回収可能なデータが残っています ({reason}): {location} ({sizeMb} MB)",
    recordingReleaseConfirm: "ブラウザ側での録画ファイル保存が完了していることを確認しましたか？解放すると再ダウンロードできなくなります。",
    recordingDismissPendingBtn: "確認済みとして閉じる",
    terminatedKicked: "ホストにより会議室から退出させられたため、通話を終了しました。",
    terminatedRoomClosed: "会議室が終了または存在しないため、通話を終了しました。",
    terminatedUnauthorized: "セッション認証が失効したため、通話を終了しました。",
    statusStable: "P2P安定 (Heartbeat)",
    statusConnecting: "接続確立中 (Fast Poll)",
    participantsCount: "参加者: {count}",
    roomLockedBadge: "ロック中",
    lockRoom: "入室ロック",
    unlockRoom: "ロック解除",
    kickPeer: "退出させる",
    enableAudioPrompt: "ブラウザの自動再生制限により音声が停止しています。ここをクリックして音声を有効化してください。",
    micOn: "マイクON",
    micOff: "マイクOFF",
    camOn: "カメラON",
    camOff: "カメラOFF",
    shareStart: "画面共有",
    shareStop: "画面共有停止",
    recStart: "ローカル録画",
    recStop: "録画停止",
    handRaise: "挙手",
    handLower: "挙手取消",
    sendFile: "ファイル送信",
    devicesBtn: "デバイス",
    leave: "退出",
    chatHeader: "チャット / ファイル共有 (P2P)",
    chatPlaceholder: "メッセージを入力...",
    send: "送信",
    videoOff: "映像オフ",
    youSuffix: "(自分)",
    screenShareLabel: "画面共有 ({mode})",
    mutedBadge: "ミュート",
    handBadge: "挙手",
    fileQueued: "待機中",
    fileAwaitingAck: "受信側検証待ち...",
    fileVerified: "SHA-256 検証済",
    fileDownloadStarted: "ダウンロード開始済 (SHA-256 検証済)",
    fileSaved: "保存済 (SHA-256 検証済)",
    fileReleaseConfirm: "このファイルはまだダウンロードを開始していません。メモリから解放しますか？",
    fileReleaseConfirmStarted: "ブラウザ側での保存が完了していることを確認しましたか？解放するとこの画面からは再ダウンロードできなくなります。",
    fileReleased: "メモリ解放済",
    fileReleaseBtn: "解放",
    fileFailed: "失敗: {error}",
    fileDownload: "保存",
    fileSending: "送信中",
    fileReceiving: "受信中",
    noConnectedPeersForFile: "ファイル送信先の接続済み参加者がいません。",
    pickerTitle: "共有する画面・ウィンドウを選択",
    pickerAudioOpt: "システム音声（ウィンドウ選択時はアプリ単体音声）を共有",
    devicesModalTitle: "通話中のカメラ・マイク・スピーカー切替",
    close: "閉じる",
    cancel: "キャンセル",
  },
  en: {
    appTitle: "MeetDX",
    brandTagline: "Online meetings, lighter and freer.",
    previewStudioTitle: "Audio & Video Preview",
    joinCardTitle: "Join or Create a Meeting",
    themeSwitchDark: "Switch to Dark Mode",
    themeSwitchLight: "Switch to Light Mode",
    themeLightTitle: "Light Mode",
    themeDarkTitle: "Dark Mode",
    langMenuAriaLabel: "Language Menu",
    langMenuAddJson: "Add Language File (JSON)...",
    langMenuExportTemplate: "Export Language Template (JSON)...",
    langMenuOpenFolder: "Open Languages Folder",
    langMenuReload: "Reload Language List",
    langAddedNotice: "Language file added: {name} ({code})",
    langTemplateExportedNotice: "Language template exported: {path}",
    langReloadedNotice: "Reloaded language list ({count} languages available)",
    langFolderOpenedNotice: "Opened languages folder: {path}",
    langWebFolderHint: "Web Edition stores custom JSON languages in your browser. Use 'Add Language File (JSON)...' to import directly.",
    langImportError: "Failed to import language file: {detail}",
    copiedBadge: "Copied",
    toggleChatBtn: "Chat",
    emptyChatHint: "Share messages or files up to 512 MiB directly over P2P.",
    devicesSectionTitle: "Devices",
    editionWeb: "Web Edition",
    editionDesktop: "Desktop {version}",
    portableTag: "Portable",
    apiUrlLabel: "Signaling API URL",
    desktopServerHint: "Enter your MeetDX server API URL (e.g. https://example.com/meet/api).",
    displayNameLabel: "Display Name",
    roomIdLabel: "Room ID (leave blank to create)",
    passcodeLabel: "Passcode (optional)",
    cameraLabel: "Camera",
    micLabel: "Microphone",
    speakerLabel: "Speaker",
    defaultDevice: "System Default",
    micLevelLabel: "Mic Level",
    joinMutedAudio: "Join with mic muted",
    joinMutedVideo: "Join with camera off",
    createRoom: "Create Room",
    joinRoom: "Join Meeting",
    copyInvite: "Copy Invite URL",
    inviteCopied: "Invite URL copied",
    checkServer: "Server Check",
    serverReady: "Server Ready (PHP {php} / SQLite WAL)",
    serverNotReady: "Server check failed: {detail}",
    roomCreatedNotice: "Room {roomId} created. Ready to join.",
    missingFieldsError: "Please enter API URL, Room ID, and Display Name.",
    deviceFallbackNotice: "Selected camera/microphone was unavailable; switched to a fallback device.",
    recordingAutoStoppedNotice: "Recording stopped automatically ({reason}): {location}",
    recordingSavedNotice: "Recording saved: {location} ({sizeMb} MB)",
    recordingDownloadStartedNotice: "Recording download started (verify save completion in your browser): {location} ({sizeMb} MB)",
    recordingPartialDownloadStartedNotice: "Partial recording download started ({reason} — verify save completion in your browser): {location} ({sizeMb} MB)",
    recordingSalvageBanner: "Salvaging recording file(s) (pending: {count})",
    recordingRecheckBtn: "Check Save Status",
    recordingRetainedLabel: "Web recording ({kind}): {filename} ({sizeMb} MB)",
    recordingKindFull: "Complete",
    recordingKindPartial: "Partial",
    recordingRedownloadBtn: "Download Again",
    recordingDismissBtn: "Clear",
    recordingPartialNotice: "Recording saved partially ({reason}): {location} ({sizeMb} MB)",
    recordingPendingSalvageNotice: "Recording salvage is pending disk I/O completion ({reason}); it will be recovered automatically on completion or next startup.",
    recordingFailedError: "Recording failed to save: {reason}",
    recordingFailedRecoverableError: "Failed to finalize recording file, but recoverable data remains ({reason}): {location} ({sizeMb} MB)",
    recordingReleaseConfirm: "Please confirm the recorded file finished saving in your browser. Once released, it can no longer be re-downloaded.",
    recordingDismissPendingBtn: "Dismiss",
    terminatedKicked: "You were removed from the meeting by the host.",
    terminatedRoomClosed: "The meeting room was closed.",
    terminatedUnauthorized: "Your meeting session expired or was revoked.",
    statusStable: "P2P Stable (Heartbeat)",
    statusConnecting: "Connecting (Fast Poll)",
    participantsCount: "Participants: {count}",
    roomLockedBadge: "Locked",
    lockRoom: "Lock Room",
    unlockRoom: "Unlock Room",
    kickPeer: "Remove",
    enableAudioPrompt: "Browser autoplay paused remote audio. Click here to enable sound.",
    micOn: "Unmute",
    micOff: "Mute",
    camOn: "Start Video",
    camOff: "Stop Video",
    shareStart: "Share Screen",
    shareStop: "Stop Share",
    recStart: "Record",
    recStop: "Stop Rec",
    handRaise: "Raise Hand",
    handLower: "Lower Hand",
    sendFile: "Send File",
    devicesBtn: "Devices",
    leave: "Leave",
    chatHeader: "Chat & File Transfer (P2P)",
    chatPlaceholder: "Type a message...",
    send: "Send",
    videoOff: "Camera Off",
    youSuffix: "(You)",
    screenShareLabel: "Screen ({mode})",
    mutedBadge: "Muted",
    handBadge: "Hand",
    fileQueued: "Queued",
    fileAwaitingAck: "Waiting for receiver SHA-256 verification...",
    fileVerified: "SHA-256 Verified",
    fileDownloadStarted: "Download started (SHA-256 Verified)",
    fileSaved: "Saved (SHA-256 Verified)",
    fileReleaseConfirm: "You have not started downloading this file yet. Release it from memory?",
    fileReleaseConfirmStarted: "Please confirm the file finished saving in your browser. Once released, it can no longer be downloaded from this screen.",
    fileReleased: "Released from memory",
    fileReleaseBtn: "Clear",
    fileFailed: "Failed: {error}",
    fileDownload: "Download",
    fileSending: "Sending",
    fileReceiving: "Receiving",
    noConnectedPeersForFile: "No connected peers available for file transfer.",
    pickerTitle: "Select Screen or Window to Share",
    pickerAudioOpt: "Share system audio (app-only audio when sharing a window)",
    devicesModalTitle: "Switch Camera, Microphone & Speaker",
    close: "Close",
    cancel: "Cancel",
  },
} as const;

export type MessageKey = keyof typeof MESSAGES.ja;

export interface ExternalLanguagePack {
  code: string;
  name: string;
  strings: Record<string, string>;
  file_path?: string | null;
}

export interface LanguageOption {
  code: string;
  name: string;
  builtin: boolean;
}

const BUILTIN_LANGUAGES: ReadonlyArray<LanguageOption> = [
  { code: "ja", name: "日本語", builtin: true },
  { code: "en", name: "English", builtin: true },
];

const STORAGE_KEY = "meetdx_locale";
const LANGUAGE_CODE_RE = /^[a-z0-9][a-z0-9_-]{1,15}$/;
const MAX_LANGUAGE_JSON_CHARS = 2 * 1024 * 1024;

const externalPacks = new Map<string, ExternalLanguagePack>();

export function normalizeLanguageCode(raw: string): string {
  const code = raw.trim().toLowerCase();
  if (!LANGUAGE_CODE_RE.test(code)) {
    throw new Error(
      "Language code must be 2-16 ASCII characters (letters, digits, '-' or '_')."
    );
  }
  if (code === "template") {
    throw new Error("Language code 'template' is reserved.");
  }
  return code;
}

/**
 * Parses an external language pack JSON string supporting BOTH:
 *  - FTPDX standard nested schema: `{ "code": "ko", "name": "한국어", "strings": { ... } }`
 *  - Flat schema: `{ "code": "ko", "name": "한국어", "joinRoom": "..." }`
 */
export function parseLanguagePackJson(
  rawJson: string,
  fallbackCode?: string
): ExternalLanguagePack {
  if (rawJson.length > MAX_LANGUAGE_JSON_CHARS) {
    throw new Error("Language JSON file exceeds 2 MiB limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(
      `Invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Language JSON root must be an object.");
  }
  const obj = parsed as Record<string, unknown>;
  const rawCode =
    typeof obj.code === "string" && obj.code.trim() !== ""
      ? obj.code
      : fallbackCode;
  if (!rawCode) {
    throw new Error("Language JSON is missing required 'code' field.");
  }
  const code = normalizeLanguageCode(rawCode);
  const name =
    typeof obj.name === "string" && obj.name.trim() !== ""
      ? obj.name.trim()
      : code;

  const strings: Record<string, string> = {};
  if (
    obj.strings &&
    typeof obj.strings === "object" &&
    !Array.isArray(obj.strings)
  ) {
    for (const [k, v] of Object.entries(obj.strings as Record<string, unknown>)) {
      if (typeof v === "string") {
        strings[k] = v;
      }
    }
  } else {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "code" || k === "name" || k === "_comment" || k === "version") {
        continue;
      }
      if (typeof v === "string") {
        strings[k] = v;
      }
    }
  }

  if (Object.keys(strings).length === 0) {
    throw new Error("Language JSON must contain at least one translation string.");
  }

  return { code, name, strings };
}

export function registerExternalLanguagePacks(
  packs: ReadonlyArray<ExternalLanguagePack>
): LanguageOption[] {
  externalPacks.clear();
  for (const pack of packs) {
    try {
      const code = normalizeLanguageCode(pack.code);
      externalPacks.set(code, {
        code,
        name: pack.name.trim() || code,
        strings: { ...pack.strings },
        file_path: pack.file_path ?? null,
      });
    } catch {
      // Skip invalid entries gracefully
    }
  }
  return getAvailableLanguages();
}

export function getAvailableLanguages(): LanguageOption[] {
  const result: LanguageOption[] = BUILTIN_LANGUAGES.map((b) => {
    const ext = externalPacks.get(b.code);
    return ext ? { code: b.code, name: ext.name, builtin: true } : { ...b };
  });

  const extra = Array.from(externalPacks.values())
    .filter((p) => p.code !== "ja" && p.code !== "en")
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((p) => ({
      code: p.code,
      name: p.name,
      builtin: false,
    }));

  return [...result, ...extra];
}

export function getLanguageDisplayName(locale: Locale): string {
  const code = locale.trim().toLowerCase();
  const ext = externalPacks.get(code);
  if (ext) return ext.name;
  const builtin = BUILTIN_LANGUAGES.find((b) => b.code === code);
  return builtin ? builtin.name : locale;
}

export function isKnownLocale(locale: string): boolean {
  const code = locale.trim().toLowerCase();
  return code === "ja" || code === "en" || externalPacks.has(code);
}

/**
 * Generates an FTPDX-compatible MeetDX language JSON template containing every UI key.
 */
export function buildLanguageTemplateJson(baseLocale: BuiltinLocale = "en"): string {
  const baseStrings = baseLocale === "ja" ? MESSAGES.ja : MESSAGES.en;
  const payload = {
    _comment:
      "MeetDX Language Template. Change 'code' (e.g. 'zh', 'ko', 'fr') and 'name', translate values under 'strings', and import via Language Menu -> Add Language File (JSON)...",
    code: "xx",
    name: "Custom Language",
    strings: { ...baseStrings },
  };
  return JSON.stringify(payload, null, 2) + "\n";
}

export function detectInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && saved.trim() !== "") {
      return saved.trim().toLowerCase();
    }
  } catch {
    // ignore
  }
  if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
    return navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en";
  }
  return "ja";
}

export function saveLocale(locale: Locale): void {
  try {
    localStorage.setItem(STORAGE_KEY, locale.trim().toLowerCase());
  } catch {
    // ignore
  }
}

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  const code = locale.trim().toLowerCase();
  const ext = externalPacks.get(code);
  let text: string | undefined = ext?.strings[key];
  if (text === undefined) {
    if (code === "ja") {
      text = MESSAGES.ja[key];
    } else if (code === "en") {
      text = MESSAGES.en[key];
    } else {
      text = MESSAGES.en[key];
    }
  }
  let resolved = text ?? MESSAGES.en[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      resolved = resolved.replaceAll(`{${k}}`, String(v));
    }
  }
  return resolved;
}
