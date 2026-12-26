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
    networkCardTitle: "現在の通信経路",
    networkConfigureBtn: "通信経路を設定",
    networkModalTitle: "通信経路・ネットワークモード設定",
    networkModalSubtitle: "PHP ファイルを直接編集せず、3種類の通信モードを切り替えられます。",
    networkModeStandard: "標準モード",
    networkModeStandardDesc: "Google STUN を利用。設定不要ですぐに社外とも接続できます。",
    networkModePrivate: "プライベートモード",
    networkModePrivateDesc: "公開 STUN 拒否。管理者が指定した自社 STUN・自社 TURN のみで運用します（推奨）。",
    networkModeClosed: "完全閉域モード",
    networkModeClosedDesc: "外部 STUN 無効。社内 LAN / VPN 向け直接通信、または自社 TURN 強制中継に対応（ネットワーク側の閉域制御と併用）。",
    networkRecommendedTag: "推奨",
    networkNoExternalBadge: "Google通信なし",
    networkGoogleStunBadge: "Google STUN利用",
    networkRelayForcedBadge: "TURN強制中継 (relay)",
    networkRouteSignalingLabel: "入退室・接続管理",
    networkRouteStunLabel: "IP確認 (STUN)",
    networkRouteMediaLabel: "音声・映像・ファイル",
    networkValSelfHosted: "自社サーバー",
    networkValGoogleStun: "Google STUN",
    networkValSelfStun: "自社 STUN",
    networkValDisabled: "無効（外部通信なし）",
    networkValP2pDirect: "P2P 直接通信",
    networkValP2pWithTurn: "P2P + 自社 TURN 中継",
    networkValTurnForced: "自社 TURN 強制中継",
    networkPreviewTitle: "このモードでの通信経路プレビュー",
    networkStunUrlsLabel: "自社 STUN サーバー URL（1行につき1件）",
    networkTurnEnableLabel: "自社 TURN サーバー（coturn）を有効にする",
    networkForceRelayLabel: "すべての通話・ファイルデータを自社 TURN 経由に強制中継する（iceTransportPolicy: relay）",
    networkForceRelayHint: "オンにすると参加者間の直接通信（P2P）を行わず、全メディアを自社 TURN サーバー経由に限定します。",
    networkClosedLanHint: "オフの場合は STUN・TURN を使わず、社内 LAN / VPN 内の直接通信のみで完結します。",
    networkTurnUrlsLabel: "自社 TURN サーバー URL（UDP / TCP / TLS、1行につき1件）",
    networkTurnSecretLabel: "coturn 共有秘密鍵（shared_secret・24文字以上）",
    networkTurnSecretSavedPlaceholder: "保存済み（変更する場合のみ新しい24文字以上を入力）",
    networkTurnSecretPlaceholder: "24文字以上のランダムな秘密鍵を入力",
    networkTurnTtlLabel: "短命認証 TTL（秒）",
    networkAdminSectionTitle: "管理者認証",
    networkAdminBootstrapHint: "初回保存時に管理者パスワード（8文字以上）を設定します。以降は設定変更にこのパスワードが必要です。",
    networkAdminConfigHint: "サーバーの config.php に設定された admin_secret を入力してください。",
    networkAdminPasswordLabel: "管理者パスワード",
    networkAdminNewPasswordLabel: "初期管理者パスワード（8文字以上）",
    networkSaveBtn: "通信経路を保存して適用",
    networkSavingBtn: "保存中...",
    networkSavedNotice: "通信経路を「{mode}」に更新しました。",
    networkSnippetToggle: "config.php 固定運用用スニペットを表示",
    networkSnippetCopyBtn: "スニペットをコピー",
    networkSnippetCopied: "config.php スニペットをコピーしました",
    networkLoadPending: "サーバーから通信経路を確認中...",
    networkLoadUnavailable: "サーバー未接続（API URL を確認してください）",
    networkSourceDb: "管理UI保存 (SQLite)",
    networkSourceConfig: "config.php 設定",
    networkUiLockedHint: "このサーバーは config.php の allow_ui_network_config = false により管理 UI からの変更が無効化されています（閲覧のみ）。",
    networkFillExampleBtn: "coturn 設定例を入力",
    networkAdminRotateLabel: "新しい管理者パスワード（変更する場合のみ・8文字以上）",
    networkResetToConfigBtn: "config.php 設定へ戻す",
    networkResetDoneNotice: "通信経路を config.php の既定設定へ戻しました。",
    networkErrPrivateRequiresServer: "プライベートモードでは、自社 STUN または自社 TURN の URL を 1 件以上入力してください。",
    networkErrClosedRelayRequiresTurn: "完全閉域モードで自社 TURN 強制中継を使う場合は、自社 TURN URL を 1 件以上入力してください。",
    networkErrTurnRequiresSecret: "TURN を有効にする場合は 24 文字以上の共有秘密鍵（shared_secret）を入力してください。",
    networkErrAdminSecretShort: "初期管理者パスワードは 8 文字以上で入力してください。",
    networkErrAdminSecretRequired: "管理者パスワードを入力してください。",
    effectsTitle: "背景とエフェクト",
    effectsNone: "なし",
    effectsBlur: "背景ぼかし",
    effectsBlurLight: "弱いぼかし",
    effectsBlurStandard: "標準ぼかし",
    effectsBlurStrong: "強いぼかし",
    effectsBlurIntensityLabel: "ぼかし強度",
    effectsBlurRecommended: "推奨",
    effectsBlurPrivacyDisclaimer: "※ 背景ぼかし・バーチャル背景は機密情報を完全に隠すことを保証する機能ではありません。",
    effectsVirtualBg: "バーチャル背景",
    effectsCustomBgSection: "登録済みの背景画像",
    effectsBuiltinBgSection: "標準背景画像",
    effectsAddImage: "画像を追加",
    effectsDropHint: "画像をここへドラッグ＆ドロップ、またはクリックして追加（JPEG / PNG / WebP・最大 20MB・50件まで）",
    effectsRenameImage: "名前を変更",
    effectsRenamePrompt: "新しい背景画像名を入力してください:",
    effectsDeleteImage: "削除",
    effectsDeleteSelected: "選択した {count} 件を削除",
    effectsSelectMode: "複数選択",
    effectsCancelSelect: "選択終了",
    effectsDetectionMode: "背景認識方式",
    effectsDetectionAi: "AI人物認識",
    effectsDetectionAiDesc: "グリーンスクリーン不要。端末内で人物と背景を自動分離します。",
    effectsDetectionChroma: "クロマキー",
    effectsDetectionChromaDesc: "グリーンスクリーン推奨・AI推論なしの軽量処理。",
    effectsGreenScreen: "グリーンスクリーン",
    effectsChromaColor: "クロマキー色",
    effectsChromaGreen: "グリーン",
    effectsChromaBlue: "ブルー",
    effectsChromaCustom: "カスタム",
    effectsChromaEyedropper: "プレビューから色を取得",
    effectsChromaEyedropperActive: "プレビュー内の背景色をクリックしてください",
    effectsChromaTolerance: "色の許容範囲",
    effectsChromaSoftness: "輪郭の滑らかさ",
    effectsChromaSpill: "色かぶり除去",
    effectsChromaReset: "クロマキー値を初期値に戻す",
    effectsQualityLabel: "処理品質",
    effectsQualityAuto: "自動（推奨）",
    effectsQualityPerformance: "軽量",
    effectsQualityHigh: "高品質",
    effectsAdvanced: "詳細設定",
    effectsRememberLabel: "次回起動時に背景設定を復元する",
    effectsResetDefaults: "初期設定に戻す",
    effectsApply: "適用",
    effectsLocalProcessingNote: "映像は端末内で処理されます",
    effectsStatusActive: "映像加工：有効",
    effectsStatusOff: "映像加工：オフ",
    effectsUnsavedConfirm: "未適用の背景設定があります。変更を破棄して閉じますか？",
    effectsPreviewUnavailable: "カメラ映像がオフ、または利用できないためプレビューを表示できません。",
    effectsCameraMenuLabel: "カメラ設定メニュー",
    effectsFailClosedTitle: "背景効果の処理が停止したため、プライバシー保護のためカメラ映像を一時停止しました。",
    effectsFailClosedRetry: "背景効果を再試行",
    effectsFailClosedChange: "別の背景効果へ変更",
    effectsFailClosedCamOff: "カメラをOFFにする",
    effectsFailClosedFallbackRaw: "背景効果を解除して通常映像に戻す",
    effectsFailClosedRawConfirm: "背景効果を解除して加工前の通常カメラ映像へ戻しますか？",
    effectsInUseBadge: "使用中",
    effectsDeleteBlockedInUse: "現在使用中の背景画像は削除できません。別の背景へ切り替えて適用してから削除してください。",
    effectsCameraOffFrameLabel: "カメラ一時停止中",
    // v0.6.0 Meeting Control
    meetingControlTitle: "会議管理",
    securityBtn: "セキュリティ",
    participantsBtn: "参加者",
    waitingRoomTitle: "待機室",
    waitingRoomToggle: "待機室を有効にする",
    waitingRoomHeading: "ホストの入室許可をお待ちください",
    waitingRoomSubtitle: "ホストが入室を許可すると、自動的に会議へ参加します。",
    waitingRoomPrivacyNote: "待機中は会議参加者との通信（映像・音声・チャット）を一切開始しません。",
    waitingRoomBadge: "入室承認待ち",
    waitingRoomCancel: "キャンセルして戻る",
    waitingRoomDenied: "ホストにより入室が拒否されました。",
    waitingRoomExpired: "入室申請の有効期限が切れました。再度参加してください。",
    waitingRoomMeetingEnded: "ホストにより会議が終了されました。",
    waitingRoomMovedNotice: "ホストにより待機室へ移動されました。再度入室許可をお待ちください。",
    waitingRoomSection: "待機室（{count}人）",
    waitingRoomEmpty: "待機中の参加者はいません",
    waitingRoomToastMsg: "{name}さんが入室を希望しています。",
    waitingRoomOpenBtn: "待機室を確認",
    admitBtn: "入室許可",
    admitAllBtn: "全員入室許可",
    denyBtn: "入室拒否",
    denyAllBtn: "全員拒否",
    moveToWaitingRoom: "待機室へ移動",
    roleHost: "ホスト",
    roleCohost: "共同ホスト",
    roleParticipant: "参加者",
    makeCohost: "共同ホストにする",
    removeCohost: "共同ホストを解除",
    makeHost: "ホストにする",
    transferHostTitle: "ホスト権限の移譲",
    transferHostConfirm: "{name}さんへホスト権限を移譲しますか？（移譲後、旧ホストのシークレットは失効し、あなたは共同ホストになります）",
    muteAllBtn: "全員ミュート",
    muteAllConfirm: "他の参加者全員をミュートしますか？",
    muteAllAllowSelfUnmute: "参加者自身によるミュート解除を許可する",
    mutePeerBtn: "ミュート",
    askToUnmuteBtn: "ミュート解除要求",
    askToEnableCameraBtn: "カメラ有効化を要求",
    allowScreenShareLabel: "画面共有を許可",
    allowChatLabel: "チャットを許可",
    allowCameraLabel: "カメラの使用を許可",
    allowSelfUnmuteLabel: "自分でミュート解除",
    muteOnEntryLabel: "入室時に参加者をミュートする",
    lockMeetingLabel: "会議をロック",
    endMeetingForAllBtn: "会議を全員終了",
    endMeetingConfirm: "すべての参加者の会議を終了しますか？この操作は取り消せません。",
    leaveMeetingBtn: "会議から退室",
    removeParticipantBtn: "退室させる",
    hostLeaveModalTitle: "会議の終了方法を選択",
    hostLeaveTransferLabel: "別の参加者へホスト権限を移譲して退室",
    hostLeaveTransferBtn: "移譲して退室",
    permScopeAll: "全参加者",
    permScopeHostCohost: "ホスト・共同ホストのみ",
    permScopeHostOnly: "ホストのみ",
    permScopeDisabled: "チャット禁止",
    securityPermissionsSection: "参加者に許可する操作",
    lobbyAdvancedMeetingOptions: "会議作成時の詳細設定（待機室・権限）",
    hostAskedUnmuteBanner: "ホストがミュートの解除を求めています。",
    hostAskedCameraBanner: "ホストがカメラの有効化を求めています。",
    acceptUnmuteBtn: "ミュートを解除",
    keepMutedBtn: "ミュートのまま",
    acceptCameraBtn: "カメラをONにする",
    keepCameraOffBtn: "OFFのまま",
    selfUnmuteRestrictedNotice: "ホストによりマイクのミュート解除が制限されています。",
    requestUnmuteBtn: "解除許可を申請",
    unmuteRequestSentNotice: "ホストへマイク解除許可を申請しました。",
    cameraRestrictedNotice: "ホストによりカメラの使用が制限されています。",
    screenShareRestrictedNotice: "ホストにより画面共有が制限されています。",
    requestScreenShareBtn: "画面共有を申請",
    screenShareRequestSentNotice: "ホストへ画面共有の許可を申請しました。",
    chatRestrictedNotice: "ホストによりチャット送信が制限されています。",
    terminatedMeetingEnded: "ホストにより会議が終了されました。",
    terminatedMovedToWaiting: "ホストにより待機室へ移動されました。",
    admittedParticipantsHeading: "会議参加者（{count}人）",
    peerAllowCamera: "カメラを許可",
    peerBlockCamera: "カメラを制限",
    peerAllowScreen: "画面共有を許可",
    peerBlockScreen: "画面共有を制限",
    peerAllowChat: "チャットを許可",
    peerBlockChat: "チャットを制限",
    waitingRoomDisableWithWaiters: "待機室に {count} 人の待機者がいます。待機室を OFF にしても自動入室はされません。続行しますか？",
    peerActionConfirmKick: "{name}さんを会議から退室させますか？",
    peerActionConfirmMoveWaiting: "{name}さんを待機室へ移動しますか？",
    requestingUnmuteBadge: "マイク解除申請中",
    authLeaseSuspendedBanner: "管理サーバーとの通信が途絶えたため、セキュリティ保護のため P2P 通信を一時停止しました。再接続後に権限を再確認して復帰します。",
    waitingRoomLockedError: "ホストにより会議がロックされているため入室できません。",
    waitingRoomFullError: "会議の最大参加人数に達しているため入室できません。",
    waitingRoomUpgradeRequired: "この会議に参加するには MeetDX v0.6.4 以降へのアップデートが必要です。",
    strictMcProtocolLabel: "厳格モード（v0.6.8 以降の対応クライアントのみ許可）",
    hostRecoverySectionTitle: "ホスト復帰コード（ホスト専用）",
    hostRecoveryHint: "アプリ再起動や切断後にホストとして再入室するための専用コードです。招待 URL には含めず安全に保管してください。",
    hostRecoveryShowBtn: "表示",
    hostRecoveryHideBtn: "隠す",
    hostRecoveryCopyBtn: "コードをコピー",
    hostRecoveryCopied: "ホスト復帰コードをコピーしました。",
    lobbyHostRecoveryLabel: "ホスト復帰コード（ホスト再入室時のみ・任意）",
    lobbyHostRecoveryPlaceholder: "ホスト復帰コードを入力（通常参加は空欄）",
    clearHostSecretAndJoinBtn: "ホストコードを消去して通常参加者として参加",
    terminatedUpgradeRequired: "この会議のセキュリティ設定には MeetDX v0.6.8 以降が必要です。アップデートして再参加してください。",
    waitingRoomUnauthorized: "待機室セッションが無効になりました。再度参加申請を行ってください。",
    requestingShareBadge: "画面共有申請中",
    deviceAcquireTimeoutError: "カメラ・マイクの応答がタイムアウトしました。現在のデバイスを維持しています。権限や接続を確認して再試行してください。",
    recordingBlockedDuringDeviceSwitch: "カメラ・マイクの切替処理中は録画を開始できません。切替完了後に再度お試しください。",
    recordingDeferredTimeoutNotice: "録画の最終保存が応答しなかったため、安全上限により旧デバイスを解放しました。",
    recordingAutoStoppedDeviceRecovery: "マイク／カメラの再接続に伴い、それまでの録画データを安全に保存して終了しました。",
    effectsRecordingToggleLocked: "カメラ録画中は背景効果のON/OFF切替はできません（録画停止後に変更してください）。※エフェクト有効中の背景・ぼかし変更は録画を止めずそのまま反映されます。",
    effectsSettingsCorruptedNotice: "背景設定ファイルが破損していたため、プライバシー保護のためカメラ映像を一時停止しました。設定を確認してください。",
    effectsTooltipBlur: "背景ぼかし：{preset}",
    effectsTooltipVirtualBg: "バーチャル背景：{name}",
    effectsTooltipChroma: "クロマキー：{color}",
    effectsCategoryBusiness: "ビジネス",
    effectsCategorySimple: "シンプル",
    effectsCategoryGradient: "グラデーション",
    bgBizBrightOffice: "明るいオフィス",
    bgBizModernMeeting: "モダンな会議室",
    bgBizExecutiveLounge: "高級感のある応接室",
    bgBizSimpleStudy: "シンプルな書斎",
    bgBizMinimalOffice: "ミニマルなオフィス",
    bgSimpleWhite: "ホワイト",
    bgSimpleLightGray: "ライトグレー",
    bgSimpleDarkGray: "ダークグレー",
    bgSimpleNavyBlue: "ネイビーブルー",
    bgGradBlue: "ブルー系",
    bgGradGreen: "グリーン系",
    bgGradMeetdx: "MeetDXブランドカラー",
    peerUnrecoverableError: "参加者 ({peer}) との接続復旧上限に達しました ({reason})。一度退出して再入室してください。",
    terminatedPolicyChanged: "サーバーの通信ポリシーが変更されたため、安全のため通話を終了しました。最新の通信経路で再入室してください。",
    networkAdminUnconfiguredHint: "このサーバーは初期管理者認証が未設定のため閲覧専用です。server-php/config.php に admin_secret または 1 回限りの admin_setup_token（16文字以上）を設定してください。",
    networkSetupTokenConsumedHint: "設定済みの初期セットアップトークンは使用済みです。変更するには config.php に admin_secret または新しい admin_setup_token を設定してください。",
    networkSetupTokenHint: "初回管理者登録には server-php/config.php に設定した 1 回限りの admin_setup_token と、新しく設定する管理者パスワード（8文字以上）が必要です。",
    networkSetupTokenLabel: "1回限りセットアップトークン（config.php の admin_setup_token）",
    networkSetupTokenPlaceholder: "config.php に設定した16文字以上のトークンを入力",
    networkErrSetupTokenRequired: "初期登録には config.php の admin_setup_token（16文字以上）を入力してください。",
    networkCorruptTitle: "通信ポリシー異常（Fail-Closed 保護中）",
    networkCorruptHint: "DB 内の通信ポリシーが破損しているため、新規入室を安全に停止しています（Google STUN へ自動フォールバックしません）。管理者が正しい設定を再保存するか config.php へ戻してください。",
    networkClosedInfraNote: "※ アプリ側の STUN 無効化／TURN 強制中継に加え、外部通信の完全遮断には社内 LAN・VPN・ファイアウォール・社内 DNS 等のネットワーク制御を併用してください。",
    networkActiveMeetingNote: "※ 通信ポリシーを変更すると、新規入室に即時適用され、すでに参加中の会議は最新ポリシーでの再入室が求められます。",
    networkUnverifiedBadge: "再確認待ち（未確定）",
    networkSavedUnverifiedNotice: "設定を保存しましたが、最新状態の再確認に失敗しました。サーバー診断または再読込で確認してください。",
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
    networkCardTitle: "Current Network Route",
    networkConfigureBtn: "Configure Route",
    networkModalTitle: "Network Routing & Security Mode",
    networkModalSubtitle: "Switch between 3 communication modes directly from the UI without editing PHP files.",
    networkModeStandard: "Standard Mode",
    networkModeStandardDesc: "Uses Google STUN for quick out-of-the-box connectivity across networks.",
    networkModePrivate: "Private Mode",
    networkModePrivateDesc: "Blocks known public STUN. Uses only administrator-specified self-hosted STUN & TURN (Recommended).",
    networkModeClosed: "Closed Intranet Mode",
    networkModeClosedDesc: "External STUN disabled. Direct LAN/VPN or forced self-hosted TURN relay (pair with firewall/VPN controls).",
    networkRecommendedTag: "Recommended",
    networkNoExternalBadge: "No Google Traffic",
    networkGoogleStunBadge: "Google STUN Active",
    networkRelayForcedBadge: "Forced TURN Relay",
    networkRouteSignalingLabel: "Signaling & Rooms",
    networkRouteStunLabel: "IP Lookup (STUN)",
    networkRouteMediaLabel: "Audio / Video / Files",
    networkValSelfHosted: "Self-Hosted Server",
    networkValGoogleStun: "Google STUN",
    networkValSelfStun: "Self-Hosted STUN",
    networkValDisabled: "Disabled (No External)",
    networkValP2pDirect: "Direct P2P",
    networkValP2pWithTurn: "P2P + Self-Hosted TURN",
    networkValTurnForced: "Forced Self-Hosted TURN",
    networkPreviewTitle: "Active Communication Path Preview",
    networkStunUrlsLabel: "Self-Hosted STUN URLs (one per line)",
    networkTurnEnableLabel: "Enable self-hosted TURN server (coturn)",
    networkForceRelayLabel: "Force ALL media & files through self-hosted TURN (iceTransportPolicy: relay)",
    networkForceRelayHint: "When enabled, direct P2P candidates are suppressed so all meeting traffic traverses your TURN server.",
    networkClosedLanHint: "When disabled, no STUN or TURN is contacted and connections stay strictly inside LAN / VPN.",
    networkTurnUrlsLabel: "Self-Hosted TURN URLs (UDP / TCP / TLS, one per line)",
    networkTurnSecretLabel: "coturn Shared Secret (24+ characters)",
    networkTurnSecretSavedPlaceholder: "Configured (leave blank to keep existing secret)",
    networkTurnSecretPlaceholder: "Enter a random secret with at least 24 characters",
    networkTurnTtlLabel: "Ephemeral Credential TTL (seconds)",
    networkAdminSectionTitle: "Administrator Authentication",
    networkAdminBootstrapHint: "Set an initial administrator password (8+ chars) on first save. Future edits will require it.",
    networkAdminConfigHint: "Enter the admin_secret configured in server-php/config.php.",
    networkAdminPasswordLabel: "Administrator Password",
    networkAdminNewPasswordLabel: "Initial Administrator Password (8+ chars)",
    networkSaveBtn: "Save & Apply Route",
    networkSavingBtn: "Saving...",
    networkSavedNotice: "Network routing mode updated to: {mode}",
    networkSnippetToggle: "Show config.php snippet (optional static config)",
    networkSnippetCopyBtn: "Copy Snippet",
    networkSnippetCopied: "Copied config.php snippet",
    networkLoadPending: "Checking server network policy...",
    networkLoadUnavailable: "Server unreachable (check API URL)",
    networkSourceDb: "UI Managed (SQLite)",
    networkSourceConfig: "config.php",
    networkUiLockedHint: "UI editing is disabled by server config.php (allow_ui_network_config = false). Read-only view.",
    networkFillExampleBtn: "Insert coturn Example",
    networkAdminRotateLabel: "New Administrator Password (optional, 8+ chars)",
    networkResetToConfigBtn: "Reset to config.php",
    networkResetDoneNotice: "Network routing policy reverted to config.php defaults.",
    networkErrPrivateRequiresServer: "Private mode requires at least one self-hosted STUN URL or self-hosted TURN server.",
    networkErrClosedRelayRequiresTurn: "Forced TURN relay in Closed Intranet mode requires at least one self-hosted TURN URL.",
    networkErrTurnRequiresSecret: "Enabling TURN requires a shared_secret of at least 24 characters.",
    networkErrAdminSecretShort: "Initial administrator password must be at least 8 characters.",
    networkErrAdminSecretRequired: "Please enter the administrator password.",
    effectsTitle: "Backgrounds & Effects",
    effectsNone: "None",
    effectsBlur: "Background Blur",
    effectsBlurLight: "Light Blur",
    effectsBlurStandard: "Standard Blur",
    effectsBlurStrong: "Strong Blur",
    effectsBlurIntensityLabel: "Blur Intensity",
    effectsBlurRecommended: "Recommended",
    effectsBlurPrivacyDisclaimer: "Note: Background blur and virtual backgrounds do not guarantee complete concealment of confidential information.",
    effectsVirtualBg: "Virtual Background",
    effectsCustomBgSection: "Custom Backgrounds",
    effectsBuiltinBgSection: "Built-in Backgrounds",
    effectsAddImage: "Add Image",
    effectsDropHint: "Drag & drop images here or click to add (JPEG / PNG / WebP, up to 20MB, max 50 images)",
    effectsRenameImage: "Rename",
    effectsRenamePrompt: "Enter a new background name:",
    effectsDeleteImage: "Delete",
    effectsDeleteSelected: "Delete {count} Selected",
    effectsSelectMode: "Multi-Select",
    effectsCancelSelect: "Done",
    effectsDetectionMode: "Background Detection",
    effectsDetectionAi: "AI Person Segmentation",
    effectsDetectionAiDesc: "No green screen required. Separates person and background locally on your device.",
    effectsDetectionChroma: "Chroma Key",
    effectsDetectionChromaDesc: "Green screen recommended. Lightweight processing without AI inference.",
    effectsGreenScreen: "Green Screen",
    effectsChromaColor: "Key Color",
    effectsChromaGreen: "Green",
    effectsChromaBlue: "Blue",
    effectsChromaCustom: "Custom",
    effectsChromaEyedropper: "Pick from Preview",
    effectsChromaEyedropperActive: "Click any background color on the preview",
    effectsChromaTolerance: "Color Tolerance",
    effectsChromaSoftness: "Edge Softness",
    effectsChromaSpill: "Color Spill Removal",
    effectsChromaReset: "Reset Chroma Key",
    effectsQualityLabel: "Processing Quality",
    effectsQualityAuto: "Auto (Recommended)",
    effectsQualityPerformance: "Performance",
    effectsQualityHigh: "High Quality",
    effectsAdvanced: "Advanced Settings",
    effectsRememberLabel: "Remember background settings on next launch",
    effectsResetDefaults: "Reset to Defaults",
    effectsApply: "Apply",
    effectsLocalProcessingNote: "Video is processed on your device",
    effectsStatusActive: "Video Effects: Active",
    effectsStatusOff: "Video Effects: Off",
    effectsUnsavedConfirm: "You have unapplied background effect changes. Discard and close?",
    effectsPreviewUnavailable: "Camera preview is unavailable while the camera is off.",
    effectsCameraMenuLabel: "Camera Options Menu",
    effectsFailClosedTitle: "Background effect processing stopped; your camera video was paused to protect your privacy.",
    effectsFailClosedRetry: "Retry Effect",
    effectsFailClosedChange: "Change Background Effect",
    effectsFailClosedCamOff: "Turn Camera Off",
    effectsFailClosedFallbackRaw: "Disable Effect & Send Normal Video",
    effectsFailClosedRawConfirm: "Disable background effects and return to unprocessed normal camera video?",
    effectsInUseBadge: "In Use",
    effectsDeleteBlockedInUse: "Cannot delete the currently active background image. Switch to another background and apply before deleting.",
    effectsCameraOffFrameLabel: "Camera Off",
    // v0.6.0 Meeting Control
    meetingControlTitle: "Meeting Control",
    securityBtn: "Security",
    participantsBtn: "Participants",
    waitingRoomTitle: "Waiting Room",
    waitingRoomToggle: "Enable Waiting Room",
    waitingRoomHeading: "Please wait for the host to let you in",
    waitingRoomSubtitle: "You will join the meeting automatically once the host admits you.",
    waitingRoomPrivacyNote: "No video, audio, or chat connections are started with meeting participants while waiting.",
    waitingRoomBadge: "Waiting for Admission",
    waitingRoomCancel: "Cancel & Return",
    waitingRoomDenied: "Your request to join was denied by the host.",
    waitingRoomExpired: "Your waiting room request expired. Please join again.",
    waitingRoomMeetingEnded: "The host has ended this meeting.",
    waitingRoomMovedNotice: "The host moved you to the waiting room. Please wait to be re-admitted.",
    waitingRoomSection: "Waiting Room ({count})",
    waitingRoomEmpty: "No participants waiting",
    waitingRoomToastMsg: "{name} is waiting to join.",
    waitingRoomOpenBtn: "View Waiting Room",
    admitBtn: "Admit",
    admitAllBtn: "Admit All",
    denyBtn: "Deny Admission",
    denyAllBtn: "Deny All",
    moveToWaitingRoom: "Move to Waiting Room",
    roleHost: "Host",
    roleCohost: "Co-host",
    roleParticipant: "Participant",
    makeCohost: "Make Co-host",
    removeCohost: "Remove Co-host",
    makeHost: "Make Host",
    transferHostTitle: "Transfer Host",
    transferHostConfirm: "Transfer Host role to {name}? Your previous host secret will be revoked and you will become a Co-host.",
    muteAllBtn: "Mute All",
    muteAllConfirm: "Mute all other participants?",
    muteAllAllowSelfUnmute: "Allow participants to unmute themselves",
    mutePeerBtn: "Mute",
    askToUnmuteBtn: "Ask to Unmute",
    askToEnableCameraBtn: "Ask to Start Video",
    allowScreenShareLabel: "Allow Screen Sharing",
    allowChatLabel: "Allow Chat",
    allowCameraLabel: "Allow Camera",
    allowSelfUnmuteLabel: "Allow Self-Unmute",
    muteOnEntryLabel: "Mute participants upon entry",
    lockMeetingLabel: "Lock Meeting",
    endMeetingForAllBtn: "End Meeting for All",
    endMeetingConfirm: "End the meeting for all participants? This cannot be undone.",
    leaveMeetingBtn: "Leave Meeting",
    removeParticipantBtn: "Remove Participant",
    hostLeaveModalTitle: "Leave or End Meeting",
    hostLeaveTransferLabel: "Transfer Host to another participant and leave",
    hostLeaveTransferBtn: "Transfer & Leave",
    permScopeAll: "All Participants",
    permScopeHostCohost: "Host & Co-hosts Only",
    permScopeHostOnly: "Host Only",
    permScopeDisabled: "Chat Disabled",
    securityPermissionsSection: "Allow Participants To",
    lobbyAdvancedMeetingOptions: "Meeting Options (Waiting Room & Permissions)",
    hostAskedUnmuteBanner: "The host is asking you to unmute your microphone.",
    hostAskedCameraBanner: "The host is asking you to turn on your camera.",
    acceptUnmuteBtn: "Unmute",
    keepMutedBtn: "Stay Muted",
    acceptCameraBtn: "Turn On Camera",
    keepCameraOffBtn: "Keep Off",
    selfUnmuteRestrictedNotice: "Unmuting is currently restricted by the host.",
    requestUnmuteBtn: "Request Unmute",
    unmuteRequestSentNotice: "Sent an unmute request to the host.",
    cameraRestrictedNotice: "Camera usage is currently restricted by the host.",
    screenShareRestrictedNotice: "Screen sharing is currently restricted by the host.",
    requestScreenShareBtn: "Request Share",
    screenShareRequestSentNotice: "Sent a screen sharing request to the host.",
    chatRestrictedNotice: "Chat is currently restricted by the host.",
    terminatedMeetingEnded: "The host ended this meeting for all participants.",
    terminatedMovedToWaiting: "The host moved you to the waiting room.",
    admittedParticipantsHeading: "Participants ({count})",
    peerAllowCamera: "Allow Camera",
    peerBlockCamera: "Restrict Camera",
    peerAllowScreen: "Allow Screen Share",
    peerBlockScreen: "Restrict Screen Share",
    peerAllowChat: "Allow Chat",
    peerBlockChat: "Restrict Chat",
    waitingRoomDisableWithWaiters: "There are {count} participant(s) in the waiting room. Disabling the waiting room will NOT auto-admit them. Continue?",
    peerActionConfirmKick: "Remove {name} from the meeting?",
    peerActionConfirmMoveWaiting: "Move {name} to the waiting room?",
    requestingUnmuteBadge: "Unmute Requested",
    authLeaseSuspendedBanner: "Control server unreachable. P2P media and chat are paused for security until authorization is re-verified.",
    waitingRoomLockedError: "This meeting is locked by the host.",
    waitingRoomFullError: "This meeting has reached its maximum participant capacity.",
    waitingRoomUpgradeRequired: "MeetDX v0.6.4 or newer is required to join this meeting.",
    strictMcProtocolLabel: "Strict mode (require MeetDX v0.6.8+ compatible clients)",
    hostRecoverySectionTitle: "Host Recovery Code (Host Only)",
    hostRecoveryHint: "Private code to reclaim Host after app restart or disconnect. Keep it separate from invite links.",
    hostRecoveryShowBtn: "Show",
    hostRecoveryHideBtn: "Hide",
    hostRecoveryCopyBtn: "Copy Code",
    hostRecoveryCopied: "Host recovery code copied.",
    lobbyHostRecoveryLabel: "Host Recovery Code (Host rejoin only, optional)",
    lobbyHostRecoveryPlaceholder: "Enter host recovery code (leave blank for participant)",
    clearHostSecretAndJoinBtn: "Clear host code & join as participant",
    terminatedUpgradeRequired: "This meeting's security policy requires MeetDX v0.6.8 or newer. Please upgrade and rejoin.",
    waitingRoomUnauthorized: "Your waiting room session is no longer valid. Please join again.",
    requestingShareBadge: "Share Requested",
    deviceAcquireTimeoutError: "Camera/microphone acquisition timed out. Keeping your current device. Please check permissions or connections and retry.",
    recordingBlockedDuringDeviceSwitch: "Cannot start camera recording while camera or microphone devices are switching. Please try again in a moment.",
    recordingDeferredTimeoutNotice: "Released the previous camera/microphone after the safety retention limit because recording finalization did not respond.",
    recordingAutoStoppedDeviceRecovery: "Recording was safely stopped and saved because your camera or microphone reconnected.",
    effectsRecordingToggleLocked: "Cannot toggle background effects ON/OFF while recording your camera (stop recording first). Switching between active effects updates the live recording seamlessly.",
    effectsSettingsCorruptedNotice: "Background effect settings were corrupted; camera video was paused for privacy. Please review your settings.",
    effectsTooltipBlur: "Background Blur: {preset}",
    effectsTooltipVirtualBg: "Virtual Background: {name}",
    effectsTooltipChroma: "Chroma Key: {color}",
    effectsCategoryBusiness: "Business",
    effectsCategorySimple: "Simple",
    effectsCategoryGradient: "Gradient",
    bgBizBrightOffice: "Bright Office",
    bgBizModernMeeting: "Modern Meeting Room",
    bgBizExecutiveLounge: "Executive Reception",
    bgBizSimpleStudy: "Simple Study",
    bgBizMinimalOffice: "Minimal Office",
    bgSimpleWhite: "White",
    bgSimpleLightGray: "Light Gray",
    bgSimpleDarkGray: "Dark Gray",
    bgSimpleNavyBlue: "Navy Blue",
    bgGradBlue: "Blue Gradient",
    bgGradGreen: "Green Gradient",
    bgGradMeetdx: "MeetDX Brand",
    peerUnrecoverableError: "Connection recovery with peer ({peer}) reached its retry limit ({reason}). Please leave and rejoin the meeting.",
    terminatedPolicyChanged: "The server's network routing policy changed. Your session ended safely—please rejoin under the updated policy.",
    networkAdminUnconfiguredHint: "UI editing is read-only until server admin proof is configured. Set admin_secret or a one-time admin_setup_token (16+ chars) in server-php/config.php.",
    networkSetupTokenConsumedHint: "The configured one-time setup token has already been consumed. Configure admin_secret or a new admin_setup_token in config.php.",
    networkSetupTokenHint: "Initial administrator setup requires the one-time admin_setup_token configured in server-php/config.php plus your new administrator password (8+ chars).",
    networkSetupTokenLabel: "One-Time Setup Token (admin_setup_token from config.php)",
    networkSetupTokenPlaceholder: "Enter the 16+ char setup token from config.php",
    networkErrSetupTokenRequired: "Please enter the one-time admin_setup_token (16+ chars) from config.php.",
    networkCorruptTitle: "Network Policy Corrupted (Fail-Closed Active)",
    networkCorruptHint: "Stored network policy in SQLite is corrupted. New room joins are blocked (no fallback to Google STUN). An administrator must save a valid policy or reset to config.php.",
    networkClosedInfraNote: "Note: Disabling STUN or forcing TURN relay controls WebRTC routing at the app layer; full network isolation also requires LAN/VPN, firewall egress rules, and internal DNS.",
    networkActiveMeetingNote: "Note: Policy changes apply immediately to new joins; active meetings will be prompted to rejoin under the new policy.",
    networkUnverifiedBadge: "Pending Verification",
    networkSavedUnverifiedNotice: "Settings were saved, but post-save verification failed. Please recheck server status.",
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
