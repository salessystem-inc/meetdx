export type Locale = "ja" | "en";

export const MESSAGES = {
  ja: {
    appTitle: "MeetDX",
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

const STORAGE_KEY = "meetdx_locale";

export function detectInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "ja" || saved === "en") return saved;
  } catch {
    // ignore
  }
  return navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en";
}

export function saveLocale(locale: Locale): void {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // ignore
  }
}

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  let text: string = MESSAGES[locale][key] ?? MESSAGES.en[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}
