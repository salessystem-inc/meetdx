<?php
declare(strict_types=1);

final class ApiException extends RuntimeException
{
    /**
     * @param array<string, mixed> $extra
     */
    public function __construct(
        string $message,
        public readonly int $statusCode = 400,
        public readonly string $errorCode = 'BAD_REQUEST',
        public readonly array $extra = []
    ) {
        parent::__construct($message, $statusCode);
    }
}

final class SignalingService
{
    private const ALLOWED_SIGNAL_TYPES = ['offer', 'answer', 'ice', 'renegotiate', 'bye'];
    public const MEETING_CONTROL_PROTOCOL_VERSION = 2;
    private const DEFAULT_AUTH_LEASE_TTL_SEC = 25;

    /**
     * @param array<string, mixed> $config
     */
    private readonly RateLimiter $rateLimiter;

    public function __construct(
        private readonly PDO $pdo,
        private readonly array $config,
        ?RateLimiter $rateLimiter = null
    ) {
        $this->initSchema();
        $this->rateLimiter = $rateLimiter ?? new RateLimiter($pdo);
    }

    public function initSchema(): void
    {
        $this->pdo->exec(<<<'SQL'
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS rooms (
                room_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                passcode_hash TEXT,
                host_secret_hash TEXT NOT NULL,
                max_peers INTEGER NOT NULL DEFAULT 8,
                mode TEXT NOT NULL DEFAULT 'p2p',
                locked INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS peers (
                peer_id TEXT PRIMARY KEY,
                room_id TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'participant',
                token_hash TEXT NOT NULL,
                joined_at INTEGER NOT NULL,
                last_seen_at INTEGER NOT NULL,
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS signals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room_id TEXT NOT NULL,
                from_peer_id TEXT NOT NULL,
                to_peer_id TEXT NOT NULL,
                type TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_peers_room_seen
                ON peers(room_id, last_seen_at);
            CREATE INDEX IF NOT EXISTS idx_signals_target
                ON signals(room_id, to_peer_id, id);
            CREATE INDEX IF NOT EXISTS idx_signals_created
                ON signals(created_at);
            CREATE TABLE IF NOT EXISTS signal_dedupe (
                room_id TEXT NOT NULL,
                from_peer_id TEXT NOT NULL,
                client_signal_id TEXT NOT NULL,
                signal_id INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (room_id, from_peer_id, client_signal_id),
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_rooms_activity
                ON rooms(last_activity_at);
            CREATE INDEX IF NOT EXISTS idx_signal_dedupe_created
                ON signal_dedupe(created_at);

            CREATE TABLE IF NOT EXISTS waiting_room_requests (
                request_id TEXT PRIMARY KEY,
                room_id TEXT NOT NULL,
                display_name TEXT NOT NULL,
                waiting_token_hash TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'waiting',
                allow_locked_override INTEGER NOT NULL DEFAULT 0,
                admission_expires_at INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                last_seen_at INTEGER NOT NULL,
                decided_by_peer_id TEXT,
                reason TEXT,
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_waiting_room_status
                ON waiting_room_requests(room_id, status, created_at);
            CREATE INDEX IF NOT EXISTS idx_waiting_room_expires
                ON waiting_room_requests(expires_at);

            CREATE TABLE IF NOT EXISTS peer_revocations (
                token_hash TEXT PRIMARY KEY,
                room_id TEXT NOT NULL,
                peer_id TEXT NOT NULL,
                reason TEXT NOT NULL,
                waiting_request_id TEXT,
                waiting_token_plain TEXT,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_peer_revocations_expires
                ON peer_revocations(expires_at);

            CREATE TABLE IF NOT EXISTS meeting_control_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room_id TEXT NOT NULL,
                actor_peer_id TEXT,
                target_id TEXT,
                event_type TEXT NOT NULL,
                outcome TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_mc_events_room_time
                ON meeting_control_events(room_id, created_at);

            CREATE TABLE IF NOT EXISTS room_collab_keys (
                room_id TEXT NOT NULL,
                peer_id TEXT NOT NULL,
                public_key TEXT NOT NULL,
                role TEXT NOT NULL,
                can_manage INTEGER NOT NULL DEFAULT 0,
                issued_at INTEGER NOT NULL,
                PRIMARY KEY (room_id, peer_id),
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS room_collab_receipts (
                room_id TEXT NOT NULL,
                receipt_id TEXT NOT NULL,
                target_id TEXT NOT NULL,
                actor_peer_id TEXT NOT NULL,
                role_at_op TEXT NOT NULL,
                action TEXT NOT NULL,
                board_epoch INTEGER NOT NULL,
                detail TEXT NOT NULL,
                authz_epoch INTEGER NOT NULL,
                issued_at INTEGER NOT NULL,
                PRIMARY KEY (room_id, receipt_id),
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_collab_receipts_room
                ON room_collab_receipts(room_id, issued_at);

            CREATE TABLE IF NOT EXISTS room_screen_shares (
                room_id TEXT NOT NULL,
                target_id TEXT NOT NULL,
                owner_peer_id TEXT NOT NULL,
                active INTEGER NOT NULL DEFAULT 1,
                started_at INTEGER NOT NULL,
                ended_at INTEGER,
                PRIMARY KEY (room_id, target_id),
                FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_screen_shares_room_owner
                ON room_screen_shares(room_id, owner_peer_id, active);
        SQL);

        $this->migrateMeetingControlColumns();
    }

    private function migrateMeetingControlColumns(): void
    {
        $roomCols = $this->getTableColumns('rooms');
        $roomAdditions = [
            'waiting_room_enabled'            => 'INTEGER NOT NULL DEFAULT 0',
            'meeting_status'                  => "TEXT NOT NULL DEFAULT 'active'",
            'meeting_policy_revision'         => 'INTEGER NOT NULL DEFAULT 1',
            'screen_share_permission'         => "TEXT NOT NULL DEFAULT 'all'",
            'chat_permission'                 => "TEXT NOT NULL DEFAULT 'all'",
            'camera_permission'               => "TEXT NOT NULL DEFAULT 'all'",
            'self_unmute_allowed'             => 'INTEGER NOT NULL DEFAULT 1',
            'mute_on_entry'                   => 'INTEGER NOT NULL DEFAULT 0',
            'recording_permission'            => "TEXT NOT NULL DEFAULT 'all'",
            'annotation_permission'           => "TEXT NOT NULL DEFAULT 'all'",
            'collab_authz_epoch'              => 'INTEGER NOT NULL DEFAULT 1',
            'require_meeting_control_protocol' => 'INTEGER NOT NULL DEFAULT 0',
            'host_recovery_token_hash'        => 'TEXT',
            'host_recovery_for_peer_id'       => 'TEXT',
            'host_recovery_expires_at'        => 'INTEGER',
            'host_recovery_replay_key'        => 'TEXT',
            'host_recovery_replay_peer_id'    => 'TEXT',
            'host_recovery_replay_token'      => 'TEXT',
            'host_recovery_replay_secret'     => 'TEXT',
            'host_recovery_replay_hash'       => 'TEXT',
            'ended_at'                        => 'INTEGER',
        ];
        foreach ($roomAdditions as $col => $def) {
            if (!isset($roomCols[$col])) {
                $this->pdo->exec("ALTER TABLE rooms ADD COLUMN {$col} {$def}");
            }
        }

        $peerCols = $this->getTableColumns('peers');
        $peerAdditions = [
            'audio_moderation_state'       => "TEXT NOT NULL DEFAULT 'normal'",
            'audio_mute_epoch'             => 'INTEGER NOT NULL DEFAULT 0',
            'unmute_request_epoch'         => 'INTEGER NOT NULL DEFAULT 0',
            'camera_request_epoch'         => 'INTEGER NOT NULL DEFAULT 0',
            'camera_allowed'               => 'INTEGER',
            'camera_enable_requested'      => 'INTEGER NOT NULL DEFAULT 0',
            'screen_share_allowed'         => 'INTEGER',
            'chat_allowed'                 => 'INTEGER',
            'recording_allowed'            => 'INTEGER',
            'annotation_allowed'           => 'INTEGER',
            'is_recording'                 => 'INTEGER NOT NULL DEFAULT 0',
            'unmute_request_pending'       => 'INTEGER NOT NULL DEFAULT 0',
            'screen_share_request_pending' => 'INTEGER NOT NULL DEFAULT 0',
            'pending_host_recovery_token'  => 'TEXT',
            'client_mc_version'            => 'INTEGER NOT NULL DEFAULT 0',
            'peer_policy_revision'         => 'INTEGER NOT NULL DEFAULT 1',
        ];
        foreach ($peerAdditions as $col => $def) {
            if (!isset($peerCols[$col])) {
                $this->pdo->exec("ALTER TABLE peers ADD COLUMN {$col} {$def}");
            }
        }

        $wrCols = $this->getTableColumns('waiting_room_requests');
        $wrAdditions = [
            'redeem_idempotency_key' => 'TEXT',
            'redeemed_peer_id'       => 'TEXT',
            'redeemed_peer_token'    => 'TEXT',
            'redeem_acked_at'        => 'INTEGER',
        ];
        foreach ($wrAdditions as $col => $def) {
            if (!isset($wrCols[$col])) {
                $this->pdo->exec("ALTER TABLE waiting_room_requests ADD COLUMN {$col} {$def}");
            }
        }
    }

    /**
     * @return array<string, bool>
     */
    private function getTableColumns(string $table): array
    {
        $stmt = $this->pdo->query("PRAGMA table_info({$table})");
        if ($stmt === false) {
            return [];
        }
        $cols = [];
        foreach ($stmt->fetchAll() as $row) {
            if (isset($row['name'])) {
                $cols[(string) $row['name']] = true;
            }
        }
        $stmt->closeCursor();
        return $cols;
    }

    /**
     * @return array<string, mixed>
     */
    public function health(): array
    {
        $modeStmt = $this->pdo->query('PRAGMA journal_mode;');
        $mode = (string) $modeStmt->fetchColumn();
        $modeStmt->closeCursor();

        $policyHealth = ['ok' => true, 'state' => 'valid', 'error' => ''];
        $networkPolicy = null;
        try {
            $networkPolicy = $this->getNetworkConfigPublic();
        } catch (ApiException $e) {
            $state = $e->errorCode === 'NETWORK_POLICY_IO_ERROR' ? 'io_error' : 'corrupt';
            $policyHealth = [
                'ok'    => false,
                'state' => $state,
                'code'  => $e->errorCode,
                'error' => $e->getMessage(),
            ];
        }

        return [
            'ok'                    => $policyHealth['ok'],
            'journal_mode'          => strtolower($mode),
            'network_policy'        => $networkPolicy,
            'network_policy_health' => $policyHealth,
            'server_time'           => time(),
        ];
    }

    /**
     * @return array<string, mixed>
     */
    /**
     * @param array<string, mixed>|null $meetingOptions
     * @return array<string, mixed>
     */
    public function createRoom(
        string $title = '',
        ?string $passcode = null,
        ?int $maxPeers = null,
        ?string $customRoomId = null,
        ?int $now = null,
        ?array $meetingOptions = null
    ): array {
        $now ??= time();
        $this->cleanup($now, false);

        $title = $this->sanitizeDisplayText($title !== '' ? $title : 'MeetDX Room', 80);
        $defaultMax = (int) ($this->config['default_max_peers'] ?? 8);
        $limitMax   = (int) ($this->config['max_peers_limit'] ?? 32);
        $maxPeers   = max(2, min($maxPeers ?? $defaultMax, $limitMax));

        $roomId = $customRoomId !== null && trim($customRoomId) !== ''
            ? $this->validateRoomId(trim($customRoomId))
            : $this->generateRoomId();

        $passcodeHash = ($passcode !== null && $passcode !== '')
            ? password_hash($passcode, PASSWORD_DEFAULT)
            : null;

        $hostSecret = bin2hex(random_bytes(24));
        $hostSecretHash = hash('sha256', $hostSecret);
        $mode = !empty($this->config['sfu']['enabled']) ? 'sfu' : 'p2p';

        $opts = $meetingOptions ?? [];
        $waitingRoomEnabled = !empty($opts['waiting_room_enabled']) ? 1 : 0;
        $muteOnEntry = !empty($opts['mute_on_entry']) ? 1 : 0;
        $screenSharePerm = $this->normalizeTriPermission((string) ($opts['screen_share_permission'] ?? 'all'), 'screen_share_permission');
        $chatPerm = $this->normalizeChatPermission((string) ($opts['chat_permission'] ?? 'all'));
        $cameraPerm = $this->normalizeTriPermission((string) ($opts['camera_permission'] ?? 'all'), 'camera_permission');
        $selfUnmuteAllowed = array_key_exists('self_unmute_allowed', $opts) ? (!empty($opts['self_unmute_allowed']) ? 1 : 0) : 1;
        $requireMcProto = !empty($opts['require_meeting_control_protocol']) ? 1 : 0;
        $recordingPerm = $this->normalizeTriPermission((string) ($opts['recording_permission'] ?? 'all'), 'recording_permission');
        $annotationPerm = $this->normalizeAnnotationPermission((string) ($opts['annotation_permission'] ?? 'all'));

        $this->runImmediateTransaction(function () use (
            $roomId, $title, $passcodeHash, $hostSecretHash, $maxPeers, $mode,
            $waitingRoomEnabled, $muteOnEntry, $screenSharePerm, $chatPerm, $cameraPerm, $selfUnmuteAllowed, $requireMcProto, $recordingPerm, $annotationPerm, $now
        ): void {
            $exists = $this->pdo->prepare('SELECT 1 FROM rooms WHERE room_id = :room_id');
            $exists->execute([':room_id' => $roomId]);
            $alreadyExists = $exists->fetchColumn() !== false;
            $exists->closeCursor();
            if ($alreadyExists) {
                throw new ApiException('Room ID already exists', 409, 'ROOM_EXISTS');
            }

            $stmt = $this->pdo->prepare(<<<'SQL'
                INSERT INTO rooms (
                    room_id, title, passcode_hash, host_secret_hash,
                    max_peers, mode, locked,
                    waiting_room_enabled, meeting_status, meeting_policy_revision,
                    screen_share_permission, chat_permission, camera_permission,
                    self_unmute_allowed, mute_on_entry, require_meeting_control_protocol,
                    recording_permission, annotation_permission,
                    created_at, last_activity_at
                ) VALUES (
                    :room_id, :title, :passcode_hash, :host_secret_hash,
                    :max_peers, :mode, 0,
                    :waiting_room_enabled, 'active', 1,
                    :screen_share_permission, :chat_permission, :camera_permission,
                    :self_unmute_allowed, :mute_on_entry, :require_mc_proto,
                    :recording_permission, :annotation_permission,
                    :created_at, :last_activity_at
                )
            SQL);
            $stmt->execute([
                ':room_id'                 => $roomId,
                ':title'                   => $title,
                ':passcode_hash'           => $passcodeHash,
                ':host_secret_hash'        => $hostSecretHash,
                ':max_peers'               => $maxPeers,
                ':mode'                    => $mode,
                ':waiting_room_enabled'    => $waitingRoomEnabled,
                ':screen_share_permission' => $screenSharePerm,
                ':chat_permission'         => $chatPerm,
                ':camera_permission'       => $cameraPerm,
                ':self_unmute_allowed'     => $selfUnmuteAllowed,
                ':mute_on_entry'           => $muteOnEntry,
                ':require_mc_proto'        => $requireMcProto,
                ':recording_permission'    => $recordingPerm,
                ':annotation_permission'   => $annotationPerm,
                ':created_at'              => $now,
                ':last_activity_at'        => $now,
            ]);
            $this->recordControlEvent($roomId, null, null, 'room_created', 'ok', $now);
        });

        return [
            'ok'                   => true,
            'room_id'              => $roomId,
            'title'                => $title,
            'host_secret'          => $hostSecret,
            'requires_passcode'    => $passcodeHash !== null,
            'waiting_room_enabled' => $waitingRoomEnabled === 1,
            'max_peers'            => $maxPeers,
            'mode'                 => $mode,
            'meeting_policy'       => [
                'waiting_room_enabled'    => $waitingRoomEnabled === 1,
                'room_locked'             => false,
                'screen_share_permission' => $screenSharePerm,
                'chat_permission'         => $chatPerm,
                'camera_permission'       => $cameraPerm,
                'self_unmute_allowed'     => $selfUnmuteAllowed === 1,
                'mute_on_entry'           => $muteOnEntry === 1,
                'recording_permission'    => $recordingPerm,
                'annotation_permission'   => $annotationPerm,
                'meeting_status'          => 'active',
                'meeting_policy_revision' => 1,
            ],
            'server_time'          => $now,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    public function getRoomInfo(string $roomId, ?int $now = null): array
    {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $this->cleanup($now, false);

        $room = $this->fetchRoomOrFail($roomId);
        $countStmt = $this->pdo->prepare('SELECT COUNT(*) FROM peers WHERE room_id = :room_id');
        $countStmt->execute([':room_id' => $roomId]);
        $peerCount = (int) $countStmt->fetchColumn();
        $countStmt->closeCursor();

        return [
            'ok'                   => true,
            'room_id'              => $room['room_id'],
            'title'                => $room['title'],
            'requires_passcode'    => $room['passcode_hash'] !== null,
            'locked'               => ((int) $room['locked']) === 1,
            'waiting_room_enabled' => ((int) ($room['waiting_room_enabled'] ?? 0)) === 1,
            'meeting_status'       => (string) ($room['meeting_status'] ?? 'active'),
            'peer_count'           => $peerCount,
            'max_peers'            => (int) $room['max_peers'],
            'mode'                 => $room['mode'],
            'server_time'          => $now,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    /**
     * @param array<string, mixed>|null $clientCapabilities
     * @return array<string, mixed>
     */
    public function joinRoom(
        string $roomId,
        string $displayName,
        ?string $passcode = null,
        ?string $hostSecret = null,
        ?int $now = null,
        ?array $clientCapabilities = null,
        ?string $recoveryIdempotencyKey = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $displayName = $this->sanitizeDisplayText($displayName, 40);
        if ($displayName === '') {
            throw new ApiException('Display name is required', 400, 'INVALID_DISPLAY_NAME');
        }
        $cleanRecKey = ($recoveryIdempotencyKey !== null && trim($recoveryIdempotencyKey) !== '')
            ? substr(trim($recoveryIdempotencyKey), 0, 128)
            : null;
        $clientMcVer = is_array($clientCapabilities)
            ? max(0, (int) ($clientCapabilities['meeting_control_version'] ?? 0))
            : 0;

        $this->cleanup($now, false);

        return $this->runImmediateTransaction(function () use (
            $roomId, $displayName, $passcode, $hostSecret, $now, $clientCapabilities, $cleanRecKey, $clientMcVer
        ): array {
            $room = $this->fetchRoomOrFail($roomId);
            if (((string) ($room['meeting_status'] ?? 'active')) === 'ended') {
                throw new ApiException('Meeting has ended', 410, 'MEETING_ENDED');
            }

            $this->assertClientProtocolCompatible($room, $clientCapabilities);

            $isHost = false;
            $usedRecoveryToken = false;
            $providedRecoveryHash = '';
            if ($hostSecret !== null && $hostSecret !== '') {
                $providedHash = hash('sha256', $hostSecret);

                // P2-05 (v0.6.8): Idempotent recovery if prior host_recovery_token exchange succeeded on server
                // but HTTP response was lost before the new host's first poll/heartbeat!
                $replayKey    = (string) ($room['host_recovery_replay_key'] ?? '');
                $replayHash   = (string) ($room['host_recovery_replay_hash'] ?? '');
                $replayPeerId = (string) ($room['host_recovery_replay_peer_id'] ?? '');
                $replayTok    = (string) ($room['host_recovery_replay_token'] ?? '');
                $replaySecret = (string) ($room['host_recovery_replay_secret'] ?? '');
                $recoveryExp  = (int) ($room['host_recovery_expires_at'] ?? 0);
                if (
                    $cleanRecKey !== null
                    && $replayKey !== ''
                    && $replayHash !== ''
                    && $replayPeerId !== ''
                    && $replayTok !== ''
                    && $recoveryExp >= $now
                    && hash_equals($replayKey, $cleanRecKey)
                    && hash_equals($replayHash, $providedHash)
                ) {
                    $existingHost = $this->authenticatePeer($roomId, $replayPeerId, $replayTok, $now);
                    if ($existingHost['role'] === 'host') {
                        $payload = $this->buildAdmittedSessionPayload($room, $existingHost, $replayTok, $now);
                        if ($replaySecret !== '') {
                            $payload['host_recovery_token'] = $replaySecret;
                            if (isset($payload['meeting_control']) && is_array($payload['meeting_control'])) {
                                $payload['meeting_control']['host_recovery_token'] = $replaySecret;
                            }
                        }
                        return $payload;
                    }
                }

                $matchesPrimary = hash_equals((string) $room['host_secret_hash'], $providedHash);
                $recoveryHash = (string) ($room['host_recovery_token_hash'] ?? '');
                $matchesRecovery = $recoveryHash !== ''
                    && $recoveryExp >= $now
                    && hash_equals($recoveryHash, $providedHash);

                $isHost = $matchesPrimary || $matchesRecovery;
                $usedRecoveryToken = !$matchesPrimary && $matchesRecovery;
                $providedRecoveryHash = $providedHash;
                if (!$isHost) {
                    throw new ApiException('Invalid host secret', 401, 'INVALID_HOST_SECRET');
                }
                $hostCountStmt = $this->pdo->prepare("SELECT COUNT(*) FROM peers WHERE room_id = :room_id AND role = 'host'");
                $hostCountStmt->execute([':room_id' => $roomId]);
                $existingHostCount = (int) $hostCountStmt->fetchColumn();
                $hostCountStmt->closeCursor();
                if ($existingHostCount > 0) {
                    throw new ApiException('An active host is already in this room', 409, 'POLICY_CONFLICT');
                }
            }

            if (!$isHost) {
                if (((int) $room['locked']) === 1) {
                    throw new ApiException('Room is locked by host', 403, 'ROOM_LOCKED');
                }
                if ($room['passcode_hash'] !== null) {
                    if ($passcode === null || !password_verify($passcode, (string) $room['passcode_hash'])) {
                        throw new ApiException('Invalid room passcode', 401, 'INVALID_PASSCODE');
                    }
                }
                if (((int) ($room['waiting_room_enabled'] ?? 0)) === 1) {
                    return $this->enqueueWaitingRoomRequestLocked($room, $displayName, $now);
                }
            }

            $admitted = $this->admitPeerLocked($room, $displayName, $isHost ? 'host' : 'participant', $now, $clientMcVer);
            if ($usedRecoveryToken) {
                $freshRecovery = $this->issueHostRecoveryTokenLocked($roomId, (string) $admitted['peer_id'], $now);
                $admitted['host_recovery_token'] = $freshRecovery;
                if (isset($admitted['meeting_control']) && is_array($admitted['meeting_control'])) {
                    $admitted['meeting_control']['host_recovery_token'] = $freshRecovery;
                }
                if ($cleanRecKey !== null) {
                    $this->pdo->prepare(<<<'SQL'
                        UPDATE rooms
                        SET host_recovery_replay_key = :rk,
                            host_recovery_replay_hash = :rh,
                            host_recovery_replay_peer_id = :rpid,
                            host_recovery_replay_token = :rtok,
                            host_recovery_replay_secret = :rsec
                        WHERE room_id = :room_id
                    SQL)->execute([
                        ':rk'      => $cleanRecKey,
                        ':rh'      => $providedRecoveryHash,
                        ':rpid'    => (string) $admitted['peer_id'],
                        ':rtok'    => (string) $admitted['token'],
                        ':rsec'    => $freshRecovery,
                        ':room_id' => $roomId,
                    ]);
                }
                $this->recordControlEvent($roomId, (string) $admitted['peer_id'], null, 'host_recovery_rejoin', 'ok', $now);
            }
            return $admitted;
        });
    }

    /**
     * @param array<string, mixed>|null $clientCapabilities
     * @return array<string, mixed>
     */
    public function requestJoin(
        string $roomId,
        string $displayName,
        ?string $passcode = null,
        ?string $hostSecret = null,
        ?int $now = null,
        ?array $clientCapabilities = null,
        ?string $recoveryIdempotencyKey = null
    ): array {
        return $this->joinRoom($roomId, $displayName, $passcode, $hostSecret, $now, $clientCapabilities, $recoveryIdempotencyKey);
    }

    /**
     * @return array<string, mixed>
     */
    public function waitingStatus(
        string $roomId,
        string $requestId,
        string $waitingToken,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $this->cleanup($now, false);

        return $this->runImmediateTransaction(function () use ($roomId, $requestId, $waitingToken, $now): array {
            $room = $this->fetchRoomOrFail($roomId);
            $req = $this->authenticateWaitingRequest($roomId, $requestId, $waitingToken);
            // P2-04 (v0.6.4): First authenticated waiting_status confirms client received MOVED_TO_WAITING_ROOM handoff
            $this->ackWaitingHandoffLocked($roomId, $requestId);

            if (((string) ($room['meeting_status'] ?? 'active')) === 'ended') {
                return [
                    'ok'               => true,
                    'room_id'          => $roomId,
                    'title'            => $room['title'],
                    'request_id'       => $requestId,
                    'admission_status' => 'ended',
                    'reason'           => 'MEETING_ENDED',
                    'server_time'      => $now,
                ];
            }

            $status = (string) $req['status'];
            if ($status === 'waiting' && (int) $req['expires_at'] < $now) {
                $this->pdo->prepare("UPDATE waiting_room_requests SET status = 'expired', updated_at = :now WHERE request_id = :rid")
                    ->execute([':now' => $now, ':rid' => $requestId]);
                $status = 'expired';
            } elseif ($status === 'approved' && $req['admission_expires_at'] !== null && (int) $req['admission_expires_at'] < $now) {
                $this->pdo->prepare("UPDATE waiting_room_requests SET status = 'expired', updated_at = :now WHERE request_id = :rid")
                    ->execute([':now' => $now, ':rid' => $requestId]);
                $status = 'expired';
            } else {
                $this->pdo->prepare('UPDATE waiting_room_requests SET last_seen_at = :now WHERE request_id = :rid')
                    ->execute([':now' => $now, ':rid' => $requestId]);
            }

            $redeemRecoverable = false;
            if ($status === 'redeemed') {
                $notAcked = ($req['redeem_acked_at'] ?? null) === null;
                $hasToken = is_string($req['redeemed_peer_token'] ?? null) && $req['redeemed_peer_token'] !== '';
                $withinExp = $req['admission_expires_at'] === null || (int) $req['admission_expires_at'] >= $now;
                if ($notAcked && $hasToken && $withinExp) {
                    $redeemRecoverable = true;
                } else {
                    $status = 'expired';
                }
            }

            return [
                'ok'                   => true,
                'room_id'              => $roomId,
                'title'                => $room['title'],
                'request_id'           => $requestId,
                'display_name'         => $req['display_name'],
                'admission_status'     => $status,
                'redeem_recoverable'   => $redeemRecoverable,
                'reason'               => $req['reason'],
                'admission_expires_at' => $req['admission_expires_at'] !== null ? (int) $req['admission_expires_at'] : null,
                'poll_interval_ms'     => 2000,
                'server_time'          => $now,
            ];
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function cancelJoin(
        string $roomId,
        string $requestId,
        string $waitingToken,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);

        $this->runImmediateTransaction(function () use ($roomId, $requestId, $waitingToken, $now): void {
            $req = $this->authenticateWaitingRequest($roomId, $requestId, $waitingToken);
            $this->ackWaitingHandoffLocked($roomId, $requestId);

            // P2-05 (v0.6.4): If user cancelled right as redeemAdmission succeeded in flight (unacked),
            // clean up the unconfirmed peer session immediately so no ghost slot leaks!
            if (
                ((string) $req['status']) === 'redeemed'
                && ($req['redeem_acked_at'] ?? null) === null
                && is_string($req['redeemed_peer_id'] ?? null)
                && $req['redeemed_peer_id'] !== ''
            ) {
                $this->deletePeerAndSignals($roomId, (string) $req['redeemed_peer_id']);
                $this->recordControlEvent($roomId, null, (string) $req['redeemed_peer_id'], 'cancel_join_released_slot', 'ok', $now);
            }

            $this->pdo->prepare(
                "UPDATE waiting_room_requests SET status = 'cancelled', waiting_token_hash = '', redeemed_peer_token = NULL, updated_at = :now WHERE room_id = :room_id AND request_id = :rid"
            )->execute([':now' => $now, ':room_id' => $roomId, ':rid' => $requestId]);
            $this->bumpMeetingPolicyRevision($roomId, $now);
        });

        return ['ok' => true, 'admission_status' => 'cancelled', 'server_time' => $now];
    }

    /**
     * Explicit acknowledgment of MOVED_TO_WAITING_ROOM handoff receipt (P2-04).
     * @return array<string, mixed>
     */
    public function ackWaitingHandoff(
        string $roomId,
        string $requestId,
        string $waitingToken,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $this->runImmediateTransaction(function () use ($roomId, $requestId, $waitingToken): void {
            $this->authenticateWaitingRequest($roomId, $requestId, $waitingToken);
            $this->ackWaitingHandoffLocked($roomId, $requestId);
        });
        return ['ok' => true, 'acked' => true, 'server_time' => $now];
    }

    /**
     * @param array<string, mixed>|null $clientCapabilities
     * @return array<string, mixed>
     */
    public function redeemAdmission(
        string $roomId,
        string $requestId,
        string $waitingToken,
        ?int $now = null,
        ?string $idempotencyKey = null,
        ?array $clientCapabilities = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $cleanIdemKey = ($idempotencyKey !== null && trim($idempotencyKey) !== '')
            ? substr(trim($idempotencyKey), 0, 128)
            : null;
        $this->cleanup($now, false);

        return $this->runImmediateTransaction(function () use (
            $roomId, $requestId, $waitingToken, $now, $cleanIdemKey, $clientCapabilities
        ): array {
            $room = $this->fetchRoomOrFail($roomId);
            if (((string) ($room['meeting_status'] ?? 'active')) === 'ended') {
                throw new ApiException('Meeting has ended', 410, 'MEETING_ENDED');
            }

            $this->assertClientProtocolCompatible($room, $clientCapabilities);
            $req = $this->authenticateWaitingRequest($roomId, $requestId, $waitingToken);
            $this->ackWaitingHandoffLocked($roomId, $requestId);

            $status = (string) $req['status'];
            if ($status === 'waiting') {
                throw new ApiException('Still waiting for host admission', 403, 'WAITING_FOR_ADMISSION');
            }
            if ($status === 'rejected') {
                throw new ApiException('Admission was denied by host', 403, 'ADMISSION_REJECTED');
            }
            if ($status === 'redeemed') {
                // P2-05 (v0.6.4): Safe idempotent retry ONLY with matching idempotency key before first peer ack & within expiry!
                $storedKey = (string) ($req['redeem_idempotency_key'] ?? '');
                $savedPeerId = (string) ($req['redeemed_peer_id'] ?? '');
                $savedToken = (string) ($req['redeemed_peer_token'] ?? '');
                $notAcked = ($req['redeem_acked_at'] ?? null) === null;
                $withinExp = $req['admission_expires_at'] === null || (int) $req['admission_expires_at'] >= $now;
                if (
                    $cleanIdemKey !== null
                    && $storedKey !== ''
                    && hash_equals($storedKey, $cleanIdemKey)
                    && $notAcked
                    && $withinExp
                    && $savedPeerId !== ''
                    && $savedToken !== ''
                ) {
                    $existingPeer = $this->authenticatePeer($roomId, $savedPeerId, $savedToken, $now);
                    $freshRoom = $this->fetchRoomOrFail($roomId);
                    return $this->buildAdmittedSessionPayload($freshRoom, $existingPeer, $savedToken, $now);
                }
                throw new ApiException('Admission token already redeemed', 409, 'ADMISSION_EXPIRED');
            }
            if ($status !== 'approved') {
                throw new ApiException('Admission request expired or cancelled', 410, 'ADMISSION_EXPIRED');
            }
            if ($req['admission_expires_at'] !== null && (int) $req['admission_expires_at'] < $now) {
                $this->pdo->prepare(
                    "UPDATE waiting_room_requests SET status = 'expired', updated_at = :now WHERE request_id = :rid"
                )->execute([':now' => $now, ':rid' => $requestId]);
                throw new ApiException('Admission approval expired', 410, 'ADMISSION_EXPIRED');
            }
            if (((int) $room['locked']) === 1 && ((int) ($req['allow_locked_override'] ?? 0)) !== 1) {
                throw new ApiException('Room is locked by host', 403, 'ROOM_LOCKED');
            }

            // Atomically claim approval BEFORE creating peer session (guarantees at-most-once peer creation)
            $claim = $this->pdo->prepare(<<<'SQL'
                UPDATE waiting_room_requests
                SET status = 'redeemed',
                    redeem_idempotency_key = :ikey,
                    updated_at = :now
                WHERE room_id = :room_id AND request_id = :rid AND status = 'approved'
            SQL);
            $claim->execute([
                ':ikey'    => $cleanIdemKey,
                ':now'     => $now,
                ':room_id' => $roomId,
                ':rid'     => $requestId,
            ]);
            if ($claim->rowCount() !== 1) {
                throw new ApiException('Admission token already redeemed', 409, 'ADMISSION_EXPIRED');
            }

            $redeemMcVer = is_array($clientCapabilities) ? max(0, (int) ($clientCapabilities['meeting_control_version'] ?? 0)) : 0;
            $joined = $this->admitPeerLocked($room, (string) $req['display_name'], 'participant', $now, $redeemMcVer);

            if ($cleanIdemKey !== null) {
                // Retain encrypted/scoped retry state ONLY until peer sends first authenticated heartbeat/poll or 60s expiry
                $this->pdo->prepare(<<<'SQL'
                    UPDATE waiting_room_requests
                    SET redeemed_peer_id = :pid, redeemed_peer_token = :ptok
                    WHERE room_id = :room_id AND request_id = :rid
                SQL)->execute([
                    ':pid'     => (string) $joined['peer_id'],
                    ':ptok'    => (string) $joined['token'],
                    ':room_id' => $roomId,
                    ':rid'     => $requestId,
                ]);
            } else {
                // No idempotency key -> immediately burn waiting_token_hash (strict backward compatibility)
                $this->pdo->prepare(
                    "UPDATE waiting_room_requests SET waiting_token_hash = '', redeemed_peer_id = :pid, redeem_acked_at = :now WHERE room_id = :room_id AND request_id = :rid"
                )->execute([
                    ':pid'     => (string) $joined['peer_id'],
                    ':now'     => $now,
                    ':room_id' => $roomId,
                    ':rid'     => $requestId,
                ]);
            }

            $this->recordControlEvent($roomId, (string) $joined['peer_id'], $requestId, 'admission_redeemed', 'ok', $now);
            return $joined;
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function leaveRoom(
        string $roomId,
        string $peerId,
        string $token,
        ?int $now = null,
        ?string $transferToPeerId = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);

        $this->runImmediateTransaction(function () use ($roomId, $peerId, $token, $now, $transferToPeerId): void {
            $peer = $this->authenticatePeer($roomId, $peerId, $token, $now);
            if ($peer['role'] === 'host' && $transferToPeerId !== null && trim($transferToPeerId) !== '') {
                $this->performHostTransferLocked($roomId, $peerId, trim($transferToPeerId), 'participant', $now);
            }
            $this->deletePeerAndSignals($roomId, $peerId);
            if ($peer['role'] === 'host' && ($transferToPeerId === null || trim($transferToPeerId) === '')) {
                $this->promoteEarliestCohostIfNoHostLocked($roomId, $now);
            }
            $this->bumpMeetingPolicyRevision($roomId, $now);
        });

        return ['ok' => true, 'server_time' => $now];
    }

    /**
     * @return array<string, mixed>
     */
    public function getMeetingPolicy(string $roomId, string $peerId, string $token, ?int $now = null): array
    {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        return $this->runConsistentReadTransaction(function () use ($roomId, $peerId, $token, $now): array {
            $peer = $this->authenticatePeer($roomId, $peerId, $token, $now);
            $room = $this->fetchRoomOrFail($roomId);
            $this->assertExistingPeerProtocolCompatible($room, $peer);
            return [
                'ok'                      => true,
                'policy_revision'         => $this->getActivePolicyRevision(),
                'meeting_policy_revision' => (int) ($room['meeting_policy_revision'] ?? 1),
                'meeting_control'         => $this->buildMeetingControlSnapshot($room, $peer, $now),
                'peers'                   => $this->listPeersWithPermissions($roomId, $room),
                'auth_lease_ttl_sec'      => $this->getAuthLeaseTtlSec(),
                'server_time'             => $now,
            ];
        });
    }

    /**
     * @param array<string, mixed> $params
     * @return array<string, mixed>
     */
    public function roomControl(
        string $roomId,
        string $peerId,
        string $token,
        string $command,
        ?string $targetPeerId = null,
        ?int $now = null,
        array $params = []
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);

        return $this->runImmediateTransaction(function () use (
            $roomId, $peerId, $token, $command, $targetPeerId, $now, $params
        ): array {
            $actor = $this->authenticatePeer($roomId, $peerId, $token, $now);
            $room  = $this->fetchRoomOrFail($roomId);
            $role  = (string) $actor['role'];
            $isHost = $role === 'host';
            $isHostOrCohost = $isHost || $role === 'cohost';

            if ($command === 'request_self_unmute') {
                $this->pdo->prepare(
                    'UPDATE peers SET unmute_request_pending = 1, peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :peer_id'
                )->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                $this->recordControlEvent($roomId, $peerId, $peerId, 'request_self_unmute', 'ok', $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            if ($command === 'request_self_screen_share') {
                $this->pdo->prepare(
                    'UPDATE peers SET screen_share_request_pending = 1, peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :peer_id'
                )->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                $this->recordControlEvent($roomId, $peerId, $peerId, 'request_self_screen_share', 'ok', $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            if ($command === 'set_recording_status') {
                $recordingNow = !empty($params['is_recording']);
                $eff = $this->computeEffectivePeerPermissions($room, $actor);
                if ($recordingNow && !$eff['can_record']) {
                    $this->recordControlEvent($roomId, $peerId, $peerId, 'set_recording_status', 'denied_restricted', $now);
                    throw new ApiException('Recording is restricted by the host', 403, 'RECORDING_RESTRICTED');
                }
                $this->pdo->prepare(
                    'UPDATE peers SET is_recording = :rec, peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :peer_id'
                )->execute([':rec' => $recordingNow ? 1 : 0, ':room_id' => $roomId, ':peer_id' => $peerId]);
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                $this->recordControlEvent($roomId, $peerId, $peerId, $recordingNow ? 'recording_started' : 'recording_stopped', 'ok', $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            if ($command === 'register_collab_key') {
                $pubKey = strtolower(trim((string) ($params['public_key'] ?? '')));
                if (!preg_match('/^[0-9a-f]{64,600}$/', $pubKey)) {
                    throw new ApiException('Invalid collaboration public key format', 400, 'INVALID_COLLAB_KEY');
                }
                $actorRole = (string) ($actor['role'] ?? 'participant');
                $existingKeyStmt = $this->pdo->prepare(
                    'SELECT public_key FROM room_collab_keys WHERE room_id = :room_id AND peer_id = :peer_id'
                );
                $existingKeyStmt->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
                $existingKey = $existingKeyStmt->fetch();
                $existingKeyStmt->closeCursor();
                if ($existingKey !== false) {
                    if ((string) $existingKey['public_key'] !== $pubKey) {
                        throw new ApiException('Collaboration key is already registered for this peer', 409, 'COLLAB_KEY_ALREADY_REGISTERED');
                    }
                    $this->pdo->prepare(
                        'UPDATE room_collab_keys SET role = :role WHERE room_id = :room_id AND peer_id = :peer_id'
                    )->execute([':role' => $actorRole, ':room_id' => $roomId, ':peer_id' => $peerId]);
                } else {
                    $this->pdo->prepare(
                        'INSERT INTO room_collab_keys (room_id, peer_id, public_key, role, can_manage, issued_at) VALUES (:room_id, :peer_id, :pk, :role, 0, :ts)'
                    )->execute([
                        ':room_id' => $roomId,
                        ':peer_id' => $peerId,
                        ':pk'      => $pubKey,
                        ':role'    => $actorRole,
                        ':ts'      => $now,
                    ]);
                }
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            if ($command === 'register_screen_share') {
                $targetId = trim((string) ($params['target_id'] ?? ''));
                if (!str_starts_with($targetId, 'screen:') || strlen($targetId) < 8 || strlen($targetId) > 120) {
                    throw new ApiException('Invalid screen share target_id', 400, 'INVALID_SCREEN_TARGET');
                }
                $eff = $this->computeEffectivePeerPermissions($room, $actor);
                if (!$eff['can_screen_share']) {
                    $this->recordControlEvent($roomId, $peerId, $targetId, 'register_screen_share', 'denied_restricted', $now);
                    throw new ApiException('Screen sharing is restricted by the host', 403, 'SCREEN_SHARE_RESTRICTED');
                }
                $exStmt = $this->pdo->prepare(
                    'SELECT owner_peer_id, active FROM room_screen_shares WHERE room_id = :room_id AND target_id = :tid'
                );
                $exStmt->execute([':room_id' => $roomId, ':tid' => $targetId]);
                $exRow = $exStmt->fetch();
                $exStmt->closeCursor();
                if ($exRow !== false && (string) $exRow['owner_peer_id'] !== $peerId) {
                    throw new ApiException('Screen share target is already owned by another peer', 409, 'SCREEN_SHARE_OWNER_CONFLICT');
                }
                if ($exRow !== false) {
                    $this->pdo->prepare(
                        'UPDATE room_screen_shares SET active = 1, ended_at = NULL WHERE room_id = :room_id AND target_id = :tid'
                    )->execute([':room_id' => $roomId, ':tid' => $targetId]);
                } else {
                    $this->pdo->prepare(
                        'INSERT INTO room_screen_shares (room_id, target_id, owner_peer_id, active, started_at, ended_at) VALUES (:room_id, :tid, :owner, 1, :ts, NULL)'
                    )->execute([':room_id' => $roomId, ':tid' => $targetId, ':owner' => $peerId, ':ts' => $now]);
                }
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            if ($command === 'end_screen_share') {
                $targetId = trim((string) ($params['target_id'] ?? ''));
                if (!str_starts_with($targetId, 'screen:') || strlen($targetId) < 8 || strlen($targetId) > 120) {
                    throw new ApiException('Invalid screen share target_id', 400, 'INVALID_SCREEN_TARGET');
                }
                $actorRole = (string) ($actor['role'] ?? 'participant');
                $exStmt = $this->pdo->prepare(
                    'SELECT owner_peer_id FROM room_screen_shares WHERE room_id = :room_id AND target_id = :tid'
                );
                $exStmt->execute([':room_id' => $roomId, ':tid' => $targetId]);
                $exRow = $exStmt->fetch();
                $exStmt->closeCursor();
                if ($exRow !== false) {
                    if ((string) $exRow['owner_peer_id'] !== $peerId && $actorRole !== 'host' && $actorRole !== 'cohost') {
                        throw new ApiException('Only the screen owner or host/co-host can end this screen share session', 403, 'COLLAB_OP_FORBIDDEN');
                    }
                    $this->pdo->prepare(
                        'UPDATE room_screen_shares SET active = 0, ended_at = :now WHERE room_id = :room_id AND target_id = :tid'
                    )->execute([':now' => $now, ':room_id' => $roomId, ':tid' => $targetId]);
                }
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            if ($command === 'get_collab_receipts') {
                $receiptIds = [];
                if (isset($params['receipt_ids']) && is_array($params['receipt_ids'])) {
                    foreach (array_slice($params['receipt_ids'], 0, 100) as $rid) {
                        if (is_string($rid) && trim($rid) !== '') {
                            $receiptIds[] = trim($rid);
                        }
                    }
                }
                $targetFilter = isset($params['target_id']) && is_string($params['target_id']) ? trim($params['target_id']) : '';

                if (count($receiptIds) > 0) {
                    $placeholders = implode(',', array_fill(0, count($receiptIds), '?'));
                    $stmt = $this->pdo->prepare(
                        "SELECT rowid AS seq, receipt_id, target_id, actor_peer_id, role_at_op, action, board_epoch, detail, authz_epoch, issued_at FROM room_collab_receipts WHERE room_id = ? AND receipt_id IN ($placeholders) ORDER BY rowid ASC"
                    );
                    $stmt->execute(array_merge([$roomId], $receiptIds));
                    $rows = $stmt->fetchAll();
                    $stmt->closeCursor();
                    $receipts = [];
                    $foundIds = [];
                    foreach ($rows as $rrow) {
                        $ridStr = (string) $rrow['receipt_id'];
                        $foundIds[$ridStr] = true;
                        $receipts[] = [
                            'seq'           => (int) $rrow['seq'],
                            'receipt_id'    => $ridStr,
                            'room_id'       => $roomId,
                            'target_id'     => (string) $rrow['target_id'],
                            'actor_peer_id' => (string) $rrow['actor_peer_id'],
                            'role_at_op'    => (string) $rrow['role_at_op'],
                            'action'        => (string) $rrow['action'],
                            'board_epoch'   => (int) $rrow['board_epoch'],
                            'detail'        => (string) $rrow['detail'],
                            'authz_epoch'   => (int) $rrow['authz_epoch'],
                            'issued_at'     => (int) $rrow['issued_at'],
                        ];
                    }
                    $missingIds = array_values(array_filter($receiptIds, static fn(string $id): bool => !isset($foundIds[$id])));
                    return [
                        'ok'             => true,
                        'receipts'       => $receipts,
                        'missing_ids'    => $missingIds,
                        'next_after_seq' => 0,
                        'has_more'       => false,
                        'server_time'    => $now,
                    ];
                }

                $afterSeq = max(0, (int) ($params['after_seq'] ?? 0));
                $limit = max(1, min(500, (int) ($params['limit'] ?? 200)));
                $fetchLimit = $limit + 1;

                if ($targetFilter !== '') {
                    $stmt = $this->pdo->prepare(
                        "SELECT rowid AS seq, receipt_id, target_id, actor_peer_id, role_at_op, action, board_epoch, detail, authz_epoch, issued_at FROM room_collab_receipts WHERE room_id = :room_id AND target_id = :tid AND rowid > :after_seq ORDER BY rowid ASC LIMIT {$fetchLimit}"
                    );
                    $stmt->execute([':room_id' => $roomId, ':tid' => $targetFilter, ':after_seq' => $afterSeq]);
                } else {
                    $stmt = $this->pdo->prepare(
                        "SELECT rowid AS seq, receipt_id, target_id, actor_peer_id, role_at_op, action, board_epoch, detail, authz_epoch, issued_at FROM room_collab_receipts WHERE room_id = :room_id AND rowid > :after_seq ORDER BY rowid ASC LIMIT {$fetchLimit}"
                    );
                    $stmt->execute([':room_id' => $roomId, ':after_seq' => $afterSeq]);
                }
                $rows = $stmt->fetchAll();
                $stmt->closeCursor();
                $hasMore = count($rows) > $limit;
                if ($hasMore) {
                    $rows = array_slice($rows, 0, $limit);
                }
                $receipts = [];
                $nextAfterSeq = $afterSeq;
                foreach ($rows as $rrow) {
                    $seqVal = (int) $rrow['seq'];
                    if ($seqVal > $nextAfterSeq) $nextAfterSeq = $seqVal;
                    $receipts[] = [
                        'seq'           => $seqVal,
                        'receipt_id'    => (string) $rrow['receipt_id'],
                        'room_id'       => $roomId,
                        'target_id'     => (string) $rrow['target_id'],
                        'actor_peer_id' => (string) $rrow['actor_peer_id'],
                        'role_at_op'    => (string) $rrow['role_at_op'],
                        'action'        => (string) $rrow['action'],
                        'board_epoch'   => (int) $rrow['board_epoch'],
                        'detail'        => (string) $rrow['detail'],
                        'authz_epoch'   => (int) $rrow['authz_epoch'],
                        'issued_at'     => (int) $rrow['issued_at'],
                    ];
                }
                return [
                    'ok'             => true,
                    'receipts'       => $receipts,
                    'missing_ids'    => [],
                    'next_after_seq' => $nextAfterSeq,
                    'has_more'       => $hasMore,
                    'server_time'    => $now,
                ];
            }

            if ($command === 'authorize_collab_op') {
                $targetId = trim((string) ($params['target_id'] ?? ''));
                $opAction = trim((string) ($params['action'] ?? ''));
                $detail = trim((string) ($params['detail'] ?? ''));
                $boardEpoch = (int) ($params['board_epoch'] ?? 1);

                $validActions = ['board_clear', 'page_clear', 'page_delete', 'shape_mutate'];
                if (
                    $targetId === '' || strlen($targetId) > 120 ||
                    !in_array($opAction, $validActions, true) ||
                    strlen($detail) > 256 ||
                    $boardEpoch < 0
                ) {
                    throw new ApiException('Invalid collaboration authorization parameters', 400, 'INVALID_COLLAB_OP');
                }

                $actorRole = (string) ($actor['role'] ?? 'participant');
                $eff = $this->computeEffectivePeerPermissions($room, $actor);
                $annotPerm = (string) ($room['annotation_permission'] ?? 'all');
                $roleAtOp = '';

                if ($actorRole === 'host' || $actorRole === 'cohost') {
                    $roleAtOp = $actorRole;
                } elseif (
                    str_starts_with($targetId, 'screen:') &&
                    $eff['can_screen_share'] &&
                    ($annotPerm === 'all' || $annotPerm === 'presenter_only')
                ) {
                    $ssStmt = $this->pdo->prepare(
                        'SELECT owner_peer_id, active FROM room_screen_shares WHERE room_id = :room_id AND target_id = :tid'
                    );
                    $ssStmt->execute([':room_id' => $roomId, ':tid' => $targetId]);
                    $ssRow = $ssStmt->fetch();
                    $ssStmt->closeCursor();
                    if ($ssRow !== false && (string) $ssRow['owner_peer_id'] === $peerId && ((int) $ssRow['active']) === 1) {
                        $roleAtOp = 'presenter';
                    }
                }

                if ($roleAtOp === '') {
                    $this->recordControlEvent($roomId, $peerId, $targetId, 'authorize_collab_op', 'denied_forbidden', $now);
                    throw new ApiException('Manager or verified screen-share owner authorization required', 403, 'COLLAB_OP_FORBIDDEN');
                }

                $authzEpoch = (int) ($room['collab_authz_epoch'] ?? 1);
                $receiptId = 'rcpt_' . bin2hex(random_bytes(8));
                $this->pdo->prepare(
                    'INSERT INTO room_collab_receipts (room_id, receipt_id, target_id, actor_peer_id, role_at_op, action, board_epoch, detail, authz_epoch, issued_at) VALUES (:room_id, :rid, :tid, :actor, :role, :act, :bepoch, :detail, :aepoch, :ts)'
                )->execute([
                    ':room_id' => $roomId,
                    ':rid'     => $receiptId,
                    ':tid'     => $targetId,
                    ':actor'   => $peerId,
                    ':role'    => $roleAtOp,
                    ':act'     => $opAction,
                    ':bepoch'  => $boardEpoch,
                    ':detail'  => $detail,
                    ':aepoch'  => $authzEpoch,
                    ':ts'      => $now,
                ]);
                $seqId = (int) $this->pdo->lastInsertId();
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                $resp = $this->buildControlResponse($roomId, $peerId, $rev, $now);
                $resp['receipt'] = [
                    'seq'           => $seqId,
                    'receipt_id'    => $receiptId,
                    'room_id'       => $roomId,
                    'target_id'     => $targetId,
                    'actor_peer_id' => $peerId,
                    'role_at_op'    => $roleAtOp,
                    'action'        => $opAction,
                    'board_epoch'   => $boardEpoch,
                    'detail'        => $detail,
                    'authz_epoch'   => $authzEpoch,
                    'issued_at'     => $now,
                ];
                return $resp;
            }

            if ($command === 'clear_host_prompts') {
                $clearAudio = !empty($params['clear_unmute_prompt']);
                $clearCamera = !empty($params['clear_camera_prompt']);
                if ($clearAudio && ((string) ($actor['audio_moderation_state'] ?? 'normal')) === 'unmute_requested') {
                    $this->pdo->prepare(
                        "UPDATE peers SET audio_moderation_state = 'normal', peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :peer_id"
                    )->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
                }
                if ($clearCamera) {
                    $this->pdo->prepare(
                        'UPDATE peers SET camera_enable_requested = 0, peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :peer_id'
                    )->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
                }
                $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                return $this->buildControlResponse($roomId, $peerId, $rev, $now);
            }

            $hostOnlyCommands = ['assign_cohost', 'revoke_cohost', 'transfer_host', 'end_meeting'];
            if (in_array($command, $hostOnlyCommands, true) && !$isHost) {
                $this->recordControlEvent($roomId, $peerId, $targetPeerId, $command, 'denied_host_required', $now);
                throw new ApiException('Host privilege required', 403, 'HOST_REQUIRED');
            }

            if (!$isHostOrCohost) {
                $this->recordControlEvent($roomId, $peerId, $targetPeerId, $command, 'denied_forbidden', $now);
                throw new ApiException('Host or Co-host privilege required', 403, 'FORBIDDEN');
            }

            switch ($command) {
                case 'lock':
                case 'unlock': {
                    $locked = $command === 'lock' ? 1 : 0;
                    $this->pdo->prepare(
                        'UPDATE rooms SET locked = :locked, meeting_policy_revision = meeting_policy_revision + 1, last_activity_at = :now WHERE room_id = :room_id'
                    )->execute([':locked' => $locked, ':now' => $now, ':room_id' => $roomId]);
                    $this->recordControlEvent($roomId, $peerId, null, $command, 'ok', $now);
                    $freshRoom = $this->fetchRoomOrFail($roomId);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, (int) $freshRoom['meeting_policy_revision'], $now),
                        ['locked' => $locked === 1]
                    );
                }

                case 'update_meeting_policy': {
                    $updates = [];
                    $bind = [':room_id' => $roomId, ':now' => $now];

                    if (array_key_exists('waiting_room_enabled', $params)) {
                        $updates[] = 'waiting_room_enabled = :wre';
                        $bind[':wre'] = !empty($params['waiting_room_enabled']) ? 1 : 0;
                    }
                    if (array_key_exists('room_locked', $params) || array_key_exists('locked', $params)) {
                        $val = array_key_exists('room_locked', $params) ? $params['room_locked'] : $params['locked'];
                        $updates[] = 'locked = :locked';
                        $bind[':locked'] = !empty($val) ? 1 : 0;
                    }
                    if (array_key_exists('screen_share_permission', $params)) {
                        $updates[] = 'screen_share_permission = :ssp';
                        $bind[':ssp'] = $this->normalizeTriPermission((string) $params['screen_share_permission'], 'screen_share_permission');
                    }
                    if (array_key_exists('chat_permission', $params)) {
                        $updates[] = 'chat_permission = :cp';
                        $bind[':cp'] = $this->normalizeChatPermission((string) $params['chat_permission']);
                    }
                    if (array_key_exists('camera_permission', $params)) {
                        $updates[] = 'camera_permission = :camp';
                        $bind[':camp'] = $this->normalizeTriPermission((string) $params['camera_permission'], 'camera_permission');
                    }
                    if (array_key_exists('self_unmute_allowed', $params)) {
                        $updates[] = 'self_unmute_allowed = :sua';
                        $bind[':sua'] = !empty($params['self_unmute_allowed']) ? 1 : 0;
                    }
                    if (array_key_exists('mute_on_entry', $params)) {
                        $updates[] = 'mute_on_entry = :moe';
                        $bind[':moe'] = !empty($params['mute_on_entry']) ? 1 : 0;
                    }
                    if (array_key_exists('require_meeting_control_protocol', $params)) {
                        $updates[] = 'require_meeting_control_protocol = :rmcp';
                        $bind[':rmcp'] = !empty($params['require_meeting_control_protocol']) ? 1 : 0;
                    }
                    if (array_key_exists('recording_permission', $params)) {
                        $updates[] = 'recording_permission = :recp';
                        $bind[':recp'] = $this->normalizeTriPermission((string) $params['recording_permission'], 'recording_permission');
                    }
                    if (array_key_exists('annotation_permission', $params)) {
                        $updates[] = 'annotation_permission = :annp';
                        $bind[':annp'] = $this->normalizeAnnotationPermission((string) $params['annotation_permission']);
                    }

                    if ($updates === []) {
                        throw new ApiException('No policy fields provided', 400, 'INVALID_PAYLOAD');
                    }
                    $updates[] = 'meeting_policy_revision = meeting_policy_revision + 1';
                    $updates[] = 'last_activity_at = :now';
                    $sql = 'UPDATE rooms SET ' . implode(', ', $updates) . ' WHERE room_id = :room_id';
                    $this->pdo->prepare($sql)->execute($bind);
                    $this->revokeIncompatibleLegacyPeersIfRequiredLocked($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, null, 'update_meeting_policy', 'ok', $now);
                    $freshRoom = $this->fetchRoomOrFail($roomId);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, (int) $freshRoom['meeting_policy_revision'], $now),
                        ['locked' => ((int) $freshRoom['locked']) === 1]
                    );
                }

                case 'list_waiting': {
                    return [
                        'ok'               => true,
                        'waiting_requests' => $this->listWaitingRequests($roomId, $now),
                        'server_time'      => $now,
                    ];
                }

                case 'approve_join': {
                    $requestId = trim((string) ($params['request_id'] ?? $targetPeerId ?? ''));
                    if ($requestId === '') {
                        throw new ApiException('request_id is required', 400, 'INVALID_TARGET');
                    }
                    $allowLockedOverride = !empty($params['allow_locked_override']) ? 1 : 0;
                    if (((int) $room['locked']) === 1 && $allowLockedOverride !== 1) {
                        throw new ApiException('Room is locked; explicit override required to admit', 403, 'ROOM_LOCKED');
                    }
                    $this->assertRoomCapacityForApprovalsLocked($room, 1);
                    $up = $this->pdo->prepare(<<<'SQL'
                        UPDATE waiting_room_requests
                        SET status = 'approved',
                            allow_locked_override = :override,
                            admission_expires_at = :exp,
                            decided_by_peer_id = :actor,
                            updated_at = :now
                        WHERE room_id = :room_id
                          AND request_id = :rid
                          AND status = 'waiting'
                          AND expires_at >= :now2
                    SQL);
                    $up->execute([
                        ':override' => $allowLockedOverride,
                        ':exp'      => $now + 60,
                        ':actor'    => $peerId,
                        ':now'      => $now,
                        ':room_id'  => $roomId,
                        ':rid'      => $requestId,
                        ':now2'     => $now,
                    ]);
                    if ($up->rowCount() !== 1) {
                        throw new ApiException('Waiting request not found or expired', 404, 'ADMISSION_EXPIRED');
                    }
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, $requestId, 'approve_join', 'ok', $now);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, $rev, $now),
                        ['approved_request_id' => $requestId]
                    );
                }

                case 'approve_all_waiting': {
                    $allowLockedOverride = !empty($params['allow_locked_override']) ? 1 : 0;
                    if (((int) $room['locked']) === 1 && $allowLockedOverride !== 1) {
                        throw new ApiException('Room is locked; explicit override required to admit', 403, 'ROOM_LOCKED');
                    }
                    $waiting = $this->listWaitingRequests($roomId, $now);
                    $slots = $this->getAvailableApprovalSlotsLocked($room);
                    $toApprove = array_slice($waiting, 0, max(0, $slots));
                    if (count($waiting) > 0 && count($toApprove) === 0) {
                        throw new ApiException('Room is full', 409, 'ROOM_FULL');
                    }
                    $approvedIds = [];
                    $up = $this->pdo->prepare(<<<'SQL'
                        UPDATE waiting_room_requests
                        SET status = 'approved',
                            allow_locked_override = :override,
                            admission_expires_at = :exp,
                            decided_by_peer_id = :actor,
                            updated_at = :now
                        WHERE room_id = :room_id AND request_id = :rid AND status = 'waiting'
                    SQL);
                    foreach ($toApprove as $w) {
                        $up->execute([
                            ':override' => $allowLockedOverride,
                            ':exp'      => $now + 60,
                            ':actor'    => $peerId,
                            ':now'      => $now,
                            ':room_id'  => $roomId,
                            ':rid'      => $w['request_id'],
                        ]);
                        if ($up->rowCount() === 1) {
                            $approvedIds[] = $w['request_id'];
                        }
                    }
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, null, 'approve_all_waiting', 'ok:' . count($approvedIds), $now);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, $rev, $now),
                        ['approved_request_ids' => $approvedIds]
                    );
                }

                case 'reject_join': {
                    $requestId = trim((string) ($params['request_id'] ?? $targetPeerId ?? ''));
                    if ($requestId === '') {
                        throw new ApiException('request_id is required', 400, 'INVALID_TARGET');
                    }
                    $reason = $this->sanitizeDisplayText((string) ($params['reason'] ?? 'ADMISSION_REJECTED'), 80);
                    $up = $this->pdo->prepare(<<<'SQL'
                        UPDATE waiting_room_requests
                        SET status = 'rejected',
                            reason = :reason,
                            decided_by_peer_id = :actor,
                            updated_at = :now
                        WHERE room_id = :room_id AND request_id = :rid AND status IN ('waiting', 'approved')
                    SQL);
                    $up->execute([
                        ':reason'  => $reason !== '' ? $reason : 'ADMISSION_REJECTED',
                        ':actor'   => $peerId,
                        ':now'     => $now,
                        ':room_id' => $roomId,
                        ':rid'     => $requestId,
                    ]);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, $requestId, 'reject_join', 'ok', $now);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, $rev, $now),
                        ['rejected_request_id' => $requestId]
                    );
                }

                case 'reject_all_waiting': {
                    $up = $this->pdo->prepare(<<<'SQL'
                        UPDATE waiting_room_requests
                        SET status = 'rejected',
                            reason = 'ADMISSION_REJECTED',
                            decided_by_peer_id = :actor,
                            updated_at = :now
                        WHERE room_id = :room_id AND status = 'waiting'
                    SQL);
                    $up->execute([':actor' => $peerId, ':now' => $now, ':room_id' => $roomId]);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, null, 'reject_all_waiting', 'ok:' . $up->rowCount(), $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'mute_all': {
                    if (array_key_exists('allow_self_unmute', $params)) {
                        $allowSelf = !empty($params['allow_self_unmute']) ? 1 : 0;
                        $this->pdo->prepare(
                            'UPDATE rooms SET self_unmute_allowed = :sua WHERE room_id = :room_id'
                        )->execute([':sua' => $allowSelf, ':room_id' => $roomId]);
                    }
                    if ($isHost) {
                        $this->pdo->prepare(<<<'SQL'
                            UPDATE peers
                            SET audio_moderation_state = 'muted_by_host',
                                audio_mute_epoch = audio_mute_epoch + 1,
                                unmute_request_pending = 0,
                                peer_policy_revision = peer_policy_revision + 1
                            WHERE room_id = :room_id AND peer_id != :actor
                        SQL)->execute([':room_id' => $roomId, ':actor' => $peerId]);
                    } else {
                        $this->pdo->prepare(<<<'SQL'
                            UPDATE peers
                            SET audio_moderation_state = 'muted_by_host',
                                audio_mute_epoch = audio_mute_epoch + 1,
                                unmute_request_pending = 0,
                                peer_policy_revision = peer_policy_revision + 1
                            WHERE room_id = :room_id AND role = 'participant'
                        SQL)->execute([':room_id' => $roomId]);
                    }
                    $this->revokeIncompatibleLegacyPeersIfRequiredLocked($roomId, $now);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, null, 'mute_all', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'mute_peer': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, false);
                    $this->pdo->prepare(<<<'SQL'
                        UPDATE peers
                        SET audio_moderation_state = 'muted_by_host',
                            audio_mute_epoch = audio_mute_epoch + 1,
                            unmute_request_pending = 0,
                            peer_policy_revision = peer_policy_revision + 1
                        WHERE room_id = :room_id AND peer_id = :target
                    SQL)->execute([':room_id' => $roomId, ':target' => $target['peer_id']]);
                    $this->revokeIncompatibleLegacyPeersIfRequiredLocked($roomId, $now);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'mute_peer', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'ask_unmute': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, false);
                    $this->pdo->prepare(<<<'SQL'
                        UPDATE peers
                        SET audio_moderation_state = 'unmute_requested',
                            unmute_request_epoch = unmute_request_epoch + 1,
                            unmute_request_pending = 0,
                            peer_policy_revision = peer_policy_revision + 1
                        WHERE room_id = :room_id AND peer_id = :target
                    SQL)->execute([':room_id' => $roomId, ':target' => $target['peer_id']]);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'ask_unmute', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'ask_enable_camera': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, false);
                    $this->pdo->prepare(<<<'SQL'
                        UPDATE peers
                        SET camera_allowed = 1,
                            camera_enable_requested = 1,
                            camera_request_epoch = camera_request_epoch + 1,
                            peer_policy_revision = peer_policy_revision + 1
                        WHERE room_id = :room_id AND peer_id = :target
                    SQL)->execute([':room_id' => $roomId, ':target' => $target['peer_id']]);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'ask_enable_camera', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'update_peer_permissions': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, false);
                    $sets = [];
                    $bind = [':room_id' => $roomId, ':target' => $target['peer_id']];
                    if (array_key_exists('camera_allowed', $params)) {
                        $sets[] = 'camera_allowed = :cam';
                        $bind[':cam'] = $params['camera_allowed'] === null ? null : (!empty($params['camera_allowed']) ? 1 : 0);
                        if ($bind[':cam'] === 0) {
                            $sets[] = 'camera_enable_requested = 0';
                        }
                    }
                    if (array_key_exists('screen_share_allowed', $params)) {
                        $sets[] = 'screen_share_allowed = :scr';
                        $sets[] = 'screen_share_request_pending = 0';
                        $bind[':scr'] = $params['screen_share_allowed'] === null ? null : (!empty($params['screen_share_allowed']) ? 1 : 0);
                    }
                    if (array_key_exists('chat_allowed', $params)) {
                        $sets[] = 'chat_allowed = :chat';
                        $bind[':chat'] = $params['chat_allowed'] === null ? null : (!empty($params['chat_allowed']) ? 1 : 0);
                    }
                    if (array_key_exists('recording_allowed', $params)) {
                        $sets[] = 'recording_allowed = :reca';
                        $bind[':reca'] = $params['recording_allowed'] === null ? null : (!empty($params['recording_allowed']) ? 1 : 0);
                    }
                    if (array_key_exists('annotation_allowed', $params)) {
                        $sets[] = 'annotation_allowed = :anna';
                        $bind[':anna'] = $params['annotation_allowed'] === null ? null : (!empty($params['annotation_allowed']) ? 1 : 0);
                    }
                    if (array_key_exists('audio_moderation_state', $params)) {
                        $st = (string) $params['audio_moderation_state'];
                        if (!in_array($st, ['normal', 'muted_by_host', 'unmute_requested'], true)) {
                            throw new ApiException('Invalid audio_moderation_state', 400, 'INVALID_PAYLOAD');
                        }
                        $sets[] = 'audio_moderation_state = :ams';
                        $sets[] = 'unmute_request_pending = 0';
                        $bind[':ams'] = $st;
                    }
                    if ($sets === []) {
                        throw new ApiException('No permission updates provided', 400, 'INVALID_PAYLOAD');
                    }
                    $sets[] = 'peer_policy_revision = peer_policy_revision + 1';
                    $sql = 'UPDATE peers SET ' . implode(', ', $sets) . ' WHERE room_id = :room_id AND peer_id = :target';
                    $this->pdo->prepare($sql)->execute($bind);
                    $this->revokeIncompatibleLegacyPeersIfRequiredLocked($roomId, $now);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'update_peer_permissions', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'assign_cohost': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, true);
                    if ($target['role'] === 'host') {
                        throw new ApiException('Cannot change host to co-host directly', 400, 'POLICY_CONFLICT');
                    }
                    $this->pdo->prepare(
                        "UPDATE peers SET role = 'cohost', peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :target"
                    )->execute([':room_id' => $roomId, ':target' => $target['peer_id']]);
                    $this->pdo->prepare(
                        'UPDATE rooms SET collab_authz_epoch = collab_authz_epoch + 1 WHERE room_id = :room_id'
                    )->execute([':room_id' => $roomId]);
                    $this->revokeIncompatibleLegacyPeersIfRequiredLocked($roomId, $now);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'assign_cohost', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'revoke_cohost': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, true);
                    if ($target['role'] === 'host') {
                        throw new ApiException('Cannot revoke co-host on host', 400, 'POLICY_CONFLICT');
                    }
                    $this->pdo->prepare(
                        "UPDATE peers SET role = 'participant', peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :target"
                    )->execute([':room_id' => $roomId, ':target' => $target['peer_id']]);
                    $this->pdo->prepare(
                        'UPDATE rooms SET collab_authz_epoch = collab_authz_epoch + 1 WHERE room_id = :room_id'
                    )->execute([':room_id' => $roomId]);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'revoke_cohost', 'ok', $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'transfer_host': {
                    if ($targetPeerId === null || trim($targetPeerId) === '' || $targetPeerId === $peerId) {
                        throw new ApiException('Valid target_peer_id required', 400, 'INVALID_TARGET');
                    }
                    $oldHostNextRole = ((string) ($params['old_host_role'] ?? 'cohost')) === 'participant'
                        ? 'participant'
                        : 'cohost';
                    $rev = $this->performHostTransferLocked($roomId, $peerId, trim($targetPeerId), $oldHostNextRole, $now);
                    return $this->buildControlResponse($roomId, $peerId, $rev, $now);
                }

                case 'move_to_waiting_room': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, false);
                    $newReqId = 'wr_' . bin2hex(random_bytes(8));
                    $newWaitToken = 'wt_' . bin2hex(random_bytes(32));
                    $waitExpiry = $now + 1800;

                    $this->deletePeerAndSignals($roomId, (string) $target['peer_id']);

                    $this->pdo->prepare(<<<'SQL'
                        INSERT INTO waiting_room_requests (
                            request_id, room_id, display_name, waiting_token_hash, status,
                            allow_locked_override, admission_expires_at,
                            created_at, updated_at, expires_at, last_seen_at, decided_by_peer_id, reason
                        ) VALUES (
                            :rid, :room_id, :dname, :wth, 'waiting',
                            0, NULL,
                            :now, :now, :exp, :now, :actor, 'MOVED_TO_WAITING_ROOM'
                        )
                    SQL)->execute([
                        ':rid'     => $newReqId,
                        ':room_id' => $roomId,
                        ':dname'   => (string) $target['display_name'],
                        ':wth'     => hash('sha256', $newWaitToken),
                        ':now'     => $now,
                        ':exp'     => $waitExpiry,
                        ':actor'   => $peerId,
                    ]);

                    $this->pdo->prepare(<<<'SQL'
                        INSERT OR REPLACE INTO peer_revocations (
                            token_hash, room_id, peer_id, reason,
                            waiting_request_id, waiting_token_plain, created_at, expires_at
                        ) VALUES (
                            :th, :room_id, :pid, 'MOVED_TO_WAITING_ROOM',
                            :wrid, :wtp, :now, :exp
                        )
                    SQL)->execute([
                        ':th'      => (string) $target['token_hash'],
                        ':room_id' => $roomId,
                        ':pid'     => (string) $target['peer_id'],
                        ':wrid'    => $newReqId,
                        ':wtp'     => $newWaitToken,
                        ':now'     => $now,
                        ':exp'     => $now + 300,
                    ]);

                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'move_to_waiting_room', 'ok', $now);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, $rev, $now),
                        ['moved_peer_id' => (string) $target['peer_id'], 'waiting_request_id' => $newReqId]
                    );
                }

                case 'kick': {
                    $target = $this->fetchAndAuthorizeTargetPeerLocked($roomId, $actor, $targetPeerId, false);
                    $this->deletePeerAndSignals($roomId, (string) $target['peer_id']);
                    $rev = $this->bumpMeetingPolicyRevision($roomId, $now);
                    $this->recordControlEvent($roomId, $peerId, (string) $target['peer_id'], 'kick', 'ok', $now);
                    return array_merge(
                        $this->buildControlResponse($roomId, $peerId, $rev, $now),
                        ['kicked_peer_id' => (string) $target['peer_id']]
                    );
                }

                case 'end_meeting': {
                    $this->pdo->prepare(<<<'SQL'
                        UPDATE rooms
                        SET meeting_status = 'ended',
                            locked = 1,
                            ended_at = :now,
                            host_secret_hash = :rotated,
                            host_recovery_token_hash = NULL,
                            host_recovery_for_peer_id = NULL,
                            host_recovery_expires_at = NULL,
                            host_recovery_replay_key = NULL,
                            host_recovery_replay_hash = NULL,
                            host_recovery_replay_peer_id = NULL,
                            host_recovery_replay_token = NULL,
                            host_recovery_replay_secret = NULL,
                            meeting_policy_revision = meeting_policy_revision + 1,
                            last_activity_at = :now2
                        WHERE room_id = :room_id
                    SQL)->execute([
                        ':now'     => $now,
                        ':rotated' => hash('sha256', bin2hex(random_bytes(24))),
                        ':now2'    => $now,
                        ':room_id' => $roomId,
                    ]);
                    $this->pdo->prepare('DELETE FROM signals WHERE room_id = :room_id')->execute([':room_id' => $roomId]);
                    $this->pdo->prepare('DELETE FROM peers WHERE room_id = :room_id')->execute([':room_id' => $roomId]);
                    $this->pdo->prepare(
                        "UPDATE waiting_room_requests SET status = 'rejected', reason = 'MEETING_ENDED', updated_at = :now WHERE room_id = :room_id AND status IN ('waiting', 'approved')"
                    )->execute([':now' => $now, ':room_id' => $roomId]);
                    $this->pdo->prepare('DELETE FROM peer_revocations WHERE room_id = :room_id')->execute([':room_id' => $roomId]);
                    $this->recordControlEvent($roomId, $peerId, null, 'end_meeting', 'ok', $now);
                    return [
                        'ok'             => true,
                        'meeting_status' => 'ended',
                        'server_time'    => $now,
                    ];
                }

                default:
                    throw new ApiException('Unknown host command', 400, 'INVALID_COMMAND');
            }
        });
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function sendSignal(
        string $roomId,
        string $fromPeerId,
        string $token,
        string $toPeerId,
        string $type,
        array $payload,
        ?int $now = null,
        ?string $clientSignalId = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);

        if (!in_array($type, self::ALLOWED_SIGNAL_TYPES, true)) {
            throw new ApiException('Unsupported signal type', 400, 'INVALID_SIGNAL_TYPE');
        }
        if ($toPeerId === '' || $toPeerId === $fromPeerId) {
            throw new ApiException('Invalid target peer', 400, 'INVALID_TARGET');
        }

        $encoded = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        $maxBytes = (int) ($this->config['max_signal_bytes'] ?? 65536);
        if (strlen($encoded) > $maxBytes) {
            throw new ApiException('Signal payload too large', 413, 'SIGNAL_TOO_LARGE');
        }

        $dedupeId = null;
        if ($clientSignalId !== null && trim($clientSignalId) !== '') {
            $trimmedId = trim($clientSignalId);
            if (preg_match('/^[a-zA-Z0-9._-]{1,64}$/', $trimmedId) !== 1) {
                throw new ApiException('Invalid client_signal_id format', 400, 'INVALID_CLIENT_SIGNAL_ID');
            }
            $dedupeId = $trimmedId;
        }

        // Authenticate & verify protocol compatibility BEFORE dedupe/rate-limit (P1-01 v0.7.0)
        $senderPeer = $this->authenticatePeer($roomId, $fromPeerId, $token, $now);
        $this->assertExistingPeerProtocolCompatible($this->fetchRoomOrFail($roomId), $senderPeer);

        // P2-04: Fast-path idempotency check before consuming rate-limit or queue quota
        if ($dedupeId !== null) {
            $dupStmt = $this->pdo->prepare(<<<'SQL'
                SELECT signal_id
                FROM signal_dedupe
                WHERE room_id = :room_id
                  AND from_peer_id = :from_peer_id
                  AND client_signal_id = :client_signal_id
            SQL);
            $dupStmt->execute([
                ':room_id'          => $roomId,
                ':from_peer_id'     => $fromPeerId,
                ':client_signal_id' => $dedupeId,
            ]);
            $existingSignalId = $dupStmt->fetchColumn();
            $dupStmt->closeCursor();
            if ($existingSignalId !== false) {
                return [
                    'ok'           => true,
                    'signal_id'    => (int) $existingSignalId,
                    'deduplicated' => true,
                    'server_time'  => $now,
                ];
            }
        }

        $peerMax = (int) ($this->config['signal_rate_peer_max'] ?? 180);
        $peerWin = (int) ($this->config['signal_rate_peer_window_sec'] ?? 60);
        if ($peerMax > 0 && $peerWin > 0) {
            $this->rateLimiter->enforce('signal_peer:' . $roomId, $peerMax, $peerWin, $fromPeerId, $now);
        }

        $roomMax = (int) ($this->config['signal_rate_room_max'] ?? 600);
        $roomWin = (int) ($this->config['signal_rate_room_window_sec'] ?? 60);
        if ($roomMax > 0 && $roomWin > 0) {
            $this->rateLimiter->enforce('signal_room', $roomMax, $roomWin, $roomId, $now);
        }

        $maxPeerQueue = (int) ($this->config['max_pending_signals_per_peer'] ?? 100);
        $maxRoomQueue = (int) ($this->config['max_pending_signals_per_room'] ?? 500);

        $deduplicated = false;
        $signalId = $this->runImmediateTransaction(function () use (
            $roomId,
            $fromPeerId,
            $token,
            $toPeerId,
            $type,
            $encoded,
            $now,
            $maxPeerQueue,
            $maxRoomQueue,
            $dedupeId,
            &$deduplicated
        ): int {
            $this->authenticatePeer($roomId, $fromPeerId, $token, $now);

            // Re-check idempotency atomically inside BEGIN IMMEDIATE for concurrent retry races
            if ($dedupeId !== null) {
                $dupStmt = $this->pdo->prepare(<<<'SQL'
                    SELECT signal_id
                    FROM signal_dedupe
                    WHERE room_id = :room_id
                      AND from_peer_id = :from_peer_id
                      AND client_signal_id = :client_signal_id
                SQL);
                $dupStmt->execute([
                    ':room_id'          => $roomId,
                    ':from_peer_id'     => $fromPeerId,
                    ':client_signal_id' => $dedupeId,
                ]);
                $existingId = $dupStmt->fetchColumn();
                $dupStmt->closeCursor();
                if ($existingId !== false) {
                    $deduplicated = true;
                    return (int) $existingId;
                }
            }

            $targetCheck = $this->pdo->prepare(
                'SELECT 1 FROM peers WHERE room_id = :room_id AND peer_id = :peer_id'
            );
            $targetCheck->execute([':room_id' => $roomId, ':peer_id' => $toPeerId]);
            $targetExists = $targetCheck->fetchColumn() !== false;
            $targetCheck->closeCursor();
            if (!$targetExists) {
                throw new ApiException('Target peer not found in room', 404, 'TARGET_NOT_FOUND');
            }

            if ($maxPeerQueue > 0) {
                $pqStmt = $this->pdo->prepare(
                    'SELECT COUNT(*) FROM signals WHERE room_id = :room_id AND to_peer_id = :to_peer_id'
                );
                $pqStmt->execute([':room_id' => $roomId, ':to_peer_id' => $toPeerId]);
                $peerPending = (int) $pqStmt->fetchColumn();
                $pqStmt->closeCursor();
                if ($peerPending >= $maxPeerQueue) {
                    throw new ApiException('Target peer signal queue is full', 429, 'SIGNAL_QUEUE_FULL');
                }
            }

            if ($maxRoomQueue > 0) {
                $rqStmt = $this->pdo->prepare(
                    'SELECT COUNT(*) FROM signals WHERE room_id = :room_id'
                );
                $rqStmt->execute([':room_id' => $roomId]);
                $roomPending = (int) $rqStmt->fetchColumn();
                $rqStmt->closeCursor();
                if ($roomPending >= $maxRoomQueue) {
                    throw new ApiException('Room signal queue is full', 429, 'SIGNAL_QUEUE_FULL');
                }
            }

            $stmt = $this->pdo->prepare(<<<'SQL'
                INSERT INTO signals (room_id, from_peer_id, to_peer_id, type, payload, created_at)
                VALUES (:room_id, :from_peer_id, :to_peer_id, :type, :payload, :created_at)
            SQL);
            $stmt->execute([
                ':room_id'      => $roomId,
                ':from_peer_id' => $fromPeerId,
                ':to_peer_id'   => $toPeerId,
                ':type'         => $type,
                ':payload'      => $encoded,
                ':created_at'   => $now,
            ]);

            $insertedId = (int) $this->pdo->lastInsertId();
            if ($dedupeId !== null) {
                $recDup = $this->pdo->prepare(<<<'SQL'
                    INSERT OR IGNORE INTO signal_dedupe (room_id, from_peer_id, client_signal_id, signal_id, created_at)
                    VALUES (:room_id, :from_peer_id, :client_signal_id, :signal_id, :created_at)
                SQL);
                $recDup->execute([
                    ':room_id'          => $roomId,
                    ':from_peer_id'     => $fromPeerId,
                    ':client_signal_id' => $dedupeId,
                    ':signal_id'        => $insertedId,
                    ':created_at'       => $now,
                ]);
            }

            $this->touchPeerAndRoom($roomId, $fromPeerId, $now);
            return $insertedId;
        });

        $this->cleanup($now, false);

        return [
            'ok'           => true,
            'signal_id'    => $signalId,
            'deduplicated' => $deduplicated,
            'server_time'  => $now,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    public function pollSignals(
        string $roomId,
        string $peerId,
        string $token,
        int $afterId = 0,
        int $ackId = 0,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $afterId = max(0, $afterId);
        $ackId   = max(0, $ackId);

        $this->runImmediateTransaction(function () use ($roomId, $peerId, $token, $ackId, $now): void {
            $peer = $this->authenticatePeer($roomId, $peerId, $token, $now);
            $this->assertExistingPeerProtocolCompatible($this->fetchRoomOrFail($roomId), $peer);

            if ($ackId > 0) {
                $del = $this->pdo->prepare(<<<'SQL'
                    DELETE FROM signals
                    WHERE room_id = :room_id
                      AND to_peer_id = :peer_id
                      AND id <= :ack_id
                SQL);
                $del->execute([
                    ':room_id' => $roomId,
                    ':peer_id' => $peerId,
                    ':ack_id'  => $ackId,
                ]);
            }

            $this->touchPeerAndRoom($roomId, $peerId, $now);
        });

        $this->cleanup($now, false);

        $sigStmt = $this->pdo->prepare(<<<'SQL'
            SELECT id, from_peer_id, type, payload, created_at
            FROM signals
            WHERE room_id = :room_id
              AND to_peer_id = :peer_id
              AND id > :after_id
            ORDER BY id ASC
            LIMIT 100
        SQL);
        $sigStmt->execute([
            ':room_id'  => $roomId,
            ':peer_id'  => $peerId,
            ':after_id' => $afterId,
        ]);

        $signals = [];
        $lastId = $afterId;
        foreach ($sigStmt->fetchAll() as $row) {
            $id = (int) $row['id'];
            $lastId = max($lastId, $id);
            $signals[] = [
                'id'           => $id,
                'from_peer_id' => $row['from_peer_id'],
                'type'         => $row['type'],
                'payload'      => json_decode((string) $row['payload'], true),
                'created_at'   => (int) $row['created_at'],
            ];
        }

        $snapshot = $this->runConsistentReadTransaction(function () use ($roomId, $peerId, $token, $now): array {
            $room = $this->fetchRoomOrFail($roomId);
            $selfPeer = $this->authenticatePeer($roomId, $peerId, $token, $now);
            $this->assertExistingPeerProtocolCompatible($room, $selfPeer);
            return [
                'room'            => $room,
                'peers'           => $this->listPeersWithPermissions($roomId, $room),
                'meeting_control' => $this->buildMeetingControlSnapshot($room, $selfPeer, $now),
                'policy_revision' => $this->getActivePolicyRevision(),
            ];
        });

        return [
            'ok'                      => true,
            'signals'                 => $signals,
            'last_id'                 => $lastId,
            'peers'                   => $snapshot['peers'],
            'locked'                  => ((int) $snapshot['room']['locked']) === 1,
            'policy_revision'         => $snapshot['policy_revision'],
            'meeting_policy_revision' => (int) ($snapshot['room']['meeting_policy_revision'] ?? 1),
            'meeting_control'         => $snapshot['meeting_control'],
            'auth_lease_ttl_sec'      => $this->getAuthLeaseTtlSec(),
            'server_time'             => $now,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    public function heartbeat(string $roomId, string $peerId, string $token, int $afterId = 0, ?int $now = null): array
    {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $afterId = max(0, $afterId);

        $this->runImmediateTransaction(function () use ($roomId, $peerId, $token, $now): void {
            $peer = $this->authenticatePeer($roomId, $peerId, $token, $now);
            $this->assertExistingPeerProtocolCompatible($this->fetchRoomOrFail($roomId), $peer);
            $this->touchPeerAndRoom($roomId, $peerId, $now);
        });

        $this->cleanup($now, false);

        $snapshot = $this->runConsistentReadTransaction(function () use ($roomId, $peerId, $token, $afterId, $now): array {
            $room = $this->fetchRoomOrFail($roomId);
            $selfPeer = $this->authenticatePeer($roomId, $peerId, $token, $now);
            $this->assertExistingPeerProtocolCompatible($room, $selfPeer);
            $pendingStmt = $this->pdo->prepare(<<<'SQL'
                SELECT COUNT(*)
                FROM signals
                WHERE room_id = :room_id
                  AND to_peer_id = :peer_id
                  AND id > :after_id
            SQL);
            $pendingStmt->execute([
                ':room_id'  => $roomId,
                ':peer_id'  => $peerId,
                ':after_id' => $afterId,
            ]);
            $pendingSignals = (int) $pendingStmt->fetchColumn();
            $pendingStmt->closeCursor();

            return [
                'room'            => $room,
                'peers'           => $this->listPeersWithPermissions($roomId, $room),
                'pending_signals' => $pendingSignals,
                'meeting_control' => $this->buildMeetingControlSnapshot($room, $selfPeer, $now),
                'policy_revision' => $this->getActivePolicyRevision(),
            ];
        });

        return [
            'ok'                      => true,
            'peers'                   => $snapshot['peers'],
            'locked'                  => ((int) $snapshot['room']['locked']) === 1,
            'pending_signals'         => $snapshot['pending_signals'],
            'policy_revision'         => $snapshot['policy_revision'],
            'meeting_policy_revision' => (int) ($snapshot['room']['meeting_policy_revision'] ?? 1),
            'meeting_control'         => $snapshot['meeting_control'],
            'auth_lease_ttl_sec'      => $this->getAuthLeaseTtlSec(),
            'server_time'             => $now,
        ];
    }

    /**
     * @return array<string, int|bool>
     */
    public function cleanup(?int $now = null, bool $force = false): array
    {
        $now ??= time();
        $interval = (int) ($this->config['cleanup_interval_sec'] ?? 15);

        if (!$force) {
            $lastStmt = $this->pdo->prepare("SELECT value FROM meta WHERE key = 'last_cleanup_at'");
            $lastStmt->execute();
            $lastRun = (int) ($lastStmt->fetchColumn() ?: 0);
            $lastStmt->closeCursor();
            unset($lastStmt);
            if (($now - $lastRun) < $interval) {
                return ['skipped' => true, 'peers' => 0, 'signals' => 0, 'rooms' => 0];
            }
        }

        $peerCutoff   = $now - (int) ($this->config['peer_timeout_sec'] ?? 45);
        $signalCutoff = $now - (int) ($this->config['signal_ttl_sec'] ?? 120);
        $roomCutoff   = $now - (int) ($this->config['room_idle_ttl_sec'] ?? 86400);

        $result = $this->runImmediateTransaction(function () use (
            $now,
            $interval,
            $force,
            $peerCutoff,
            $signalCutoff,
            $roomCutoff
        ): array {
            if (!$force) {
                $check = $this->pdo->prepare("SELECT value FROM meta WHERE key = 'last_cleanup_at'");
                $check->execute();
                $lastRun = (int) ($check->fetchColumn() ?: 0);
                $check->closeCursor();
                unset($check);
                if (($now - $lastRun) < $interval) {
                    return ['skipped' => true, 'peers' => 0, 'signals' => 0, 'rooms' => 0];
                }
            }

            $up = $this->pdo->prepare(<<<'SQL'
                INSERT INTO meta (key, value) VALUES ('last_cleanup_at', :val)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
            SQL);
            $up->execute([':val' => (string) $now]);

            $staleRoomsStmt = $this->pdo->prepare(
                'SELECT DISTINCT room_id FROM peers WHERE last_seen_at < :cutoff'
            );
            $staleRoomsStmt->execute([':cutoff' => $peerCutoff]);
            $stalePeerRooms = $staleRoomsStmt->fetchAll(PDO::FETCH_COLUMN) ?: [];
            $staleRoomsStmt->closeCursor();

            $staleHostRoomsStmt = $this->pdo->prepare(
                "SELECT DISTINCT room_id FROM peers WHERE role = 'host' AND last_seen_at < :cutoff"
            );
            $staleHostRoomsStmt->execute([':cutoff' => $peerCutoff]);
            $staleHostRooms = $staleHostRoomsStmt->fetchAll(PDO::FETCH_COLUMN) ?: [];
            $staleHostRoomsStmt->closeCursor();

            $delPeers = $this->pdo->prepare('DELETE FROM peers WHERE last_seen_at < :cutoff');
            $delPeers->execute([':cutoff' => $peerCutoff]);
            $deletedPeers = $delPeers->rowCount();

            foreach ($stalePeerRooms as $sr) {
                $this->bumpMeetingPolicyRevision((string) $sr, $now);
            }
            foreach ($staleHostRooms as $hr) {
                $this->promoteEarliestCohostIfNoHostLocked((string) $hr, $now);
            }

            $this->pdo->prepare(
                "UPDATE waiting_room_requests SET status = 'expired', updated_at = :now WHERE status = 'waiting' AND (expires_at < :now2 OR last_seen_at < :wait_cut)"
            )->execute([':now' => $now, ':now2' => $now, ':wait_cut' => $now - 90]);
            $this->pdo->prepare(
                "UPDATE waiting_room_requests SET status = 'expired', updated_at = :now WHERE status = 'approved' AND admission_expires_at IS NOT NULL AND admission_expires_at < :now2"
            )->execute([':now' => $now, ':now2' => $now]);
            $this->pdo->prepare(
                "UPDATE waiting_room_requests SET waiting_token_hash = '', redeemed_peer_token = NULL, redeem_acked_at = :now WHERE status = 'redeemed' AND redeem_acked_at IS NULL AND admission_expires_at IS NOT NULL AND admission_expires_at < :now2"
            )->execute([':now' => $now, ':now2' => $now]);
            $this->pdo->prepare(
                'DELETE FROM waiting_room_requests WHERE updated_at < :old'
            )->execute([':old' => $now - 3600]);
            $this->pdo->prepare(
                'DELETE FROM peer_revocations WHERE expires_at < :now'
            )->execute([':now' => $now]);
            $this->pdo->prepare(
                'DELETE FROM meeting_control_events WHERE created_at < :ev_cut'
            )->execute([':ev_cut' => $now - (7 * 86400)]);
            $this->pdo->exec(<<<'SQL'
                DELETE FROM meeting_control_events
                WHERE id NOT IN (SELECT id FROM meeting_control_events ORDER BY id DESC LIMIT 5000)
            SQL);

            $delSignals = $this->pdo->prepare(<<<'SQL'
                DELETE FROM signals
                WHERE created_at < :cutoff
                   OR from_peer_id NOT IN (SELECT peer_id FROM peers)
                   OR to_peer_id NOT IN (SELECT peer_id FROM peers)
            SQL);
            $delSignals->execute([':cutoff' => $signalCutoff]);
            $deletedSignals = $delSignals->rowCount();

            $delDedupe = $this->pdo->prepare('DELETE FROM signal_dedupe WHERE created_at < :cutoff');
            $delDedupe->execute([':cutoff' => $signalCutoff]);

            $delRooms = $this->pdo->prepare(<<<'SQL'
                DELETE FROM rooms
                WHERE last_activity_at < :cutoff
                  AND room_id NOT IN (SELECT DISTINCT room_id FROM peers)
            SQL);
            $delRooms->execute([':cutoff' => $roomCutoff]);
            $deletedRooms = $delRooms->rowCount();

            return [
                'skipped' => false,
                'peers'   => $deletedPeers,
                'signals' => $deletedSignals,
                'rooms'   => $deletedRooms,
            ];
        });

        if (($result['peers'] + $result['signals'] + $result['rooms']) > 0) {
            $cpStmt = $this->pdo->query('PRAGMA wal_checkpoint(PASSIVE);');
            if ($cpStmt !== false) {
                $cpStmt->fetchAll();
                $cpStmt->closeCursor();
            }
        }

        return $result;
    }

    private const DEFAULT_GOOGLE_STUN_URL = 'stun:stun.l.google.com:19302';
    private const META_NETWORK_CONFIG_KEY = 'network_routing_config';
    private const META_ADMIN_SECRET_HASH_KEY = 'admin_secret_hash';
    private const META_CONSUMED_SETUP_TOKEN_HASH_KEY = 'consumed_setup_token_hash';
    private const META_POLICY_REVISION_SALT_KEY = 'policy_revision_salt';
    private const NETWORK_CONFIG_SCHEMA_VERSION = 2;

    /**
     * Public-safe summary of the active 3-mode network routing policy.
     * NEVER exposes admin_secret, admin_setup_token, or turn_shared_secret.
     * Fails closed (503) if the persisted policy is corrupted or unreadable.
     *
     * @return array<string, mixed>
     */
    public function getNetworkConfigPublic(?int $now = null): array
    {
        $now ??= time();
        $resolved = $this->resolveNetworkConfigStrict();
        return $this->formatNetworkPolicyPublic($resolved, $now);
    }

    /**
     * Returns admin status metadata without resolving potentially corrupted policy JSON,
     * allowing the UI to display safe recovery guidance when a 503 NETWORK_POLICY_CORRUPT occurs.
     *
     * @return array<string, mixed>
     */
    public function getAdminStatusPublic(): array
    {
        $allowUi = ($this->config['allow_ui_network_config'] ?? true) !== false;
        $configAdminSecret = trim((string) ($this->config['admin_secret'] ?? ''));
        $configSetupToken = trim((string) ($this->config['admin_setup_token'] ?? ''));

        $dbAdminHash = $this->tryReadMetaValue(self::META_ADMIN_SECRET_HASH_KEY);
        $consumedTokenHash = $this->tryReadMetaValue(self::META_CONSUMED_SETUP_TOKEN_HASH_KEY);

        $adminManagedByConfig = $configAdminSecret !== '';
        $adminConfigured = $adminManagedByConfig || ($dbAdminHash !== null && $dbAdminHash !== '');

        $setupTokenConsumed = $configSetupToken !== ''
            && $consumedTokenHash !== null
            && hash_equals($consumedTokenHash, hash('sha256', $configSetupToken));

        $adminSetupAvailable = !$adminConfigured
            && strlen($configSetupToken) >= 16
            && !$setupTokenConsumed;

        $uiEditable = $allowUi && ($adminConfigured || $adminSetupAvailable);
        $uiDisabledReason = null;
        if (!$allowUi) {
            $uiDisabledReason = 'config_locked';
        } elseif (!$adminConfigured && !$adminSetupAvailable) {
            $uiDisabledReason = $setupTokenConsumed ? 'setup_token_consumed' : 'admin_unconfigured';
        }

        return [
            'ui_editable'             => $uiEditable,
            'ui_disabled_reason'      => $uiDisabledReason,
            'admin_configured'        => $adminConfigured,
            'admin_managed_by_config' => $adminManagedByConfig,
            'admin_setup_available'   => $adminSetupAvailable,
        ];
    }

    /**
     * P2-04 (v0.4.3): Authenticated ephemeral TURN credential refresh for active room peers.
     * Also returns current policy_revision so clients detect mid-call policy changes.
     *
     * @return array<string, mixed>
     */
    public function refreshIceCredentials(
        string $roomId,
        string $peerId,
        string $token,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $icePeer = $this->authenticatePeer($roomId, $peerId, $token, $now);
        $this->assertExistingPeerProtocolCompatible($this->fetchRoomOrFail($roomId), $icePeer);
        // P2-04 (v0.4.5): Authenticated per-peer rate limit (20 per 5 min) so enterprise shared-NAT/VPN IPs
        // do not starve legitimate peers while still preventing single-peer abuse.
        $this->rateLimiter->enforce('refresh_ice_peer', 20, 300, $roomId . ':' . $peerId, $now);
        $iceBundle = $this->buildIceConfig($peerId, $now);

        return [
            'ok'                   => true,
            'ice_servers'          => $iceBundle['ice_servers'],
            'ice_transport_policy' => $iceBundle['ice_transport_policy'],
            'policy_revision'      => $iceBundle['policy_revision'],
            'turn_expires_at'      => $iceBundle['turn_expires_at'],
            'network_policy'       => $iceBundle['network_policy'],
            'server_time'          => $now,
        ];
    }

    /**
     * Persists (or resets) 3-mode network routing configuration in SQLite `meta`.
     * P1-01 (v0.4.3): Requires valid server-configured admin_secret, existing DB admin password,
     * OR valid one-time admin_setup_token from config.php (open first-save registration abolished).
     *
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function saveNetworkConfig(
        array $input,
        string $headerAdminSecret = '',
        ?int $now = null,
        string $headerSetupToken = ''
    ): array {
        $now ??= time();

        if (($this->config['allow_ui_network_config'] ?? true) === false) {
            throw new ApiException(
                'Network routing configuration via UI is disabled by server config.php.',
                403,
                'UI_CONFIG_DISABLED'
            );
        }

        $providedSecret = trim($headerAdminSecret !== '' ? $headerAdminSecret : (string) ($input['admin_secret'] ?? ''));
        $providedSetupToken = trim($headerSetupToken !== '' ? $headerSetupToken : (string) ($input['setup_token'] ?? ''));
        $newAdminSecret = trim((string) ($input['new_admin_secret'] ?? ''));
        $resetToConfig = !empty($input['reset_to_config']);

        return $this->runImmediateTransaction(function () use (
            $input,
            $providedSecret,
            $providedSetupToken,
            $newAdminSecret,
            $resetToConfig,
            $now
        ): array {
            // 1. Authenticate administrator FIRST (never allow unauthenticated claim or validation probing)
            $this->verifyOrBootstrapAdminSecret($providedSecret, $newAdminSecret, $providedSetupToken);

            // 2. Optional reset back to config.php defaults (also recovers from corrupted DB policy)
            if ($resetToConfig) {
                $this->deleteMetaValue(self::META_NETWORK_CONFIG_KEY);
                $resolved = $this->resolveNetworkConfigStrict();
                return $this->formatNetworkPolicyPublic($resolved, $now);
            }

            // 3. Validate mode and ICE URIs strictly
            $mode = strtolower(trim((string) ($input['mode'] ?? '')));
            if (!in_array($mode, ['standard', 'private', 'closed'], true)) {
                throw new ApiException(
                    'Invalid network mode. Expected standard, private, or closed.',
                    400,
                    'INVALID_NETWORK_CONFIG'
                );
            }

            $stunUrls = $this->sanitizeIceUrlList($input['stun_urls'] ?? [], ['stun', 'stuns'], 'STUN');
            $turnEnabled = !empty($input['turn_enabled']);
            $turnUrls = $this->sanitizeIceUrlList($input['turn_urls'] ?? [], ['turn', 'turns'], 'TURN');
            $turnTtl = max(60, min(86400, (int) ($input['turn_ttl_sec'] ?? 600)));
            $forceTurnRelay = $mode === 'closed' && !empty($input['force_turn_relay']);
            $clearTurnSecret = !empty($input['clear_turn_secret']);
            $incomingTurnSecret = isset($input['turn_shared_secret'])
                ? trim((string) $input['turn_shared_secret'])
                : '';

            if ($mode === 'closed') {
                $stunUrls = [];
            }

            if ($mode === 'private') {
                foreach ($stunUrls as $u) {
                    if ($this->isExternalPublicStunUrl($u)) {
                        throw new ApiException(
                            'Private mode cannot use external public STUN servers such as Google STUN.',
                            400,
                            'INVALID_NETWORK_CONFIG'
                        );
                    }
                }
                if ($stunUrls === [] && (!$turnEnabled || $turnUrls === [])) {
                    throw new ApiException(
                        'Private mode requires at least one self-hosted STUN URL or self-hosted TURN server.',
                        400,
                        'INVALID_NETWORK_CONFIG'
                    );
                }
            }

            // Safely read prior secret & policy_version (tolerates corrupted DB row so admin can recover!)
            $existingSecret = '';
            $prevVersion = 0;
            $dbInspect = $this->inspectDbNetworkConfig();
            if ($dbInspect['state'] === 'valid' && isset($dbInspect['config'])) {
                $existingSecret = (string) ($dbInspect['config']['turn_shared_secret'] ?? '');
                $prevVersion = (int) ($dbInspect['config']['policy_version'] ?? 0);
            } elseif ($dbInspect['state'] === 'absent') {
                $turnCfg = is_array($this->config['turn'] ?? null) ? $this->config['turn'] : [];
                $existingSecret = (string) ($turnCfg['shared_secret'] ?? '');
            }

            $effectiveSecret = $clearTurnSecret
                ? ''
                : ($incomingTurnSecret !== '' ? $incomingTurnSecret : $existingSecret);

            if ($forceTurnRelay && (!$turnEnabled || $turnUrls === [])) {
                throw new ApiException(
                    'Forced TURN relay in Closed Intranet mode requires TURN to be enabled with at least one TURN URL.',
                    400,
                    'INVALID_NETWORK_CONFIG'
                );
            }

            if ($turnEnabled) {
                if ($turnUrls === []) {
                    throw new ApiException(
                        'At least one TURN URL (turn: or turns:) is required when TURN is enabled.',
                        400,
                        'INVALID_NETWORK_CONFIG'
                    );
                }
                if (strlen($effectiveSecret) < 24) {
                    throw new ApiException(
                        'TURN shared_secret must contain at least 24 characters.',
                        400,
                        'INVALID_NETWORK_CONFIG'
                    );
                }
            }

            $nextVersion = $prevVersion + 1;
            $stored = [
                'schema_version'     => self::NETWORK_CONFIG_SCHEMA_VERSION,
                'mode'               => $mode,
                'stun_urls'          => $stunUrls,
                'turn_enabled'       => $turnEnabled,
                'turn_urls'          => $turnUrls,
                'turn_shared_secret' => $effectiveSecret,
                'turn_ttl_sec'       => $turnTtl,
                'force_turn_relay'   => $forceTurnRelay,
                'policy_version'     => $nextVersion,
                'updated_at'         => $now,
            ];

            $encoded = json_encode($stored, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            $this->writeMetaValue(self::META_NETWORK_CONFIG_KEY, $encoded);

            $resolved = $this->resolveNetworkConfigStrict();
            return $this->formatNetworkPolicyPublic($resolved, $now);
        });
    }

    private function verifyOrBootstrapAdminSecret(
        string $providedSecret,
        string $newAdminSecret,
        string $providedSetupToken
    ): void {
        $configAdminSecret = trim((string) ($this->config['admin_secret'] ?? ''));
        $dbAdminHash = $this->readMetaValue(self::META_ADMIN_SECRET_HASH_KEY);

        if ($configAdminSecret !== '') {
            if ($providedSecret === '' || !hash_equals($configAdminSecret, $providedSecret)) {
                throw new ApiException('Invalid administrator password', 401, 'ADMIN_UNAUTHORIZED');
            }
            return;
        }

        if ($dbAdminHash !== null && $dbAdminHash !== '') {
            if ($providedSecret === '' || !password_verify($providedSecret, $dbAdminHash)) {
                throw new ApiException('Invalid administrator password', 401, 'ADMIN_UNAUTHORIZED');
            }
            if ($newAdminSecret !== '') {
                if (strlen($newAdminSecret) < 8) {
                    throw new ApiException(
                        'New administrator password must be at least 8 characters.',
                        400,
                        'INVALID_ADMIN_SECRET'
                    );
                }
                $this->writeMetaValue(
                    self::META_ADMIN_SECRET_HASH_KEY,
                    password_hash($newAdminSecret, PASSWORD_DEFAULT)
                );
            }
            return;
        }

        // P1-01 (v0.4.3): No existing admin password -> require a valid one-time admin_setup_token in config.php!
        $configSetupToken = trim((string) ($this->config['admin_setup_token'] ?? ''));
        if (strlen($configSetupToken) < 16) {
            throw new ApiException(
                'Administrator authentication is not configured. Set admin_secret or a 16+ char one-time admin_setup_token in server-php/config.php.',
                403,
                'ADMIN_SETUP_DISABLED'
            );
        }

        $consumedHash = $this->readMetaValue(self::META_CONSUMED_SETUP_TOKEN_HASH_KEY);
        $expectedTokenHash = hash('sha256', $configSetupToken);
        if ($consumedHash !== null && hash_equals($consumedHash, $expectedTokenHash)) {
            throw new ApiException(
                'This one-time setup token has already been used. Configure admin_secret or a new admin_setup_token in config.php.',
                403,
                'SETUP_TOKEN_CONSUMED'
            );
        }

        if ($providedSetupToken === '' || !hash_equals($configSetupToken, $providedSetupToken)) {
            throw new ApiException(
                'Valid one-time setup token from server-php/config.php is required for initial administrator setup.',
                401,
                'SETUP_TOKEN_INVALID'
            );
        }

        $initialSecret = $newAdminSecret !== '' ? $newAdminSecret : $providedSecret;
        if (strlen($initialSecret) < 8) {
            throw new ApiException(
                'Initial administrator password must be at least 8 characters.',
                400,
                'ADMIN_SETUP_REQUIRED'
            );
        }

        // Consume one-time setup token & persist hashed administrator password atomically
        $this->writeMetaValue(self::META_CONSUMED_SETUP_TOKEN_HASH_KEY, $expectedTokenHash);
        $this->writeMetaValue(
            self::META_ADMIN_SECRET_HASH_KEY,
            password_hash($initialSecret, PASSWORD_DEFAULT)
        );
    }

    /**
     * P1-03 (v0.4.3): Classifies SQLite `meta.network_routing_config` strictly into:
     *   - `absent`   : No DB override saved
     *   - `valid`    : Strictly schema-verified policy
     *   - `corrupt`  : Broken JSON, unknown mode, invalid URIs, or inconsistent TURN/closed constraints
     *   - `io_error` : SQLite read failure
     *
     * @return array{state: string, config?: array<string, mixed>, error?: string}
     */
    private function inspectDbNetworkConfig(): array
    {
        try {
            $stmt = $this->pdo->prepare('SELECT value FROM meta WHERE key = :k');
            $stmt->execute([':k' => self::META_NETWORK_CONFIG_KEY]);
            $rawDb = $stmt->fetchColumn();
            $stmt->closeCursor();
        } catch (Throwable $e) {
            return [
                'state' => 'io_error',
                'error' => 'Database read failed while loading network policy: ' . $e->getMessage(),
            ];
        }

        if ($rawDb === false || $rawDb === null) {
            return ['state' => 'absent'];
        }
        if (!is_string($rawDb) || trim($rawDb) === '') {
            return ['state' => 'corrupt', 'error' => 'Stored network_routing_config is empty.'];
        }

        try {
            $decoded = json_decode($rawDb, true, 16, JSON_THROW_ON_ERROR);
        } catch (JsonException $e) {
            return ['state' => 'corrupt', 'error' => 'Corrupted JSON in network_routing_config: ' . $e->getMessage()];
        }

        if (!is_array($decoded) || array_is_list($decoded)) {
            return ['state' => 'corrupt', 'error' => 'network_routing_config JSON root must be an object.'];
        }

        // P1-01 (v0.4.5): Strict required-key and exact-type validation on ALL security-critical fields.
        // Missing keys, null values, or wrong types NEVER silently relax relay/closed restrictions!
        if (!array_key_exists('mode', $decoded) || !is_string($decoded['mode']) || !in_array($decoded['mode'], ['standard', 'private', 'closed'], true)) {
            return ['state' => 'corrupt', 'error' => 'Missing or invalid mode in stored network_routing_config.'];
        }
        $mode = $decoded['mode'];

        if (!array_key_exists('force_turn_relay', $decoded) || !is_bool($decoded['force_turn_relay'])) {
            return ['state' => 'corrupt', 'error' => 'Missing, null, or non-boolean force_turn_relay in stored network_routing_config.'];
        }
        $forceTurnRelay = $decoded['force_turn_relay'];

        if (!array_key_exists('turn_enabled', $decoded) || !is_bool($decoded['turn_enabled'])) {
            return ['state' => 'corrupt', 'error' => 'Missing, null, or non-boolean turn_enabled in stored network_routing_config.'];
        }
        $turnEnabled = $decoded['turn_enabled'];

        if (!array_key_exists('stun_urls', $decoded) || !is_array($decoded['stun_urls']) || !array_is_list($decoded['stun_urls'])) {
            return ['state' => 'corrupt', 'error' => 'Missing or invalid stun_urls list in stored network_routing_config.'];
        }
        if (!array_key_exists('turn_urls', $decoded) || !is_array($decoded['turn_urls']) || !array_is_list($decoded['turn_urls'])) {
            return ['state' => 'corrupt', 'error' => 'Missing or invalid turn_urls list in stored network_routing_config.'];
        }

        if (!array_key_exists('turn_ttl_sec', $decoded) || !is_int($decoded['turn_ttl_sec']) || $decoded['turn_ttl_sec'] < 60 || $decoded['turn_ttl_sec'] > 86400) {
            return ['state' => 'corrupt', 'error' => 'Missing or out-of-range integer turn_ttl_sec (60..86400) in stored network_routing_config.'];
        }
        $turnTtl = $decoded['turn_ttl_sec'];

        if (!array_key_exists('turn_shared_secret', $decoded) || !is_string($decoded['turn_shared_secret'])) {
            return ['state' => 'corrupt', 'error' => 'Missing or non-string turn_shared_secret in stored network_routing_config.'];
        }
        $turnSecret = $decoded['turn_shared_secret'];

        // Explicit schema_version & policy_version validation (safe migration for legacy v0.4.0-v0.4.2 rows)
        $schemaVersion = 1;
        if (array_key_exists('schema_version', $decoded)) {
            if (!is_int($decoded['schema_version']) || $decoded['schema_version'] < 1 || $decoded['schema_version'] > self::NETWORK_CONFIG_SCHEMA_VERSION) {
                return ['state' => 'corrupt', 'error' => 'Unsupported or invalid schema_version in stored network_routing_config.'];
            }
            $schemaVersion = $decoded['schema_version'];
        }

        if (array_key_exists('policy_version', $decoded)) {
            if (!is_int($decoded['policy_version']) || $decoded['policy_version'] < 1) {
                return ['state' => 'corrupt', 'error' => 'Invalid policy_version (must be positive integer) in stored network_routing_config.'];
            }
            $policyVersion = $decoded['policy_version'];
        } elseif ($schemaVersion >= 2) {
            return ['state' => 'corrupt', 'error' => 'Missing required policy_version for schema_version >= 2.'];
        } elseif (array_key_exists('updated_at', $decoded) && is_int($decoded['updated_at'])) {
            // Explicit legacy v0.4.0-v0.4.2 schema migration (all 7 required fields already verified above)
            $policyVersion = 1;
        } else {
            return ['state' => 'corrupt', 'error' => 'Missing required policy_version in stored network_routing_config.'];
        }

        try {
            $stunUrls = $this->sanitizeIceUrlList($decoded['stun_urls'], ['stun', 'stuns'], 'STUN', true);
            $turnUrls = $this->sanitizeIceUrlList($decoded['turn_urls'], ['turn', 'turns'], 'TURN', true);
        } catch (ApiException $e) {
            return ['state' => 'corrupt', 'error' => 'Invalid ICE URI in stored network_routing_config: ' . $e->getMessage()];
        }

        if ($mode === 'closed' && $stunUrls !== []) {
            return ['state' => 'corrupt', 'error' => 'Closed mode policy in DB illegally contains STUN URLs.'];
        }
        if ($mode !== 'closed' && $forceTurnRelay) {
            return ['state' => 'corrupt', 'error' => 'force_turn_relay is only valid in closed mode.'];
        }
        if ($mode === 'private') {
            foreach ($stunUrls as $u) {
                if ($this->isExternalPublicStunUrl($u)) {
                    return ['state' => 'corrupt', 'error' => 'Private mode policy in DB contains forbidden public STUN URL.'];
                }
            }
            if ($stunUrls === [] && (!$turnEnabled || $turnUrls === [])) {
                return ['state' => 'corrupt', 'error' => 'Private mode policy in DB has neither self-hosted STUN nor TURN.'];
            }
        }
        if ($forceTurnRelay && (!$turnEnabled || $turnUrls === [])) {
            return ['state' => 'corrupt', 'error' => 'Forced TURN relay in DB lacks enabled TURN URLs.'];
        }
        if ($turnEnabled && ($turnUrls === [] || strlen($turnSecret) < 24)) {
            return ['state' => 'corrupt', 'error' => 'Enabled TURN policy in DB lacks valid URLs or 24+ char shared_secret.'];
        }

        return [
            'state'  => 'valid',
            'config' => [
                'mode'               => $mode,
                'stun_urls'          => $stunUrls,
                'turn_enabled'       => $turnEnabled,
                'turn_urls'          => $turnUrls,
                'turn_shared_secret' => $turnSecret,
                'turn_ttl_sec'       => $turnTtl,
                'force_turn_relay'   => $forceTurnRelay,
                'policy_version'     => $policyVersion,
                'source'             => 'database',
                'static_extra_ice'   => [],
            ],
        ];
    }

    /**
     * P1-02 & P1-03 (v0.4.3): Strictly resolves active network policy with fail-closed guarantees:
     *   - When `allow_ui_network_config === false`, ignores SQLite DB completely and uses `config.php` ONLY!
     *   - When `allow_ui_network_config !== false`, inspects DB: `corrupt` or `io_error` throws 503 fail-closed
     *     (NEVER falls back to Google STUN / Standard mode!).
     *
     * @return array<string, mixed>
     */
    private function resolveNetworkConfigStrict(): array
    {
        $allowUiConfig = ($this->config['allow_ui_network_config'] ?? true) !== false;

        if ($allowUiConfig) {
            $dbState = $this->inspectDbNetworkConfig();
            if ($dbState['state'] === 'valid' && isset($dbState['config'])) {
                return $dbState['config'];
            }
            if ($dbState['state'] === 'corrupt') {
                throw new ApiException(
                    ($dbState['error'] ?? 'Stored network routing policy is corrupted.') . ' Administrator recovery required.',
                    503,
                    'NETWORK_POLICY_CORRUPT'
                );
            }
            if ($dbState['state'] === 'io_error') {
                throw new ApiException(
                    $dbState['error'] ?? 'Failed to read network routing policy from database.',
                    503,
                    'NETWORK_POLICY_IO_ERROR'
                );
            }
        }

        return $this->resolveNetworkConfigFromPhpConfig();
    }

    /**
     * P1-01 (v0.4.5): Strictly validates config.php policy fields as well so invalid types or
     * contradictory force_turn_relay settings fail closed with 503 instead of relaxing restrictions.
     *
     * @return array<string, mixed>
     */
    private function resolveNetworkConfigFromPhpConfig(): array
    {
        if (array_key_exists('ice_servers', $this->config) && $this->config['ice_servers'] !== null && !is_array($this->config['ice_servers'])) {
            throw new ApiException('Invalid ice_servers type in config.php (expected array or null).', 503, 'NETWORK_POLICY_CORRUPT');
        }
        $rawIce = is_array($this->config['ice_servers'] ?? null) ? $this->config['ice_servers'] : [];

        $allConfigStunUrls = [];
        $staticExtraIce = [];
        foreach ($rawIce as $entry) {
            if (!is_array($entry) || !array_key_exists('urls', $entry)) {
                throw new ApiException('Invalid entry in config.php ice_servers (expected array with urls).', 503, 'NETWORK_POLICY_CORRUPT');
            }
            if (is_string($entry['urls'])) {
                $uList = [$entry['urls']];
            } elseif (is_array($entry['urls']) && array_is_list($entry['urls'])) {
                $uList = $entry['urls'];
            } else {
                throw new ApiException('Invalid urls field inside config.php ice_servers (expected string or list of strings).', 503, 'NETWORK_POLICY_CORRUPT');
            }
            if (array_key_exists('username', $entry) && !is_string($entry['username'])) {
                throw new ApiException('Invalid username type inside config.php ice_servers.', 503, 'NETWORK_POLICY_CORRUPT');
            }
            if (array_key_exists('credential', $entry) && !is_string($entry['credential'])) {
                throw new ApiException('Invalid credential type inside config.php ice_servers.', 503, 'NETWORK_POLICY_CORRUPT');
            }
            if (array_key_exists('credentialType', $entry)) {
                if (!is_string($entry['credentialType']) || $entry['credentialType'] !== 'password') {
                    throw new ApiException(
                        'Invalid credentialType inside config.php ice_servers (only "password" is supported).',
                        503,
                        'NETWORK_POLICY_CORRUPT'
                    );
                }
            }

            $entryNonStuns = [];
            foreach ($uList as $u) {
                if (!is_string($u) || trim($u) === '') {
                    throw new ApiException('Invalid empty or non-string URL inside config.php ice_servers.', 503, 'NETWORK_POLICY_CORRUPT');
                }
                $trimmed = trim($u);
                try {
                    if (preg_match('/^stuns?:/i', $trimmed) === 1) {
                        $this->parseAndValidateIceUri($trimmed, ['stun', 'stuns'], 'STUN');
                        $allConfigStunUrls[] = $trimmed;
                    } else {
                        $this->parseAndValidateIceUri($trimmed, ['turn', 'turns'], 'TURN');
                        $entryNonStuns[] = $trimmed;
                    }
                } catch (ApiException $e) {
                    throw new ApiException('Invalid ICE URI in config.php ice_servers: ' . $e->getMessage(), 503, 'NETWORK_POLICY_CORRUPT');
                }
            }
            if ($entryNonStuns !== []) {
                // P2-05 (v0.4.12): Static TURN entries in config.php MUST include valid non-empty
                // username and credential so browsers never fail PeerConnection creation or bypass relay!
                $staticUser = array_key_exists('username', $entry) ? trim((string) $entry['username']) : '';
                $staticCred = array_key_exists('credential', $entry) ? trim((string) $entry['credential']) : '';
                if ($staticUser === '' || $staticCred === '') {
                    throw new ApiException(
                        'Static TURN entry in config.php ice_servers requires non-empty string username and credential.',
                        503,
                        'NETWORK_POLICY_CORRUPT'
                    );
                }
                if (
                    strlen($staticUser) > 512
                    || strlen($staticCred) > 512
                    || preg_match('/[\x00-\x1F\x7F]/', $staticUser) === 1
                    || preg_match('/[\x00-\x1F\x7F]/', $staticCred) === 1
                ) {
                    throw new ApiException(
                        'Static TURN username/credential in config.php ice_servers contains invalid control characters or exceeds length limit.',
                        503,
                        'NETWORK_POLICY_CORRUPT'
                    );
                }
                $copy = [
                    'urls'       => $entryNonStuns,
                    'username'   => $staticUser,
                    'credential' => $staticCred,
                ];
                if (array_key_exists('credentialType', $entry)) {
                    $copy['credentialType'] = $entry['credentialType'];
                }
                $staticExtraIce[] = $copy;
            }
        }
        $allConfigStunUrls = array_values(array_unique($allConfigStunUrls));

        if (array_key_exists('turn', $this->config) && !is_array($this->config['turn'])) {
            throw new ApiException('Invalid turn configuration type in config.php (expected array).', 503, 'NETWORK_POLICY_CORRUPT');
        }
        $turn = is_array($this->config['turn'] ?? null) ? $this->config['turn'] : [];
        if (array_key_exists('enabled', $turn) && !is_bool($turn['enabled'])) {
            throw new ApiException('Invalid turn.enabled type in config.php (expected boolean).', 503, 'NETWORK_POLICY_CORRUPT');
        }
        $turnEnabled = (bool) ($turn['enabled'] ?? false);

        if (array_key_exists('ttl_sec', $turn)) {
            if (!is_int($turn['ttl_sec']) || $turn['ttl_sec'] < 60 || $turn['ttl_sec'] > 86400) {
                throw new ApiException('Invalid turn.ttl_sec in config.php (expected integer 60..86400).', 503, 'NETWORK_POLICY_CORRUPT');
            }
            $turnTtl = $turn['ttl_sec'];
        } else {
            $turnTtl = 600;
        }

        // P2-05 (v0.4.9): Strictly validate config.php turn.urls using the SAME validator as DB & UI!
        $turnUrls = [];
        if (array_key_exists('urls', $turn)) {
            if (!is_array($turn['urls']) || !array_is_list($turn['urls'])) {
                throw new ApiException('Invalid turn.urls type in config.php (expected list of TURN URL strings).', 503, 'NETWORK_POLICY_CORRUPT');
            }
            try {
                $turnUrls = $this->sanitizeIceUrlList($turn['urls'], ['turn', 'turns'], 'TURN', true);
            } catch (ApiException $e) {
                throw new ApiException('Invalid turn.urls entry in config.php: ' . $e->getMessage(), 503, 'NETWORK_POLICY_CORRUPT');
            }
        }

        if (array_key_exists('shared_secret', $turn) && !is_string($turn['shared_secret'])) {
            throw new ApiException('Invalid turn.shared_secret type in config.php (expected string).', 503, 'NETWORK_POLICY_CORRUPT');
        }
        $turnSecret = (string) ($turn['shared_secret'] ?? '');

        if ($turnEnabled) {
            if ($turnUrls === []) {
                throw new ApiException('Enabled TURN in config.php requires at least one valid TURN URL.', 503, 'NETWORK_POLICY_CORRUPT');
            }
            if (strlen($turnSecret) < 24) {
                throw new ApiException('Enabled TURN in config.php requires shared_secret of at least 24 characters.', 503, 'NETWORK_POLICY_CORRUPT');
            }
        }

        if (array_key_exists('network_mode', $this->config) && !is_string($this->config['network_mode'])) {
            throw new ApiException('Invalid network_mode type in config.php (expected string).', 503, 'NETWORK_POLICY_CORRUPT');
        }
        $explicitMode = strtolower(trim((string) ($this->config['network_mode'] ?? '')));
        if ($explicitMode !== '' && !in_array($explicitMode, ['standard', 'private', 'closed'], true)) {
            throw new ApiException(
                sprintf('Invalid network_mode "%s" in config.php. Expected standard, private, or closed.', $explicitMode),
                503,
                'NETWORK_POLICY_CORRUPT'
            );
        }

        if (array_key_exists('force_turn_relay', $this->config) && !is_bool($this->config['force_turn_relay'])) {
            throw new ApiException('Invalid force_turn_relay type in config.php (expected boolean).', 503, 'NETWORK_POLICY_CORRUPT');
        }
        $forceTurnRelay = (bool) ($this->config['force_turn_relay'] ?? false);

        $hasExternalStun = false;
        foreach ($allConfigStunUrls as $u) {
            if ($this->isExternalPublicStunUrl($u)) {
                $hasExternalStun = true;
                break;
            }
        }

        if ($explicitMode === 'closed') {
            $mode = 'closed';
        } elseif ($explicitMode === 'private') {
            if ($hasExternalStun) {
                throw new ApiException(
                    'Private mode in config.php cannot include external public STUN servers.',
                    503,
                    'NETWORK_POLICY_CORRUPT'
                );
            }
            if ($allConfigStunUrls === [] && !$turnEnabled && $staticExtraIce === []) {
                throw new ApiException(
                    'Private mode in config.php requires at least one self-hosted STUN or TURN server.',
                    503,
                    'NETWORK_POLICY_CORRUPT'
                );
            }
            $mode = 'private';
        } elseif ($explicitMode === 'standard') {
            if ($allConfigStunUrls === [] && $staticExtraIce === [] && !$turnEnabled) {
                $mode = 'closed';
            } elseif (!$hasExternalStun && ($allConfigStunUrls !== [] || $turnEnabled || $staticExtraIce !== [])) {
                $mode = 'private';
            } else {
                $mode = 'standard';
            }
        } elseif ($allConfigStunUrls === [] && $staticExtraIce === [] && !$turnEnabled) {
            $mode = 'closed';
        } elseif (!$hasExternalStun && ($allConfigStunUrls !== [] || $turnEnabled || $staticExtraIce !== [])) {
            $mode = 'private';
        } else {
            $mode = 'standard';
        }

        if ($forceTurnRelay) {
            if ($explicitMode !== '' && $explicitMode !== 'closed') {
                throw new ApiException(
                    'force_turn_relay=true in config.php is only valid when network_mode is closed.',
                    503,
                    'NETWORK_POLICY_CORRUPT'
                );
            }
            $mode = 'closed';
            $hasTurnServer = ($turnEnabled && $turnUrls !== []) || $staticExtraIce !== [];
            if (!$hasTurnServer) {
                throw new ApiException(
                    'force_turn_relay=true in config.php requires at least one configured TURN server.',
                    503,
                    'NETWORK_POLICY_CORRUPT'
                );
            }
        }

        $customStunUrls = array_values(array_filter(
            $allConfigStunUrls,
            fn (string $u): bool => !$this->isExternalPublicStunUrl($u)
        ));
        if ($mode === 'closed') {
            $customStunUrls = [];
        }

        return [
            'mode'               => $mode,
            'stun_urls'          => $customStunUrls,
            'turn_enabled'       => $turnEnabled,
            'turn_urls'          => $turnUrls,
            'turn_shared_secret' => $turnSecret,
            'turn_ttl_sec'       => $turnTtl,
            'force_turn_relay'   => $mode === 'closed' && $forceTurnRelay,
            'policy_version'     => 0,
            'source'             => 'config',
            'static_extra_ice'   => $staticExtraIce,
        ];
    }

    private function getOrCreatePolicyRevisionSalt(): string
    {
        $existing = $this->tryReadMetaValue(self::META_POLICY_REVISION_SALT_KEY);
        if ($existing !== null && strlen($existing) >= 32) {
            return $existing;
        }
        $generated = bin2hex(random_bytes(32));
        try {
            $stmt = $this->pdo->prepare(
                'INSERT OR IGNORE INTO meta (key, value) VALUES (:k, :v)'
            );
            $stmt->execute([':k' => self::META_POLICY_REVISION_SALT_KEY, ':v' => $generated]);
            $stored = $this->tryReadMetaValue(self::META_POLICY_REVISION_SALT_KEY);
            if ($stored !== null && strlen($stored) >= 32) {
                return $stored;
            }
        } catch (Throwable) {
            // Fall back to process-local generated salt if DB is read-only
        }
        return $generated;
    }

    /**
     * P2-01 (v0.4.5): Fingerprints the COMPLETE effective ICE configuration—including static_extra_ice
     * entries and keyed HMAC digests of TURN secrets/credentials—using a server-only random salt so
     * any TURN/STUN/credential change is immediately detected without exposing secret material.
     *
     * @param array<string, mixed> $resolved
     */
    private function computePolicyRevision(array $resolved): string
    {
        $salt = $this->getOrCreatePolicyRevisionSalt();
        $source = (string) ($resolved['source'] ?? 'config');
        $ver = (int) ($resolved['policy_version'] ?? 0);

        $staticExtraNorm = [];
        $secretMaterial = [
            'turn_shared_secret' => (string) ($resolved['turn_shared_secret'] ?? ''),
            'static_creds'       => [],
        ];
        $rawStatic = is_array($resolved['static_extra_ice'] ?? null) ? $resolved['static_extra_ice'] : [];
        foreach ($rawStatic as $entry) {
            if (!is_array($entry)) {
                continue;
            }
            $urls = isset($entry['urls'])
                ? array_values(array_map('strval', is_array($entry['urls']) ? $entry['urls'] : [$entry['urls']]))
                : [];
            $staticExtraNorm[] = [
                'urls'            => $urls,
                'credential_type' => isset($entry['credentialType']) ? (string) $entry['credentialType'] : '',
            ];
            $secretMaterial['static_creds'][] = [
                'urls'       => $urls,
                'username'   => isset($entry['username']) ? (string) $entry['username'] : '',
                'credential' => isset($entry['credential']) ? (string) $entry['credential'] : '',
            ];
        }

        $secretHmac = hash_hmac(
            'sha256',
            (string) json_encode($secretMaterial, JSON_UNESCAPED_SLASHES),
            $salt
        );

        $fingerprintInput = json_encode([
            'source'           => $source,
            'policy_version'   => $ver,
            'mode'             => (string) $resolved['mode'],
            'force_turn_relay' => (bool) $resolved['force_turn_relay'],
            'stun_urls'        => array_values((array) $resolved['stun_urls']),
            'turn_enabled'     => (bool) $resolved['turn_enabled'],
            'turn_urls'        => array_values((array) $resolved['turn_urls']),
            'turn_ttl_sec'     => (int) $resolved['turn_ttl_sec'],
            'static_extra_ice' => $staticExtraNorm,
            'secret_hmac'      => $secretHmac,
        ], JSON_UNESCAPED_SLASHES);

        $hash = substr(hash_hmac('sha256', (string) $fingerprintInput, $salt), 0, 12);
        return ($source === 'database' ? 'db-v' . $ver : 'cfg') . '-' . $hash;
    }

    private function getActivePolicyRevision(): string
    {
        return $this->computePolicyRevision($this->resolveNetworkConfigStrict());
    }

    /**
     * @param array<string, mixed> $resolved
     * @return array<string, mixed>
     */
    private function formatNetworkPolicyPublic(array $resolved, int $now): array
    {
        $mode = (string) $resolved['mode'];
        $forceRelay = (bool) $resolved['force_turn_relay'];
        $turnEnabled = (bool) $resolved['turn_enabled'];
        $stunUrls = array_values((array) $resolved['stun_urls']);
        $turnUrls = array_values((array) $resolved['turn_urls']);
        $staticExtraIce = is_array($resolved['static_extra_ice'] ?? null) ? $resolved['static_extra_ice'] : [];
        $hasTurnServer = ($turnEnabled && $turnUrls !== []) || $staticExtraIce !== [];
        $externalStunUsed = $mode === 'standard';
        $externalStunUrls = $externalStunUsed ? [self::DEFAULT_GOOGLE_STUN_URL] : [];

        $iceTransportPolicy = ($mode === 'closed' && $forceRelay) ? 'relay' : 'all';

        $stunRoute = $mode === 'standard'
            ? 'google'
            : ($mode === 'private' && $stunUrls !== [] ? 'self_hosted' : 'disabled');
        $mediaRoute = $iceTransportPolicy === 'relay'
            ? 'turn_relay_forced'
            : ($hasTurnServer ? 'p2p_with_turn' : 'p2p_direct');

        $adminStatus = $this->getAdminStatusPublic();
        $policyRevision = $this->computePolicyRevision($resolved);

        return [
            'ok'                      => true,
            'mode'                    => $mode,
            'policy_revision'         => $policyRevision,
            'ice_transport_policy'    => $iceTransportPolicy,
            'force_turn_relay'        => $forceRelay,
            'external_stun_used'      => $externalStunUsed,
            'external_stun_urls'      => $externalStunUrls,
            'stun_urls'               => $stunUrls,
            'turn_enabled'            => $turnEnabled,
            'turn_urls'               => $turnUrls,
            'turn_ttl_sec'            => (int) $resolved['turn_ttl_sec'],
            'turn_secret_configured'  => strlen((string) $resolved['turn_shared_secret']) >= 24,
            'source'                  => (string) $resolved['source'],
            'ui_editable'             => (bool) $adminStatus['ui_editable'],
            'ui_disabled_reason'      => $adminStatus['ui_disabled_reason'],
            'admin_configured'        => (bool) $adminStatus['admin_configured'],
            'admin_managed_by_config' => (bool) $adminStatus['admin_managed_by_config'],
            'admin_setup_available'   => (bool) $adminStatus['admin_setup_available'],
            'summary'                 => [
                'signaling' => 'self_hosted',
                'stun'      => $stunRoute,
                'media'     => $mediaRoute,
            ],
            'server_time'             => $now,
        ];
    }

    /**
     * Builds authoritative ICE servers, `ice_transport_policy`, `policy_revision`, and `turn_expires_at`.
     *
     * @return array{
     *   ice_servers: array<int, array<string, mixed>>,
     *   ice_transport_policy: string,
     *   policy_revision: string,
     *   turn_expires_at: ?int,
     *   network_policy: array<string, mixed>
     * }
     */
    private function buildIceConfig(string $peerId, int $now): array
    {
        $resolved = $this->resolveNetworkConfigStrict();
        $mode = (string) $resolved['mode'];
        $forceRelay = (bool) $resolved['force_turn_relay'];
        $turnEnabled = (bool) $resolved['turn_enabled'];
        $stunUrls = array_values((array) $resolved['stun_urls']);
        $turnUrls = array_values((array) $resolved['turn_urls']);
        $secret = (string) $resolved['turn_shared_secret'];
        $ttl = max(60, (int) $resolved['turn_ttl_sec']);
        $staticExtraIce = is_array($resolved['static_extra_ice'] ?? null) ? $resolved['static_extra_ice'] : [];

        $servers = [];

        if ($mode === 'standard') {
            $standardStuns = [self::DEFAULT_GOOGLE_STUN_URL];
            foreach ($stunUrls as $u) {
                if (!in_array($u, $standardStuns, true)) {
                    $standardStuns[] = $u;
                }
            }
            $servers[] = ['urls' => $standardStuns];
        } elseif ($mode === 'private') {
            $privateStuns = array_values(array_filter(
                $stunUrls,
                fn (string $u): bool => !$this->isExternalPublicStunUrl($u)
            ));
            if ($privateStuns !== []) {
                $servers[] = ['urls' => $privateStuns];
            }
        }

        // Preserve any static non-STUN entries from config.php unless overridden in DB
        if (($resolved['source'] ?? '') === 'config' && $staticExtraIce !== []) {
            foreach ($staticExtraIce as $extra) {
                $servers[] = $extra;
            }
        }

        $iceTransportPolicy = 'all';
        $turnExpiresAt = null;
        if ($turnEnabled && $turnUrls !== []) {
            if (strlen($secret) < 24) {
                throw new ApiException(
                    'TURN shared_secret must contain at least 24 characters',
                    500,
                    'CONFIG_ERROR'
                );
            }
            $expires = $now + $ttl;
            $turnExpiresAt = $expires;
            $safePeer = preg_replace('/[^A-Za-z0-9._-]/', '_', substr($peerId, 0, 80)) ?: 'meetdx';
            $username = $expires . ':' . $safePeer;
            $credential = base64_encode(hash_hmac('sha1', $username, $secret, true));

            $servers[] = [
                'urls'       => $turnUrls,
                'username'   => $username,
                'credential' => $credential,
            ];
        }

        if ($mode === 'closed' && $forceRelay) {
            $hasAuthenticatedTurn = false;
            foreach ($servers as $srv) {
                $srvUrls = is_array($srv['urls'] ?? null) ? $srv['urls'] : [];
                $hasTurnUrl = false;
                foreach ($srvUrls as $u) {
                    if (is_string($u) && preg_match('/^turns?:/i', $u) === 1) {
                        $hasTurnUrl = true;
                        break;
                    }
                }
                if (
                    $hasTurnUrl
                    && is_string($srv['username'] ?? null) && trim($srv['username']) !== ''
                    && is_string($srv['credential'] ?? null) && trim($srv['credential']) !== ''
                ) {
                    $hasAuthenticatedTurn = true;
                    break;
                }
            }
            if (!$hasAuthenticatedTurn) {
                throw new ApiException(
                    'Closed Intranet forced TURN relay requires at least one authenticated TURN server.',
                    503,
                    'NETWORK_POLICY_CORRUPT'
                );
            }
            $iceTransportPolicy = 'relay';
        }

        $publicPolicy = $this->formatNetworkPolicyPublic($resolved, $now);

        return [
            'ice_servers'          => $servers,
            'ice_transport_policy' => $iceTransportPolicy,
            'policy_revision'      => (string) $publicPolicy['policy_revision'],
            'turn_expires_at'      => $turnExpiresAt,
            'network_policy'       => $publicPolicy,
        ];
    }

    /**
     * Validates a STUN/TURN URI per RFC 7064 / RFC 7065 and returns its normalized host.
     *
     * @param array<int, string> $allowedSchemes
     */
    private function parseAndValidateIceUri(string $uri, array $allowedSchemes, string $label): string
    {
        if (strlen($uri) > 256 || preg_match('/[\x00-\x20\x7F]/', $uri) === 1) {
            throw new ApiException(
                sprintf('Invalid %s URL syntax: %s', $label, $uri),
                400,
                'INVALID_NETWORK_CONFIG'
            );
        }

        $schemeRegex = implode('|', $allowedSchemes);
        $pattern = '/^(' . $schemeRegex . '):(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?(?:\?(transport=(?:udp|tcp)))?$/i';
        if (preg_match($pattern, $uri, $m) !== 1) {
            throw new ApiException(
                sprintf('Invalid %s URL (%s). Example: %s:host.example.com:3478', $label, $uri, $allowedSchemes[0]),
                400,
                'INVALID_NETWORK_CONFIG'
            );
        }

        $scheme = strtolower($m[1]);
        $host = strtolower($m[2]);
        $portStr = $m[3] ?? '';
        $query = $m[4] ?? '';

        if ($portStr !== '') {
            $port = (int) $portStr;
            if ($port < 1 || $port > 65535) {
                throw new ApiException(
                    sprintf('Invalid port in %s URL: %s', $label, $uri),
                    400,
                    'INVALID_NETWORK_CONFIG'
                );
            }
        }

        if ($query !== '' && ($scheme === 'stun' || $scheme === 'stuns')) {
            throw new ApiException(
                sprintf('STUN URL does not accept ?transport= query parameter: %s', $uri),
                400,
                'INVALID_NETWORK_CONFIG'
            );
        }

        return trim($host, '[]');
    }

    /**
     * @param mixed $raw
     * @param array<int, string> $allowedSchemes
     * @return array<int, string>
     */
    private function sanitizeIceUrlList(
        mixed $raw,
        array $allowedSchemes,
        string $label,
        bool $strictArrayElements = false
    ): array {
        $items = [];
        if (is_string($raw)) {
            if ($strictArrayElements) {
                throw new ApiException(sprintf('%s URLs must be a list of strings.', $label), 400, 'INVALID_NETWORK_CONFIG');
            }
            $items = preg_split('/[\r\n,]+/', $raw) ?: [];
        } elseif (is_array($raw)) {
            $items = $raw;
        } elseif ($strictArrayElements) {
            throw new ApiException(sprintf('%s URLs must be a list of strings.', $label), 400, 'INVALID_NETWORK_CONFIG');
        }
        $clean = [];
        foreach ($items as $item) {
            if (!is_string($item)) {
                if ($strictArrayElements) {
                    throw new ApiException(sprintf('Non-string element in %s URLs list.', $label), 400, 'INVALID_NETWORK_CONFIG');
                }
                continue;
            }
            $u = trim($item);
            if ($u === '') {
                if ($strictArrayElements) {
                    throw new ApiException(sprintf('Empty string element in %s URLs list.', $label), 400, 'INVALID_NETWORK_CONFIG');
                }
                continue;
            }
            $this->parseAndValidateIceUri($u, $allowedSchemes, $label);
            if (!in_array($u, $clean, true)) {
                $clean[] = $u;
            }
            if (count($clean) > 10) {
                throw new ApiException(
                    sprintf('Too many %s URLs (max 10).', $label),
                    400,
                    'INVALID_NETWORK_CONFIG'
                );
            }
        }
        return $clean;
    }

    private function extractIceHost(string $url): string
    {
        if (preg_match('/^(?:stuns?|turns?):(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)/i', trim($url), $m) === 1) {
            return strtolower(trim($m[1], '[]'));
        }
        return '';
    }

    private function isExternalPublicStunUrl(string $url): bool
    {
        $host = $this->extractIceHost($url);
        if ($host === '') {
            return false;
        }
        $publicDomains = [
            'google.com',
            'cloudflare.com',
            'stunprotocol.org',
            'twilio.com',
            'mozilla.com',
            'nextcloud.com',
            'sipgate.net',
        ];
        foreach ($publicDomains as $domain) {
            if ($host === $domain || str_ends_with($host, '.' . $domain)) {
                return true;
            }
        }
        return false;
    }

    private function readMetaValue(string $key): ?string
    {
        $stmt = $this->pdo->prepare('SELECT value FROM meta WHERE key = :k');
        $stmt->execute([':k' => $key]);
        $val = $stmt->fetchColumn();
        $stmt->closeCursor();
        return is_string($val) ? $val : null;
    }

    private function tryReadMetaValue(string $key): ?string
    {
        try {
            return $this->readMetaValue($key);
        } catch (Throwable) {
            return null;
        }
    }

    private function writeMetaValue(string $key, string $value): void
    {
        $stmt = $this->pdo->prepare(
            'INSERT INTO meta (key, value) VALUES (:k, :v) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );
        $stmt->execute([':k' => $key, ':v' => $value]);
    }

    private function deleteMetaValue(string $key): void
    {
        $stmt = $this->pdo->prepare('DELETE FROM meta WHERE key = :k');
        $stmt->execute([':k' => $key]);
    }

    /**
     * @return array<string, mixed>
     */
    private function authenticatePeer(string $roomId, string $peerId, string $token, ?int $now = null): array
    {
        $now ??= time();
        if ($peerId === '' || $token === '') {
            throw new ApiException('Authentication required', 401, 'UNAUTHORIZED');
        }

        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT peer_id, room_id, display_name, role, token_hash,
                   audio_moderation_state, audio_mute_epoch, unmute_request_epoch, camera_request_epoch,
                   camera_allowed, camera_enable_requested,
                   screen_share_allowed, chat_allowed,
                   recording_allowed, annotation_allowed, is_recording,
                   unmute_request_pending, screen_share_request_pending,
                   pending_host_recovery_token, client_mc_version,
                   peer_policy_revision, joined_at, last_seen_at
            FROM peers
            WHERE room_id = :room_id AND peer_id = :peer_id
        SQL);
        $stmt->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
        $peer = $stmt->fetch();
        $stmt->closeCursor();

        if ($peer === false) {
            $roomStmt = $this->pdo->prepare('SELECT room_id, title, meeting_status FROM rooms WHERE room_id = :room_id');
            $roomStmt->execute([':room_id' => $roomId]);
            $roomRow = $roomStmt->fetch();
            $roomStmt->closeCursor();
            if ($roomRow === false) {
                throw new ApiException('Room no longer exists', 404, 'ROOM_NOT_FOUND');
            }
            if (((string) ($roomRow['meeting_status'] ?? 'active')) === 'ended') {
                throw new ApiException('Meeting has been ended by host', 410, 'MEETING_ENDED');
            }

            $tokenHash = hash('sha256', $token);
            $revStmt = $this->pdo->prepare(<<<'SQL'
                SELECT reason, waiting_request_id, waiting_token_plain, expires_at
                FROM peer_revocations
                WHERE token_hash = :th AND room_id = :room_id AND peer_id = :pid
            SQL);
            $revStmt->execute([':th' => $tokenHash, ':room_id' => $roomId, ':pid' => $peerId]);
            $revRow = $revStmt->fetch();
            $revStmt->closeCursor();
            if ($revRow !== false && (int) $revRow['expires_at'] >= $now) {
                // P2-04 (v0.6.4): Keep handoff idempotently re-fetchable across concurrent APIs / lost HTTP
                // responses until client confirms receipt via waiting_status / ack_waiting_handoff (or 5m TTL).
                if (((string) $revRow['reason']) === 'MOVED_TO_WAITING_ROOM') {
                    throw new ApiException(
                        'Host moved you to the waiting room',
                        401,
                        'MOVED_TO_WAITING_ROOM',
                        [
                            'room_id'       => $roomId,
                            'title'         => (string) $roomRow['title'],
                            'request_id'    => (string) $revRow['waiting_request_id'],
                            'waiting_token' => (string) $revRow['waiting_token_plain'],
                        ]
                    );
                }
                if (((string) $revRow['reason']) === 'CLIENT_UPGRADE_REQUIRED') {
                    throw new ApiException(
                        'Meeting security settings were tightened and require MeetDX v0.7.0 or newer. Please upgrade and rejoin.',
                        426,
                        'CLIENT_UPGRADE_REQUIRED',
                        ['required_meeting_control_version' => self::MEETING_CONTROL_PROTOCOL_VERSION]
                    );
                }
            }

            throw new ApiException(
                'You were removed from the room or your session expired',
                401,
                'PEER_NOT_FOUND'
            );
        }

        if (!hash_equals((string) $peer['token_hash'], hash('sha256', $token))) {
            throw new ApiException('Invalid peer credentials', 401, 'UNAUTHORIZED');
        }

        return $peer;
    }

    /**
     * @return array<string, mixed>
     */
    private function fetchRoomOrFail(string $roomId): array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM rooms WHERE room_id = :room_id');
        $stmt->execute([':room_id' => $roomId]);
        $room = $stmt->fetch();
        $stmt->closeCursor();
        if ($room === false) {
            throw new ApiException('Room not found', 404, 'ROOM_NOT_FOUND');
        }
        return $room;
    }

    /**
     * @return array<int, array<string, mixed>>
     */
    private function listPeers(string $roomId): array
    {
        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT peer_id, display_name, role, joined_at, last_seen_at
            FROM peers
            WHERE room_id = :room_id
            ORDER BY joined_at ASC
        SQL);
        $stmt->execute([':room_id' => $roomId]);
        return $stmt->fetchAll();
    }

    private function touchRoom(string $roomId, int $now): void
    {
        $stmt = $this->pdo->prepare('UPDATE rooms SET last_activity_at = :now WHERE room_id = :room_id');
        $stmt->execute([':now' => $now, ':room_id' => $roomId]);
    }

    private function touchPeerAndRoom(string $roomId, string $peerId, int $now): void
    {
        $p = $this->pdo->prepare(
            'UPDATE peers SET last_seen_at = :now WHERE room_id = :room_id AND peer_id = :peer_id'
        );
        $p->execute([':now' => $now, ':room_id' => $roomId, ':peer_id' => $peerId]);
        // P2-05 (v0.6.4): First authenticated poll/heartbeat permanently burns any unacked redeem waiting token
        // AND burns any pending host-recovery replay buffer for this peer!
        $this->pdo->prepare(
            "UPDATE waiting_room_requests SET waiting_token_hash = '', redeemed_peer_token = NULL, redeem_acked_at = :now WHERE room_id = :room_id AND redeemed_peer_id = :pid AND redeem_acked_at IS NULL"
        )->execute([':now' => $now, ':room_id' => $roomId, ':pid' => $peerId]);
        $this->pdo->prepare(<<<'SQL'
            UPDATE rooms
            SET host_recovery_replay_key = NULL,
                host_recovery_replay_hash = NULL,
                host_recovery_replay_peer_id = NULL,
                host_recovery_replay_token = NULL,
                host_recovery_replay_secret = NULL
            WHERE room_id = :room_id AND host_recovery_replay_peer_id = :pid
        SQL)->execute([':room_id' => $roomId, ':pid' => $peerId]);
        $this->touchRoom($roomId, $now);
    }

    private function deletePeerAndSignals(string $roomId, string $peerId): void
    {
        $this->pdo->prepare('UPDATE room_screen_shares SET active = 0, ended_at = :now WHERE room_id = :room_id AND owner_peer_id = :peer_id AND active = 1')->execute([':now' => time(), ':room_id' => $roomId, ':peer_id' => $peerId]);
        $s = $this->pdo->prepare(
            'DELETE FROM signals WHERE room_id = :room_id AND (from_peer_id = :p1 OR to_peer_id = :p2)'
        );
        $s->execute([':room_id' => $roomId, ':p1' => $peerId, ':p2' => $peerId]);

        $p = $this->pdo->prepare('DELETE FROM peers WHERE room_id = :room_id AND peer_id = :peer_id');
        $p->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
    }

    private function validateRoomId(string $roomId): string
    {
        if (preg_match('/^[a-zA-Z0-9_-]{4,64}$/', $roomId) !== 1) {
            throw new ApiException('Invalid room_id format', 400, 'INVALID_ROOM_ID');
        }
        return $roomId;
    }

    private function generateRoomId(): string
    {
        $chars = 'abcdefghjkmnpqrstuvwxyz23456789';
        $bytes = random_bytes(10);
        $id = '';
        for ($i = 0; $i < 10; $i++) {
            $id .= $chars[ord($bytes[$i]) % strlen($chars)];
        }
        return substr($id, 0, 3) . '-' . substr($id, 3, 4) . '-' . substr($id, 7, 3);
    }

    private function sanitizeDisplayText(string $text, int $maxChars): string
    {
        $clean = trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $text) ?? '');
        if (function_exists('mb_substr')) {
            return mb_substr($clean, 0, $maxChars, 'UTF-8');
        }
        return substr($clean, 0, $maxChars);
    }

    /**
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    private function normalizeTriPermission(string $val, string $field): string
    {
        $clean = strtolower(trim($val));
        if (!in_array($clean, ['all', 'host_cohost', 'host_only'], true)) {
            throw new ApiException("Invalid {$field} value", 400, 'INVALID_PAYLOAD');
        }
        return $clean;
    }

    private function normalizeChatPermission(string $val): string
    {
        $clean = strtolower(trim($val));
        if (!in_array($clean, ['all', 'host_cohost', 'host_only', 'disabled'], true)) {
            throw new ApiException('Invalid chat_permission value', 400, 'INVALID_PAYLOAD');
        }
        return $clean;
    }

    private function normalizeAnnotationPermission(string $val): string
    {
        $clean = strtolower(trim($val));
        if (!in_array($clean, ['all', 'presenter_only', 'host_cohost', 'host_only', 'disabled'], true)) {
            throw new ApiException('Invalid annotation_permission value', 400, 'INVALID_PAYLOAD');
        }
        return $clean;
    }

    /**
     * @param array<string, mixed> $room
     * @return array<string, mixed>
     */
    private function enqueueWaitingRoomRequestLocked(array $room, string $displayName, int $now): array
    {
        $roomId = (string) $room['room_id'];
        $maxWaiting = (int) ($this->config['max_waiting_room_requests'] ?? 50);
        $cntStmt = $this->pdo->prepare(
            "SELECT COUNT(*) FROM waiting_room_requests WHERE room_id = :room_id AND status = 'waiting' AND expires_at >= :now"
        );
        $cntStmt->execute([':room_id' => $roomId, ':now' => $now]);
        $waitingCount = (int) $cntStmt->fetchColumn();
        $cntStmt->closeCursor();
        if ($waitingCount >= $maxWaiting) {
            throw new ApiException('Waiting room is full', 429, 'ROOM_FULL');
        }

        $requestId = 'wr_' . bin2hex(random_bytes(8));
        $waitingToken = 'wt_' . bin2hex(random_bytes(32));
        $expiresAt = $now + 1800;

        $this->pdo->prepare(<<<'SQL'
            INSERT INTO waiting_room_requests (
                request_id, room_id, display_name, waiting_token_hash, status,
                allow_locked_override, admission_expires_at,
                created_at, updated_at, expires_at, last_seen_at
            ) VALUES (
                :rid, :room_id, :dname, :wth, 'waiting',
                0, NULL,
                :now, :now, :exp, :now
            )
        SQL)->execute([
            ':rid'     => $requestId,
            ':room_id' => $roomId,
            ':dname'   => $displayName,
            ':wth'     => hash('sha256', $waitingToken),
            ':now'     => $now,
            ':exp'     => $expiresAt,
        ]);

        $this->bumpMeetingPolicyRevision($roomId, $now);
        $this->recordControlEvent($roomId, null, $requestId, 'waiting_request_created', 'ok', $now);

        return [
            'ok'               => true,
            'admission_status' => 'waiting',
            'request_id'       => $requestId,
            'waiting_token'    => $waitingToken,
            'room_id'          => $roomId,
            'title'            => (string) $room['title'],
            'display_name'     => $displayName,
            'expires_at'       => $expiresAt,
            'poll_interval_ms' => 2000,
            'server_time'      => $now,
        ];
    }

    /**
     * @param array<string, mixed> $room
     * @return array<string, mixed>
     */
    private function admitPeerLocked(array $room, string $displayName, string $role, int $now, int $clientMcVer = 0): array
    {
        $roomId = (string) $room['room_id'];
        $countStmt = $this->pdo->prepare('SELECT COUNT(*) FROM peers WHERE room_id = :room_id');
        $countStmt->execute([':room_id' => $roomId]);
        $currentPeers = (int) $countStmt->fetchColumn();
        $countStmt->closeCursor();
        if ($currentPeers >= (int) $room['max_peers']) {
            throw new ApiException('Room is full', 409, 'ROOM_FULL');
        }

        $peerId = bin2hex(random_bytes(8));
        $token  = bin2hex(random_bytes(32));
        $muteOnEntry = ($role === 'participant' && ((int) ($room['mute_on_entry'] ?? 0)) === 1);
        $initialAudioMod = $muteOnEntry ? 'muted_by_host' : 'normal';
        $initialMuteEpoch = $muteOnEntry ? 1 : 0;

        $this->pdo->prepare(<<<'SQL'
            INSERT INTO peers (
                peer_id, room_id, display_name, role, token_hash,
                audio_moderation_state, audio_mute_epoch, client_mc_version, peer_policy_revision,
                joined_at, last_seen_at
            ) VALUES (
                :peer_id, :room_id, :display_name, :role, :token_hash,
                :audio_mod, :mute_epoch, :mc_ver, 1,
                :joined_at, :last_seen_at
            )
        SQL)->execute([
            ':peer_id'      => $peerId,
            ':room_id'      => $roomId,
            ':display_name' => $displayName,
            ':role'         => $role,
            ':token_hash'   => hash('sha256', $token),
            ':audio_mod'    => $initialAudioMod,
            ':mute_epoch'   => $initialMuteEpoch,
            ':mc_ver'       => $clientMcVer,
            ':joined_at'    => $now,
            ':last_seen_at' => $now,
        ]);

        // P2-01 (v0.6.4): Bump room revision on every peer join so membership snapshots are strictly monotonic!
        $this->bumpMeetingPolicyRevision($roomId, $now);
        $freshRoom = $this->fetchRoomOrFail($roomId);
        $selfPeer = $this->authenticatePeer($roomId, $peerId, $token, $now);
        return $this->buildAdmittedSessionPayload($freshRoom, $selfPeer, $token, $now);
    }

    /**
     * @return array<string, mixed>
     */
    private function authenticateWaitingRequest(string $roomId, string $requestId, string $waitingToken): array
    {
        if ($requestId === '' || $waitingToken === '') {
            throw new ApiException('Waiting room authentication required', 401, 'UNAUTHORIZED');
        }
        $stmt = $this->pdo->prepare(
            'SELECT * FROM waiting_room_requests WHERE room_id = :room_id AND request_id = :rid'
        );
        $stmt->execute([':room_id' => $roomId, ':rid' => $requestId]);
        $req = $stmt->fetch();
        $stmt->closeCursor();
        if ($req === false) {
            throw new ApiException('Waiting request not found', 404, 'ADMISSION_EXPIRED');
        }
        $storedHash = (string) $req['waiting_token_hash'];
        if ($storedHash === '' || !hash_equals($storedHash, hash('sha256', $waitingToken))) {
            throw new ApiException('Invalid or already-redeemed waiting room token', 401, 'UNAUTHORIZED');
        }
        return $req;
    }

    /**
     * @param array<string, mixed> $room
     */
    private function getAvailableApprovalSlotsLocked(array $room): int
    {
        $roomId = (string) $room['room_id'];
        $maxPeers = (int) $room['max_peers'];
        $peerStmt = $this->pdo->prepare('SELECT COUNT(*) FROM peers WHERE room_id = :room_id');
        $peerStmt->execute([':room_id' => $roomId]);
        $peerCount = (int) $peerStmt->fetchColumn();
        $peerStmt->closeCursor();

        $appStmt = $this->pdo->prepare(
            "SELECT COUNT(*) FROM waiting_room_requests WHERE room_id = :room_id AND status = 'approved'"
        );
        $appStmt->execute([':room_id' => $roomId]);
        $approvedPendingCount = (int) $appStmt->fetchColumn();
        $appStmt->closeCursor();

        return max(0, $maxPeers - $peerCount - $approvedPendingCount);
    }

    /**
     * @param array<string, mixed> $room
     */
    private function assertRoomCapacityForApprovalsLocked(array $room, int $needed): void
    {
        if ($this->getAvailableApprovalSlotsLocked($room) < $needed) {
            throw new ApiException('Room is full', 409, 'ROOM_FULL');
        }
    }

    /**
     * @param array<string, mixed> $actor
     * @return array<string, mixed>
     */
    private function fetchAndAuthorizeTargetPeerLocked(
        string $roomId,
        array $actor,
        ?string $targetPeerId,
        bool $hostOnly
    ): array {
        if ($targetPeerId === null || trim($targetPeerId) === '' || $targetPeerId === $actor['peer_id']) {
            throw new ApiException('Valid target_peer_id required', 400, 'INVALID_TARGET');
        }
        $stmt = $this->pdo->prepare(
            'SELECT peer_id, room_id, display_name, role, token_hash FROM peers WHERE room_id = :room_id AND peer_id = :pid'
        );
        $stmt->execute([':room_id' => $roomId, ':pid' => trim($targetPeerId)]);
        $target = $stmt->fetch();
        $stmt->closeCursor();
        if ($target === false) {
            throw new ApiException('Target peer not found in this room', 404, 'TARGET_NOT_FOUND');
        }
        if ($hostOnly && $actor['role'] !== 'host') {
            throw new ApiException('Host privilege required', 403, 'HOST_REQUIRED');
        }
        if ($actor['role'] === 'cohost' && $target['role'] !== 'participant') {
            throw new ApiException('Co-host cannot moderate Host or another Co-host', 403, 'FORBIDDEN');
        }
        return $target;
    }

    private function performHostTransferLocked(
        string $roomId,
        string $oldHostPeerId,
        string $newHostPeerId,
        string $oldHostNextRole,
        int $now
    ): int {
        $stmt = $this->pdo->prepare(
            'SELECT peer_id, role FROM peers WHERE room_id = :room_id AND peer_id = :pid'
        );
        $stmt->execute([':room_id' => $roomId, ':pid' => $newHostPeerId]);
        $target = $stmt->fetch();
        $stmt->closeCursor();
        if ($target === false) {
            throw new ApiException('Target peer not found in this room', 404, 'TARGET_NOT_FOUND');
        }

        $rotatedSecretHash = hash('sha256', bin2hex(random_bytes(24)));
        $this->pdo->prepare(
            'UPDATE rooms SET host_secret_hash = :hsh, meeting_policy_revision = meeting_policy_revision + 1, last_activity_at = :now WHERE room_id = :room_id'
        )->execute([':hsh' => $rotatedSecretHash, ':now' => $now, ':room_id' => $roomId]);

        $this->pdo->prepare(
            'UPDATE peers SET role = :next_role, peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :old_pid'
        )->execute([':next_role' => $oldHostNextRole, ':room_id' => $roomId, ':old_pid' => $oldHostPeerId]);

        $this->pdo->prepare(
            "UPDATE peers SET role = 'host', audio_moderation_state = 'normal', camera_allowed = NULL, screen_share_allowed = NULL, chat_allowed = NULL, peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :new_pid"
        )->execute([':room_id' => $roomId, ':new_pid' => $newHostPeerId]);
        $this->pdo->prepare(
            'UPDATE rooms SET collab_authz_epoch = collab_authz_epoch + 1 WHERE room_id = :room_id'
        )->execute([':room_id' => $roomId]);

        // P2-06 (v0.6.4): Issue dedicated expiring host recovery token ONLY for the new host
        $this->issueHostRecoveryTokenLocked($roomId, $newHostPeerId, $now);
        $this->recordControlEvent($roomId, $oldHostPeerId, $newHostPeerId, 'transfer_host', 'ok', $now);
        $freshRoom = $this->fetchRoomOrFail($roomId);
        return (int) ($freshRoom['meeting_policy_revision'] ?? 1);
    }

    private function promoteEarliestCohostIfNoHostLocked(string $roomId, int $now): void
    {
        $hostCheck = $this->pdo->prepare("SELECT COUNT(*) FROM peers WHERE room_id = :room_id AND role = 'host'");
        $hostCheck->execute([':room_id' => $roomId]);
        $hasHost = ((int) $hostCheck->fetchColumn()) > 0;
        $hostCheck->closeCursor();
        if ($hasHost) {
            return;
        }
        $coStmt = $this->pdo->prepare(
            "SELECT peer_id FROM peers WHERE room_id = :room_id AND role = 'cohost' ORDER BY joined_at ASC LIMIT 1"
        );
        $coStmt->execute([':room_id' => $roomId]);
        $cohostId = $coStmt->fetchColumn();
        $coStmt->closeCursor();
        if (!is_string($cohostId) || $cohostId === '') {
            return;
        }

        $this->pdo->prepare(
            'UPDATE rooms SET host_secret_hash = :hsh, meeting_policy_revision = meeting_policy_revision + 1, last_activity_at = :now WHERE room_id = :room_id'
        )->execute([
            ':hsh'     => hash('sha256', bin2hex(random_bytes(24))),
            ':now'     => $now,
            ':room_id' => $roomId,
        ]);
        $this->pdo->prepare(
            "UPDATE peers SET role = 'host', peer_policy_revision = peer_policy_revision + 1 WHERE room_id = :room_id AND peer_id = :pid"
        )->execute([':room_id' => $roomId, ':pid' => $cohostId]);
        $this->pdo->prepare(
            'UPDATE rooms SET collab_authz_epoch = collab_authz_epoch + 1 WHERE room_id = :room_id'
        )->execute([':room_id' => $roomId]);
        // P2-06 (v0.6.4): Issue host recovery token for auto-promoted co-host too
        $this->issueHostRecoveryTokenLocked($roomId, $cohostId, $now);
        $this->recordControlEvent($roomId, null, $cohostId, 'cohost_auto_promoted_host', 'ok', $now);
    }

    private function bumpMeetingPolicyRevision(string $roomId, int $now): int
    {
        $this->pdo->prepare(
            'UPDATE rooms SET meeting_policy_revision = meeting_policy_revision + 1, last_activity_at = :now WHERE room_id = :room_id'
        )->execute([':now' => $now, ':room_id' => $roomId]);
        $stmt = $this->pdo->prepare('SELECT meeting_policy_revision FROM rooms WHERE room_id = :room_id');
        $stmt->execute([':room_id' => $roomId]);
        $rev = (int) $stmt->fetchColumn();
        $stmt->closeCursor();
        return max(1, $rev);
    }

    private function recordControlEvent(
        string $roomId,
        ?string $actorPeerId,
        ?string $targetId,
        string $eventType,
        string $outcome,
        int $now
    ): void {
        try {
            $this->pdo->prepare(<<<'SQL'
                INSERT INTO meeting_control_events (room_id, actor_peer_id, target_id, event_type, outcome, created_at)
                VALUES (:room_id, :actor, :target, :etype, :outcome, :now)
            SQL)->execute([
                ':room_id' => $roomId,
                ':actor'   => $actorPeerId,
                ':target'  => $targetId,
                ':etype'   => $eventType,
                ':outcome' => $outcome,
                ':now'     => $now,
            ]);
        } catch (Throwable) {
            // ignore
        }
    }

    /**
     * @param array<string, mixed> $room
     * @param array<string, mixed> $peer
     * @return array<string, mixed>
     */
    private function computeEffectivePeerPermissions(array $room, array $peer): array
    {
        $role = (string) ($peer['role'] ?? 'participant');
        $ended = ((string) ($room['meeting_status'] ?? 'active')) === 'ended';
        if ($ended) {
            return [
                'can_chat'                     => false,
                'can_screen_share'             => false,
                'can_camera'                   => false,
                'can_self_unmute'              => false,
                'can_record'                   => false,
                'can_annotate'                 => false,
                'is_recording'                 => false,
                'audio_moderation_state'       => 'muted_by_host',
                'audio_mute_epoch'             => (int) ($peer['audio_mute_epoch'] ?? 0),
                'unmute_request_epoch'         => (int) ($peer['unmute_request_epoch'] ?? 0),
                'camera_request_epoch'         => (int) ($peer['camera_request_epoch'] ?? 0),
                'camera_enable_requested'      => false,
                'unmute_request_pending'       => false,
                'screen_share_request_pending' => false,
                'camera_allowed'               => false,
                'screen_share_allowed'         => false,
                'chat_allowed'                 => false,
                'recording_allowed'            => false,
                'annotation_allowed'           => false,
            ];
        }

        $ssPolicy = (string) ($room['screen_share_permission'] ?? 'all');
        $chatPolicy = (string) ($room['chat_permission'] ?? 'all');
        $camPolicy = (string) ($room['camera_permission'] ?? 'all');
        $recPolicy = (string) ($room['recording_permission'] ?? 'all');
        $annPolicy = (string) ($room['annotation_permission'] ?? 'all');
        $selfUnmuteRoom = ((int) ($room['self_unmute_allowed'] ?? 1)) === 1;
        $audioMod = (string) ($peer['audio_moderation_state'] ?? 'normal');

        if ($role === 'host') {
            $canChat = $chatPolicy !== 'disabled';
            $canShare = true;
            $canCam = true;
            $canUnmute = true;
            $canRecord = true;
            $canAnnotate = $annPolicy !== 'disabled';
        } elseif ($role === 'cohost') {
            $canChat = $chatPolicy === 'disabled'
                ? false
                : ($peer['chat_allowed'] !== null ? ((int) $peer['chat_allowed']) === 1 : ($chatPolicy === 'all' || $chatPolicy === 'host_cohost'));
            $canShare = $peer['screen_share_allowed'] !== null
                ? ((int) $peer['screen_share_allowed']) === 1
                : ($ssPolicy === 'all' || $ssPolicy === 'host_cohost');
            $canCam = $peer['camera_allowed'] !== null
                ? ((int) $peer['camera_allowed']) === 1
                : ($camPolicy === 'all' || $camPolicy === 'host_cohost');
            $canRecord = ($peer['recording_allowed'] ?? null) !== null
                ? ((int) $peer['recording_allowed']) === 1
                : ($recPolicy === 'all' || $recPolicy === 'host_cohost');
            $canAnnotate = $annPolicy === 'disabled'
                ? false
                : (($peer['annotation_allowed'] ?? null) !== null
                    ? ((int) $peer['annotation_allowed']) === 1
                    : ($annPolicy === 'all' || $annPolicy === 'host_cohost' || $annPolicy === 'presenter_only'));
            $canUnmute = true;
        } else {
            $canChat = $chatPolicy === 'disabled'
                ? false
                : ($peer['chat_allowed'] !== null ? ((int) $peer['chat_allowed']) === 1 : ($chatPolicy === 'all'));
            $canShare = $peer['screen_share_allowed'] !== null
                ? ((int) $peer['screen_share_allowed']) === 1
                : ($ssPolicy === 'all');
            $canCam = $peer['camera_allowed'] !== null
                ? ((int) $peer['camera_allowed']) === 1
                : ($camPolicy === 'all');
            $canRecord = ($peer['recording_allowed'] ?? null) !== null
                ? ((int) $peer['recording_allowed']) === 1
                : ($recPolicy === 'all');
            $canAnnotate = $annPolicy === 'disabled'
                ? false
                : (($peer['annotation_allowed'] ?? null) !== null
                    ? ((int) $peer['annotation_allowed']) === 1
                    : ($annPolicy === 'all'));
            $canUnmute = $selfUnmuteRoom || $audioMod === 'unmute_requested';
        }

        return [
            'can_chat'                     => $canChat,
            'can_screen_share'             => $canShare,
            'can_camera'                   => $canCam,
            'can_self_unmute'              => $canUnmute,
            'can_record'                   => $canRecord,
            'can_annotate'                 => $canAnnotate,
            'is_recording'                 => ((int) ($peer['is_recording'] ?? 0)) === 1,
            'audio_moderation_state'       => $audioMod,
            'audio_mute_epoch'             => (int) ($peer['audio_mute_epoch'] ?? 0),
            'unmute_request_epoch'         => (int) ($peer['unmute_request_epoch'] ?? 0),
            'camera_request_epoch'         => (int) ($peer['camera_request_epoch'] ?? 0),
            'camera_enable_requested'      => ((int) ($peer['camera_enable_requested'] ?? 0)) === 1,
            'unmute_request_pending'       => ((int) ($peer['unmute_request_pending'] ?? 0)) === 1,
            'screen_share_request_pending' => ((int) ($peer['screen_share_request_pending'] ?? 0)) === 1,
            'camera_allowed'               => $peer['camera_allowed'] === null ? null : (((int) $peer['camera_allowed']) === 1),
            'screen_share_allowed'         => $peer['screen_share_allowed'] === null ? null : (((int) $peer['screen_share_allowed']) === 1),
            'chat_allowed'                 => $peer['chat_allowed'] === null ? null : (((int) $peer['chat_allowed']) === 1),
            'recording_allowed'            => ($peer['recording_allowed'] ?? null) === null ? null : (((int) $peer['recording_allowed']) === 1),
            'annotation_allowed'           => ($peer['annotation_allowed'] ?? null) === null ? null : (((int) $peer['annotation_allowed']) === 1),
        ];
    }

    /**
     * @param array<string, mixed> $room
     * @return array<int, array<string, mixed>>
     */
    private function listPeersWithPermissions(string $roomId, array $room): array
    {
        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT peer_id, display_name, role, joined_at, last_seen_at,
                   audio_moderation_state, audio_mute_epoch, unmute_request_epoch, camera_request_epoch,
                   camera_allowed, camera_enable_requested,
                   screen_share_allowed, chat_allowed,
                   recording_allowed, annotation_allowed, is_recording,
                   unmute_request_pending, screen_share_request_pending,
                   peer_policy_revision
            FROM peers
            WHERE room_id = :room_id
            ORDER BY joined_at ASC
        SQL);
        $stmt->execute([':room_id' => $roomId]);
        $out = [];
        foreach ($stmt->fetchAll() as $row) {
            $eff = $this->computeEffectivePeerPermissions($room, $row);
            $out[] = array_merge([
                'peer_id'              => (string) $row['peer_id'],
                'display_name'         => (string) $row['display_name'],
                'role'                 => (string) $row['role'],
                'joined_at'            => (int) $row['joined_at'],
                'last_seen_at'         => (int) $row['last_seen_at'],
                'peer_policy_revision' => (int) ($row['peer_policy_revision'] ?? 1),
            ], $eff);
        }
        return $out;
    }

    /**
     * @return array<int, array<string, mixed>>
     */
    private function listWaitingRequests(string $roomId, ?int $now = null): array
    {
        $now ??= time();
        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT request_id, display_name, status, created_at, updated_at, expires_at
            FROM waiting_room_requests
            WHERE room_id = :room_id AND status = 'waiting' AND expires_at >= :now
            ORDER BY created_at ASC
        SQL);
        $stmt->execute([':room_id' => $roomId, ':now' => $now]);
        $out = [];
        foreach ($stmt->fetchAll() as $row) {
            $out[] = [
                'request_id'   => (string) $row['request_id'],
                'display_name' => (string) $row['display_name'],
                'status'       => (string) $row['status'],
                'created_at'   => (int) $row['created_at'],
                'expires_at'   => (int) $row['expires_at'],
            ];
        }
        return $out;
    }

    /**
     * @param array<string, mixed> $room
     * @param array<string, mixed> $selfPeer
     * @return array<string, mixed>
     */
    private function buildMeetingControlSnapshot(array $room, array $selfPeer, ?int $now = null): array
    {
        $now ??= time();
        $roomId = (string) $room['room_id'];
        $role = (string) ($selfPeer['role'] ?? 'participant');
        $isHostOrCohost = $role === 'host' || $role === 'cohost';

        $waitingRequests = $isHostOrCohost ? $this->listWaitingRequests($roomId, $now) : [];
        $waitingCount = $isHostOrCohost ? count($waitingRequests) : 0;

        $recStmt = $this->pdo->prepare('SELECT peer_id, display_name FROM peers WHERE room_id = :room_id AND is_recording = 1 ORDER BY joined_at ASC');
        $recStmt->execute([':room_id' => $roomId]);
        $activeRecorders = [];
        foreach ($recStmt->fetchAll() as $rrow) {
            $activeRecorders[] = [
                'peer_id'      => (string) $rrow['peer_id'],
                'display_name' => (string) $rrow['display_name'],
            ];
        }
        $recStmt->closeCursor();

        $keyStmt = $this->pdo->prepare(
            'SELECT peer_id, public_key, issued_at FROM room_collab_keys WHERE room_id = :room_id ORDER BY issued_at ASC'
        );
        $keyStmt->execute([':room_id' => $roomId]);
        $collabKeys = [];
        foreach ($keyStmt->fetchAll() as $krow) {
            $collabKeys[] = [
                'peer_id'    => (string) $krow['peer_id'],
                'public_key' => (string) $krow['public_key'],
                'issued_at'  => (int) $krow['issued_at'],
            ];
        }
        $keyStmt->closeCursor();

        $rcptStatsStmt = $this->pdo->prepare(
            'SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_seq FROM room_collab_receipts WHERE room_id = :room_id'
        );
        $rcptStatsStmt->execute([':room_id' => $roomId]);
        $rcptStats = $rcptStatsStmt->fetch();
        $rcptStatsStmt->closeCursor();
        $collabReceiptsTotal = (int) ($rcptStats['cnt'] ?? 0);
        $collabReceiptsLatestSeq = (int) ($rcptStats['max_seq'] ?? 0);

        $rcptStmt = $this->pdo->prepare(
            'SELECT rowid AS seq, receipt_id, target_id, actor_peer_id, role_at_op, action, board_epoch, detail, authz_epoch, issued_at FROM room_collab_receipts WHERE room_id = :room_id ORDER BY rowid DESC LIMIT 256'
        );
        $rcptStmt->execute([':room_id' => $roomId]);
        $collabReceipts = [];
        foreach (array_reverse($rcptStmt->fetchAll()) as $rrow) {
            $collabReceipts[] = [
                'seq'           => (int) $rrow['seq'],
                'receipt_id'    => (string) $rrow['receipt_id'],
                'room_id'       => $roomId,
                'target_id'     => (string) $rrow['target_id'],
                'actor_peer_id' => (string) $rrow['actor_peer_id'],
                'role_at_op'    => (string) $rrow['role_at_op'],
                'action'        => (string) $rrow['action'],
                'board_epoch'   => (int) $rrow['board_epoch'],
                'detail'        => (string) $rrow['detail'],
                'authz_epoch'   => (int) $rrow['authz_epoch'],
                'issued_at'     => (int) $rrow['issued_at'],
            ];
        }
        $rcptStmt->closeCursor();

        return [
            'policy' => [
                'waiting_room_enabled'             => ((int) ($room['waiting_room_enabled'] ?? 0)) === 1,
                'room_locked'                      => ((int) ($room['locked'] ?? 0)) === 1,
                'screen_share_permission'          => (string) ($room['screen_share_permission'] ?? 'all'),
                'chat_permission'                  => (string) ($room['chat_permission'] ?? 'all'),
                'camera_permission'                => (string) ($room['camera_permission'] ?? 'all'),
                'recording_permission'             => (string) ($room['recording_permission'] ?? 'all'),
                'annotation_permission'            => (string) ($room['annotation_permission'] ?? 'all'),
                'self_unmute_allowed'              => ((int) ($room['self_unmute_allowed'] ?? 1)) === 1,
                'mute_on_entry'                    => ((int) ($room['mute_on_entry'] ?? 0)) === 1,
                'require_meeting_control_protocol' => ((int) ($room['require_meeting_control_protocol'] ?? 0)) === 1,
                'meeting_status'                   => (string) ($room['meeting_status'] ?? 'active'),
                'meeting_policy_revision'          => (int) ($room['meeting_policy_revision'] ?? 1),
            ],
            'self_role'        => $role,
            'self_permissions' => $this->computeEffectivePeerPermissions($room, $selfPeer),
            'waiting_count'    => $waitingCount,
            'waiting_requests' => $waitingRequests,
            'active_recorders' => $activeRecorders,
            'collab_authz_epoch' => (int) ($room['collab_authz_epoch'] ?? 1),
            'collab_keys' => $collabKeys,
            'collab_receipts' => $collabReceipts,
            'collab_receipts_total' => $collabReceiptsTotal,
            'collab_receipts_latest_seq' => $collabReceiptsLatestSeq,
            'auth_lease_ttl_sec' => $this->getAuthLeaseTtlSec(),
            ...(
                $role === 'host' && is_string($selfPeer['pending_host_recovery_token'] ?? null) && $selfPeer['pending_host_recovery_token'] !== ''
                    ? ['host_recovery_token' => (string) $selfPeer['pending_host_recovery_token']]
                    : []
            ),
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private function buildControlResponse(string $roomId, string $peerId, int $rev, int $now): array
    {
        $room = $this->fetchRoomOrFail($roomId);
        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT peer_id, room_id, display_name, role, token_hash,
                   audio_moderation_state, audio_mute_epoch, unmute_request_epoch, camera_request_epoch,
                   camera_allowed, camera_enable_requested,
                   screen_share_allowed, chat_allowed,
                   recording_allowed, annotation_allowed, is_recording,
                   unmute_request_pending, screen_share_request_pending,
                   pending_host_recovery_token, client_mc_version,
                   peer_policy_revision, joined_at, last_seen_at
            FROM peers WHERE room_id = :room_id AND peer_id = :pid
        SQL);
        $stmt->execute([':room_id' => $roomId, ':pid' => $peerId]);
        $selfPeer = $stmt->fetch() ?: ['peer_id' => $peerId, 'role' => 'participant'];
        $stmt->closeCursor();

        return [
            'ok'                      => true,
            'policy_revision'         => $this->getActivePolicyRevision(),
            'meeting_policy_revision' => $rev,
            'meeting_control'         => $this->buildMeetingControlSnapshot($room, $selfPeer, $now),
            'peers'                   => $this->listPeersWithPermissions($roomId, $room),
            'auth_lease_ttl_sec'      => $this->getAuthLeaseTtlSec(),
            'server_time'             => $now,
        ];
    }

    private function getAuthLeaseTtlSec(): int
    {
        $raw = (int) ($this->config['auth_lease_ttl_sec'] ?? self::DEFAULT_AUTH_LEASE_TTL_SEC);
        return max(10, min(120, $raw));
    }

    /**
     * P2-03 (v0.6.4): Enforces Meeting Control protocol capability when required by the room
     * OR when a client explicitly reports a legacy protocol version (< 2) on a moderated room.
     * @param array<string, mixed> $room
     * @param array<string, mixed>|null $clientCapabilities
     */
    /**
     * @param array<string, mixed> $room
     */
    private function roomRequiresMeetingControlProtocol(array $room): bool
    {
        if (
            ((int) ($room['require_meeting_control_protocol'] ?? 0)) === 1
            || ((int) ($room['waiting_room_enabled'] ?? 0)) === 1
            || ((int) ($room['self_unmute_allowed'] ?? 1)) === 0
            || ((int) ($room['mute_on_entry'] ?? 0)) === 1
            || ((string) ($room['screen_share_permission'] ?? 'all')) !== 'all'
            || ((string) ($room['chat_permission'] ?? 'all')) !== 'all'
            || ((string) ($room['camera_permission'] ?? 'all')) !== 'all'
            || ((string) ($room['recording_permission'] ?? 'all')) !== 'all'
            || ((string) ($room['annotation_permission'] ?? 'all')) !== 'all'
        ) {
            return true;
        }
        $roomId = (string) ($room['room_id'] ?? '');
        if ($roomId === '') {
            return false;
        }
        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT 1 FROM peers
            WHERE room_id = :room_id
              AND (
                role = 'cohost'
                OR camera_allowed = 0
                OR screen_share_allowed = 0
                OR chat_allowed = 0
                OR recording_allowed = 0
                OR annotation_allowed = 0
                OR audio_moderation_state != 'normal'
              )
            LIMIT 1
        SQL);
        $stmt->execute([':room_id' => $roomId]);
        $hasPeerMod = $stmt->fetchColumn() !== false;
        $stmt->closeCursor();
        return $hasPeerMod;
    }

    private function revokeIncompatibleLegacyPeersIfRequiredLocked(string $roomId, int $now): int
    {
        $room = $this->fetchRoomOrFail($roomId);
        if (!$this->roomRequiresMeetingControlProtocol($room)) {
            return 0;
        }
        $stmt = $this->pdo->prepare(<<<'SQL'
            SELECT peer_id, token_hash
            FROM peers
            WHERE room_id = :room_id
              AND role != 'host'
              AND CAST(COALESCE(client_mc_version, 0) AS INTEGER) < CAST(:min_ver AS INTEGER)
        SQL);
        $stmt->bindValue(':room_id', $roomId, PDO::PARAM_STR);
        $stmt->bindValue(':min_ver', self::MEETING_CONTROL_PROTOCOL_VERSION, PDO::PARAM_INT);
        $stmt->execute();
        $legacyPeers = $stmt->fetchAll();
        $stmt->closeCursor();
        if ($legacyPeers === []) {
            return 0;
        }
        $revInsert = $this->pdo->prepare(<<<'SQL'
            INSERT OR REPLACE INTO peer_revocations (
                token_hash, room_id, peer_id, reason,
                waiting_request_id, waiting_token_plain, created_at, expires_at
            ) VALUES (
                :th, :room_id, :pid, 'CLIENT_UPGRADE_REQUIRED',
                NULL, NULL, :now, :exp
            )
        SQL);
        foreach ($legacyPeers as $lp) {
            $lpId = (string) $lp['peer_id'];
            $revInsert->execute([
                ':th'      => (string) $lp['token_hash'],
                ':room_id' => $roomId,
                ':pid'     => $lpId,
                ':now'     => $now,
                ':exp'     => $now + 300,
            ]);
            $this->deletePeerAndSignals($roomId, $lpId);
            $this->recordControlEvent($roomId, null, $lpId, 'legacy_peer_revoked_upgrade_required', 'ok', $now);
        }
        $this->bumpMeetingPolicyRevision($roomId, $now);
        return count($legacyPeers);
    }

    /**
     * P2-03 (v0.6.8): Enforces Meeting Control protocol v2 on ANY moderated or strict room —
     * omitting `client_capabilities` can NO LONGER bypass the version check!
     * Plain unmoderated rooms retain legacy compatibility.
     * @param array<string, mixed> $room
     * @param array<string, mixed>|null $clientCapabilities
     */
    private function assertClientProtocolCompatible(array $room, ?array $clientCapabilities): void
    {
        if (!$this->roomRequiresMeetingControlProtocol($room)) {
            return;
        }
        $ver = is_array($clientCapabilities)
            ? (int) ($clientCapabilities['meeting_control_version'] ?? 0)
            : 0;
        if ($ver < self::MEETING_CONTROL_PROTOCOL_VERSION) {
            throw new ApiException(
                'This meeting requires MeetDX v0.6.8 or newer (Meeting Control protocol v2). Please upgrade your client.',
                426,
                'CLIENT_UPGRADE_REQUIRED',
                ['required_meeting_control_version' => self::MEETING_CONTROL_PROTOCOL_VERSION]
            );
        }
    }

    /**
     * P2-03 (v0.6.8): Re-evaluates existing participants if the host turns on strict mode or
     * strengthens meeting moderation mid-call, rejecting incompatible legacy clients cleanly.
     * @param array<string, mixed> $room
     * @param array<string, mixed> $peer
     */
    private function assertExistingPeerProtocolCompatible(array $room, array $peer): void
    {
        if (!$this->roomRequiresMeetingControlProtocol($room)) {
            return;
        }
        if (((string) ($peer['role'] ?? 'participant')) === 'host') {
            return;
        }
        $ver = (int) ($peer['client_mc_version'] ?? 0);
        if ($ver < self::MEETING_CONTROL_PROTOCOL_VERSION) {
            throw new ApiException(
                'Meeting security settings were tightened and require MeetDX v0.6.8 or newer. Please upgrade and rejoin.',
                426,
                'CLIENT_UPGRADE_REQUIRED',
                ['required_meeting_control_version' => self::MEETING_CONTROL_PROTOCOL_VERSION]
            );
        }
    }

    private function ackWaitingHandoffLocked(string $roomId, string $requestId): void
    {
        $this->pdo->prepare(
            'DELETE FROM peer_revocations WHERE room_id = :room_id AND waiting_request_id = :rid'
        )->execute([':room_id' => $roomId, ':rid' => $requestId]);
    }

    private function issueHostRecoveryTokenLocked(string $roomId, string $newHostPeerId, int $now): string
    {
        $recoveryToken = 'hrt_' . bin2hex(random_bytes(24));
        $recoveryHash  = hash('sha256', $recoveryToken);
        $expiresAt     = $now + 3600;

        $this->pdo->prepare(<<<'SQL'
            UPDATE rooms
            SET host_recovery_token_hash = :rth,
                host_recovery_for_peer_id = :pid,
                host_recovery_expires_at = :exp,
                host_recovery_replay_key = NULL,
                host_recovery_replay_hash = NULL,
                host_recovery_replay_peer_id = NULL,
                host_recovery_replay_token = NULL,
                host_recovery_replay_secret = NULL
            WHERE room_id = :room_id
        SQL)->execute([
            ':rth'     => $recoveryHash,
            ':pid'     => $newHostPeerId,
            ':exp'     => $expiresAt,
            ':room_id' => $roomId,
        ]);

        // Clear any previous peer's pending_host_recovery_token & attach strictly to new host
        $this->pdo->prepare(
            'UPDATE peers SET pending_host_recovery_token = NULL WHERE room_id = :room_id'
        )->execute([':room_id' => $roomId]);
        $this->pdo->prepare(
            'UPDATE peers SET pending_host_recovery_token = :rt WHERE room_id = :room_id AND peer_id = :pid'
        )->execute([':rt' => $recoveryToken, ':room_id' => $roomId, ':pid' => $newHostPeerId]);

        return $recoveryToken;
    }

    /**
     * @param array<string, mixed> $room
     * @param array<string, mixed> $selfPeer
     * @return array<string, mixed>
     */
    private function buildAdmittedSessionPayload(array $room, array $selfPeer, string $token, int $now): array
    {
        $roomId = (string) $room['room_id'];
        $peerId = (string) $selfPeer['peer_id'];
        $role   = (string) $selfPeer['role'];
        $iceBundle = $this->buildIceConfig($peerId, $now);

        return [
            'ok'                      => true,
            'admission_status'        => 'admitted',
            'room_id'                 => $roomId,
            'title'                   => $room['title'],
            'peer_id'                 => $peerId,
            'token'                   => $token,
            'role'                    => $role,
            'mode'                    => $room['mode'],
            'locked'                  => ((int) $room['locked']) === 1,
            'peers'                   => $this->listPeersWithPermissions($roomId, $room),
            'ice_servers'             => $iceBundle['ice_servers'],
            'ice_transport_policy'    => $iceBundle['ice_transport_policy'],
            'policy_revision'         => $iceBundle['policy_revision'],
            'meeting_policy_revision' => (int) ($room['meeting_policy_revision'] ?? 1),
            'meeting_control'         => $this->buildMeetingControlSnapshot($room, $selfPeer, $now),
            'auth_lease_ttl_sec'      => $this->getAuthLeaseTtlSec(),
            'turn_expires_at'         => $iceBundle['turn_expires_at'],
            'network_policy'          => $iceBundle['network_policy'],
            'sfu'                     => $this->config['sfu'] ?? ['enabled' => false],
            'poll_interval_ms'        => (int) ($this->config['poll_interval_ms'] ?? 400),
            'heartbeat_interval_ms'   => (int) ($this->config['heartbeat_interval_ms'] ?? 5000),
            'server_time'             => $now,
        ];
    }

    /**
     * P2-01 (v0.6.4): Executes read-only snapshot queries inside a single SQLite DEFERRED transaction
     * so `rooms.meeting_policy_revision`, `meeting_control`, and `peers` are always mutually consistent.
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    private function runConsistentReadTransaction(callable $fn): mixed
    {
        if ($this->pdo->inTransaction()) {
            return $fn();
        }
        $this->pdo->exec('BEGIN DEFERRED');
        try {
            $result = $fn();
            $this->pdo->exec('COMMIT');
            return $result;
        } catch (Throwable $e) {
            try {
                $this->pdo->exec('ROLLBACK');
            } catch (Throwable) {
                // ignore
            }
            throw $e;
        }
    }

    private function runImmediateTransaction(callable $fn): mixed
    {
        $this->pdo->exec('BEGIN IMMEDIATE');
        try {
            $result = $fn();
            $this->pdo->exec('COMMIT');
            return $result;
        } catch (Throwable $e) {
            if ($e instanceof ApiException && $e->errorCode === 'MOVED_TO_WAITING_ROOM') {
                // Commit the atomic one-time consumption of peer_revocations (authenticatePeer runs first)
                try {
                    $this->pdo->exec('COMMIT');
                } catch (Throwable) {
                    try {
                        $this->pdo->exec('ROLLBACK');
                    } catch (Throwable) {
                        // ignore
                    }
                }
                throw $e;
            }
            try {
                $this->pdo->exec('ROLLBACK');
            } catch (Throwable) {
                // ignore
            }
            throw $e;
        }
    }
}
