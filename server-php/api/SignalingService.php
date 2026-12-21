<?php
declare(strict_types=1);

final class ApiException extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly int $statusCode = 400,
        public readonly string $errorCode = 'BAD_REQUEST'
    ) {
        parent::__construct($message, $statusCode);
    }
}

final class SignalingService
{
    private const ALLOWED_SIGNAL_TYPES = ['offer', 'answer', 'ice', 'renegotiate', 'bye'];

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
        SQL);
    }

    /**
     * @return array<string, mixed>
     */
    public function health(): array
    {
        $modeStmt = $this->pdo->query('PRAGMA journal_mode;');
        $mode = (string) $modeStmt->fetchColumn();
        $modeStmt->closeCursor();
        return [
            'ok'           => true,
            'journal_mode' => strtolower($mode),
            'server_time'  => time(),
        ];
    }

    /**
     * @return array<string, mixed>
     */
    public function createRoom(
        string $title = '',
        ?string $passcode = null,
        ?int $maxPeers = null,
        ?string $customRoomId = null,
        ?int $now = null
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

        $this->runImmediateTransaction(function () use (
            $roomId,
            $title,
            $passcodeHash,
            $hostSecretHash,
            $maxPeers,
            $mode,
            $now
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
                    max_peers, mode, locked, created_at, last_activity_at
                ) VALUES (
                    :room_id, :title, :passcode_hash, :host_secret_hash,
                    :max_peers, :mode, 0, :created_at, :last_activity_at
                )
            SQL);
            $stmt->execute([
                ':room_id'          => $roomId,
                ':title'            => $title,
                ':passcode_hash'    => $passcodeHash,
                ':host_secret_hash' => $hostSecretHash,
                ':max_peers'        => $maxPeers,
                ':mode'             => $mode,
                ':created_at'       => $now,
                ':last_activity_at' => $now,
            ]);
        });

        return [
            'ok'                => true,
            'room_id'           => $roomId,
            'title'             => $title,
            'host_secret'       => $hostSecret,
            'requires_passcode' => $passcodeHash !== null,
            'max_peers'         => $maxPeers,
            'mode'              => $mode,
            'server_time'       => $now,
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
            'ok'                => true,
            'room_id'           => $room['room_id'],
            'title'             => $room['title'],
            'requires_passcode' => $room['passcode_hash'] !== null,
            'locked'            => ((int) $room['locked']) === 1,
            'peer_count'        => $peerCount,
            'max_peers'         => (int) $room['max_peers'],
            'mode'              => $room['mode'],
            'server_time'       => $now,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    public function joinRoom(
        string $roomId,
        string $displayName,
        ?string $passcode = null,
        ?string $hostSecret = null,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);
        $displayName = $this->sanitizeDisplayText($displayName, 40);
        if ($displayName === '') {
            throw new ApiException('Display name is required', 400, 'INVALID_DISPLAY_NAME');
        }

        $this->cleanup($now, false);

        return $this->runImmediateTransaction(function () use (
            $roomId,
            $displayName,
            $passcode,
            $hostSecret,
            $now
        ): array {
            $room = $this->fetchRoomOrFail($roomId);

            $isHost = false;
            if ($hostSecret !== null && $hostSecret !== '') {
                $isHost = hash_equals(
                    (string) $room['host_secret_hash'],
                    hash('sha256', $hostSecret)
                );
                if (!$isHost) {
                    throw new ApiException('Invalid host secret', 401, 'INVALID_HOST_SECRET');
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
            }

            $countStmt = $this->pdo->prepare('SELECT COUNT(*) FROM peers WHERE room_id = :room_id');
            $countStmt->execute([':room_id' => $roomId]);
            $currentPeers = (int) $countStmt->fetchColumn();
            $countStmt->closeCursor();
            if ($currentPeers >= (int) $room['max_peers']) {
                throw new ApiException('Room is full', 409, 'ROOM_FULL');
            }

            $peerId = bin2hex(random_bytes(8));
            $token  = bin2hex(random_bytes(32));
            $role   = $isHost ? 'host' : 'participant';

            $insert = $this->pdo->prepare(<<<'SQL'
                INSERT INTO peers (
                    peer_id, room_id, display_name, role, token_hash, joined_at, last_seen_at
                ) VALUES (
                    :peer_id, :room_id, :display_name, :role, :token_hash, :joined_at, :last_seen_at
                )
            SQL);
            $insert->execute([
                ':peer_id'      => $peerId,
                ':room_id'      => $roomId,
                ':display_name' => $displayName,
                ':role'         => $role,
                ':token_hash'   => hash('sha256', $token),
                ':joined_at'    => $now,
                ':last_seen_at' => $now,
            ]);

            $this->touchRoom($roomId, $now);

            return [
                'ok'                    => true,
                'room_id'               => $roomId,
                'title'                 => $room['title'],
                'peer_id'               => $peerId,
                'token'                 => $token,
                'role'                  => $role,
                'mode'                  => $room['mode'],
                'locked'                => ((int) $room['locked']) === 1,
                'peers'                 => $this->listPeers($roomId),
                'ice_servers'           => $this->buildIceServers($peerId, $now),
                'sfu'                   => $this->config['sfu'] ?? ['enabled' => false],
                'poll_interval_ms'      => (int) ($this->config['poll_interval_ms'] ?? 400),
                'heartbeat_interval_ms' => (int) ($this->config['heartbeat_interval_ms'] ?? 5000),
                'server_time'           => $now,
            ];
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function leaveRoom(string $roomId, string $peerId, string $token, ?int $now = null): array
    {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);

        $this->runImmediateTransaction(function () use ($roomId, $peerId, $token, $now): void {
            $this->authenticatePeer($roomId, $peerId, $token);
            $this->deletePeerAndSignals($roomId, $peerId);
            $this->touchRoom($roomId, $now);
        });

        return ['ok' => true, 'server_time' => $now];
    }

    /**
     * @return array<string, mixed>
     */
    public function roomControl(
        string $roomId,
        string $peerId,
        string $token,
        string $command,
        ?string $targetPeerId = null,
        ?int $now = null
    ): array {
        $now ??= time();
        $roomId = $this->validateRoomId($roomId);

        return $this->runImmediateTransaction(function () use (
            $roomId,
            $peerId,
            $token,
            $command,
            $targetPeerId,
            $now
        ): array {
            $peer = $this->authenticatePeer($roomId, $peerId, $token);
            if ($peer['role'] !== 'host') {
                throw new ApiException('Host privilege required', 403, 'FORBIDDEN');
            }

            switch ($command) {
                case 'lock':
                case 'unlock':
                    $locked = $command === 'lock' ? 1 : 0;
                    $stmt = $this->pdo->prepare(
                        'UPDATE rooms SET locked = :locked, last_activity_at = :now WHERE room_id = :room_id'
                    );
                    $stmt->execute([':locked' => $locked, ':now' => $now, ':room_id' => $roomId]);
                    return ['ok' => true, 'locked' => $locked === 1, 'server_time' => $now];

                case 'kick':
                    if ($targetPeerId === null || $targetPeerId === '' || $targetPeerId === $peerId) {
                        throw new ApiException('Valid target_peer_id required', 400, 'INVALID_TARGET');
                    }
                    $this->deletePeerAndSignals($roomId, $targetPeerId);
                    $this->touchRoom($roomId, $now);
                    return ['ok' => true, 'kicked_peer_id' => $targetPeerId, 'server_time' => $now];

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

        // Authenticate before dedupe/rate-limit so forged tokens cannot probe or DoS valid peers
        $this->authenticatePeer($roomId, $fromPeerId, $token);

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
            $this->authenticatePeer($roomId, $fromPeerId, $token);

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
            $this->authenticatePeer($roomId, $peerId, $token);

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

        $room = $this->fetchRoomOrFail($roomId);

        return [
            'ok'          => true,
            'signals'     => $signals,
            'last_id'     => $lastId,
            'peers'       => $this->listPeers($roomId),
            'locked'      => ((int) $room['locked']) === 1,
            'server_time' => $now,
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
            $this->authenticatePeer($roomId, $peerId, $token);
            $this->touchPeerAndRoom($roomId, $peerId, $now);
        });

        $this->cleanup($now, false);
        $room = $this->fetchRoomOrFail($roomId);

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
            'ok'              => true,
            'peers'           => $this->listPeers($roomId),
            'locked'          => ((int) $room['locked']) === 1,
            'pending_signals' => $pendingSignals,
            'server_time'     => $now,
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

            $delPeers = $this->pdo->prepare('DELETE FROM peers WHERE last_seen_at < :cutoff');
            $delPeers->execute([':cutoff' => $peerCutoff]);
            $deletedPeers = $delPeers->rowCount();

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

    /**
     * @return array<int, array<string, mixed>>
     */
    private function buildIceServers(string $peerId, int $now): array
    {
        $servers = $this->config['ice_servers'] ?? [];
        $turn = $this->config['turn'] ?? [];

        if (!empty($turn['enabled']) && !empty($turn['urls'])) {
            $secret = (string) ($turn['shared_secret'] ?? '');
            if (strlen($secret) < 24) {
                throw new ApiException('TURN shared_secret must contain at least 24 characters', 500, 'CONFIG_ERROR');
            }
            $ttl = max(60, (int) ($turn['ttl_sec'] ?? 600));
            $expires = $now + $ttl;
            $safePeer = preg_replace('/[^A-Za-z0-9._-]/', '_', substr($peerId, 0, 80)) ?: 'meetdx';
            $username = $expires . ':' . $safePeer;
            $credential = base64_encode(hash_hmac('sha1', $username, $secret, true));

            $servers[] = [
                'urls'       => array_values((array) $turn['urls']),
                'username'   => $username,
                'credential' => $credential,
            ];
        }

        return $servers;
    }

    /**
     * @return array<string, mixed>
     */
    private function authenticatePeer(string $roomId, string $peerId, string $token): array
    {
        if ($peerId === '' || $token === '') {
            throw new ApiException('Authentication required', 401, 'UNAUTHORIZED');
        }

        $stmt = $this->pdo->prepare(
            'SELECT peer_id, room_id, display_name, role, token_hash FROM peers WHERE room_id = :room_id AND peer_id = :peer_id'
        );
        $stmt->execute([':room_id' => $roomId, ':peer_id' => $peerId]);
        $peer = $stmt->fetch();
        $stmt->closeCursor();

        if ($peer === false) {
            $roomCheck = $this->pdo->prepare('SELECT 1 FROM rooms WHERE room_id = :room_id');
            $roomCheck->execute([':room_id' => $roomId]);
            $roomExists = $roomCheck->fetchColumn() !== false;
            $roomCheck->closeCursor();
            if (!$roomExists) {
                throw new ApiException('Room no longer exists', 404, 'ROOM_NOT_FOUND');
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
        $this->touchRoom($roomId, $now);
    }

    private function deletePeerAndSignals(string $roomId, string $peerId): void
    {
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
    private function runImmediateTransaction(callable $fn): mixed
    {
        $this->pdo->exec('BEGIN IMMEDIATE');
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
}
