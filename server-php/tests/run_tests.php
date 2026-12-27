<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/api/bootstrap.php';

$passed = 0;
$failed = 0;

function assert_true(bool $cond, string $message): void
{
    if (!$cond) {
        throw new RuntimeException('Assertion failed: ' . $message);
    }
}

function assert_same(mixed $expected, mixed $actual, string $message): void
{
    if ($expected !== $actual) {
        throw new RuntimeException(sprintf(
            'Assertion failed (%s): expected %s, got %s',
            $message,
            var_export($expected, true),
            var_export($actual, true)
        ));
    }
}

function assert_api_error(callable $fn, string $expectedCode, int $expectedStatus, string $label): void
{
    try {
        $fn();
    } catch (ApiException $e) {
        assert_same($expectedCode, $e->errorCode, $label . ' errorCode');
        assert_same($expectedStatus, $e->statusCode, $label . ' statusCode');
        return;
    }
    throw new RuntimeException("Expected ApiException($expectedCode) was not thrown: $label");
}

/**
 * @param array<string, mixed> $configOverrides
 */
function run_test(string $name, callable $fn, int &$passed, int &$failed, array $configOverrides = []): void
{
    $tmpDb = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_test_' . bin2hex(random_bytes(6)) . '.sqlite';
    $config = meetdx_load_config(dirname(__DIR__));
    $config['db_path']              = $tmpDb;
    $config['cleanup_interval_sec'] = 10;
    $config['peer_timeout_sec']     = 30;
    $config['signal_ttl_sec']       = 60;
    $config['room_idle_ttl_sec']    = 120;
    if ($configOverrides !== []) {
        $config = array_replace_recursive($config, $configOverrides);
        if (array_key_exists('ice_servers', $configOverrides)) {
            $config['ice_servers'] = is_array($configOverrides['ice_servers'])
                ? array_values($configOverrides['ice_servers'])
                : $configOverrides['ice_servers'];
        }
        if (isset($configOverrides['turn']) && is_array($configOverrides['turn']) && array_key_exists('urls', $configOverrides['turn'])) {
            $config['turn']['urls'] = is_array($configOverrides['turn']['urls'])
                ? array_values($configOverrides['turn']['urls'])
                : $configOverrides['turn']['urls'];
        }
    }

    $pdo = null;
    try {
        $pdo = meetdx_open_db($tmpDb);
        $service = new SignalingService($pdo, $config);
        $fn($service, $pdo);
        echo "[PASS] $name\n";
        $passed++;
    } catch (Throwable $e) {
        echo "[FAIL] $name -> {$e->getMessage()}\n";
        $failed++;
    } finally {
        $pdo = null;
        foreach ([$tmpDb, $tmpDb . '-wal', $tmpDb . '-shm'] as $file) {
            if (is_file($file)) {
                @unlink($file);
            }
        }
    }
}

run_test('WAL mode & schema initialization', function (SignalingService $svc): void {
    $h = $svc->health();
    assert_true($h['ok'] === true, 'health ok');
    assert_same('wal', $h['journal_mode'], 'SQLite journal_mode must be wal');
}, $passed, $failed);

run_test('Room creation & passcode/host authentication', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('Weekly Sync', 'secret-1234', 3, null, $t0);
    assert_true($room['requires_passcode'] === true, 'requires_passcode');

    $info = $svc->getRoomInfo($room['room_id'], $t0);
    assert_same(0, $info['peer_count'], 'initial peer_count');

    assert_api_error(
        fn () => $svc->joinRoom($room['room_id'], 'Bob', 'wrong-pass', null, $t0),
        'INVALID_PASSCODE',
        401,
        'wrong passcode'
    );

    $host = $svc->joinRoom($room['room_id'], 'Alice', null, $room['host_secret'], $t0);
    assert_same('host', $host['role'], 'host role');

    $guest = $svc->joinRoom($room['room_id'], 'Bob', 'secret-1234', null, $t0);
    assert_same('participant', $guest['role'], 'participant role');
    assert_same(2, count($guest['peers']), 'two peers in room');
}, $passed, $failed);

run_test('Room capacity, host lock, and kick control', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('Small Room', null, 2, 'room-cap-01', $t0);
    $host = $svc->joinRoom('room-cap-01', 'Host', null, $room['host_secret'], $t0);
    $p2   = $svc->joinRoom('room-cap-01', 'Guest1', null, null, $t0);

    assert_api_error(
        fn () => $svc->joinRoom('room-cap-01', 'Guest2', null, null, $t0),
        'ROOM_FULL',
        409,
        'room full'
    );

    assert_api_error(
        fn () => $svc->roomControl('room-cap-01', $p2['peer_id'], $p2['token'], 'lock', null, $t0),
        'FORBIDDEN',
        403,
        'non-host lock forbidden'
    );

    $svc->roomControl('room-cap-01', $host['peer_id'], $host['token'], 'kick', $p2['peer_id'], $t0);
    $svc->roomControl('room-cap-01', $host['peer_id'], $host['token'], 'lock', null, $t0);

    assert_api_error(
        fn () => $svc->joinRoom('room-cap-01', 'Guest3', null, null, $t0),
        'ROOM_LOCKED',
        403,
        'locked room rejects new guest'
    );
}, $passed, $failed);

run_test('SDP/ICE exchange with cursor polling and explicit ACK deletion', function (SignalingService $svc, PDO $pdo): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('Call', null, 4, 'call-001', $t0);
    $a = $svc->joinRoom('call-001', 'PeerA', null, $room['host_secret'], $t0);
    $b = $svc->joinRoom('call-001', 'PeerB', null, null, $t0);

    $s1 = $svc->sendSignal('call-001', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'v=0 offer', 'generation' => 0], $t0);
    $s2 = $svc->sendSignal('call-001', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['candidate' => 'cand-1', 'generation' => 0], $t0);

    $poll1 = $svc->pollSignals('call-001', $b['peer_id'], $b['token'], 0, 0, $t0 + 1);
    assert_same(2, count($poll1['signals']), 'first poll receives 2 signals');

    $pollRetry = $svc->pollSignals('call-001', $b['peer_id'], $b['token'], 0, 0, $t0 + 2);
    assert_same(2, count($pollRetry['signals']), 'unacked signals survive retry');

    $pollAck = $svc->pollSignals('call-001', $b['peer_id'], $b['token'], $poll1['last_id'], $poll1['last_id'], $t0 + 3);
    assert_same(0, count($pollAck['signals']), 'no new signals after cursor');
    assert_same(0, (int) $pdo->query('SELECT COUNT(*) FROM signals')->fetchColumn(), 'acked signals purged');
    assert_true($s2['signal_id'] > $s1['signal_id'], 'signal IDs increment');
}, $passed, $failed);

run_test('Token isolation & cross-room protection', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $r1 = $svc->createRoom('Room1', null, 4, 'room-iso-1', $t0);
    $r2 = $svc->createRoom('Room2', null, 4, 'room-iso-2', $t0);

    $a = $svc->joinRoom('room-iso-1', 'Alice', null, $r1['host_secret'], $t0);
    $b = $svc->joinRoom('room-iso-2', 'Bob', null, $r2['host_secret'], $t0);

    assert_api_error(
        fn () => $svc->pollSignals('room-iso-1', $a['peer_id'], 'forged-token', 0, 0, $t0),
        'UNAUTHORIZED',
        401,
        'forged token'
    );
    assert_api_error(
        fn () => $svc->sendSignal('room-iso-1', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'x'], $t0),
        'TARGET_NOT_FOUND',
        404,
        'cross-room target rejected'
    );
}, $passed, $failed);

run_test('Automatic cleanup of stale peers, expired signals, and idle rooms', function (SignalingService $svc, PDO $pdo): void {
    $t0 = 1_700_000_000;
    $activeRoom = $svc->createRoom('Active', null, 4, 'room-active', $t0);
    $svc->createRoom('Idle', null, 4, 'room-idle', $t0);

    $alive = $svc->joinRoom('room-active', 'AliveUser', null, $activeRoom['host_secret'], $t0);
    $stale = $svc->joinRoom('room-active', 'StaleUser', null, null, $t0);
    $svc->sendSignal('room-active', $alive['peer_id'], $alive['token'], $stale['peer_id'], 'offer', ['sdp' => 'old'], $t0);

    $svc->heartbeat('room-active', $alive['peer_id'], $alive['token'], 0, $t0 + 25);

    $c1 = $svc->cleanup($t0 + 40, true);
    assert_same(1, $c1['peers'], '1 stale peer removed');
    assert_same(1, $c1['signals'], '1 orphaned signal removed');
    assert_same(0, $c1['rooms'], 'idle room not yet past 120s TTL');

    // Refresh AliveUser at +115s (before room-idle passes 120s TTL), then verify forced cleanup at +130s
    $svc->heartbeat('room-active', $alive['peer_id'], $alive['token'], 0, $t0 + 115);
    $c2 = $svc->cleanup($t0 + 130, true);
    assert_same(1, $c2['rooms'], '1 idle empty room removed');

    $roomsLeft = $pdo->query('SELECT room_id FROM rooms')->fetchAll(PDO::FETCH_COLUMN);
    assert_same(['room-active'], $roomsLeft, 'only active room remains');
}, $passed, $failed);

run_test('Graceful leave removes peer and pending signals immediately', function (SignalingService $svc, PDO $pdo): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('LeaveTest', null, 4, 'room-leave', $t0);
    $a = $svc->joinRoom('room-leave', 'A', null, $room['host_secret'], $t0);
    $b = $svc->joinRoom('room-leave', 'B', null, null, $t0);

    $svc->sendSignal('room-leave', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'hi'], $t0);
    $svc->leaveRoom('room-leave', $b['peer_id'], $b['token'], $t0 + 1);

    assert_same(1, (int) $pdo->query('SELECT COUNT(*) FROM peers')->fetchColumn(), 'only 1 peer left');
    assert_same(0, (int) $pdo->query('SELECT COUNT(*) FROM signals')->fetchColumn(), 'pending signals cleared');
}, $passed, $failed);

run_test('Ephemeral coturn REST HMAC-SHA1 TURN credentials', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $secret = 'meetdx-super-secret-turn-key-123456';
    $svc->createRoom('TurnRoom', null, 4, 'room-turn', $t0);
    $joined = $svc->joinRoom('room-turn', 'Alice', null, null, $t0);

    assert_same(2, count($joined['ice_servers']), 'STUN + TURN server entries');
    $turnEntry = $joined['ice_servers'][1];
    $expectedUser = ($t0 + 600) . ':' . $joined['peer_id'];
    $expectedCred = base64_encode(hash_hmac('sha1', $expectedUser, $secret, true));
    assert_same($expectedUser, $turnEntry['username'], 'TURN username format');
    assert_same($expectedCred, $turnEntry['credential'], 'TURN HMAC-SHA1 credential');
}, $passed, $failed, [
    'turn' => [
        'enabled'       => true,
        'urls'          => ['turn:turn.example.com:3478?transport=udp'],
        'shared_secret' => 'meetdx-super-secret-turn-key-123456',
        'ttl_sec'       => 600,
    ],
]);

run_test('SQLite RateLimiter enforces per-IP quota and resets after window', function (SignalingService $_svc, PDO $pdo): void {
    $limiter = new RateLimiter($pdo);
    $t0 = 1_700_000_000;
    $limiter->enforce('join_room', 2, 60, '203.0.113.10', $t0);
    $limiter->enforce('join_room', 2, 60, '203.0.113.10', $t0 + 10);
    assert_api_error(
        fn () => $limiter->enforce('join_room', 2, 60, '203.0.113.10', $t0 + 20),
        'RATE_LIMITED',
        429,
        '3rd request inside 60s window'
    );
    // Different IP is unaffected
    $limiter->enforce('join_room', 2, 60, '203.0.113.11', $t0 + 20);
    // Same IP succeeds after window expires
    $limiter->enforce('join_room', 2, 60, '203.0.113.10', $t0 + 61);
}, $passed, $failed);

run_test('Heartbeat reports pending_signals count for mid-call renegotiation wake', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('RenegRoom', null, 4, 'room-reneg', $t0);
    $a = $svc->joinRoom('room-reneg', 'Alice', null, $room['host_secret'], $t0);
    $b = $svc->joinRoom('room-reneg', 'Bob', null, null, $t0);

    $hb0 = $svc->heartbeat('room-reneg', $b['peer_id'], $b['token'], 0, $t0 + 1);
    assert_same(0, $hb0['pending_signals'], 'no pending signals initially');

    $s1 = $svc->sendSignal('room-reneg', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'screen-share', 'generation' => 0], $t0 + 2);
    $hb1 = $svc->heartbeat('room-reneg', $b['peer_id'], $b['token'], 0, $t0 + 3);
    assert_same(1, $hb1['pending_signals'], '1 pending renegotiation offer detected');

    $hb2 = $svc->heartbeat('room-reneg', $b['peer_id'], $b['token'], $s1['signal_id'], $t0 + 4);
    assert_same(0, $hb2['pending_signals'], '0 pending after cursor advances');
}, $passed, $failed);

run_test('Non-forced cleanup via heartbeat deletes idle room and checkpoints WAL without SQLITE_LOCKED', function (SignalingService $svc, PDO $pdo): void {
    $t0 = 1_700_000_000;
    $activeRoom = $svc->createRoom('ActiveHB', null, 4, 'room-hb-active', $t0);
    $svc->createRoom('IdleHB', null, 4, 'room-hb-idle', $t0);
    $alive = $svc->joinRoom('room-hb-active', 'AliveUser', null, $activeRoom['host_secret'], $t0);

    // After 125s (> room_idle_ttl_sec=120 and > cleanup_interval_sec=10), heartbeat triggers
    // non-forced cleanup($now, false) + PRAGMA wal_checkpoint(PASSIVE) on the same PDO connection.
    $hb = $svc->heartbeat('room-hb-active', $alive['peer_id'], $alive['token'], 0, $t0 + 125);
    assert_true($hb['ok'] === true, 'heartbeat succeeds without SQLITE_LOCKED');

    $roomsLeft = $pdo->query('SELECT room_id FROM rooms')->fetchAll(PDO::FETCH_COLUMN);
    assert_same(['room-hb-active'], $roomsLeft, 'idle room purged automatically during heartbeat');
}, $passed, $failed);

run_test('Kicked peer receives PEER_NOT_FOUND (401) distinct from UNAUTHORIZED', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('KickAuth', null, 4, 'room-kick-auth', $t0);
    $host = $svc->joinRoom('room-kick-auth', 'Host', null, $room['host_secret'], $t0);
    $guest = $svc->joinRoom('room-kick-auth', 'Guest', null, null, $t0);

    $svc->roomControl('room-kick-auth', $host['peer_id'], $host['token'], 'kick', $guest['peer_id'], $t0 + 1);

    assert_api_error(
        fn () => $svc->pollSignals('room-kick-auth', $guest['peer_id'], $guest['token'], 0, 0, $t0 + 2),
        'PEER_NOT_FOUND',
        401,
        'kicked peer poll returns PEER_NOT_FOUND'
    );
    assert_api_error(
        fn () => $svc->heartbeat('room-kick-auth', $guest['peer_id'], $guest['token'], 0, $t0 + 2),
        'PEER_NOT_FOUND',
        401,
        'kicked peer heartbeat returns PEER_NOT_FOUND'
    );
}, $passed, $failed);

run_test('Signaling rate limit and pending queue caps reject floods with 429', function (SignalingService $svc): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('LimitRoom', null, 4, 'room-limit', $t0);
    $a = $svc->joinRoom('room-limit', 'Alice', null, $room['host_secret'], $t0);
    $b = $svc->joinRoom('room-limit', 'Bob', null, null, $t0);

    // Queue cap is 3 per peer; peer rate limit is 5 authenticated sendSignal attempts per 60s.
    $s1 = $svc->sendSignal('room-limit', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['c' => 1], $t0);
    $s2 = $svc->sendSignal('room-limit', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['c' => 2], $t0);
    $s3 = $svc->sendSignal('room-limit', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['c' => 3], $t0);

    // Attempt #4 consumes rate-limit slot 4 and hits SIGNAL_QUEUE_FULL (3 unread already queued)
    assert_api_error(
        fn () => $svc->sendSignal('room-limit', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['c' => 4], $t0),
        'SIGNAL_QUEUE_FULL',
        429,
        '4th unread signal hits peer queue cap'
    );

    // Bob polls & ACKs all 3 -> queue frees up; attempt #5 succeeds (rate count=5), attempt #6 hits RATE_LIMITED
    $svc->pollSignals('room-limit', $b['peer_id'], $b['token'], 0, $s3['signal_id'], $t0 + 1);
    $s4 = $svc->sendSignal('room-limit', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['c' => 4], $t0 + 2);
    assert_true($s4['signal_id'] > $s3['signal_id'], 'signal succeeds once queue drains');

    assert_api_error(
        fn () => $svc->sendSignal('room-limit', $a['peer_id'], $a['token'], $b['peer_id'], 'ice', ['c' => 5], $t0 + 3),
        'RATE_LIMITED',
        429,
        '6th send attempt inside 60s window hits peer rate limit'
    );
    assert_true($s2['signal_id'] > $s1['signal_id'], 'signal IDs strictly increase');
}, $passed, $failed, [
    'max_pending_signals_per_peer' => 3,
    'max_pending_signals_per_room' => 10,
    'signal_rate_peer_max'         => 5,
    'signal_rate_peer_window_sec'  => 60,
]);

run_test('P1-02/P1-03: Two-phase HTTP protection rejects wrong-URL 404, verifies origin_probe proof, and checks .sqlite/.sqlite-wal/.sqlite-shm', function (SignalingService $_svc): void {
    $webRoot = dirname(__DIR__);
    $dataDir = $webRoot . DIRECTORY_SEPARATOR . 'data';

    // Helper simulating a REAL server pointing to THIS MeetDX installation
    $makeValidOriginProber = static function (array $extStatuses) use ($dataDir): callable {
        return static function (string $url) use ($dataDir, $extStatuses): array {
            if (preg_match('/action=origin_probe&nonce=([0-9a-f]+)/', $url, $m) === 1) {
                $chal = $dataDir . DIRECTORY_SEPARATOR . '.meetdx_origin_challenge_' . $m[1] . '.txt';
                if (is_file($chal)) {
                    return [
                        'status' => 200,
                        'body'   => json_encode(['ok' => true, 'proof' => trim((string) file_get_contents($chal))]),
                    ];
                }
                return ['status' => 404, 'body' => '{"ok":false}'];
            }
            foreach ($extStatuses as $ext => $code) {
                if (str_ends_with($url, $ext)) {
                    return ['status' => $code, 'body' => ''];
                }
            }
            return ['status' => 403, 'body' => ''];
        };
    };

    // 1. Outside-webroot DB is safe even under standalone Nginx or PHP built-in server
    $outsideCfg = [
        'db_path'   => sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_ext.sqlite',
        '_web_root' => $webRoot,
    ];
    $chkOut = meetdx_check_storage_protection($outsideCfg, 'nginx/1.24.0', $webRoot, [], null, 'cli-server');
    assert_true($chkOut['ok'] === true, 'outside-webroot DB is safe');

    // 2. Public data/ fails closed by default when allow_public_data_dir is omitted/false
    $pubCfg = [
        'db_path'   => $dataDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
        '_web_root' => $webRoot,
    ];
    $chkDefault = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58', $webRoot, [], $makeValidOriginProber([]), 'fpm-fcgi');
    assert_true($chkDefault['ok'] === false, 'public data/ fails closed by default');

    // 3. Missing trusted_base_url fails closed even with attacker HTTP_HOST
    $pubCfg['allow_public_data_dir'] = true;
    $chkNoTrusted = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58', $webRoot, ['HTTP_HOST' => 'evil.invalid'], fn () => 404, 'fpm-fcgi');
    assert_true($chkNoTrusted['ok'] === false, 'missing trusted_base_url fails closed');

    // 4. P1-02 (v0.2.14): WRONG trusted_base_url returning 404 on ALL endpoints (including origin_probe) MUST FAIL CLOSED!
    $pubCfg['trusted_base_url'] = 'https://example.com/wrong-subdir';
    $chkWrongUrl404 = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58', $webRoot, [], fn () => ['status' => 404, 'body' => 'Not Found'], 'fpm-fcgi');
    assert_true($chkWrongUrl404['ok'] === false, 'wrong trusted_base_url returning 404 fails closed');
    assert_true($chkWrongUrl404['origin_verified'] === false, 'origin_verified is false on 404');

    // 5. Wrong/different MeetDX installation returning HTTP 200 with mismatched proof MUST FAIL CLOSED!
    $chkWrongProof = meetdx_check_storage_protection(
        $pubCfg,
        'Apache/2.4.58',
        $webRoot,
        [],
        fn (string $u) => str_contains($u, 'origin_probe')
            ? ['status' => 200, 'body' => '{"ok":true,"proof":"wrong-proof"}']
            : ['status' => 403, 'body' => ''],
        'fpm-fcgi'
    );
    assert_true($chkWrongProof['ok'] === false, 'mismatched origin proof fails closed');

    // 6. Valid origin proof + .sqlite-wal returning HTTP 200 MUST FAIL CLOSED!
    $pubCfg['trusted_base_url'] = 'https://meet.example.com';
    $chkWal200 = meetdx_check_storage_protection(
        $pubCfg,
        'Apache/2.4.58',
        $webRoot,
        [],
        $makeValidOriginProber(['.sqlite' => 403, '.sqlite-wal' => 200, '.sqlite-shm' => 403]),
        'fpm-fcgi'
    );
    assert_true($chkWal200['ok'] === false, 'exposed .sqlite-wal fails closed even when origin verified');

    // 7. Valid origin proof + 403 on .sqlite, .sqlite-wal, .sqlite-shm PASSES!
    $chkValid = meetdx_check_storage_protection(
        $pubCfg,
        'Apache/2.4.58',
        $webRoot,
        ['HTTP_HOST' => 'spoofed.invalid'],
        $makeValidOriginProber(['.sqlite' => 403, '.sqlite-wal' => 403, '.sqlite-shm' => 403]),
        'fpm-fcgi'
    );
    assert_true($chkValid['ok'] === true, 'valid origin proof + 403 on all 3 SQLite extensions passes');
    assert_true($chkValid['origin_verified'] === true, 'origin_verified is true');
}, $passed, $failed);

run_test('P1-01: Subdirectory install under DOCUMENT_ROOT resolves outside DOCUMENT_ROOT and blocks exposed sibling DB', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_docroot_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'meetdx';
    $dataDir = $installDir . DIRECTORY_SEPARATOR . 'data';
    mkdir($dataDir, 0750, true);
    file_put_contents($installDir . DIRECTORY_SEPARATOR . '.htaccess', "<FilesMatch \"\\.sqlite\">\nRequire all denied\n</FilesMatch>\n");
    file_put_contents($dataDir . DIRECTORY_SEPARATOR . '.htaccess', "Require all denied\n");

    try {
        // 1. Auto mode with writable parent of httpdocs must place DB in sandbox/meetdx-data (OUTSIDE httpdocs), NOT httpdocs/meetdx-data
        $resolved = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_true($resolved['outside_webroot'] === true, 'resolved path is outside DOCUMENT_ROOT');
        assert_true(!meetdx_is_path_inside($resolved['path'], $httpdocs), 'resolved DB is NOT inside httpdocs');
        assert_true(str_contains($resolved['path'], 'meetdx-data'), 'uses sibling meetdx-data outside httpdocs');

        // 2. If someone explicitly places DB in httpdocs/meetdx-data/meetdx.sqlite (sibling inside DOCUMENT_ROOT),
        //    outside_webroot MUST be false and protection MUST fail closed (503 STORAGE_UNSAFE)
        $exposedCfg = [
            'db_path'          => $httpdocs . DIRECTORY_SEPARATOR . 'meetdx-data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
            '_web_root'        => $installDir,
            '_public_web_root' => $httpdocs,
        ];
        $chkExposed = meetdx_check_storage_protection($exposedCfg, 'Apache/2.4.58', $httpdocs, []);
        assert_true($chkExposed['outside_webroot'] === false, 'sibling inside DOCUMENT_ROOT is NOT outside_webroot');
        assert_true($chkExposed['ok'] === false, 'unprotected sibling inside DOCUMENT_ROOT fails closed');

        assert_api_error(
            fn () => meetdx_enforce_storage_protection($exposedCfg, 'Apache/2.4.58', $httpdocs, []),
            'STORAGE_UNSAFE',
            503,
            'API refuses to start on exposed sibling DB'
        );

        // 3. Plesk Apache+Nginx proxy with DB inside DOCUMENT_ROOT fails closed unless nginx_protected=true
        $pubDataCfg = [
            'db_path'               => $dataDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
            'allow_public_data_dir' => true,
            'trusted_base_url'      => 'https://meet.example.com/meetdx',
            '_web_root'             => $installDir,
            '_public_web_root'      => $httpdocs,
        ];
        $pleskEnv = ['HTTP_X_ACCEL_INTERNAL' => '/internal', 'HTTP_HOST' => 'meet.example.com'];
        $chkPlesk = meetdx_check_storage_protection(
            $pubDataCfg,
            'Apache',
            $httpdocs,
            $pleskEnv,
            fn () => 403,
            'fpm-fcgi'
        );
        assert_true($chkPlesk['plesk_nginx_proxy'] === true, 'Plesk Nginx proxy detected');
        assert_true($chkPlesk['ok'] === false, 'Plesk Nginx proxy fails closed without nginx_protected');

        $pubDataCfg['nginx_protected'] = true;
        $pleskProber = static function (string $url) use ($dataDir): array {
            if (preg_match('/action=origin_probe&nonce=([0-9a-f]+)/', $url, $m) === 1) {
                $c = $dataDir . DIRECTORY_SEPARATOR . '.meetdx_origin_challenge_' . $m[1] . '.txt';
                return is_file($c)
                    ? ['status' => 200, 'body' => json_encode(['ok' => true, 'proof' => trim((string) file_get_contents($c))])]
                    : ['status' => 404, 'body' => ''];
            }
            return ['status' => 403, 'body' => ''];
        };
        $chkPleskOk = meetdx_check_storage_protection(
            $pubDataCfg,
            'Apache',
            $httpdocs,
            $pleskEnv,
            $pleskProber,
            'fpm-fcgi'
        );
        assert_true($chkPleskOk['ok'] === true, 'Plesk Nginx proxy passes once nginx_protected=true and HTTP 403 verified');
    } finally {
        // Recursive cleanup of sandbox temp dir
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-02: Multiple installs under same DOCUMENT_ROOT get isolated SQLite DBs and legacy DB migrates safely', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_multi_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $dirA = $httpdocs . DIRECTORY_SEPARATOR . 'prod';
    $dirB = $httpdocs . DIRECTORY_SEPARATOR . 'staging';
    mkdir($dirA . DIRECTORY_SEPARATOR . 'data', 0750, true);
    mkdir($dirB . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        // Seed a legacy v0.2.7 DB inside prod/data/meetdx.sqlite with an existing room
        $legacyDbA = $dirA . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $legacyPdo = meetdx_open_db($legacyDbA);
        $legacyCfg = require dirname(__DIR__) . '/config.example.php';
        $legacySvc = new SignalingService($legacyPdo, $legacyCfg);
        $legacySvc->createRoom('Preserved Prod Room', null, 8, 'prod-legacy-01', 1_700_000_000);
        $legacySvc = null;
        $legacyPdo = null;

        // Resolve both installations under same DOCUMENT_ROOT
        $resA = meetdx_resolve_db_path(['db_path' => 'auto'], $dirA, $httpdocs);
        $resB = meetdx_resolve_db_path(['db_path' => 'auto'], $dirB, $httpdocs);

        assert_true($resA['outside_webroot'] === true, 'prod DB is outside DOCUMENT_ROOT');
        assert_true($resB['outside_webroot'] === true, 'staging DB is outside DOCUMENT_ROOT');
        assert_true($resA['path'] !== $resB['path'], 'prod and staging use distinct SQLite DB files');
        assert_true($resA['instance_id'] !== $resB['instance_id'], 'distinct instance IDs');
        assert_true($resA['migration']['migrated'] === true, 'legacy v0.2.7 DB was migrated to isolated prod instance');
        assert_true(meetdx_is_migrated_sentinel($legacyDbA), 'legacy public data DB atomically retired to non-SQLite sentinel');

        // Verify migrated prod DB still holds the legacy room, while staging DB is isolated
        $pdoA = meetdx_open_db($resA['path']);
        $svcA = new SignalingService($pdoA, $legacyCfg);
        $infoA = $svcA->getRoomInfo('prod-legacy-01', 1_700_000_005);
        assert_same('Preserved Prod Room', $infoA['title'], 'migrated room preserved in prod DB');

        $pdoB = meetdx_open_db($resB['path']);
        $svcB = new SignalingService($pdoB, $legacyCfg);
        assert_api_error(
            fn () => $svcB->getRoomInfo('prod-legacy-01', 1_700_000_005),
            'ROOM_NOT_FOUND',
            404,
            'staging DB is completely isolated from prod DB'
        );
        $pdoA = null;
        $pdoB = null;
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-04: sendSignal deduplicates retries by client_signal_id without duplicate rows or extra quota use', function (SignalingService $svc, PDO $pdo): void {
    $t0 = 1_700_000_000;
    $room = $svc->createRoom('IdempRoom', null, 4, 'room-idemp', $t0);
    $a = $svc->joinRoom('room-idemp', 'Alice', null, $room['host_secret'], $t0);
    $b = $svc->joinRoom('room-idemp', 'Bob', null, null, $t0);

    $first = $svc->sendSignal('room-idemp', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'v=0', 'generation' => 0], $t0, 'req-offer-001');
    assert_true($first['deduplicated'] === false, 'first send is not deduplicated');

    // Simulated response drop -> sender retries exact same client_signal_id
    $retry1 = $svc->sendSignal('room-idemp', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'v=0', 'generation' => 0], $t0 + 1, 'req-offer-001');
    assert_true($retry1['deduplicated'] === true, 'retry is recognized as duplicate');
    assert_same($first['signal_id'], $retry1['signal_id'], 'returns original signal_id');
    assert_same(1, (int) $pdo->query('SELECT COUNT(*) FROM signals')->fetchColumn(), 'only 1 row in signals table');

    // Even after Bob polls & ACKs (deletes row from signals), a late retry still deduplicates via signal_dedupe
    $svc->pollSignals('room-idemp', $b['peer_id'], $b['token'], 0, $first['signal_id'], $t0 + 2);
    assert_same(0, (int) $pdo->query('SELECT COUNT(*) FROM signals')->fetchColumn(), 'signals row purged after ACK');

    $retry2 = $svc->sendSignal('room-idemp', $a['peer_id'], $a['token'], $b['peer_id'], 'offer', ['sdp' => 'v=0', 'generation' => 0], $t0 + 3, 'req-offer-001');
    assert_true($retry2['deduplicated'] === true, 'late retry after ACK still deduplicated');
    assert_same(0, (int) $pdo->query('SELECT COUNT(*) FROM signals')->fetchColumn(), 'late retry did NOT re-insert signal');
}, $passed, $failed, [
    'signal_rate_peer_max' => 1, // Strict limit=1 proves deduplicated retries do not burn rate-limit quota
    'signal_rate_peer_window_sec' => 60,
]);

run_test('P1-01: Legacy shared v0.2.8 DB is NEVER stolen by staging on first access; only explicitly authorized owner migrates it', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_shared_v028_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $prodDir = $httpdocs . DIRECTORY_SEPARATOR . 'prod';
    $stagingDir = $httpdocs . DIRECTORY_SEPARATOR . 'staging';
    $outsideSharedDir = $sandbox . DIRECTORY_SEPARATOR . 'meetdx-data';
    mkdir($prodDir . DIRECTORY_SEPARATOR . 'data', 0750, true);
    mkdir($stagingDir . DIRECTORY_SEPARATOR . 'data', 0750, true);
    mkdir($outsideSharedDir, 0750, true);

    try {
        // Seed a legacy shared v0.2.8 DB (meetdx-data/meetdx.sqlite) containing prod data
        $sharedDb = $outsideSharedDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';
        $pdo = meetdx_open_db($sharedDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Production Secret Sync', null, 8, 'prod-only-room', 1_700_000_000);
        $svc = null;
        $pdo = null;

        // 1. Staging accessed FIRST without explicit adopt flag -> MUST NOT steal prod's DB; fails closed with MIGRATION_REQUIRED
        $resStaging = meetdx_resolve_db_path(['db_path' => 'auto'], $stagingDir, $httpdocs);
        assert_true($resStaging['migration']['migrated'] === false, 'staging did NOT steal shared DB');
        assert_same('ambiguous_shared_db', $resStaging['migration']['status'], 'reports ambiguous_shared_db');
        assert_true(is_file($sharedDb), 'original shared DB remains completely intact');

        $stagingCfg = [
            'db_path'          => $resStaging['path'],
            'instance_id'      => $resStaging['instance_id'],
            '_db_migration'    => $resStaging['migration'],
            '_web_root'        => $stagingDir,
            '_public_web_root' => $httpdocs,
        ];
        assert_api_error(
            fn () => meetdx_enforce_storage_protection($stagingCfg, 'Apache/2.4.58', $httpdocs, []),
            'MIGRATION_REQUIRED',
            503,
            'staging refuses to start on ambiguous shared DB'
        );

        // 2. Prod explicitly adopts the shared DB -> migrates safely + archives private backup
        $resProd = meetdx_resolve_db_path(['db_path' => 'auto', 'adopt_legacy_shared_db' => true], $prodDir, $httpdocs);
        assert_true($resProd['migration']['migrated'] === true, 'prod explicitly adopted shared DB');
        assert_true(is_string($resProd['migration']['backup']) && is_file($resProd['migration']['backup']), 'non-public backup preserved');
        assert_true(meetdx_is_migrated_sentinel($sharedDb), 'shared DB atomically retired to non-SQLite sentinel');

        // Verify prod has the room and owner_instance_id stamped
        $prodPdo = meetdx_open_db($resProd['path']);
        $prodSvc = new SignalingService($prodPdo, $baseCfg);
        $info = $prodSvc->getRoomInfo('prod-only-room', 1_700_000_010);
        assert_same('Production Secret Sync', $info['title'], 'prod preserved migrated data');
        assert_same($resProd['instance_id'], meetdx_read_db_owner_instance_id($resProd['path']), 'owner_instance_id stamped in meta');
        $prodPdo = null;

        // 3. Staging now starts cleanly with its own isolated empty DB
        $resStaging2 = meetdx_resolve_db_path(['db_path' => 'auto'], $stagingDir, $httpdocs);
        assert_same('none', $resStaging2['migration']['status'], 'staging starts cleanly after prod adopted shared DB');
        assert_true($resStaging2['path'] !== $resProd['path'], 'staging and prod DB paths are distinct');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-02: Failed SQLite migration rolls back cleanly, preserves original DB, and API fails closed (503 MIGRATION_FAILED)', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_mig_fail_' . bin2hex(random_bytes(5));
    $srcDir = $sandbox . DIRECTORY_SEPARATOR . 'legacy';
    $dstDir = $sandbox . DIRECTORY_SEPARATOR . 'target';
    $bakRoot = $sandbox . DIRECTORY_SEPARATOR . '_legacy_backups';
    mkdir($srcDir, 0750, true);

    try {
        $srcDb = $srcDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $dstDb = $dstDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';

        $pdo = meetdx_open_db($srcDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Must Not Be Lost', null, 8, 'rollback-room-1', 1_700_000_000);
        $svc = null;
        $pdo = null;

        // Inject failure right before atomic commit
        $mig = meetdx_migrate_legacy_sqlite(
            $srcDb,
            $dstDb,
            $bakRoot,
            'inst_test_rollback',
            static function (): void {
                throw new RuntimeException('Simulated disk I/O error before commit');
            }
        );

        assert_true($mig['migrated'] === false, 'migration reported failure');
        assert_same('failed', $mig['status'], 'status is failed');
        assert_true(str_contains((string) $mig['error'], 'Simulated disk I/O error'), 'error message preserved');
        assert_true(!is_file($dstDb), 'partial target DB was NOT promoted');
        assert_true(is_file($srcDb), 'original source DB completely preserved');

        // Verify original DB still intact and readable
        $verifyPdo = meetdx_open_db($srcDb);
        $verifySvc = new SignalingService($verifyPdo, $baseCfg);
        $info = $verifySvc->getRoomInfo('rollback-room-1', 1_700_000_005);
        assert_same('Must Not Be Lost', $info['title'], 'original room intact after rollback');
        $verifyPdo = null;

        // Verify API refuses to start on migration failure instead of creating an empty DB
        $failedCfg = [
            'db_path'          => $dstDb,
            'instance_id'      => 'inst_test_rollback',
            '_db_migration'    => $mig,
            '_web_root'        => $srcDir,
            '_public_web_root' => $srcDir,
        ];
        assert_api_error(
            fn () => meetdx_enforce_storage_protection($failedCfg, 'Apache/2.4.58', $srcDir, []),
            'MIGRATION_FAILED',
            503,
            'API refuses to start after migration error'
        );
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-02 / CI: Concurrent PHP processes migrating the same legacy DB serialize safely via flock without data loss', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_mig_race_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'app';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        $legacyDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';
        $pdo = meetdx_open_db($legacyDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Concurrent Race Room', null, 8, 'race-room-01', 1_700_000_000);
        $svc = null;
        $pdo = null;

        $bootstrapPath = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'api' . DIRECTORY_SEPARATOR . 'bootstrap.php';
        $workerCode = sprintf(
            'require %s; $r = meetdx_resolve_db_path(["db_path" => "auto"], %s, %s); echo json_encode($r["migration"]);',
            var_export($bootstrapPath, true),
            var_export($installDir, true),
            var_export($httpdocs, true)
        );

        // Spawn 3 concurrent PHP processes attempting to resolve & migrate the exact same legacy DB
        $procs = [];
        $pipesList = [];
        for ($i = 0; $i < 3; $i++) {
            $spec = [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
            $p = proc_open([PHP_BINARY, '-r', $workerCode], $spec, $pipes);
            assert_true(is_resource($p), 'spawned concurrent PHP worker ' . $i);
            fclose($pipes[0]);
            $procs[] = $p;
            $pipesList[] = $pipes;
        }

        $migratedCount = 0;
        foreach ($procs as $idx => $p) {
            $out = stream_get_contents($pipesList[$idx][1]);
            $err = stream_get_contents($pipesList[$idx][2]);
            fclose($pipesList[$idx][1]);
            fclose($pipesList[$idx][2]);
            $exitCode = proc_close($p);
            assert_same(0, $exitCode, 'worker ' . $idx . ' exited 0 (stderr=' . $err . ')');
            $decoded = json_decode((string) $out, true);
            assert_true(is_array($decoded), 'worker ' . $idx . ' returned valid JSON');
            assert_same(null, $decoded['error'] ?? null, 'worker ' . $idx . ' had no migration error');
            if (($decoded['migrated'] ?? false) === true) {
                $migratedCount++;
            }
        }

        assert_same(1, $migratedCount, 'exactly 1 of 3 concurrent workers executed migration');

        // Confirm migrated DB holds intact data and passes integrity_check
        $finalRes = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        $finalPdo = meetdx_open_db($finalRes['path']);
        $chk = $finalPdo->query('PRAGMA integrity_check;');
        assert_same('ok', strtolower((string) $chk->fetchColumn()), 'migrated DB integrity_check ok');
        $chk->closeCursor();
        $finalSvc = new SignalingService($finalPdo, $baseCfg);
        assert_same('Concurrent Race Room', $finalSvc->getRoomInfo('race-room-01', 1_700_000_010)['title'], 'room preserved after concurrent migration');
        $finalPdo = null;
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-01 (v0.2.14): Migration holds SQLite EXCLUSIVE lock blocking concurrent legacy UPDATE and creates integrity-verified restorable backup', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_excl_' . bin2hex(random_bytes(5));
    $srcDir = $sandbox . DIRECTORY_SEPARATOR . 'legacy';
    $dstDir = $sandbox . DIRECTORY_SEPARATOR . 'target';
    $bakRoot = $sandbox . DIRECTORY_SEPARATOR . '_legacy_backups';
    mkdir($srcDir, 0750, true);

    try {
        $srcDb = $srcDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $dstDb = $dstDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';

        $pdo = meetdx_open_db($srcDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Before Update', null, 8, 'excl-room-01', 1_700_000_000);
        $svc = null;
        $pdo = null;

        // While migration is in progress (right before commit), simulate an OLD PHP process
        // attempting a direct SQLite UPDATE on $srcDb (bypassing .migration.lock).
        $legacyWriterBlocked = false;
        $mig = meetdx_migrate_legacy_sqlite(
            $srcDb,
            $dstDb,
            $bakRoot,
            'inst_excl_prod',
            static function () use ($srcDb, &$legacyWriterBlocked): void {
                try {
                    $legacyPdo = new PDO('sqlite:' . $srcDb, null, null, [
                        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                    ]);
                    $legacyPdo->exec('PRAGMA busy_timeout = 50;');
                    $legacyPdo->exec("UPDATE rooms SET title = 'Lost Concurrent Update' WHERE room_id = 'excl-room-01'");
                } catch (PDOException) {
                    // SQLite EXCLUSIVE locking_mode MUST reject the legacy write with SQLITE_BUSY/LOCKED
                    $legacyWriterBlocked = true;
                }
            }
        );

        assert_true($legacyWriterBlocked === true, 'concurrent legacy UPDATE was blocked by SQLite EXCLUSIVE lock');
        assert_true($mig['migrated'] === true, 'migration succeeded cleanly');
        assert_true(is_string($mig['backup']) && is_file($mig['backup']), 'backup file created');

        // Verify target DB has consistent title and integrity_check === ok
        $dstPdo = meetdx_open_db($dstDb);
        $dstSvc = new SignalingService($dstPdo, $baseCfg);
        assert_same('Before Update', $dstSvc->getRoomInfo('excl-room-01', 1_700_000_010)['title'], 'target DB matches snapshot');
        $dstPdo = null;

        // Verify backup DB ALSO passes integrity_check === ok and restores the exact room data
        $bakPdo = new PDO('sqlite:' . (string) $mig['backup'], null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        ]);
        $ic = $bakPdo->query('PRAGMA integrity_check;');
        assert_same('ok', strtolower((string) $ic->fetchColumn()), 'backup DB passes integrity_check');
        $ic->closeCursor();
        $bakSvc = new SignalingService($bakPdo, $baseCfg);
        assert_same('Before Update', $bakSvc->getRoomInfo('excl-room-01', 1_700_000_010)['title'], 'backup DB is restorable and identical');
        $bakPdo = null;

        // P1-02 (v0.2.16): Verify post-migration legacy PDO open/write at old path is REJECTED (no split-brain empty DB!)
        assert_true(meetdx_is_migrated_sentinel($srcDb), 'old path replaced by read-only non-SQLite sentinel');
        $reopenRejected = false;
        try {
            $postLegacy = new PDO('sqlite:' . $srcDb, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
            $postLegacy->exec('PRAGMA journal_mode = WAL;');
            $postLegacy->exec("CREATE TABLE IF NOT EXISTS rooms (room_id TEXT PRIMARY KEY);");
        } catch (PDOException) {
            $reopenRejected = true;
        }
        assert_true($reopenRejected === true, 'post-migration legacy SQLite open at old path rejected with SQLITE_NOTADB');
        assert_api_error(
            fn () => meetdx_open_db($srcDb),
            'DB_MIGRATED',
            503,
            'meetdx_open_db rejects retired sentinel with 503 DB_MIGRATED'
        );
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-02 (v0.2.16): Migration fails closed and rolls back target if legacy DB cannot be retired', function (SignalingService $_svc): void {
    if (DIRECTORY_SEPARATOR === '\\' || (function_exists('posix_geteuid') && posix_geteuid() === 0)) {
        // chmod 0555 directory write restriction is ignored by root / Windows ACLs; skip OS-permission-specific test
        return;
    }
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_retire_fail_' . bin2hex(random_bytes(5));
    $srcDir = $sandbox . DIRECTORY_SEPARATOR . 'readonly_legacy';
    $dstDir = $sandbox . DIRECTORY_SEPARATOR . 'target';
    $bakRoot = $sandbox . DIRECTORY_SEPARATOR . '_legacy_backups';
    mkdir($srcDir, 0750, true);

    try {
        $srcDb = $srcDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $dstDb = $dstDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';

        $pdo = meetdx_open_db($srcDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('ReadOnlyDir Room', null, 8, 'ro-room-1', 1_700_000_000);
        $svc = null;
        $pdo = null;

        // Remove write permission on $srcDir BEFORE commit so sentinel placement fails
        $mig = meetdx_migrate_legacy_sqlite(
            $srcDb,
            $dstDb,
            $bakRoot,
            'inst_ro_fail',
            static function () use ($srcDir): void {
                @chmod($srcDir, 0555);
            }
        );
        @chmod($srcDir, 0755);

        assert_true($mig['migrated'] === false, 'migration fails closed when retirement cannot write sentinel');
        assert_same('failed', $mig['status'], 'status is failed');
        assert_true(!is_file($dstDb), 'promoted target rolled back on retirement failure');
        assert_true(is_file($srcDb) && !meetdx_is_migrated_sentinel($srcDb), 'original source DB preserved intact');
    } finally {
        @chmod($srcDir, 0755);
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-01 / CI (v0.2.19): Failure AFTER sentinel replacement preserves verified backup, restores source DB, blocks API, and supports admin restore', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_post_sentinel_' . bin2hex(random_bytes(5));
    $srcDir = $sandbox . DIRECTORY_SEPARATOR . 'legacy';
    $dstDir = $sandbox . DIRECTORY_SEPARATOR . 'target';
    $bakRoot = $sandbox . DIRECTORY_SEPARATOR . '_legacy_backups';
    mkdir($srcDir, 0750, true);

    try {
        $srcDb = $srcDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $dstDb = $dstDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $statePath = $dstDir . DIRECTORY_SEPARATOR . '.migration.state.json';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';

        $pdo = meetdx_open_db($srcDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Critical Zero-Loss Room', null, 8, 'zero-loss-01', 1_700_000_000);
        $svc = null;
        $pdo = null;

        // Inject failure AFTER sentinel replacement (simulating sidecar unlink failure in Step 6)
        $mig = meetdx_migrate_legacy_sqlite(
            $srcDb,
            $dstDb,
            $bakRoot,
            'inst_post_sentinel',
            null,
            static function (string $retiredSrc, string $promotedDst): void {
                assert_true(meetdx_is_migrated_sentinel($retiredSrc), 'sentinel was already placed before injected failure');
                assert_true(is_file($promotedDst), 'target was already promoted before injected failure');
                throw new RuntimeException('Simulated Step-6 WAL sidecar unlink failure after sentinel');
            }
        );

        // 1. Verified backup MUST still exist and pass integrity_check!
        assert_true($mig['migrated'] === false, 'migration reported failure');
        assert_same('failed', $mig['status'], 'status is failed');
        assert_true(is_string($mig['backup']) && is_file($mig['backup']), 'verified backup was NEVER deleted on failure');
        assert_true($mig['source_restored'] === true, 'source DB automatically restored from verified backup');
        assert_true(!is_file($dstDb), 'promoted target rolled back safely AFTER source restoration succeeded');
        assert_true(is_file($statePath), 'failed .migration.state.json written to fence API');

        // 2. Restored source DB MUST contain the original room intact
        assert_true(!meetdx_is_migrated_sentinel($srcDb), 'source DB is no longer a sentinel');
        $srcCheckPdo = meetdx_open_db($srcDb);
        $srcCheckSvc = new SignalingService($srcCheckPdo, $baseCfg);
        assert_same('Critical Zero-Loss Room', $srcCheckSvc->getRoomInfo('zero-loss-01', 1_700_000_005)['title'], 'source DB data 100% preserved');
        $srcCheckPdo = null;

        // 3. Normal API check sees .migration.state.json and fails closed (503 MIGRATION_FAILED)
        $pending = meetdx_check_pending_migration_state($dstDir, $bakRoot);
        assert_true($pending !== null && $pending['status'] === 'failed', 'API fenced by .migration.state.json');

        // 4. Admin recovery via meetdx_restore_sqlite_from_backup() restores into target and clears state file
        $restored = meetdx_restore_sqlite_from_backup((string) $mig['backup'], $dstDb, $statePath);
        assert_true($restored['restored'] === true, 'admin restore from backup succeeded');
        $restoredState = meetdx_read_migration_state($statePath);
        assert_same('valid', $restoredState['status'], 'completed state persisted after admin restore');
        assert_same('completed', $restoredState['state']['state'] ?? null, 'state recorded as completed');
        $recPdo = meetdx_open_db($dstDb);
        $recSvc = new SignalingService($recPdo, $baseCfg);
        assert_same('Critical Zero-Loss Room', $recSvc->getRoomInfo('zero-loss-01', 1_700_000_010)['title'], 'restored target holds exact data');
        $recPdo = null;
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-01 / CI (v0.2.19): Concurrent PHP request during switching state is fenced until cutover completes and never sees partial DB', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_switch_fence_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'app';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        $legacyDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';
        $pdo = meetdx_open_db($legacyDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Switch Fence Room', null, 8, 'fence-room-01', 1_700_000_000);
        $svc = null;
        $pdo = null;

        $instanceId = meetdx_resolve_instance_id(['db_path' => 'auto'], $installDir, $httpdocs);
        $outsideRoot = $sandbox . DIRECTORY_SEPARATOR . 'meetdx-data';
        $instanceDir = $outsideRoot . DIRECTORY_SEPARATOR . $instanceId;
        $backupRoot = $outsideRoot . DIRECTORY_SEPARATOR . '_legacy_backups';
        $targetPath = $instanceDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        mkdir($instanceDir, 0750, true);
        mkdir($backupRoot, 0750, true);

        // Simulate a stale/abandoned 'switching' state file present alongside an existing target DB
        meetdx_write_migration_state($instanceDir . DIRECTORY_SEPARATOR . '.migration.state.json', [
            'state'  => 'switching',
            'source' => $legacyDb,
            'target' => $targetPath,
            'backup' => null,
            'error'  => 'Interrupted mid-switch',
        ]);
        file_put_contents($targetPath, 'partial');

        $res = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $res['migration']['status'], 'resolve_db_path detects unfinished switching state even when target file exists');

        $cfg = [
            'db_path'          => $res['path'],
            'instance_id'      => $res['instance_id'],
            '_db_migration'    => $res['migration'],
            '_web_root'        => $installDir,
            '_public_web_root' => $httpdocs,
        ];
        assert_api_error(
            fn () => meetdx_enforce_storage_protection($cfg, 'Apache/2.4.58', $httpdocs, []),
            'MIGRATION_FAILED',
            503,
            'API refuses to serve requests while switching state file is present'
        );
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-02 / CI (v0.2.20): Corrupted, empty, invalid-schema, or unreadable .migration.state.json fails closed (503 MIGRATION_FAILED)', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_corrupt_state_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'app';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        $instanceId = meetdx_resolve_instance_id(['db_path' => 'auto'], $installDir, $httpdocs);
        $outsideRoot = $sandbox . DIRECTORY_SEPARATOR . 'meetdx-data';
        $instanceDir = $outsideRoot . DIRECTORY_SEPARATOR . $instanceId;
        $backupRoot = $outsideRoot . DIRECTORY_SEPARATOR . '_legacy_backups';
        $targetPath = $instanceDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $statePath = $instanceDir . DIRECTORY_SEPARATOR . '.migration.state.json';
        mkdir($instanceDir, 0750, true);
        mkdir($backupRoot, 0750, true);

        // Seed a valid target DB so normal resolution WOULD succeed if state file were ignored
        $seed = meetdx_open_db($targetPath);
        $seed = null;

        $badCases = [
            'empty file'      => '',
            'whitespace only' => "   \n\t ",
            'truncated json'  => '{"state":"switching",',
            'missing state'   => '{"error":"oops"}',
            'unknown state'   => '{"state":"mystery"}',
            'json scalar'     => 'null',
        ];

        foreach ($badCases as $label => $content) {
            file_put_contents($statePath, $content);
            $res = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
            assert_same('failed', $res['migration']['status'], "resolve_db_path fails closed on {$label}");
            $cfg = [
                'db_path'          => $res['path'],
                'instance_id'      => $res['instance_id'],
                '_db_migration'    => $res['migration'],
                '_web_root'        => $installDir,
                '_public_web_root' => $httpdocs,
            ];
            assert_api_error(
                fn () => meetdx_enforce_storage_protection($cfg, 'Apache/2.4.58', $httpdocs, []),
                'MIGRATION_FAILED',
                503,
                "storage protection rejects {$label} with 503 MIGRATION_FAILED"
            );
            assert_api_error(
                fn () => meetdx_open_db($targetPath),
                'MIGRATION_FAILED',
                503,
                "meetdx_open_db refuses to open DB on {$label}"
            );
        }

        // Unreadable file (chmod 0000) when running as non-root on Unix
        if (DIRECTORY_SEPARATOR === '/' && (!function_exists('posix_geteuid') || posix_geteuid() !== 0)) {
            file_put_contents($statePath, '{"state":"completed"}');
            @chmod($statePath, 0000);
            $resUnreadable = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
            @chmod($statePath, 0644);
            assert_same('failed', $resUnreadable['migration']['status'], 'unreadable state file fails closed');
        }

        // Removing the state file restores normal DB access cleanly
        @unlink($statePath);
        $okRes = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('none', $okRes['migration']['status'], 'normal resolution succeeds once state file is absent');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-02 / CI (v0.2.20): Normal API request waits on LOCK_SH during active LOCK_EX migration and sees finalized DB without race', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_lock_sync_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'app';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        $legacyDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';
        $pdo = meetdx_open_db($legacyDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Synchronized Cutover Room', null, 8, 'sync-cut-01', 1_700_000_000);
        $svc = null;
        $pdo = null;

        $instanceId = meetdx_resolve_instance_id(['db_path' => 'auto'], $installDir, $httpdocs);
        $outsideRoot = $sandbox . DIRECTORY_SEPARATOR . 'meetdx-data';
        $instanceDir = $outsideRoot . DIRECTORY_SEPARATOR . $instanceId;
        $backupRoot = $outsideRoot . DIRECTORY_SEPARATOR . '_legacy_backups';
        $targetPath = $instanceDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        mkdir($instanceDir, 0750, true);
        mkdir($backupRoot, 0750, true);

        // Hold LOCK_EX + write 'switching' state from a child worker for 250ms, then complete migration cleanly
        $bootstrapPath = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'api' . DIRECTORY_SEPARATOR . 'bootstrap.php';
        $migratorCode = sprintf(
            'require %s; $r = meetdx_migrate_legacy_sqlite(%s, %s, %s, %s, function() { usleep(250000); }); echo json_encode($r);',
            var_export($bootstrapPath, true),
            var_export($legacyDb, true),
            var_export($targetPath, true),
            var_export($backupRoot, true),
            var_export($instanceId, true)
        );
        $spec = [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
        $proc = proc_open([PHP_BINARY, '-r', $migratorCode], $spec, $pipes);
        assert_true(is_resource($proc), 'spawned slow migrator worker');
        fclose($pipes[0]);

        // Give worker 60ms to acquire LOCK_EX and enter migration
        usleep(60000);

        // Now run normal API resolution concurrently -> MUST wait cleanly on LOCK_SH and observe finalized DB!
        $apiRes = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        $migOut = stream_get_contents($pipes[1]);
        $migErr = stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        $exitCode = proc_close($proc);

        assert_same(0, $exitCode, 'migrator exited 0 (stderr=' . $migErr . ')');
        $migJson = json_decode((string) $migOut, true);
        assert_true(is_array($migJson) && ($migJson['migrated'] ?? false) === true, 'migrator completed cleanly');
        assert_same(null, $apiRes['migration']['error'], 'concurrent API saw zero migration errors after LOCK_SH wait');

        $apiPdo = meetdx_open_db($apiRes['path']);
        $apiSvc = new SignalingService($apiPdo, $baseCfg);
        assert_same('Synchronized Cutover Room', $apiSvc->getRoomInfo('sync-cut-01', 1_700_000_010)['title'], 'concurrent API reads finalized migrated room');
        $apiPdo = null;
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P1-01 / CI (v0.2.22): Missing migrated SQLite DB is rejected (503 MIGRATION_FAILED) when completed state OR retired sentinel exists', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_missing_db_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'prod';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        $legacyDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
        $baseCfg = require dirname(__DIR__) . '/config.example.php';
        $pdo = meetdx_open_db($legacyDb);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Migrated Prod Room', null, 8, 'mig-miss-01', 1_700_000_000);
        $svc = null;
        $pdo = null;

        // 1. Perform normal migration -> permanent "completed" state written & legacy DB retired to sentinel
        $res1 = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_true($res1['migration']['migrated'] === true, 'initial migration succeeded');
        $targetPath = $res1['path'];
        $statePath = dirname($targetPath) . DIRECTORY_SEPARATOR . '.migration.state.json';
        assert_true(is_file($statePath), 'permanent .migration.state.json exists after completion');
        $st = meetdx_read_migration_state($statePath);
        assert_same('completed', $st['state']['state'] ?? null, 'permanent state is completed');

        // 2. Delete migrated target DB while completed state remains -> MUST fail closed, NEVER create blank DB!
        @unlink($targetPath);
        foreach (['-wal', '-shm'] as $ext) {
            if (is_file($targetPath . $ext)) {
                @unlink($targetPath . $ext);
            }
        }

        $resMissing1 = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $resMissing1['migration']['status'], 'completed state + missing target DB fails closed');
        assert_api_error(
            fn () => meetdx_open_db($targetPath),
            'MIGRATION_FAILED',
            503,
            'meetdx_open_db refuses to create empty DB when completed state exists'
        );
        assert_true(!is_file($targetPath), 'blank SQLite file was NOT auto-created');

        // 3. Even if .migration.state.json is ALSO deleted, retired legacy sentinel MUST still detect missing DB!
        @unlink($statePath);
        $resMissing2 = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $resMissing2['migration']['status'], 'retired legacy sentinel + missing target DB fails closed');
        assert_true(!is_file($targetPath), 'blank SQLite file still NOT auto-created');

        // 4. Corrupted non-SQLite bytes at target path with completed state -> MUST fail closed!
        meetdx_write_migration_state($statePath, [
            'state'  => 'completed',
            'target' => $targetPath,
        ]);
        file_put_contents($targetPath, 'NOT_A_VALID_SQLITE_FILE');
        $resCorrupt = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $resCorrupt['migration']['status'], 'corrupted target DB header fails closed');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-01 / CI (v0.2.22): Unopenable .migration.lock (directory at lock path) fails closed with 503 MIGRATION_FAILED', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_bad_lock_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'app';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        $instanceId = meetdx_resolve_instance_id(['db_path' => 'auto'], $installDir, $httpdocs);
        $outsideRoot = $sandbox . DIRECTORY_SEPARATOR . 'meetdx-data';
        $instanceDir = $outsideRoot . DIRECTORY_SEPARATOR . $instanceId;
        $backupRoot = $outsideRoot . DIRECTORY_SEPARATOR . '_legacy_backups';
        $badLockDir = $backupRoot . DIRECTORY_SEPARATOR . '.migration.lock';
        mkdir($instanceDir, 0750, true);
        mkdir($badLockDir, 0750, true); // Directory at .migration.lock -> fopen() cannot open lock!

        $res = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $res['migration']['status'], 'resolve_db_path fails closed when .migration.lock is unopenable');

        $cfg = [
            'db_path'          => $res['path'],
            'instance_id'      => $res['instance_id'],
            '_db_migration'    => $res['migration'],
            '_web_root'        => $installDir,
            '_public_web_root' => $httpdocs,
        ];
        assert_api_error(
            fn () => meetdx_enforce_storage_protection($cfg, 'Apache/2.4.58', $httpdocs, []),
            'MIGRATION_FAILED',
            503,
            'storage protection rejects unopenable lock file with 503 MIGRATION_FAILED'
        );
        assert_api_error(
            fn () => meetdx_open_db($res['path']),
            'MIGRATION_FAILED',
            503,
            'meetdx_open_db rejects unopenable lock file with 503 MIGRATION_FAILED'
        );
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-05 / CI (v0.2.24): Fresh install persists .db.initialized.json and refuses blank DB creation (503 DB_MISSING) if DB disappears during normal operation', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_init_guard_' . bin2hex(random_bytes(5));
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $installDir = $httpdocs . DIRECTORY_SEPARATOR . 'fresh';
    mkdir($installDir . DIRECTORY_SEPARATOR . 'data', 0750, true);

    try {
        // 1. Genuinely fresh install (no migration history, no .db.initialized.json) -> allowed!
        $res1 = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('none', $res1['migration']['status'], 'brand-new install resolves cleanly');
        $dbPath = $res1['path'];
        $instanceId = $res1['instance_id'];
        $markerPath = meetdx_db_initialized_marker_path($dbPath);
        assert_true(!is_file($markerPath), 'marker does not exist before first DB open');

        // 2. First API startup opens DB with instance_id -> creates DB AND persists .db.initialized.json
        $baseCfg = require dirname(__DIR__) . '/config.example.php';
        $pdo = meetdx_open_db($dbPath, $instanceId);
        $svc = new SignalingService($pdo, $baseCfg);
        $svc->createRoom('Normal Operation Room', null, 8, 'normal-op-01', 1_700_000_000);
        $svc = null;
        $pdo = null;
        assert_true(is_file($markerPath), '.db.initialized.json persisted after initial setup');

        // 3. Simulate accidental deletion of the live SQLite DB during normal operation (zero migration history!)
        @unlink($dbPath);
        foreach (['-wal', '-shm'] as $ext) {
            if (is_file($dbPath . $ext)) {
                @unlink($dbPath . $ext);
            }
        }
        assert_true(!is_file($dbPath), 'DB file removed');

        // 4. Subsequent resolution & API startup MUST fail closed (503 DB_MISSING) and NEVER create a blank DB!
        $resMissing = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $resMissing['migration']['status'], 'resolve_db_path detects missing initialized DB');
        assert_same('DB_MISSING', $resMissing['migration']['error_code'] ?? null, 'error_code is DB_MISSING');

        $cfgMissing = [
            'db_path'          => $resMissing['path'],
            'instance_id'      => $resMissing['instance_id'],
            '_db_migration'    => $resMissing['migration'],
            '_web_root'        => $installDir,
            '_public_web_root' => $httpdocs,
        ];
        assert_api_error(
            fn () => meetdx_enforce_storage_protection($cfgMissing, 'Apache/2.4.58', $httpdocs, []),
            'DB_MISSING',
            503,
            'storage protection rejects missing normal-op DB with 503 DB_MISSING'
        );
        assert_api_error(
            fn () => meetdx_open_db($dbPath, $instanceId),
            'DB_MISSING',
            503,
            'meetdx_open_db refuses to auto-create blank DB when initialized marker exists'
        );
        assert_true(!is_file($dbPath), 'blank DB was NOT created');

        // 5. Corrupted .db.initialized.json also fails closed
        file_put_contents($markerPath, '{corrupt');
        $resCorrupt = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('failed', $resCorrupt['migration']['status'], 'corrupt .db.initialized.json fails closed');

        // 6. Explicit admin reset allows intentional re-initialization
        assert_true(meetdx_reset_db_initialized_marker($dbPath) === true, 'admin marker reset succeeds');
        $resReset = meetdx_resolve_db_path(['db_path' => 'auto'], $installDir, $httpdocs);
        assert_same('none', $resReset['migration']['status'], 're-initialization allowed after explicit admin reset');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-04 / CI (v0.2.27): Two explicit SQLite DBs in the same directory get independent initialized markers and reject instance/target mismatch', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_multidb_dir_' . bin2hex(random_bytes(5));
    $sharedDir = $sandbox . DIRECTORY_SEPARATOR . 'private-data';
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $prodWeb = $httpdocs . DIRECTORY_SEPARATOR . 'prod';
    $stageWeb = $httpdocs . DIRECTORY_SEPARATOR . 'staging';
    mkdir($sharedDir, 0750, true);
    mkdir($prodWeb, 0750, true);
    mkdir($stageWeb, 0750, true);

    try {
        $prodDb = $sharedDir . DIRECTORY_SEPARATOR . 'production.sqlite';
        $stageDb = $sharedDir . DIRECTORY_SEPARATOR . 'staging.sqlite';

        $prodInst = meetdx_resolve_instance_id([], $prodWeb, $httpdocs);
        $stageInst = meetdx_resolve_instance_id([], $stageWeb, $httpdocs);
        assert_true($prodInst !== $stageInst, 'distinct instance IDs');

        // 1. Initialize production.sqlite -> creates .production.sqlite.initialized.json
        $pdoP = meetdx_open_db($prodDb, $prodInst);
        $pdoP = null;
        assert_true(is_file(meetdx_db_initialized_marker_path($prodDb)), 'per-DB marker created for production.sqlite');

        // 2. Staging using staging.sqlite in the SAME directory MUST resolve cleanly as a new DB (no false DB_MISSING!)
        $resStage = meetdx_resolve_db_path(['db_path' => $stageDb], $stageWeb, $httpdocs);
        assert_same('none', $resStage['migration']['status'], 'staging.sqlite is NOT blocked by production.sqlite marker');

        $pdoS = meetdx_open_db($stageDb, $stageInst);
        $pdoS = null;
        assert_true(is_file(meetdx_db_initialized_marker_path($stageDb)), 'per-DB marker created for staging.sqlite');

        // 3. Both DBs remain independently valid
        assert_same('none', meetdx_resolve_db_path(['db_path' => $prodDb], $prodWeb, $httpdocs)['migration']['status'], 'production.sqlite valid');
        assert_same('none', meetdx_resolve_db_path(['db_path' => $stageDb], $stageWeb, $httpdocs)['migration']['status'], 'staging.sqlite valid');

        // 4. Deleting staging.sqlite blocks ONLY staging (503 DB_MISSING), NOT production!
        @unlink($stageDb);
        assert_same('failed', meetdx_resolve_db_path(['db_path' => $stageDb], $stageWeb, $httpdocs)['migration']['status'], 'missing staging.sqlite blocked');
        assert_same('none', meetdx_resolve_db_path(['db_path' => $prodDb], $prodWeb, $httpdocs)['migration']['status'], 'production.sqlite unaffected by missing staging.sqlite');

        // 5. Staging instance trying to open production.sqlite MUST fail closed with 503 DB_MISMATCH!
        $resCross = meetdx_resolve_db_path(['db_path' => $prodDb], $stageWeb, $httpdocs);
        assert_same('failed', $resCross['migration']['status'], 'cross-instance DB access rejected');
        assert_same('DB_MISMATCH', $resCross['migration']['error_code'] ?? null, 'error_code is DB_MISMATCH');
        assert_api_error(
            fn () => meetdx_open_db($prodDb, $stageInst),
            'DB_MISMATCH',
            503,
            'meetdx_open_db rejects mismatched instance owner with 503 DB_MISMATCH'
        );
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-01 / CI (v0.2.29): Colliding sanitized DB filenames ("prod test.sqlite" vs "prod_test.sqlite") get unique hashed markers', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_hash_marker_' . bin2hex(random_bytes(5));
    $sharedDir = $sandbox . DIRECTORY_SEPARATOR . 'private-data';
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $webA = $httpdocs . DIRECTORY_SEPARATOR . 'app-a';
    $webB = $httpdocs . DIRECTORY_SEPARATOR . 'app-b';
    mkdir($sharedDir, 0750, true);
    mkdir($webA, 0750, true);
    mkdir($webB, 0750, true);

    try {
        $dbA = $sharedDir . DIRECTORY_SEPARATOR . 'prod test.sqlite';
        $dbB = $sharedDir . DIRECTORY_SEPARATOR . 'prod_test.sqlite';

        $markerA = meetdx_db_initialized_marker_path($dbA);
        $markerB = meetdx_db_initialized_marker_path($dbB);
        assert_true($markerA !== $markerB, 'hashed marker filenames are distinct for space vs underscore');

        $instA = meetdx_resolve_instance_id([], $webA, $httpdocs);
        $instB = meetdx_resolve_instance_id([], $webB, $httpdocs);

        $pdoA = meetdx_open_db($dbA, $instA);
        $pdoA = null;
        assert_true(is_file($markerA), 'marker A created');

        // DB B ("prod_test.sqlite") must NOT collide with DB A ("prod test.sqlite")!
        $resB = meetdx_resolve_db_path(['db_path' => $dbB], $webB, $httpdocs);
        assert_same('none', $resB['migration']['status'], 'prod_test.sqlite resolves cleanly with zero collision');

        $pdoB = meetdx_open_db($dbB, $instB);
        $pdoB = null;
        assert_true(is_file($markerB), 'marker B created');
        assert_same('none', meetdx_resolve_db_path(['db_path' => $dbA], $webA, $httpdocs)['migration']['status'], 'prod test.sqlite still valid');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-02 / CI (v0.2.29): Missing owner instance in marker AND internal SQLite owner mismatch both fail closed (503 DB_MISMATCH)', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_owner_strict_' . bin2hex(random_bytes(5));
    $dbDir = $sandbox . DIRECTORY_SEPARATOR . 'data';
    $httpdocs = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    $webA = $httpdocs . DIRECTORY_SEPARATOR . 'site-a';
    $webB = $httpdocs . DIRECTORY_SEPARATOR . 'site-b';
    mkdir($dbDir, 0750, true);
    mkdir($webA, 0750, true);
    mkdir($webB, 0750, true);

    try {
        $dbPath = $dbDir . DIRECTORY_SEPARATOR . 'app.sqlite';
        $instA = meetdx_resolve_instance_id([], $webA, $httpdocs);
        $instB = meetdx_resolve_instance_id([], $webB, $httpdocs);

        // 1. Initialize DB owned by instA (stamps meta.owner_instance_id = instA + marker)
        $pdo = meetdx_open_db($dbPath, $instA);
        $pdo = null;
        $markerPath = meetdx_db_initialized_marker_path($dbPath);

        // 2. Tamper marker by stripping `instance` field -> MUST fail closed (corrupt / DB_MISMATCH)!
        file_put_contents($markerPath, json_encode([
            'initialized' => true,
            'target'      => meetdx_canonicalize_path($dbPath),
        ]));
        $read = meetdx_read_db_initialized_marker($markerPath);
        assert_same('corrupt', $read['status'], 'marker without instance is rejected as corrupt');
        $chkMissingOwner = meetdx_check_db_initialized_integrity($dbPath, $dbDir, $instB);
        assert_true($chkMissingOwner !== null && $chkMissingOwner['error_code'] === 'DB_MISMATCH', 'check rejects ownerless marker');

        // 3. Delete marker completely (simulating DB copied to site-b without marker) ->
        //    internal SQLite meta.owner_instance_id ("instA") MUST still block site-b ("instB")!
        @unlink($markerPath);
        $resCopied = meetdx_resolve_db_path(['db_path' => $dbPath], $webB, $httpdocs);
        assert_same('failed', $resCopied['migration']['status'], 'resolve_db_path rejects DB owned internally by instA');
        assert_same('DB_MISMATCH', $resCopied['migration']['error_code'] ?? null, 'error_code is DB_MISMATCH');

        assert_api_error(
            fn () => meetdx_open_db($dbPath, $instB),
            'DB_MISMATCH',
            503,
            'meetdx_open_db rejects mismatched internal SQLite owner_instance_id'
        );

        // 4. Original owner instA can still open its own DB and recreate marker cleanly
        $pdoOk = meetdx_open_db($dbPath, $instA);
        $pdoOk = null;
        assert_true(is_file($markerPath), 'legitimate owner instA recreated valid marker');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-01 / CI (v0.2.30): Concurrent initialization of same explicit SQLite by two distinct instances allows ONLY one winner and keeps DB & marker owner consistent', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_owner_race_' . bin2hex(random_bytes(5));
    mkdir($sandbox, 0750, true);

    try {
        $sharedDb = $sandbox . DIRECTORY_SEPARATOR . 'shared_explicit.sqlite';
        $bootstrapPath = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'api' . DIRECTORY_SEPARATOR . 'bootstrap.php';

        $spawnWorker = static function (string $instId) use ($bootstrapPath, $sharedDb) {
            $code = sprintf(
                'require %s; try { $pdo = meetdx_open_db(%s, %s); $pdo = null; echo json_encode(["ok" => true, "inst" => %s]); } catch (ApiException $e) { echo json_encode(["ok" => false, "code" => $e->errorCode, "status" => $e->statusCode, "inst" => %s]); } catch (Throwable $e) { echo json_encode(["ok" => false, "code" => "ERR", "msg" => $e->getMessage(), "inst" => %s]); }',
                var_export($bootstrapPath, true),
                var_export($sharedDb, true),
                var_export($instId, true),
                var_export($instId, true),
                var_export($instId, true),
                var_export($instId, true)
            );
            $spec = [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
            $proc = proc_open([PHP_BINARY, '-r', $code], $spec, $pipes);
            assert_true(is_resource($proc), 'spawned worker for ' . $instId);
            fclose($pipes[0]);
            return [$proc, $pipes];
        };

        [$p1, $pipes1] = $spawnWorker('inst-alpha');
        [$p2, $pipes2] = $spawnWorker('inst-beta');

        $results = [];
        foreach ([[$p1, $pipes1], [$p2, $pipes2]] as [$proc, $pipes]) {
            $out = stream_get_contents($pipes[1]);
            $err = stream_get_contents($pipes[2]);
            fclose($pipes[1]);
            fclose($pipes[2]);
            $rc = proc_close($proc);
            assert_same(0, $rc, 'worker exited 0 (stderr=' . $err . ')');
            $decoded = json_decode((string) $out, true);
            assert_true(is_array($decoded), 'worker returned valid JSON: ' . (string) $out);
            $results[] = $decoded;
        }

        $winners = array_values(array_filter($results, static fn (array $r): bool => ($r['ok'] ?? false) === true));
        $losers = array_values(array_filter($results, static fn (array $r): bool => ($r['ok'] ?? false) === false));

        assert_same(1, count($winners), 'EXACTLY one instance won SQLite ownership');
        assert_same(1, count($losers), 'EXACTLY one instance was rejected');
        assert_same('DB_MISMATCH', $losers[0]['code'] ?? null, 'losing instance got DB_MISMATCH (msg=' . (string) ($losers[0]['msg'] ?? '') . ')');
        assert_same(503, $losers[0]['status'] ?? null, 'losing instance got HTTP 503');

        $winnerInst = (string) $winners[0]['inst'];
        $dbOwner = meetdx_read_db_owner_instance_id($sharedDb);
        assert_same($winnerInst, $dbOwner, 'SQLite internal owner matches winner');

        $marker = meetdx_read_db_initialized_marker(meetdx_db_initialized_marker_path($sharedDb));
        assert_same('valid', $marker['status'], 'initialized marker is valid');
        assert_same($winnerInst, $marker['data']['instance'] ?? null, 'initialized marker owner matches SQLite internal owner');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('P2-04 / CI (v0.2.33): Steady-state meetdx_open_db() uses read-only owner verification and succeeds without blocking while another writer holds BEGIN IMMEDIATE', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_ro_fastpath_' . bin2hex(random_bytes(5));
    mkdir($sandbox, 0750, true);

    try {
        $dbPath = $sandbox . DIRECTORY_SEPARATOR . 'fastpath.sqlite';
        $instId = 'inst-fastpath';

        // 1. Initial open creates DB, claims owner, and persists initialized marker
        $seed = meetdx_open_db($dbPath, $instId);
        $seed = null;

        // 2. Hold an active BEGIN IMMEDIATE write transaction on Connection A!
        $writer = new PDO('sqlite:' . $dbPath, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $writer->exec('PRAGMA busy_timeout = 200;');
        $writer->exec('BEGIN IMMEDIATE;');
        $writer->exec("INSERT INTO meta (key, value) VALUES ('write_lock_active', '1') ON CONFLICT(key) DO UPDATE SET value='1'");

        // 3. While Connection A holds the SQLite write lock, Connection B calls meetdx_open_db()!
        //    If meetdx_open_db() issued BEGIN IMMEDIATE, this would block for 5000ms and throw SQLITE_BUSY!
        $t0 = microtime(true);
        $reader = meetdx_open_db($dbPath, $instId);
        $elapsedMs = (microtime(true) - $t0) * 1000.0;
        assert_true($elapsedMs < 1000.0, sprintf('steady-state open succeeded immediately under active writer lock (%.1f ms)', $elapsedMs));

        // 4. Rapid steady-state burst (50 consecutive opens under active write lock) stays fast & lock-free
        $reader = null;
        $burstStart = microtime(true);
        for ($i = 0; $i < 50; $i++) {
            $r = meetdx_open_db($dbPath, $instId);
            $r = null;
        }
        $burstMs = (microtime(true) - $burstStart) * 1000.0;
        assert_true($burstMs < 3000.0, sprintf('50 steady-state opens completed rapidly under active write lock (%.1f ms)', $burstMs));

        $writer->exec('ROLLBACK;');
        $writer = null;
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('v0.4.0 Network Policy (1/3): config.php ice_servers=[] completely removes default Google STUN (array_replace_recursive fix)', function (SignalingService $_svc): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_net_cfg_' . bin2hex(random_bytes(5));
    $webDir = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    mkdir($webDir, 0750, true);
    copy(dirname(__DIR__) . DIRECTORY_SEPARATOR . 'config.example.php', $webDir . DIRECTORY_SEPARATOR . 'config.example.php');

    try {
        file_put_contents($webDir . DIRECTORY_SEPARATOR . 'config.php', "<?php\nreturn [\n    'ice_servers' => [],\n    'turn' => ['enabled' => false, 'urls' => []],\n];\n");
        $loaded = meetdx_load_config($webDir, $webDir);
        assert_same([], $loaded['ice_servers'], 'explicit empty ice_servers array removes default Google STUN');
        assert_same([], $loaded['turn']['urls'], 'explicit empty turn.urls removes default example URLs');
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('v0.4.0/v0.4.3 Network Policy (2/3): one-time setup token registers admin, persists Private mode, blocks Google STUN & never leaks turn_shared_secret', function (SignalingService $svc): void {
    $setupToken = 'SetupToken_MeetDX_Private_2026!';
    $pub0 = $svc->getNetworkConfigPublic();
    assert_same('standard', $pub0['mode'], 'default mode is standard');
    assert_true($pub0['external_stun_used'], 'standard mode reports external STUN used');
    assert_same(true, $pub0['admin_setup_available'], 'setup token enables initial setup');
    assert_true(!array_key_exists('turn_shared_secret', $pub0), 'plaintext turn_shared_secret is never exposed');
    assert_true(!array_key_exists('admin_setup_token', $pub0), 'setup token is never exposed');

    // Reject Google STUN in private mode (using valid setup token)
    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'new_admin_secret' => 'AdminPass123!',
            'mode'             => 'private',
            'stun_urls'        => ['stun:stun.l.google.com:19302'],
            'turn_enabled'     => false,
        ], '', null, $setupToken),
        'INVALID_NETWORK_CONFIG',
        400,
        'private mode rejects Google STUN'
    );

    // Transaction rolled back on 400 -> setup token is STILL valid for legitimate initial setup!
    $turnSecret = 'SuperSecretCoturnKeyForMeetDXv040!';
    $saved = $svc->saveNetworkConfig([
        'new_admin_secret'   => 'AdminPass123!',
        'mode'               => 'private',
        'stun_urls'          => ['stun:turn.example.local:3478'],
        'turn_enabled'       => true,
        'turn_urls'          => [
            'turn:turn.example.local:3478?transport=udp',
            'turns:turn.example.local:5349?transport=tcp',
        ],
        'turn_shared_secret' => $turnSecret,
        'turn_ttl_sec'       => 600,
    ], '', null, $setupToken);
    assert_same('private', $saved['mode'], 'mode persisted as private');
    assert_same('all', $saved['ice_transport_policy'], 'private mode uses all transport policy');
    assert_same(false, $saved['external_stun_used'], 'private mode disables external STUN');
    assert_same(true, $saved['turn_secret_configured'], 'turn secret flag set');
    assert_same(true, $saved['admin_configured'], 'admin password registered');
    assert_same(false, $saved['admin_setup_available'], 'one-time setup token consumed');
    assert_true(!array_key_exists('turn_shared_secret', $saved), 'plaintext secret never returned');

    // Reusing setup token without admin password MUST fail 401
    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode' => 'standard',
        ], '', null, $setupToken),
        'ADMIN_UNAUTHORIZED',
        401,
        'consumed setup token cannot bypass admin password'
    );

    $room = $svc->createRoom('Private Room');
    $joined = $svc->joinRoom($room['room_id'], 'Alice');
    assert_same('all', $joined['ice_transport_policy'], 'joinRoom includes ice_transport_policy=all');
    assert_same('private', $joined['network_policy']['mode'], 'joinRoom includes network_policy.mode=private');
    assert_same($saved['policy_revision'], $joined['policy_revision'], 'joinRoom returns matching policy_revision');
    $allUrls = [];
    foreach ($joined['ice_servers'] as $srv) {
        foreach ((array) $srv['urls'] as $u) {
            $allUrls[] = $u;
        }
    }
    foreach ($allUrls as $u) {
        assert_true(!str_contains($u, 'google.com'), 'Google STUN completely absent in private mode: ' . $u);
    }
    assert_true(in_array('stun:turn.example.local:3478', $allUrls, true), 'self-hosted STUN included');
    assert_true(in_array('turn:turn.example.local:3478?transport=udp', $allUrls, true), 'self-hosted TURN included');
}, $passed, $failed, ['admin_setup_token' => 'SetupToken_MeetDX_Private_2026!']);

run_test('v0.4.0/v0.4.3 Network Policy (3/3): Closed Intranet mode supports LAN-only (empty ICE) AND Forced Self-Hosted TURN Relay (ice_transport_policy=relay)', function (SignalingService $svc): void {
    $setupToken = 'SetupToken_MeetDX_Closed_2026!!';
    $closedLan = $svc->saveNetworkConfig([
        'new_admin_secret' => 'ClosedAdmin99!',
        'mode'             => 'closed',
        'force_turn_relay' => false,
        'turn_enabled'     => false,
    ], '', null, $setupToken);
    assert_same('closed', $closedLan['mode'], 'closed LAN mode saved');
    assert_same('all', $closedLan['ice_transport_policy'], 'LAN-only closed mode uses all');
    assert_same('disabled', $closedLan['summary']['stun'], 'STUN disabled in closed mode');

    $room1 = $svc->createRoom('Intranet LAN');
    $j1 = $svc->joinRoom($room1['room_id'], 'LanUser');
    assert_same([], $j1['ice_servers'], 'closed LAN-only mode returns zero ICE servers');
    assert_same('all', $j1['ice_transport_policy'], 'closed LAN-only policy is all');

    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode'             => 'closed',
            'force_turn_relay' => true,
            'turn_enabled'     => false,
        ], 'ClosedAdmin99!'),
        'INVALID_NETWORK_CONFIG',
        400,
        'forced TURN relay without TURN enabled is rejected'
    );

    $closedRelay = $svc->saveNetworkConfig([
        'mode'               => 'closed',
        'force_turn_relay'   => true,
        'turn_enabled'       => true,
        'turn_urls'          => ['turns:turn.corp.internal:5349?transport=tcp'],
        'turn_shared_secret' => 'CorpClosedNetworkSecretKey_2026!',
        'turn_ttl_sec'       => 300,
    ], 'ClosedAdmin99!');
    assert_same('relay', $closedRelay['ice_transport_policy'], 'closed forced relay reports relay');
    assert_same('turn_relay_forced', $closedRelay['summary']['media'], 'media summary is turn_relay_forced');

    $room2 = $svc->createRoom('Intranet Relay');
    $j2 = $svc->joinRoom($room2['room_id'], 'RelayUser');
    assert_same('relay', $j2['ice_transport_policy'], 'joinRoom returns ice_transport_policy=relay');
    assert_same(1, count($j2['ice_servers']), 'only self-hosted TURN server returned (no STUN)');
    assert_same(['turns:turn.corp.internal:5349?transport=tcp'], $j2['ice_servers'][0]['urls'], 'exact TURN URL returned');
    assert_true(!empty($j2['ice_servers'][0]['username']) && !empty($j2['ice_servers'][0]['credential']), 'ephemeral HMAC credentials generated');
    assert_true(is_int($j2['turn_expires_at']) && $j2['turn_expires_at'] > time(), 'turn_expires_at returned');
}, $passed, $failed, ['admin_setup_token' => 'SetupToken_MeetDX_Closed_2026!!']);

run_test('v0.4.1/v0.4.3 Network Policy Hardening (4/5): authenticates admin BEFORE validation, enforces strict STUN/TURN URI syntax & blocks bare google.com', function (SignalingService $svc): void {
    $setupToken = 'SetupToken_MeetDX_Harden_2026!!';
    $svc->saveNetworkConfig([
        'new_admin_secret' => 'InitialAdminPass1!',
        'mode'             => 'standard',
    ], '', null, $setupToken);

    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode' => 'totally_invalid_mode',
        ], 'WrongPass'),
        'ADMIN_UNAUTHORIZED',
        401,
        'unauthenticated caller gets 401 before validation'
    );

    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode'      => 'private',
            'stun_urls' => ['stun:?invalid=1'],
        ], 'InitialAdminPass1!'),
        'INVALID_NETWORK_CONFIG',
        400,
        'empty-host STUN URI rejected'
    );
    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode'      => 'private',
            'stun_urls' => ['stun:turn.corp.local:99999'],
        ], 'InitialAdminPass1!'),
        'INVALID_NETWORK_CONFIG',
        400,
        'out-of-range port rejected'
    );
    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode'      => 'private',
            'stun_urls' => ['stun:google.com:19302'],
        ], 'InitialAdminPass1!'),
        'INVALID_NETWORK_CONFIG',
        400,
        'bare google.com STUN rejected in private mode'
    );

    $rotated = $svc->saveNetworkConfig([
        'new_admin_secret' => 'RotatedAdminPass2!',
        'mode'             => 'closed',
        'force_turn_relay' => false,
        'turn_enabled'     => false,
    ], 'InitialAdminPass1!');
    assert_same('closed', $rotated['mode'], 'closed mode saved with password rotation');
    assert_same('database', $rotated['source'], 'source is database');

    assert_api_error(
        fn () => $svc->saveNetworkConfig(['mode' => 'standard'], 'InitialAdminPass1!'),
        'ADMIN_UNAUTHORIZED',
        401,
        'old password rejected after rotation'
    );

    $reset = $svc->saveNetworkConfig(['reset_to_config' => true], 'RotatedAdminPass2!');
    assert_same('config', $reset['source'], 'reset_to_config reverts source to config');
    assert_same('standard', $reset['mode'], 'reset_to_config restores default standard mode');
}, $passed, $failed, ['admin_setup_token' => 'SetupToken_MeetDX_Harden_2026!!']);

run_test('v0.4.3 P1-01: unauthenticated third party CANNOT claim initial admin privileges when admin_secret & admin_setup_token are unset', function (SignalingService $svc): void {
    $pub = $svc->getNetworkConfigPublic();
    assert_same(false, $pub['admin_configured'], 'admin is unconfigured by default');
    assert_same(false, $pub['admin_setup_available'], 'setup is NOT available without admin_setup_token');
    assert_same(false, $pub['ui_editable'], 'UI is strictly read-only when admin auth is unconfigured');
    assert_same('admin_unconfigured', $pub['ui_disabled_reason'], 'ui_disabled_reason reports admin_unconfigured');

    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'new_admin_secret' => 'AttackerPass123!',
            'mode'             => 'closed',
        ]),
        'ADMIN_SETUP_DISABLED',
        403,
        'third party cannot claim admin without server setup token'
    );

    $pubAfter = $svc->getNetworkConfigPublic();
    assert_same(false, $pubAfter['admin_configured'], 'admin remains unconfigured after rejected attempt');
    assert_same('standard', $pubAfter['mode'], 'mode unchanged after rejected attempt');
}, $passed, $failed);

run_test('v0.4.3 P1-01: wrong setup token is rejected with 401 and consumed setup token cannot be reused', function (SignalingService $svc): void {
    $validToken = 'OneTimeSetupToken_Valid_2026!';
    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'new_admin_secret' => 'AdminPass123!',
            'mode'             => 'closed',
        ], '', null, 'WrongSetupToken_123456!'),
        'SETUP_TOKEN_INVALID',
        401,
        'wrong setup token rejected with 401'
    );

    $saved = $svc->saveNetworkConfig([
        'new_admin_secret' => 'RealAdminPass123!',
        'mode'             => 'closed',
        'force_turn_relay' => false,
        'turn_enabled'     => false,
    ], '', null, $validToken);
    assert_same(true, $saved['admin_configured'], 'valid one-time token bootstrapped admin');
    assert_same(false, $saved['admin_setup_available'], 'token marked consumed');

    // Even if admin_secret_hash were somehow cleared, the same setup token MUST remain consumed (403)!
    $ref = new ReflectionClass($svc);
    $pdoProp = $ref->getProperty('pdo');
    $pdoProp->setAccessible(true);
    /** @var PDO $pdo */
    $pdo = $pdoProp->getValue($svc);
    $pdo->exec("DELETE FROM meta WHERE key = 'admin_secret_hash'");

    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'new_admin_secret' => 'ReplayAdminPass!',
            'mode'             => 'standard',
        ], '', null, $validToken),
        'SETUP_TOKEN_CONSUMED',
        403,
        'previously consumed setup token cannot be replayed'
    );
}, $passed, $failed, ['admin_setup_token' => 'OneTimeSetupToken_Valid_2026!']);

run_test('v0.4.3 P1-02: allow_ui_network_config=false strictly ignores prior DB standard/private settings and enforces config.php closed mode across all APIs', function (SignalingService $svc): void {
    $ref = new ReflectionClass($svc);
    $pdoProp = $ref->getProperty('pdo');
    $pdoProp->setAccessible(true);
    /** @var PDO $pdo */
    $pdo = $pdoProp->getValue($svc);

    // Plant a prior DB row with Standard mode (Google STUN!) inside SQLite meta
    $staleDbJson = json_encode([
        'mode'               => 'standard',
        'stun_urls'          => [],
        'turn_enabled'       => false,
        'turn_urls'          => [],
        'turn_shared_secret' => '',
        'turn_ttl_sec'       => 600,
        'force_turn_relay'   => false,
        'policy_version'     => 5,
    ]);
    $stmt = $pdo->prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (:k, :v)');
    $stmt->execute([':k' => 'network_routing_config', ':v' => $staleDbJson]);

    // Because config.php sets allow_ui_network_config=false & network_mode=closed, DB MUST BE IGNORED!
    $pub = $svc->getNetworkConfigPublic();
    assert_same('closed', $pub['mode'], 'get_network_config returns config.php closed mode');
    assert_same('config', $pub['source'], 'source reports config (not database)');
    assert_same(false, $pub['external_stun_used'], 'Google STUN completely disabled');
    assert_same(false, $pub['ui_editable'], 'ui_editable is false');

    $room = $svc->createRoom('Locked Closed Room');
    $joined = $svc->joinRoom($room['room_id'], 'Alice');
    assert_same('closed', $joined['network_policy']['mode'], 'joinRoom returns closed mode');
    assert_same([], $joined['ice_servers'], 'joinRoom emits ZERO ICE servers (no Google STUN from stale DB!)');

    assert_api_error(
        fn () => $svc->saveNetworkConfig([
            'mode' => 'standard',
        ], 'AnyPass'),
        'UI_CONFIG_DISABLED',
        403,
        'save_network_config rejected with 403 when allow_ui_network_config=false'
    );
}, $passed, $failed, [
    'allow_ui_network_config' => false,
    'network_mode'            => 'closed',
    'ice_servers'             => [],
    'turn'                    => ['enabled' => false, 'urls' => []],
]);

run_test('v0.4.3 P1-03: corrupted DB policy JSON, unknown mode, and schema violations fail closed (503) and NEVER fall back to Google STUN', function (SignalingService $svc): void {
    $ref = new ReflectionClass($svc);
    $pdoProp = $ref->getProperty('pdo');
    $pdoProp->setAccessible(true);
    /** @var PDO $pdo */
    $pdo = $pdoProp->getValue($svc);

    $room = $svc->createRoom('FailClosed Room');

    // Case 1: Broken JSON in SQLite meta
    $stmt = $pdo->prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (:k, :v)');
    $stmt->execute([':k' => 'network_routing_config', ':v' => '{broken json!!!']);

    assert_api_error(
        fn () => $svc->getNetworkConfigPublic(),
        'NETWORK_POLICY_CORRUPT',
        503,
        'broken JSON fails closed on getNetworkConfigPublic'
    );
    assert_api_error(
        fn () => $svc->joinRoom($room['room_id'], 'Alice'),
        'NETWORK_POLICY_CORRUPT',
        503,
        'broken JSON fails closed on joinRoom (never falls back to Google STUN)'
    );
    $h = $svc->health();
    assert_same(false, $h['ok'], 'health() reports ok=false when policy is corrupt');
    assert_same(null, $h['network_policy'], 'health() does not return standard/Google STUN');
    assert_same('corrupt', $h['network_policy_health']['state'], 'health() classifies policy state as corrupt');

    // Case 2: Unknown mode in DB JSON
    $stmt->execute([
        ':k' => 'network_routing_config',
        ':v' => json_encode(['mode' => 'mystery_mode', 'stun_urls' => [], 'turn_urls' => []]),
    ]);
    assert_api_error(
        fn () => $svc->joinRoom($room['room_id'], 'Alice'),
        'NETWORK_POLICY_CORRUPT',
        503,
        'unknown mode fails closed with 503'
    );

    // Case 3: Closed mode containing STUN URLs (schema violation)
    $stmt->execute([
        ':k' => 'network_routing_config',
        ':v' => json_encode(['mode' => 'closed', 'stun_urls' => ['stun:stun.l.google.com:19302'], 'turn_urls' => []]),
    ]);
    assert_api_error(
        fn () => $svc->joinRoom($room['room_id'], 'Alice'),
        'NETWORK_POLICY_CORRUPT',
        503,
        'closed mode with STUN URL fails closed with 503'
    );

    // Authenticated admin CAN still recover by saving a valid policy (or reset_to_config)!
    $recovered = $svc->saveNetworkConfig([
        'mode'             => 'closed',
        'force_turn_relay' => false,
        'turn_enabled'     => false,
    ], 'RecoveryAdminPass!');
    assert_same('closed', $recovered['mode'], 'authenticated admin recovered corrupted policy cleanly');
    $joinedOk = $svc->joinRoom($room['room_id'], 'Alice');
    assert_same([], $joinedOk['ice_servers'], 'joinRoom succeeds after admin recovery');
}, $passed, $failed, ['admin_secret' => 'RecoveryAdminPass!']);

run_test('v0.4.3 P2-01 & P2-04: policy_revision updates on heartbeat/poll AND refreshIceCredentials issues fresh ephemeral TURN credentials without leaking secret', function (SignalingService $svc): void {
    $t0 = 1700000000;
    $turnSecret = 'LongTermCoturnSecretKeyForRefresh_2026!';
    $saved1 = $svc->saveNetworkConfig([
        'mode'               => 'closed',
        'force_turn_relay'   => true,
        'turn_enabled'       => true,
        'turn_urls'          => ['turn:turn.corp.local:3478?transport=udp'],
        'turn_shared_secret' => $turnSecret,
        'turn_ttl_sec'       => 300,
    ], 'OpsAdmin2026!', $t0);

    $room = $svc->createRoom('Long Meeting', null, 4, 'room-refresh', $t0);
    $joined = $svc->joinRoom('room-refresh', 'Alice', null, null, $t0);
    assert_same($saved1['policy_revision'], $joined['policy_revision'], 'initial policy_revision matches');
    assert_same($t0 + 300, $joined['turn_expires_at'], 'initial turn_expires_at = t0 + 300');
    $initialUser = $joined['ice_servers'][0]['username'];

    // 250 seconds later, peer refreshes ephemeral TURN credentials before expiry!
    $t1 = $t0 + 250;
    $refreshed = $svc->refreshIceCredentials('room-refresh', $joined['peer_id'], $joined['token'], $t1);
    assert_same('relay', $refreshed['ice_transport_policy'], 'refreshed policy remains relay');
    assert_same($t1 + 300, $refreshed['turn_expires_at'], 'refreshed turn_expires_at extended to t1 + 300');
    assert_true($refreshed['ice_servers'][0]['username'] !== $initialUser, 'fresh HMAC username generated');
    assert_true(!array_key_exists('turn_shared_secret', $refreshed['network_policy']), 'turn_shared_secret never leaked');

    // Unauthenticated refresh_ice MUST fail 401
    assert_api_error(
        fn () => $svc->refreshIceCredentials('room-refresh', $joined['peer_id'], 'bad-token', $t1),
        'UNAUTHORIZED',
        401,
        'invalid peer token rejected on refresh_ice'
    );

    // Admin updates policy mid-call -> heartbeat & pollSignals expose NEW policy_revision!
    $saved2 = $svc->saveNetworkConfig([
        'mode'             => 'closed',
        'force_turn_relay' => false,
        'turn_enabled'     => false,
    ], 'OpsAdmin2026!', $t1 + 5);
    assert_true($saved2['policy_revision'] !== $saved1['policy_revision'], 'policy_revision changed after update');

    $hb = $svc->heartbeat('room-refresh', $joined['peer_id'], $joined['token'], 0, $t1 + 6);
    assert_same($saved2['policy_revision'], $hb['policy_revision'], 'heartbeat returns updated policy_revision');

    $poll = $svc->pollSignals('room-refresh', $joined['peer_id'], $joined['token'], 0, 0, $t1 + 7);
    assert_same($saved2['policy_revision'], $poll['policy_revision'], 'pollSignals returns updated policy_revision');
}, $passed, $failed, ['admin_secret' => 'OpsAdmin2026!']);

run_test('v0.4.5 P1-01: missing or null force_turn_relay / turn_enabled / turn_ttl_sec / non-string array element fails closed (503) and NEVER relaxes relay to all', function (SignalingService $svc, PDO $pdo): void {
    $room = $svc->createRoom('StrictSchema Room');
    $stmt = $pdo->prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (:k, :v)');

    $baseValid = [
        'schema_version'     => 2,
        'mode'               => 'closed',
        'stun_urls'          => [],
        'turn_enabled'       => true,
        'turn_urls'          => ['turns:turn.corp.internal:5349?transport=tcp'],
        'turn_shared_secret' => 'StrictSchemaSecretKey_2026_MeetDX!',
        'turn_ttl_sec'       => 600,
        'force_turn_relay'   => true,
        'policy_version'     => 2,
        'updated_at'         => time(),
    ];

    // Baseline valid closed+relay succeeds with relay
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($baseValid)]);
    $okJoin = $svc->joinRoom($room['room_id'], 'BaselineUser');
    assert_same('relay', $okJoin['ice_transport_policy'], 'valid closed+relay returns relay');

    // Case 1: force_turn_relay missing -> MUST fail closed 503 (NEVER downgrade to all!)
    $missingForce = $baseValid;
    unset($missingForce['force_turn_relay']);
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($missingForce)]);
    assert_api_error(
        fn () => $svc->joinRoom($room['room_id'], 'Alice'),
        'NETWORK_POLICY_CORRUPT',
        503,
        'missing force_turn_relay fails closed with 503'
    );

    // Case 2: force_turn_relay === null -> MUST fail closed 503
    $nullForce = $baseValid;
    $nullForce['force_turn_relay'] = null;
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($nullForce)]);
    assert_api_error(
        fn () => $svc->getNetworkConfigPublic(),
        'NETWORK_POLICY_CORRUPT',
        503,
        'null force_turn_relay fails closed with 503'
    );

    // Case 3: turn_enabled missing / int instead of bool -> MUST fail closed 503
    $badTurnEnabled = $baseValid;
    $badTurnEnabled['turn_enabled'] = 1;
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($badTurnEnabled)]);
    assert_api_error(
        fn () => $svc->getNetworkConfigPublic(),
        'NETWORK_POLICY_CORRUPT',
        503,
        'non-boolean turn_enabled fails closed with 503'
    );

    // Case 4: out-of-range turn_ttl_sec -> MUST fail closed 503
    $badTtl = $baseValid;
    $badTtl['turn_ttl_sec'] = 5;
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($badTtl)]);
    assert_api_error(
        fn () => $svc->getNetworkConfigPublic(),
        'NETWORK_POLICY_CORRUPT',
        503,
        'out-of-range turn_ttl_sec fails closed with 503'
    );

    // Case 5: non-string element inside turn_urls -> MUST fail closed 503
    $badElem = $baseValid;
    $badElem['turn_urls'] = ['turns:turn.corp.internal:5349?transport=tcp', 12345];
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($badElem)]);
    assert_api_error(
        fn () => $svc->getNetworkConfigPublic(),
        'NETWORK_POLICY_CORRUPT',
        503,
        'non-string element in turn_urls fails closed with 503'
    );

    // Case 6: Legacy v0.4.0-v0.4.2 row (all 7 required fields valid, no schema_version/policy_version, has updated_at) migrates safely!
    $legacyRow = $baseValid;
    unset($legacyRow['schema_version'], $legacyRow['policy_version']);
    $stmt->execute([':k' => 'network_routing_config', ':v' => json_encode($legacyRow)]);
    $migrated = $svc->getNetworkConfigPublic();
    assert_same('closed', $migrated['mode'], 'legacy v0.4.0-v0.4.2 row migrates cleanly');
    assert_same('relay', $migrated['ice_transport_policy'], 'legacy row preserves forced relay');
}, $passed, $failed);

run_test('v0.4.5 P2-01: changing static config.php TURN server or credentials changes policy_revision without leaking secrets', function (SignalingService $_unused, PDO $pdo): void {
    $baseCfg = meetdx_load_config(dirname(__DIR__));
    $baseCfg['allow_ui_network_config'] = false;
    $baseCfg['network_mode'] = 'closed';
    $baseCfg['force_turn_relay'] = true;
    $baseCfg['turn'] = ['enabled' => false, 'urls' => [], 'shared_secret' => '', 'ttl_sec' => 600];

    $cfgOld = $baseCfg;
    $cfgOld['ice_servers'] = [
        [
            'urls'       => ['turns:old-turn.corp.internal:5349?transport=tcp'],
            'username'   => 'corp-user',
            'credential' => 'OldStaticSecretCredential_1',
        ],
    ];
    $svcOld = new SignalingService($pdo, $cfgOld);
    $pubOld = $svcOld->getNetworkConfigPublic();

    // 1. Static TURN hostname change MUST change policy_revision!
    $cfgNewHost = $baseCfg;
    $cfgNewHost['ice_servers'] = [
        [
            'urls'       => ['turns:new-turn.corp.internal:5349?transport=tcp'],
            'username'   => 'corp-user',
            'credential' => 'OldStaticSecretCredential_1',
        ],
    ];
    $svcNewHost = new SignalingService($pdo, $cfgNewHost);
    $pubNewHost = $svcNewHost->getNetworkConfigPublic();
    assert_true($pubOld['policy_revision'] !== $pubNewHost['policy_revision'], 'static TURN host change updates policy_revision');

    // 2. Static TURN credential rotation MUST also change policy_revision!
    $cfgNewCred = $cfgNewHost;
    $cfgNewCred['ice_servers'][0]['credential'] = 'RotatedStaticSecretCredential_2';
    $svcNewCred = new SignalingService($pdo, $cfgNewCred);
    $pubNewCred = $svcNewCred->getNetworkConfigPublic();
    assert_true($pubNewHost['policy_revision'] !== $pubNewCred['policy_revision'], 'static TURN credential change updates policy_revision');
    assert_true(!str_contains(json_encode($pubNewCred), 'RotatedStaticSecretCredential_2'), 'static credential never exposed in public policy');
}, $passed, $failed);

run_test('v0.4.5 P2-04: refreshIceCredentials enforces per-peer rate limit (20/300s) without blocking sibling peers on shared corporate IP', function (SignalingService $svc): void {
    $t0 = 1700001000;
    $svc->saveNetworkConfig([
        'mode'               => 'closed',
        'force_turn_relay'   => true,
        'turn_enabled'       => true,
        'turn_urls'          => ['turn:turn.corp.local:3478?transport=udp'],
        'turn_shared_secret' => 'EnterpriseTurnSecretKey_2026_MeetDX!',
        'turn_ttl_sec'       => 60,
    ], 'CorpAdmin2026!', $t0);

    $svc->createRoom('Corp Room', null, 8, 'room-corp-rl', $t0);
    $peerA = $svc->joinRoom('room-corp-rl', 'PeerA', null, null, $t0);
    $peerB = $svc->joinRoom('room-corp-rl', 'PeerB', null, null, $t0);

    // Exhaust PeerA's per-peer quota (20 requests inside 300s)
    for ($i = 0; $i < 20; $i++) {
        $svc->refreshIceCredentials('room-corp-rl', $peerA['peer_id'], $peerA['token'], $t0 + $i);
    }
    assert_api_error(
        fn () => $svc->refreshIceCredentials('room-corp-rl', $peerA['peer_id'], $peerA['token'], $t0 + 25),
        'RATE_LIMITED',
        429,
        'PeerA 21st refresh inside 300s is rate-limited'
    );

    // PeerB on the SAME corporate IP MUST STILL SUCCEED!
    $resB = $svc->refreshIceCredentials('room-corp-rl', $peerB['peer_id'], $peerB['token'], $t0 + 25);
    assert_same('relay', $resB['ice_transport_policy'], 'PeerB on same IP is not blocked by PeerA');
}, $passed, $failed, ['admin_secret' => 'CorpAdmin2026!']);

run_test('v0.4.9 P2-05 (1/2): config.php rejects malformed TURN URI, non-TURN scheme, non-string element, bad port & short TURN secret with 503 NETWORK_POLICY_CORRUPT', function (SignalingService $_unused, PDO $pdo): void {
    $baseCfg = meetdx_load_config(dirname(__DIR__));
    $baseCfg['allow_ui_network_config'] = false;

    $cases = [
        'space in TURN host' => [
            'turn' => [
                'enabled'       => true,
                'urls'          => ['turn:turn.corp.local:3478?transport=udp', 'turn:bad host'],
                'shared_secret' => 'ValidSharedSecretKey_24CharsPlus!',
                'ttl_sec'       => 600,
            ],
        ],
        'non-TURN https scheme in turn.urls' => [
            'turn' => [
                'enabled'       => true,
                'urls'          => ['turn:turn.corp.local:3478?transport=udp', 'https://bad.invalid'],
                'shared_secret' => 'ValidSharedSecretKey_24CharsPlus!',
                'ttl_sec'       => 600,
            ],
        ],
        'integer element in turn.urls' => [
            'turn' => [
                'enabled'       => true,
                'urls'          => ['turn:turn.corp.local:3478?transport=udp', 123],
                'shared_secret' => 'ValidSharedSecretKey_24CharsPlus!',
                'ttl_sec'       => 600,
            ],
        ],
        'out-of-range port in turn.urls' => [
            'turn' => [
                'enabled'       => true,
                'urls'          => ['turn:turn.corp.local:70000?transport=udp'],
                'shared_secret' => 'ValidSharedSecretKey_24CharsPlus!',
                'ttl_sec'       => 600,
            ],
        ],
        'non-array turn.urls scalar' => [
            'turn' => [
                'enabled'       => false,
                'urls'          => 'turn:turn.corp.local:3478',
                'shared_secret' => '',
                'ttl_sec'       => 600,
            ],
        ],
        'enabled TURN with short shared_secret' => [
            'turn' => [
                'enabled'       => true,
                'urls'          => ['turn:turn.corp.local:3478?transport=udp'],
                'shared_secret' => 'too-short-secret',
                'ttl_sec'       => 600,
            ],
        ],
        'non-string shared_secret' => [
            'turn' => [
                'enabled'       => false,
                'urls'          => [],
                'shared_secret' => 123456,
                'ttl_sec'       => 600,
            ],
        ],
    ];

    foreach ($cases as $label => $override) {
        $cfg = $baseCfg;
        $cfg['turn'] = $override['turn'];
        $svc = new SignalingService($pdo, $cfg);
        assert_api_error(
            fn () => $svc->getNetworkConfigPublic(),
            'NETWORK_POLICY_CORRUPT',
            503,
            'config.php rejects ' . $label
        );
    }
}, $passed, $failed);

run_test('v0.4.9 P2-05 (2/2): meetdx_load_config preserves invalid scalar ice_servers / turn.urls from config.php so SignalingService rejects them fail-closed', function (SignalingService $_unused, PDO $pdo): void {
    $sandbox = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_p205_cfg_' . bin2hex(random_bytes(5));
    $webDir = $sandbox . DIRECTORY_SEPARATOR . 'httpdocs';
    mkdir($webDir, 0750, true);
    copy(dirname(__DIR__) . DIRECTORY_SEPARATOR . 'config.example.php', $webDir . DIRECTORY_SEPARATOR . 'config.example.php');

    try {
        file_put_contents($webDir . DIRECTORY_SEPARATOR . 'config.php', "<?php\nreturn [\n    'allow_ui_network_config' => false,\n    'turn' => ['enabled' => true, 'urls' => 'not-a-list', 'shared_secret' => 'ValidSharedSecretKey_24CharsPlus!'],\n];\n");
        $loaded = meetdx_load_config($webDir, $webDir);
        assert_same('not-a-list', $loaded['turn']['urls'], 'meetdx_load_config does not hide invalid scalar turn.urls');
        $svc = new SignalingService($pdo, $loaded);
        assert_api_error(
            fn () => $svc->getNetworkConfigPublic(),
            'NETWORK_POLICY_CORRUPT',
            503,
            'invalid scalar turn.urls from config.php fails closed with 503'
        );

        file_put_contents($webDir . DIRECTORY_SEPARATOR . 'config.php', "<?php\nreturn [\n    'allow_ui_network_config' => false,\n    'ice_servers' => 999,\n];\n");
        $loaded2 = meetdx_load_config($webDir, $webDir);
        assert_same(999, $loaded2['ice_servers'], 'meetdx_load_config does not hide invalid scalar ice_servers');
        $svc2 = new SignalingService($pdo, $loaded2);
        assert_api_error(
            fn () => $svc2->getNetworkConfigPublic(),
            'NETWORK_POLICY_CORRUPT',
            503,
            'invalid scalar ice_servers from config.php fails closed with 503'
        );
    } finally {
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($sandbox, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $entry) {
            if ($entry->isDir()) {
                @chmod($entry->getPathname(), 0755);
                @rmdir($entry->getPathname());
            } else {
                @chmod($entry->getPathname(), 0644);
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

run_test('v0.4.12 P2-05 (1/2): config.php rejects static TURN entries with missing, empty, whitespace, or invalid credentials/credentialType (503 Fail-Closed)', function (SignalingService $_unused, PDO $pdo): void {
    $baseCfg = meetdx_load_config(dirname(__DIR__));
    $baseCfg['allow_ui_network_config'] = false;
    $baseCfg['network_mode'] = 'closed';
    $baseCfg['force_turn_relay'] = true;
    $baseCfg['turn'] = ['enabled' => false, 'urls' => [], 'shared_secret' => '', 'ttl_sec' => 600];

    $badStaticCases = [
        'missing username & credential' => [
            ['urls' => ['turn:turn.example.com:3478']],
        ],
        'missing credential only' => [
            ['urls' => ['turn:turn.example.com:3478'], 'username' => 'corp-user'],
        ],
        'missing username only' => [
            ['urls' => ['turn:turn.example.com:3478'], 'credential' => 'corp-pass'],
        ],
        'empty username' => [
            ['urls' => ['turn:turn.example.com:3478'], 'username' => '   ', 'credential' => 'corp-pass'],
        ],
        'empty credential' => [
            ['urls' => ['turn:turn.example.com:3478'], 'username' => 'corp-user', 'credential' => ''],
        ],
        'non-string credential' => [
            ['urls' => ['turn:turn.example.com:3478'], 'username' => 'corp-user', 'credential' => 12345],
        ],
        'unsupported credentialType' => [
            ['urls' => ['turn:turn.example.com:3478'], 'username' => 'corp-user', 'credential' => 'corp-pass', 'credentialType' => 'oauth'],
        ],
        'mixed STUN and TURN without credentials' => [
            ['urls' => ['stun:turn.example.com:3478', 'turn:turn.example.com:3478']],
        ],
    ];

    foreach ($badStaticCases as $label => $iceServers) {
        $cfg = $baseCfg;
        $cfg['ice_servers'] = $iceServers;
        $svc = new SignalingService($pdo, $cfg);
        assert_api_error(
            fn () => $svc->getNetworkConfigPublic(),
            'NETWORK_POLICY_CORRUPT',
            503,
            'static TURN rejects ' . $label
        );
    }
}, $passed, $failed);

run_test('v0.4.12 P2-05 (2/2): valid authenticated static TURN entry succeeds in Closed Forced-Relay mode and preserves relay policy', function (SignalingService $_unused, PDO $pdo): void {
    $cfg = meetdx_load_config(dirname(__DIR__));
    $cfg['allow_ui_network_config'] = false;
    $cfg['network_mode'] = 'closed';
    $cfg['force_turn_relay'] = true;
    $cfg['turn'] = ['enabled' => false, 'urls' => [], 'shared_secret' => '', 'ttl_sec' => 600];
    $cfg['ice_servers'] = [
        [
            'urls'           => ['turns:turn.corp.internal:5349?transport=tcp'],
            'username'       => 'corp-static-user',
            'credential'     => 'corp-static-secret-value',
            'credentialType' => 'password',
        ],
    ];

    $svc = new SignalingService($pdo, $cfg);
    $pub = $svc->getNetworkConfigPublic();
    assert_same('closed', $pub['mode'], 'mode is closed');
    assert_same('relay', $pub['ice_transport_policy'], 'transport policy is relay');
    assert_same('turn_relay_forced', $pub['summary']['media'], 'media summary is turn_relay_forced');

    $room = $svc->createRoom('Static TURN Room');
    $joined = $svc->joinRoom($room['room_id'], 'Alice');
    assert_same('relay', $joined['ice_transport_policy'], 'joinRoom enforces relay');
    assert_same(1, count($joined['ice_servers']), '1 static TURN server returned');
    assert_same('corp-static-user', $joined['ice_servers'][0]['username'], 'static username returned');
    assert_same('corp-static-secret-value', $joined['ice_servers'][0]['credential'], 'static credential returned');
    assert_same('password', $joined['ice_servers'][0]['credentialType'], 'credentialType preserved');
}, $passed, $failed);


// ============================================================================
// v0.6.0 Meeting Control Security, Waiting Room, RBAC & Migration Tests (+8)
// ============================================================================

run_test('v0.6.0 Waiting Room isolates waiting_token from meeting APIs and enforces single-use redeemAdmission', function (SignalingService $svc): void {

    $room = $svc->createRoom('Waiting Room Test', null, 8, null, 1000, ['waiting_room_enabled' => true]);
    assert_true($room['waiting_room_enabled'] === true, 'waiting_room_enabled returned true');

    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 1001, ['meeting_control_version' => 2]);
    assert_same('host', $host['role'], 'host admitted immediately');
    assert_same('admitted', $host['admission_status'], 'host admission_status is admitted');

    $wait = $svc->requestJoin($room['room_id'], 'GuestA', null, null, 1002, ['meeting_control_version' => 2]);
    assert_same('waiting', $wait['admission_status'], 'guest enters waiting room');
    assert_true(!isset($wait['peers']), 'waiting response leaks zero peers');
    assert_true(!isset($wait['ice_servers']), 'waiting response leaks zero ICE/TURN credentials');

    foreach ([
        fn() => $svc->pollSignals($room['room_id'], $wait['request_id'], $wait['waiting_token'], 0, 0, 1003),
        fn() => $svc->heartbeat($room['room_id'], $wait['request_id'], $wait['waiting_token'], 0, 1003),
        fn() => $svc->refreshIceCredentials($room['room_id'], $wait['request_id'], $wait['waiting_token'], 1003),
        fn() => $svc->roomControl($room['room_id'], $wait['request_id'], $wait['waiting_token'], 'list_waiting', null, 1003),
    ] as $fn) {
        $blocked = false;
        try {
            $fn();
        } catch (ApiException $e) {
            $blocked = in_array($e->errorCode, ['PEER_NOT_FOUND', 'UNAUTHORIZED'], true);
        }
        assert_true($blocked, 'waiting token rejected by authenticated meeting endpoint');
    }

    $earlyFailed = false;
    try {
        $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 1004, null, ['meeting_control_version' => 2]);
    } catch (ApiException $e) {
        $earlyFailed = $e->errorCode === 'WAITING_FOR_ADMISSION';
    }
    assert_true($earlyFailed, 'early redeem rejected with WAITING_FOR_ADMISSION');

    $listed = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'list_waiting', null, 1005);
    assert_same(1, count($listed['waiting_requests']), 'host sees 1 waiting guest');
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'approve_join', null, 1006, ['request_id' => $wait['request_id']]);

    $st = $svc->waitingStatus($room['room_id'], $wait['request_id'], $wait['waiting_token'], 1007);
    assert_same('approved', $st['admission_status'], 'waiting_status reports approved');

    $admitted = $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 1008, null, ['meeting_control_version' => 2]);
    assert_same('participant', $admitted['role'], 'redeemed guest is participant');
    assert_same(2, count($admitted['peers']), 'redeemed guest sees 2 admitted peers');

    $replayBlocked = false;
    try {
        $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 1009, null, ['meeting_control_version' => 2]);
    } catch (ApiException $e) {
        $replayBlocked = in_array($e->errorCode, ['UNAUTHORIZED', 'ADMISSION_EXPIRED'], true);
    }
    assert_true($replayBlocked, 'single-use waiting token replay rejected');
}, $passed, $failed);

run_test('v0.6.0 Waiting Room enforces deny, max_peers cap on approve_all, lock override, and approval expiry', function (SignalingService $svc): void {

    $room = $svc->createRoom('Cap Room', null, 2, null, 2000, ['waiting_room_enabled' => true]);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 2001, ['meeting_control_version' => 2]);
    $w1 = $svc->requestJoin($room['room_id'], 'W1', null, null, 2002, ['meeting_control_version' => 2]);
    $w2 = $svc->requestJoin($room['room_id'], 'W2', null, null, 2003, ['meeting_control_version' => 2]);

    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'lock', null, 2004);
    $lockBlocked = false;
    try {
        $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'approve_join', null, 2005, ['request_id' => $w1['request_id']]);
    } catch (ApiException $e) {
        $lockBlocked = $e->errorCode === 'ROOM_LOCKED';
    }
    assert_true($lockBlocked, 'approve_join requires explicit allow_locked_override when room locked');

    $appAll = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'approve_all_waiting', null, 2006, ['allow_locked_override' => true]);
    assert_same(1, count($appAll['approved_request_ids']), 'approve_all respects max_peers capacity');

    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'reject_join', null, 2007, ['request_id' => $w2['request_id']]);
    $st2 = $svc->waitingStatus($room['room_id'], $w2['request_id'], $w2['waiting_token'], 2008);
    assert_same('rejected', $st2['admission_status'], 'denied guest sees rejected');

    $expFailed = false;
    try {
        $svc->redeemAdmission($room['room_id'], $w1['request_id'], $w1['waiting_token'], 2070, null, ['meeting_control_version' => 2]);
    } catch (ApiException $e) {
        $expFailed = $e->errorCode === 'ADMISSION_EXPIRED';
    }
    assert_true($expFailed, 'approval expired after 60 seconds');
}, $passed, $failed);

run_test('v0.6.0 Co-host RBAC allows moderating participants while blocking Host/Co-host moderation and host-only commands', function (SignalingService $svc): void {

    $room = $svc->createRoom('RBAC Room', null, 8, null, 3000, ['waiting_room_enabled' => false]);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 3001, ['meeting_control_version' => 2]);
    $co1  = $svc->joinRoom($room['room_id'], 'Co1', null, null, 3002, ['meeting_control_version' => 2]);
    $co2  = $svc->joinRoom($room['room_id'], 'Co2', null, null, 3003, ['meeting_control_version' => 2]);
    $p1   = $svc->joinRoom($room['room_id'], 'Part1', null, null, 3004, ['meeting_control_version' => 2]);

    $pDenied = false;
    try {
        $svc->roomControl($room['room_id'], $p1['peer_id'], $p1['token'], 'mute_all', null, 3005);
    } catch (ApiException $e) {
        $pDenied = $e->errorCode === 'FORBIDDEN';
    }
    assert_true($pDenied, 'participant blocked from mute_all');

    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'assign_cohost', $co1['peer_id'], 3006);
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'assign_cohost', $co2['peer_id'], 3007);

    $res = $svc->roomControl($room['room_id'], $co1['peer_id'], $co1['token'], 'mute_peer', $p1['peer_id'], 3008);
    assert_true($res['ok'] === true, 'cohost can mute participant');

    foreach ([
        ['kick', $host['peer_id'], 'FORBIDDEN'],
        ['kick', $co2['peer_id'], 'FORBIDDEN'],
        ['mute_peer', $host['peer_id'], 'FORBIDDEN'],
        ['assign_cohost', $p1['peer_id'], 'HOST_REQUIRED'],
        ['transfer_host', $co1['peer_id'], 'HOST_REQUIRED'],
        ['end_meeting', null, 'HOST_REQUIRED'],
    ] as [$cmd, $tgt, $expCode]) {
        $gotCode = '';
        try {
            $svc->roomControl($room['room_id'], $co1['peer_id'], $co1['token'], $cmd, $tgt, 3009);
        } catch (ApiException $e) {
            $gotCode = $e->errorCode;
        }
        assert_same($expCode, $gotCode, "cohost {$cmd} properly rejected with {$expCode}");
    }
}, $passed, $failed);

run_test('v0.6.0 Host Transfer atomically updates roles, revokes old host_secret, and prevents duplicate hosts', function (SignalingService $svc): void {

    $room = $svc->createRoom('Transfer Room', null, 8, null, 4000);
    $oldSecret = $room['host_secret'];
    $host = $svc->joinRoom($room['room_id'], 'OldHost', null, $oldSecret, 4001, ['meeting_control_version' => 2]);
    $p1   = $svc->joinRoom($room['room_id'], 'NewHost', null, null, 4002, ['meeting_control_version' => 2]);

    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'transfer_host', $p1['peer_id'], 4003, ['old_host_role' => 'cohost']);

    $oldPol = $svc->getMeetingPolicy($room['room_id'], $host['peer_id'], $host['token'], 4004);
    $newPol = $svc->getMeetingPolicy($room['room_id'], $p1['peer_id'], $p1['token'], 4004);
    assert_same('cohost', $oldPol['meeting_control']['self_role'], 'old host demoted to cohost');
    assert_same('host', $newPol['meeting_control']['self_role'], 'target promoted to host');

    $oldHostBlocked = false;
    try {
        $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'end_meeting', null, 4005);
    } catch (ApiException $e) {
        $oldHostBlocked = $e->errorCode === 'HOST_REQUIRED';
    }
    assert_true($oldHostBlocked, 'old host loses host-only privileges immediately');

    $secretRevoked = false;
    try {
        $svc->joinRoom($room['room_id'], 'Impostor', null, $oldSecret, 4006, ['meeting_control_version' => 2]);
    } catch (ApiException $e) {
        $secretRevoked = $e->errorCode === 'INVALID_HOST_SECRET';
    }
    assert_true($secretRevoked, 'old host_secret rejected after transfer');
}, $passed, $failed);

run_test('v0.6.0 Mute All, Ask Unmute, Camera/Screen/Chat permissions & monotonic meeting_policy_revision', function (SignalingService $svc): void {

    $room = $svc->createRoom('Policy Room', null, 8, null, 5000);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 5001, ['meeting_control_version' => 2]);
    $p1   = $svc->joinRoom($room['room_id'], 'Part1', null, null, 5002, ['meeting_control_version' => 2]);

    $r1 = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'mute_all', null, 5003, ['allow_self_unmute' => false]);
    $r2 = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'update_meeting_policy', null, 5004, [
        'chat_permission' => 'host_only',
        'screen_share_permission' => 'host_cohost',
        'camera_permission' => 'host_only',
    ]);
    assert_true($r2['meeting_policy_revision'] > $r1['meeting_policy_revision'], 'revision monotonically increases');

    $pPol = $svc->getMeetingPolicy($room['room_id'], $p1['peer_id'], $p1['token'], 5005);
    $sp = $pPol['meeting_control']['self_permissions'];
    assert_same('muted_by_host', $sp['audio_moderation_state'], 'participant muted by host');
    assert_same(false, $sp['can_self_unmute'], 'self-unmute blocked');
    assert_same(false, $sp['can_chat'], 'chat blocked');
    assert_same(false, $sp['can_screen_share'], 'screen share blocked');
    assert_same(false, $sp['can_camera'], 'camera blocked');

    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'ask_unmute', $p1['peer_id'], 5006);
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'update_peer_permissions', $p1['peer_id'], 5007, ['screen_share_allowed' => true]);
    $pPol2 = $svc->getMeetingPolicy($room['room_id'], $p1['peer_id'], $p1['token'], 5008);
    assert_same('unmute_requested', $pPol2['meeting_control']['self_permissions']['audio_moderation_state'], 'unmute requested');
    assert_same(true, $pPol2['meeting_control']['self_permissions']['can_self_unmute'], 'unmute prompt permits explicit user unmute');
    assert_same(true, $pPol2['meeting_control']['self_permissions']['can_screen_share'], 'individual screen share granted');
}, $passed, $failed);

run_test('v0.6.0 move_to_waiting_room revokes peer session, hands off new waiting_token once, and allows re-admission', function (SignalingService $svc): void {

    $room = $svc->createRoom('Move Wait Room', null, 8, null, 6000);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 6001, ['meeting_control_version' => 2]);
    $p1   = $svc->joinRoom($room['room_id'], 'Guest', null, null, 6002, ['meeting_control_version' => 2]);

    $mv = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'move_to_waiting_room', $p1['peer_id'], 6003);
    assert_same($p1['peer_id'], $mv['moved_peer_id'], 'moved_peer_id returned');

    $handoff = null;
    try {
        $svc->pollSignals($room['room_id'], $p1['peer_id'], $p1['token'], 0, 0, 6004);
    } catch (ApiException $e) {
        assert_same('MOVED_TO_WAITING_ROOM', $e->errorCode, 'error code is MOVED_TO_WAITING_ROOM');
        $handoff = $e->extra;
    }
    assert_true(is_array($handoff) && !empty($handoff['waiting_token']), 'fresh waiting_token handed off');

    // Confirm receipt of waiting-room handoff via waitingStatus (P2-04 idempotent ack),
    // after which the old peer token is permanently burned and returns PEER_NOT_FOUND.
    $ws = $svc->waitingStatus($room['room_id'], $handoff['request_id'], $handoff['waiting_token'], 6004);
    assert_same('waiting', $ws['admission_status'], 'guest confirmed in waiting room');

    $oldDead = false;
    try {
        $svc->pollSignals($room['room_id'], $p1['peer_id'], $p1['token'], 0, 0, 6005);
    } catch (ApiException $e) {
        $oldDead = $e->errorCode === 'PEER_NOT_FOUND';
    }
    assert_true($oldDead, 'old peer token permanently dead');

    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'approve_join', null, 6006, ['request_id' => $handoff['request_id']]);
    $re = $svc->redeemAdmission($room['room_id'], $handoff['request_id'], $handoff['waiting_token'], 6007, null, ['meeting_control_version' => 2]);
    assert_same('admitted', $re['admission_status'], 'guest re-admitted cleanly');
    assert_true($re['peer_id'] !== $p1['peer_id'], 'brand new peer_id issued on re-admission');
}, $passed, $failed);

run_test('v0.6.0 end_meeting revokes all sessions and waiting approvals and blocks re-entry with MEETING_ENDED', function (SignalingService $svc): void {

    $room = $svc->createRoom('End Room', null, 8, null, 7000, ['waiting_room_enabled' => true]);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 7001, ['meeting_control_version' => 2]);
    $wait = $svc->requestJoin($room['room_id'], 'Waiter', null, null, 7002, ['meeting_control_version' => 2]);
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'approve_join', null, 7003, ['request_id' => $wait['request_id']]);

    $end = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'end_meeting', null, 7004);
    assert_same('ended', $end['meeting_status'], 'meeting_status set to ended');

    $redeemBlocked = false;
    try {
        $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 7005, null, ['meeting_control_version' => 2]);
    } catch (ApiException $e) {
        $redeemBlocked = $e->errorCode === 'MEETING_ENDED';
    }
    assert_true($redeemBlocked, 'redeem blocked with MEETING_ENDED');

    $joinBlocked = false;
    try {
        $svc->joinRoom($room['room_id'], 'LateUser', null, null, 7006, ['meeting_control_version' => 2]);
    } catch (ApiException $e) {
        $joinBlocked = $e->errorCode === 'MEETING_ENDED';
    }
    assert_true($joinBlocked, 'new join blocked with MEETING_ENDED');
}, $passed, $failed);

run_test('v0.6.0 non-destructive SQLite schema migration preserves legacy v0.5.x rooms and runs idempotently', function (SignalingService $_unused): void {
    $legacyDb = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_legacy_v05_' . bin2hex(random_bytes(6)) . '.sqlite';
    $cfg = meetdx_load_config(dirname(__DIR__));
    $cfg['db_path'] = $legacyDb;
    $legacyPdo = null;
    try {
        $legacyPdo = new PDO('sqlite:' . $legacyDb);
        $legacyPdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $legacyPdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
        $legacyPdo->exec('PRAGMA foreign_keys = ON;');
        $legacyPdo->exec('CREATE TABLE rooms (room_id TEXT PRIMARY KEY, title TEXT NOT NULL, passcode_hash TEXT, host_secret_hash TEXT NOT NULL, max_peers INTEGER NOT NULL DEFAULT 8, mode TEXT NOT NULL DEFAULT \'p2p\', locked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL)');
        $legacyPdo->exec('CREATE TABLE peers (peer_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, display_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT \'participant\', token_hash TEXT NOT NULL, joined_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL)');
        $legacyPdo->exec("INSERT INTO rooms VALUES ('leg-1234', 'Legacy Room', NULL, 'abc', 8, 'p2p', 0, 1000, 1000)");

        $svc1 = new SignalingService($legacyPdo, $cfg);
        $svc2 = new SignalingService($legacyPdo, $cfg);
        $info = $svc2->getRoomInfo('leg-1234', 1005);
        assert_same('Legacy Room', $info['title'], 'legacy room preserved intact');
        assert_same(false, $info['waiting_room_enabled'], 'legacy room waiting_room_enabled defaults safely to false');
        assert_same('active', $info['meeting_status'], 'legacy room meeting_status defaults to active');
        unset($svc1, $svc2);
    } finally {
        $legacyPdo = null;
        foreach ([$legacyDb, $legacyDb . '-wal', $legacyDb . '-shm'] as $f) {
            if (is_file($f)) {
                @unlink($f);
            }
        }
    }
}, $passed, $failed);


// ============================================================================
// v0.6.4 Hardening Tests: P1-01 & P2-01..P2-06 (+7 -> 65 total)
// ============================================================================

run_test('v0.6.4 P2-01: join, leave, and stale peer cleanup all monotonically bump meeting_policy_revision in consistent snapshots', function (SignalingService $svc): void {
    $room = $svc->createRoom('Rev Room', null, 8, null, 10000);
    $h = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 10001, ['meeting_control_version' => 2]);
    $rev1 = (int) $h['meeting_policy_revision'];
    assert_true($rev1 >= 2, 'join bumps revision');
    assert_true((int) $h['auth_lease_ttl_sec'] >= 10, 'auth_lease_ttl_sec returned on join');

    $g = $svc->joinRoom($room['room_id'], 'Guest', null, null, 10002, ['meeting_control_version' => 2]);
    $rev2 = (int) $g['meeting_policy_revision'];
    assert_true($rev2 > $rev1, 'second join bumps revision');

    $svc->leaveRoom($room['room_id'], $g['peer_id'], $g['token'], 10003);
    $hb = $svc->heartbeat($room['room_id'], $h['peer_id'], $h['token'], 0, 10004);
    assert_true((int) $hb['meeting_policy_revision'] > $rev2, 'leaveRoom bumps revision');
    assert_same(1, count($hb['peers']), 'consistent snapshot shows 1 peer after leave');

    // Join third peer & let them time out -> cleanup MUST bump revision!
    $g2 = $svc->joinRoom($room['room_id'], 'TimeoutGuest', null, null, 10005, ['meeting_control_version' => 2]);
    $rev3 = (int) $g2['meeting_policy_revision'];
    $svc->heartbeat($room['room_id'], $h['peer_id'], $h['token'], 0, 10040); // keeps host fresh
    $svc->cleanup(10045, true);
    $hb2 = $svc->heartbeat($room['room_id'], $h['peer_id'], $h['token'], 0, 10046);
    assert_true((int) $hb2['meeting_policy_revision'] > $rev3, 'stale peer cleanup bumps revision');
    assert_same(1, count($hb2['peers']), 'stale peer removed');
}, $passed, $failed);

run_test('v0.6.4 P2-02: mute_all & mute_peer increment audio_mute_epoch distinct from persistent self_unmute_allowed', function (SignalingService $svc): void {
    $room = $svc->createRoom('Mute Epoch Room', null, 8, null, 11000);
    $h = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 11001, ['meeting_control_version' => 2]);
    $p = $svc->joinRoom($room['room_id'], 'Part', null, null, 11002, ['meeting_control_version' => 2]);

    assert_same(0, (int) $p['meeting_control']['self_permissions']['audio_mute_epoch'], 'initial audio_mute_epoch is 0');

    // Mute All with allow_self_unmute = true -> epoch becomes 1, can_self_unmute = true
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'mute_all', null, 11003, ['allow_self_unmute' => true]);
    $pol1 = $svc->getMeetingPolicy($room['room_id'], $p['peer_id'], $p['token'], 11004);
    assert_same(1, (int) $pol1['meeting_control']['self_permissions']['audio_mute_epoch'], 'mute_all increments audio_mute_epoch to 1');
    assert_same(true, $pol1['meeting_control']['self_permissions']['can_self_unmute'], 'self-unmute remains allowed');

    // Repeated heartbeat does NOT change audio_mute_epoch (still 1)
    $hb = $svc->heartbeat($room['room_id'], $p['peer_id'], $p['token'], 0, 11005);
    assert_same(1, (int) $hb['meeting_control']['self_permissions']['audio_mute_epoch'], 'repeated heartbeat keeps epoch at 1');

    // Second Mute All increments epoch to 2
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'mute_all', null, 11006, ['allow_self_unmute' => false]);
    $pol2 = $svc->getMeetingPolicy($room['room_id'], $p['peer_id'], $p['token'], 11007);
    assert_same(2, (int) $pol2['meeting_control']['self_permissions']['audio_mute_epoch'], 'second mute_all increments epoch to 2');
    assert_same(false, $pol2['meeting_control']['self_permissions']['can_self_unmute'], 'self-unmute now locked');

    // Ask unmute increments unmute_request_epoch
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'ask_unmute', $p['peer_id'], 11008);
    $pol3 = $svc->getMeetingPolicy($room['room_id'], $p['peer_id'], $p['token'], 11009);
    assert_same(1, (int) $pol3['meeting_control']['self_permissions']['unmute_request_epoch'], 'ask_unmute increments unmute_request_epoch');
}, $passed, $failed);

run_test('v0.6.4 P2-03: legacy non-Meeting-Control clients are rejected with 426 CLIENT_UPGRADE_REQUIRED on moderated/strict rooms', function (SignalingService $svc): void {
    $room = $svc->createRoom('Strict MC Room', null, 8, null, 12000, [
        'waiting_room_enabled' => true,
        'require_meeting_control_protocol' => true,
    ]);
    // Legacy client omitting capabilities on strict room -> 426
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'OldClient', null, null, 12001, null),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'missing capabilities rejected on strict room'
    );
    // Legacy client explicitly reporting v1 -> 426
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'V1Client', null, null, 12002, ['meeting_control_version' => 1]),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'v1 client rejected on strict room'
    );
    // v2 client succeeds cleanly
    $ok = $svc->joinRoom($room['room_id'], 'V2Host', null, $room['host_secret'], 12003, ['meeting_control_version' => 2]);
    assert_same('host', $ok['role'], 'v2 client admitted');
}, $passed, $failed);

run_test('v0.6.4 P2-04: concurrent API calls after move_to_waiting_room idempotently receive same handoff until waiting_status ack burns it', function (SignalingService $svc): void {
    $room = $svc->createRoom('Handoff Room', null, 8, null, 13000);
    $h = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 13001, ['meeting_control_version' => 2]);
    $g = $svc->joinRoom($room['room_id'], 'Guest', null, null, 13002, ['meeting_control_version' => 2]);

    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'move_to_waiting_room', $g['peer_id'], 13003);

    // First API call (e.g. roomControl) gets MOVED_TO_WAITING_ROOM with handoff
    $h1 = null;
    try {
        $svc->roomControl($room['room_id'], $g['peer_id'], $g['token'], 'request_self_unmute', null, 13004);
    } catch (ApiException $e) {
        assert_same('MOVED_TO_WAITING_ROOM', $e->errorCode, 'roomControl returns MOVED_TO_WAITING_ROOM');
        $h1 = $e->extra;
    }

    // Second concurrent API call (e.g. pollSignals after dropped response) gets EXACT SAME handoff!
    $h2 = null;
    try {
        $svc->pollSignals($room['room_id'], $g['peer_id'], $g['token'], 0, 0, 13005);
    } catch (ApiException $e) {
        assert_same('MOVED_TO_WAITING_ROOM', $e->errorCode, 'pollSignals also returns MOVED_TO_WAITING_ROOM');
        $h2 = $e->extra;
    }
    assert_same($h1['request_id'], $h2['request_id'], 'idempotent same waiting request_id');
    assert_same($h1['waiting_token'], $h2['waiting_token'], 'idempotent same waiting_token');

    // Client enters waiting room & calls waitingStatus -> atomically acks & burns peer_revocations!
    $st = $svc->waitingStatus($room['room_id'], $h1['request_id'], $h1['waiting_token'], 13006);
    assert_same('waiting', $st['admission_status'], 'waiting_status confirms waiting');

    // Now old peer token permanently returns PEER_NOT_FOUND (no longer hands off)
    assert_api_error(
        fn() => $svc->pollSignals($room['room_id'], $g['peer_id'], $g['token'], 0, 0, 13007),
        'PEER_NOT_FOUND',
        401,
        'old peer token burned after waiting_status ack'
    );
}, $passed, $failed);

run_test('v0.6.4 P2-05: redeemAdmission idempotency recovers from dropped HTTP response without duplicate peers, and cancelJoin releases unacked slot', function (SignalingService $svc): void {
    $room = $svc->createRoom('Redeem Idem Room', null, 2, null, 14000, ['waiting_room_enabled' => true]);
    $h = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 14001, ['meeting_control_version' => 2]);
    $w1 = $svc->requestJoin($room['room_id'], 'Guest1', null, null, 14002, ['meeting_control_version' => 2]);
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'approve_join', null, 14003, ['request_id' => $w1['request_id']]);

    // First redeem succeeds on server (suppose HTTP response dropped)
    $r1 = $svc->redeemAdmission($room['room_id'], $w1['request_id'], $w1['waiting_token'], 14004, 'idem-key-1', ['meeting_control_version' => 2]);
    // Retry with SAME idempotency key returns EXACT SAME peer_id & token (zero duplicate peer!)
    $r2 = $svc->redeemAdmission($room['room_id'], $w1['request_id'], $w1['waiting_token'], 14005, 'idem-key-1', ['meeting_control_version' => 2]);
    assert_same($r1['peer_id'], $r2['peer_id'], 'same peer_id returned on idempotent retry');
    assert_same($r1['token'], $r2['token'], 'same token returned on idempotent retry');
    assert_same(2, count($r2['peers']), 'only 2 peers in room (no duplicate)');

    // Different idempotency key MUST be rejected!
    assert_api_error(
        fn() => $svc->redeemAdmission($room['room_id'], $w1['request_id'], $w1['waiting_token'], 14006, 'wrong-key', ['meeting_control_version' => 2]),
        'ADMISSION_EXPIRED',
        409,
        'wrong idempotency key rejected'
    );

    // User cancels BEFORE first peer heartbeat -> unacked peer session is cleaned up & slot freed!
    $svc->cancelJoin($room['room_id'], $w1['request_id'], $w1['waiting_token'], 14007);
    $hb = $svc->heartbeat($room['room_id'], $h['peer_id'], $h['token'], 0, 14008);
    assert_same(1, count($hb['peers']), 'unacked peer removed on cancelJoin, freeing room slot');

    // Another guest can now be admitted into the freed slot (max_peers=2)!
    $w2 = $svc->requestJoin($room['room_id'], 'Guest2', null, null, 14009, ['meeting_control_version' => 2]);
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'approve_join', null, 14010, ['request_id' => $w2['request_id']]);
    $r3 = $svc->redeemAdmission($room['room_id'], $w2['request_id'], $w2['waiting_token'], 14011, 'idem-key-2', ['meeting_control_version' => 2]);
    // First heartbeat by r3 permanently burns w2's waiting token
    $svc->heartbeat($room['room_id'], $r3['peer_id'], $r3['token'], 0, 14012);
    assert_api_error(
        fn() => $svc->redeemAdmission($room['room_id'], $w2['request_id'], $w2['waiting_token'], 14013, 'idem-key-2', ['meeting_control_version' => 2]),
        'UNAUTHORIZED',
        401,
        'waiting token permanently burned after peer first heartbeat'
    );
}, $passed, $failed);

run_test('v0.6.4 P2-06: host transfer & co-host promotion issue private expiring host_recovery_token allowing ONLY new host to rejoin', function (SignalingService $svc): void {
    $room = $svc->createRoom('Recovery Host Room', null, 8, null, 15000, ['waiting_room_enabled' => true]);
    $oldSecret = $room['host_secret'];
    $h = $svc->joinRoom($room['room_id'], 'OldHost', null, $oldSecret, 15001, ['meeting_control_version' => 2]);
    $w1 = $svc->requestJoin($room['room_id'], 'NewHost', null, null, 15002, ['meeting_control_version' => 2]);
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'approve_join', null, 15003, ['request_id' => $w1['request_id']]);
    $p1 = $svc->redeemAdmission($room['room_id'], $w1['request_id'], $w1['waiting_token'], 15004, null, ['meeting_control_version' => 2]);

    // Transfer host to NewHost (OldHost becomes participant so no co-host remains)
    $trRes = $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'transfer_host', $p1['peer_id'], 15005, ['old_host_role' => 'participant']);
    // Old host MUST NOT receive the new host's recovery token!
    assert_true(!isset($trRes['meeting_control']['host_recovery_token']), 'old host never sees new host recovery token');

    // New host receives private host_recovery_token via getMeetingPolicy
    $newHostPol = $svc->getMeetingPolicy($room['room_id'], $p1['peer_id'], $p1['token'], 15006);
    $recTok = (string) ($newHostPol['meeting_control']['host_recovery_token'] ?? '');
    assert_true(str_starts_with($recTok, 'hrt_'), 'new host receives private host_recovery_token');

    // New host disconnects (leaves room) -> can rejoin as Host using host_recovery_token!
    $svc->leaveRoom($room['room_id'], $p1['peer_id'], $p1['token'], 15007);

    // Old host secret is STILL permanently rejected!
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'OldHostSneak', null, $oldSecret, 15008, ['meeting_control_version' => 2]),
        'INVALID_HOST_SECRET',
        401,
        'old host secret remains invalid'
    );

    // New host rejoins cleanly with recovery token -> rotated fresh recovery token issued!
    $rejoined = $svc->joinRoom($room['room_id'], 'NewHostBack', null, $recTok, 15009, ['meeting_control_version' => 2]);
    assert_same('host', $rejoined['role'], 'new host rejoined with host role');
    assert_true(!empty($rejoined['host_recovery_token']) && $rejoined['host_recovery_token'] !== $recTok, 'recovery token rotated on use');

    // Prior recovery token cannot be replayed!
    $svc->leaveRoom($room['room_id'], $rejoined['peer_id'], $rejoined['token'], 15010);
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'Replay', null, $recTok, 15011, ['meeting_control_version' => 2]),
        'INVALID_HOST_SECRET',
        401,
        'consumed recovery token cannot be replayed'
    );
}, $passed, $failed);

run_test('v0.6.4 P2-06 (2/2): co-host auto-promotion on host leave issues recovery token and end_meeting revokes all recovery tokens', function (SignalingService $svc): void {
    $room = $svc->createRoom('Auto Promo Room', null, 8, null, 16000);
    $h = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 16001, ['meeting_control_version' => 2]);
    $co = $svc->joinRoom($room['room_id'], 'CoHost', null, null, 16002, ['meeting_control_version' => 2]);
    $svc->roomControl($room['room_id'], $h['peer_id'], $h['token'], 'assign_cohost', $co['peer_id'], 16003);

    // Host leaves without explicit transfer -> CoHost auto-promoted to Host with recovery token
    $svc->leaveRoom($room['room_id'], $h['peer_id'], $h['token'], 16004);
    $coPol = $svc->getMeetingPolicy($room['room_id'], $co['peer_id'], $co['token'], 16005);
    assert_same('host', $coPol['meeting_control']['self_role'], 'cohost auto-promoted to host');
    $recTok = (string) ($coPol['meeting_control']['host_recovery_token'] ?? '');
    assert_true(str_starts_with($recTok, 'hrt_'), 'auto-promoted cohost gets recovery token');

    // Promoted host ends meeting -> recovery token cannot reopen ended room!
    $svc->roomControl($room['room_id'], $co['peer_id'], $co['token'], 'end_meeting', null, 16006);
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'AfterEnd', null, $recTok, 16007, ['meeting_control_version' => 2]),
        'MEETING_ENDED',
        410,
        'recovery token blocked after end_meeting'
    );
}, $passed, $failed);


// ============================================================================
// v0.6.8 Hardening Tests: P2-03 (omitted caps + mid-call re-eval), P2-04, P2-05 (+4 -> 69 total)
// ============================================================================

run_test('v0.6.8 P2-03 (1/2): omitting client_capabilities is rejected with 426 on ANY moderated room (even strict=false) while plain rooms stay legacy-compatible', function (SignalingService $svc): void {
    // 1. Plain unmoderated room: legacy client omitting capabilities IS still permitted
    $plain = $svc->createRoom('Plain Legacy Room', null, 8, null, 17000);
    $legacyOk = $svc->joinRoom($plain['room_id'], 'LegacyPeer', null, null, 17001, null);
    assert_same('participant', $legacyOk['role'], 'plain unmoderated room stays compatible with legacy client');

    // 2. Waiting Room enabled with require_meeting_control_protocol=false: omitting capabilities MUST fail 426!
    $wrRoom = $svc->createRoom('Moderated WR Room', null, 8, null, 17010, [
        'waiting_room_enabled' => true,
        'require_meeting_control_protocol' => false,
    ]);
    assert_api_error(
        fn() => $svc->requestJoin($wrRoom['room_id'], 'NoCapsLegacy', null, null, 17011, null),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'omitted capabilities rejected on waiting-room meeting'
    );
    assert_api_error(
        fn() => $svc->requestJoin($wrRoom['room_id'], 'EmptyCapsLegacy', null, null, 17012, []),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'empty capabilities array rejected on waiting-room meeting'
    );
    // v2 client succeeds
    $v2Wait = $svc->requestJoin($wrRoom['room_id'], 'V2Guest', null, null, 17013, ['meeting_control_version' => 2]);
    assert_same('waiting', $v2Wait['admission_status'], 'v2 client enters waiting room');
}, $passed, $failed);

run_test('v0.6.8 P2-03 (2/2): enabling strict mode or moderation mid-call re-evaluates existing legacy participant with 426 CLIENT_UPGRADE_REQUIRED', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('Upgrade MidCall Room', null, 8, null, 18000);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 18001, $v2);
    // Legacy participant joins while room is unmoderated (client_mc_version = 0)
    $legacy = $svc->joinRoom($room['room_id'], 'LegacyGuest', null, null, 18002, null);

    // Host tightens security mid-call (enables strict mode)
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'update_meeting_policy', null, 18003, [
        'require_meeting_control_protocol' => true,
    ]);

    // Legacy participant's next heartbeat & pollSignals are rejected with 426 CLIENT_UPGRADE_REQUIRED!
    assert_api_error(
        fn() => $svc->heartbeat($room['room_id'], $legacy['peer_id'], $legacy['token'], 0, 18004),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'legacy peer rejected on heartbeat after strict mode enabled'
    );
    assert_api_error(
        fn() => $svc->pollSignals($room['room_id'], $legacy['peer_id'], $legacy['token'], 0, 0, 18005),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'legacy peer rejected on pollSignals after strict mode enabled'
    );
    // Host (v2) continues normally
    $hbHost = $svc->heartbeat($room['room_id'], $host['peer_id'], $host['token'], 0, 18006);
    assert_true($hbHost['ok'] === true, 'v2 host continues normally');
}, $passed, $failed);

run_test('v0.6.8 P2-04: waitingStatus reports redeemed + redeem_recoverable=true after dropped HTTP response until first peer heartbeat burns token', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('Recoverable Redeem Room', null, 8, null, 19000, ['waiting_room_enabled' => true]);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 19001, $v2);
    $wait = $svc->requestJoin($room['room_id'], 'GuestDrop', null, null, 19002, $v2);
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'approve_join', null, 19003, ['request_id' => $wait['request_id']]);

    // First redeem succeeds on server (suppose HTTP response dropped)
    $r1 = $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 19004, 'drop-key-1', $v2);

    // Waiting-room UI polls waitingStatus -> MUST report admission_status='redeemed' & redeem_recoverable=true!
    $ws = $svc->waitingStatus($room['room_id'], $wait['request_id'], $wait['waiting_token'], 19005);
    assert_same('redeemed', $ws['admission_status'], 'waitingStatus reports redeemed');
    assert_same(true, $ws['redeem_recoverable'], 'waitingStatus marks unacked redeemed as recoverable');

    // UI retries redeemAdmission with SAME idempotency key -> recovers exact same session!
    $r2 = $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 19006, 'drop-key-1', $v2);
    assert_same($r1['peer_id'], $r2['peer_id'], 'recovered exact peer_id');
    assert_same($r1['token'], $r2['token'], 'recovered exact token');

    // Once peer sends first heartbeat, waiting token is permanently burned!
    $svc->heartbeat($room['room_id'], $r2['peer_id'], $r2['token'], 0, 19007);
    assert_api_error(
        fn() => $svc->waitingStatus($room['room_id'], $wait['request_id'], $wait['waiting_token'], 19008),
        'UNAUTHORIZED',
        401,
        'waiting token burned after peer confirms arrival'
    );
}, $passed, $failed);

run_test('v0.6.8 P2-05: host_recovery_token rejoin with recovery_idempotency_key recovers from dropped HTTP response without duplicate hosts', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('Host Rec Replay Room', null, 8, null, 20000, ['waiting_room_enabled' => true]);
    $oldHost = $svc->joinRoom($room['room_id'], 'OldHost', null, $room['host_secret'], 20001, $v2);
    $wait = $svc->requestJoin($room['room_id'], 'NewHost', null, null, 20002, $v2);
    $svc->roomControl($room['room_id'], $oldHost['peer_id'], $oldHost['token'], 'approve_join', null, 20003, ['request_id' => $wait['request_id']]);
    $newHost = $svc->redeemAdmission($room['room_id'], $wait['request_id'], $wait['waiting_token'], 20004, null, $v2);

    $svc->roomControl($room['room_id'], $oldHost['peer_id'], $oldHost['token'], 'transfer_host', $newHost['peer_id'], 20005, ['old_host_role' => 'participant']);
    $pol = $svc->getMeetingPolicy($room['room_id'], $newHost['peer_id'], $newHost['token'], 20006);
    $recTok = (string) ($pol['meeting_control']['host_recovery_token'] ?? '');
    assert_true(str_starts_with($recTok, 'hrt_'), 'new host got recovery token');

    // NewHost leaves (e.g. app restart)
    $svc->leaveRoom($room['room_id'], $newHost['peer_id'], $newHost['token'], 20007);

    // Rejoin with recTok + recovery_idempotency_key succeeds on server (suppose HTTP response dropped!)
    $re1 = $svc->joinRoom($room['room_id'], 'NewHost', null, $recTok, 20008, $v2, 'hrk-retry-1');
    // Retry with SAME recTok + SAME recovery_idempotency_key recovers EXACT SAME host session + rotated token!
    $re2 = $svc->joinRoom($room['room_id'], 'NewHost', null, $recTok, 20009, $v2, 'hrk-retry-1');
    assert_same($re1['peer_id'], $re2['peer_id'], 'idempotent host recovery returns same peer_id');
    assert_same($re1['token'], $re2['token'], 'idempotent host recovery returns same peer token');
    assert_same($re1['host_recovery_token'], $re2['host_recovery_token'], 'idempotent host recovery returns same rotated recovery token');

    // Wrong recovery_idempotency_key MUST be rejected (401 INVALID_HOST_SECRET)!
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'Attacker', null, $recTok, 20010, $v2, 'wrong-hrk'),
        'INVALID_HOST_SECRET',
        401,
        'wrong recovery idempotency key rejected'
    );

    // First heartbeat by recovered host permanently burns replay buffer!
    $svc->heartbeat($room['room_id'], $re2['peer_id'], $re2['token'], 0, 20011);
    assert_api_error(
        fn() => $svc->joinRoom($room['room_id'], 'LateReplay', null, $recTok, 20012, $v2, 'hrk-retry-1'),
        'INVALID_HOST_SECRET',
        401,
        'replay buffer burned after host first heartbeat'
    );
}, $passed, $failed);


// ============================================================================
// v0.7.0 Hardening (v0.6.9 P1-01, P2-03) & Collaboration Permission Tests (+4 -> 73 total)
// ============================================================================

run_test('v0.7.0 P1-01: tightening strict mode or per-peer moderation mid-call atomically revokes legacy peers from DB/peers list and blocks signaling & TURN refresh', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('Legacy Revoke Room', null, 8, null, 21000);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 21001, $v2);
    $v2Guest = $svc->joinRoom($room['room_id'], 'V2Guest', null, null, 21002, $v2);
    // Legacy client joins while room is unmoderated (client_mc_version = 0)
    $legacy = $svc->joinRoom($room['room_id'], 'LegacyPeer', null, null, 21003, null);

    // Host enables strict mode -> legacy peer is ATOMICALLY removed from `peers`!
    $ctrlRes = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'update_meeting_policy', null, 21004, [
        'require_meeting_control_protocol' => true,
    ]);
    $remainingIds = array_map(fn($p) => $p['peer_id'], $ctrlRes['peers']);
    assert_true(!in_array($legacy['peer_id'], $remainingIds, true), 'legacy peer immediately removed from honest peers list');
    assert_true(in_array($v2Guest['peer_id'], $remainingIds, true), 'v2 guest stays admitted');

    // Legacy peer receives 426 CLIENT_UPGRADE_REQUIRED on heartbeat, sendSignal, AND refreshIceCredentials!
    assert_api_error(
        fn() => $svc->heartbeat($room['room_id'], $legacy['peer_id'], $legacy['token'], 0, 21005),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'revoked legacy peer gets 426 on heartbeat'
    );
    assert_api_error(
        fn() => $svc->sendSignal($room['room_id'], $legacy['peer_id'], $legacy['token'], $host['peer_id'], 'ice', ['candidate' => 'x'], 21006),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'revoked legacy peer blocked from sendSignal'
    );
    assert_api_error(
        fn() => $svc->refreshIceCredentials($room['room_id'], $legacy['peer_id'], $legacy['token'], 21007),
        'CLIENT_UPGRADE_REQUIRED',
        426,
        'revoked legacy peer blocked from TURN refresh'
    );
}, $passed, $failed);

run_test('v0.7.0 P2-03: getMeetingPolicy and roomControl always include authoritative network policy_revision', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('NetPol Rev Room', null, 8, null, 22000);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 22001, $v2);

    $pol = $svc->getMeetingPolicy($room['room_id'], $host['peer_id'], $host['token'], 22002);
    assert_true(!empty($pol['policy_revision']) && is_string($pol['policy_revision']), 'getMeetingPolicy returns network policy_revision');
    assert_same($host['policy_revision'], $pol['policy_revision'], 'getMeetingPolicy policy_revision matches joinRoom');

    $ctrl = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'lock', null, 22003);
    assert_true(!empty($ctrl['policy_revision']) && is_string($ctrl['policy_revision']), 'roomControl returns network policy_revision');
    assert_same($host['policy_revision'], $ctrl['policy_revision'], 'roomControl policy_revision matches joinRoom');
}, $passed, $failed);

run_test('v0.7.0 Item 08: recording_permission blocks restricted peers (403 RECORDING_RESTRICTED) and active_recorders notifies all peers including late joiners', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('Rec Perm Room', null, 8, null, 23000, [
        'recording_permission' => 'host_only',
    ]);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 23001, $v2);
    $guest = $svc->joinRoom($room['room_id'], 'Guest', null, null, 23002, $v2);

    assert_same(true, $host['meeting_control']['self_permissions']['can_record'], 'host can record');
    assert_same(false, $guest['meeting_control']['self_permissions']['can_record'], 'guest cannot record under host_only');

    assert_api_error(
        fn() => $svc->roomControl($room['room_id'], $guest['peer_id'], $guest['token'], 'set_recording_status', null, 23003, ['is_recording' => true]),
        'RECORDING_RESTRICTED',
        403,
        'restricted guest rejected when starting recording'
    );

    // Host starts recording -> visible in active_recorders for existing guest AND late joiner!
    $recOn = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'set_recording_status', null, 23004, ['is_recording' => true]);
    assert_same(1, count($recOn['meeting_control']['active_recorders']), '1 active recorder reported');
    assert_same('Host', $recOn['meeting_control']['active_recorders'][0]['display_name'], 'recorder display_name reported');

    $late = $svc->joinRoom($room['room_id'], 'LateGuest', null, null, 23005, $v2);
    assert_same(1, count($late['meeting_control']['active_recorders']), 'late joiner immediately sees active recorder');

    // Host stops recording -> active_recorders clears
    $recOff = $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'set_recording_status', null, 23006, ['is_recording' => false]);
    assert_same(0, count($recOff['meeting_control']['active_recorders']), 'active_recorders cleared on stop');
}, $passed, $failed);

run_test('v0.7.0 Item 19: annotation_permission and per-peer recording/annotation overrides enforce RBAC cleanly', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $room = $svc->createRoom('Collab Perm Room', null, 8, null, 24000, [
        'annotation_permission' => 'host_only',
    ]);
    $host = $svc->joinRoom($room['room_id'], 'Host', null, $room['host_secret'], 24001, $v2);
    $p1 = $svc->joinRoom($room['room_id'], 'Guest1', null, null, 24002, $v2);

    assert_same(true, $host['meeting_control']['self_permissions']['can_annotate'], 'host can annotate');
    assert_same(false, $p1['meeting_control']['self_permissions']['can_annotate'], 'participant blocked under host_only');

    // Grant per-peer annotation override to Guest1
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'update_peer_permissions', $p1['peer_id'], 24003, [
        'annotation_allowed' => true,
        'recording_allowed'  => false,
    ]);
    $pol = $svc->getMeetingPolicy($room['room_id'], $p1['peer_id'], $p1['token'], 24004);
    assert_same(true, $pol['meeting_control']['self_permissions']['can_annotate'], 'per-peer annotation grant works');
    assert_same(false, $pol['meeting_control']['self_permissions']['can_record'], 'per-peer recording revoke works');

    // Room-wide disabled overrides even individual grant
    $svc->roomControl($room['room_id'], $host['peer_id'], $host['token'], 'update_meeting_policy', null, 24005, [
        'annotation_permission' => 'disabled',
    ]);
    $pol2 = $svc->getMeetingPolicy($room['room_id'], $p1['peer_id'], $p1['token'], 24006);
    assert_same(false, $pol2['meeting_control']['self_permissions']['can_annotate'], 'room-wide disabled blocks annotation');
}, $passed, $failed);

run_test('v0.7.14 P1-01: register_collab_key certifies manager keys, blocks key replacement, and retains departed host key for relayed proof verification', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $created = $svc->createRoom('Collab Trust Room', null, 8, null, 25000, []);
    $roomId = $created['room_id'];

    $host = $svc->joinRoom($roomId, 'Host', null, $created['host_secret'], 25001, $v2);
    $guest = $svc->joinRoom($roomId, 'Guest', null, null, 25002, $v2);

    $hostPub = str_repeat('a', 128);
    $guestPub = str_repeat('b', 128);
    $svc->roomControl($roomId, $host['peer_id'], $host['token'], 'register_collab_key', null, 25003, ['public_key' => $hostPub]);
    $svc->roomControl($roomId, $guest['peer_id'], $guest['token'], 'register_collab_key', null, 25004, ['public_key' => $guestPub]);

    assert_api_error(
        fn() => $svc->roomControl($roomId, $guest['peer_id'], $guest['token'], 'register_collab_key', null, 25005, ['public_key' => 'not-hex!']),
        'INVALID_COLLAB_KEY',
        400,
        'invalid collab key rejected'
    );

    assert_api_error(
        fn() => $svc->roomControl($roomId, $guest['peer_id'], $guest['token'], 'register_collab_key', null, 25006, ['public_key' => str_repeat('c', 128)]),
        'COLLAB_KEY_ALREADY_REGISTERED',
        409,
        'duplicate key overwrite rejected'
    );

    $svc->leaveRoom($roomId, $host['peer_id'], $host['token'], 25007);
    $snap = $svc->getMeetingPolicy($roomId, $guest['peer_id'], $guest['token'], 25008);
    $keys = $snap['meeting_control']['collab_keys'] ?? [];
    assert_same(2, count($keys), 'both host and guest keys retained');
    $byPeer = [];
    foreach ($keys as $k) {
        $byPeer[$k['peer_id']] = $k;
    }
    assert_same($hostPub, $byPeer[$host['peer_id']]['public_key'] ?? '', 'host key preserved after departure');
    assert_same($guestPub, $byPeer[$guest['peer_id']]['public_key'] ?? '', 'guest key preserved');
}, $passed, $failed);

run_test('v0.7.17 P1-01 & P2-04: collab_authz_epoch bumps on co-host grant/revoke, pre-revocation receipts persist while post-revocation ops return 403, and presenter receipts are strictly screen-scoped', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $created = $svc->createRoom('Authz Epoch Room', null, 8, null, 26000, []);
    $roomId = $created['room_id'];

    $host = $svc->joinRoom($roomId, 'Host', null, $created['host_secret'], 26001, $v2);
    $co = $svc->joinRoom($roomId, 'CoCandidate', null, null, 26002, $v2);
    $pres = $svc->joinRoom($roomId, 'Presenter', null, null, 26003, $v2);

    // 1. Before promotion, CoCandidate CANNOT authorize a whiteboard board_clear!
    assert_api_error(
        fn() => $svc->roomControl($roomId, $co['peer_id'], $co['token'], 'authorize_collab_op', null, 26004, [
            'target_id' => 'whiteboard', 'action' => 'board_clear', 'board_epoch' => 2, 'detail' => '2:co:op0',
        ]),
        'COLLAB_OP_FORBIDDEN',
        403,
        'unpromoted participant rejected for whiteboard manager op'
    );

    // 2. Host promotes CoCandidate -> collab_authz_epoch bumps (1 -> 2) -> CoCandidate authorizes board_clear (receipt issued at epoch 2!)
    $promoted = $svc->roomControl($roomId, $host['peer_id'], $host['token'], 'assign_cohost', $co['peer_id'], 26005);
    assert_same(2, $promoted['meeting_control']['collab_authz_epoch'], 'authz epoch bumped on assign_cohost');

    $rcptRes = $svc->roomControl($roomId, $co['peer_id'], $co['token'], 'authorize_collab_op', null, 26006, [
        'target_id' => 'whiteboard', 'action' => 'board_clear', 'board_epoch' => 2, 'detail' => '2:co:op1',
    ]);
    assert_same(2, $rcptRes['receipt']['authz_epoch'], 'receipt bound to authz_epoch 2');
    assert_same('cohost', $rcptRes['receipt']['role_at_op'], 'receipt records role_at_op=cohost');

    // 3. Host revokes CoCandidate -> collab_authz_epoch bumps (2 -> 3) -> NEW board_clear is REJECTED with 403, while OLD receipt persists!
    $revoked = $svc->roomControl($roomId, $host['peer_id'], $host['token'], 'revoke_cohost', $co['peer_id'], 26007);
    assert_same(3, $revoked['meeting_control']['collab_authz_epoch'], 'authz epoch bumped on revoke_cohost');

    assert_api_error(
        fn() => $svc->roomControl($roomId, $co['peer_id'], $co['token'], 'authorize_collab_op', null, 26008, [
            'target_id' => 'whiteboard', 'action' => 'board_clear', 'board_epoch' => 3, 'detail' => '3:co:op2',
        ]),
        'COLLAB_OP_FORBIDDEN',
        403,
        'revoked co-host rejected for new whiteboard clear'
    );

    // 4. P1-01 & P2-04: Regular participant must register screen share on server first, and gets receipt ONLY for their own `screen:<id>`!
    $svc->roomControl($roomId, $pres['peer_id'], $pres['token'], 'register_screen_share', null, 26008, [
        'target_id' => 'screen:stream-1',
    ]);
    $screenRcpt = $svc->roomControl($roomId, $pres['peer_id'], $pres['token'], 'authorize_collab_op', null, 26009, [
        'target_id' => 'screen:stream-1', 'action' => 'board_clear', 'board_epoch' => 2, 'detail' => '2:pres:op1',
    ]);
    assert_same('presenter', $screenRcpt['receipt']['role_at_op'], 'screen presenter receipt issued');
    assert_same('screen:stream-1', $screenRcpt['receipt']['target_id'], 'screen presenter receipt strictly target-scoped');

    assert_api_error(
        fn() => $svc->roomControl($roomId, $pres['peer_id'], $pres['token'], 'authorize_collab_op', null, 26010, [
            'target_id' => 'whiteboard', 'action' => 'board_clear', 'board_epoch' => 3, 'detail' => '3:pres:op2',
            'is_screen_presenter' => true,
        ]),
        'COLLAB_OP_FORBIDDEN',
        403,
        'screen presenter CANNOT authorize whiteboard clear'
    );

    // Both legitimate receipts (pre-revocation cohost + screen presenter) are returned in meeting_control.collab_receipts
    $snap = $svc->getMeetingPolicy($roomId, $host['peer_id'], $host['token'], 26011);
    assert_same(2, count($snap['meeting_control']['collab_receipts'] ?? []), '2 valid receipts retained');
}, $passed, $failed);

run_test('v0.7.19 P1-01: server verifies screen-share owner in room_screen_shares and rejects hijack or another peer authorizing foreign screen share', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $created = $svc->createRoom('Screen Owner Authz', null, 8, null, 27000, []);
    $roomId = $created['room_id'];

    $svc->joinRoom($roomId, 'Host', null, $created['host_secret'], 27001, $v2);
    $peerA = $svc->joinRoom($roomId, 'SharerA', null, null, 27002, $v2);
    $peerB = $svc->joinRoom($roomId, 'AttackerB', null, null, 27003, $v2);

    $svc->roomControl($roomId, $peerA['peer_id'], $peerA['token'], 'register_screen_share', null, 27004, [
        'target_id' => 'screen:s1',
    ]);

    assert_api_error(
        fn() => $svc->roomControl($roomId, $peerB['peer_id'], $peerB['token'], 'authorize_collab_op', null, 27005, [
            'target_id' => 'screen:s1', 'action' => 'board_clear', 'board_epoch' => 2, 'detail' => '2:b:evil',
            'is_screen_presenter' => true,
        ]),
        'COLLAB_OP_FORBIDDEN',
        403,
        'foreign participant blocked from authorizing another peer screen share'
    );

    assert_api_error(
        fn() => $svc->roomControl($roomId, $peerB['peer_id'], $peerB['token'], 'register_screen_share', null, 27006, [
            'target_id' => 'screen:s1',
        ]),
        'SCREEN_SHARE_OWNER_CONFLICT',
        409,
        'screen share ownership conflict rejected'
    );

    $okRcpt = $svc->roomControl($roomId, $peerA['peer_id'], $peerA['token'], 'authorize_collab_op', null, 27007, [
        'target_id' => 'screen:s1', 'action' => 'board_clear', 'board_epoch' => 2, 'detail' => '2:a:ok',
    ]);
    assert_same('presenter', $okRcpt['receipt']['role_at_op'], 'actual owner authorized while active');

    $svc->roomControl($roomId, $peerA['peer_id'], $peerA['token'], 'end_screen_share', null, 27008, [
        'target_id' => 'screen:s1',
    ]);
    assert_api_error(
        fn() => $svc->roomControl($roomId, $peerA['peer_id'], $peerA['token'], 'authorize_collab_op', null, 27009, [
            'target_id' => 'screen:s1', 'action' => 'board_clear', 'board_epoch' => 3, 'detail' => '3:a:ended',
        ]),
        'COLLAB_OP_FORBIDDEN',
        403,
        'ended screen share session rejected'
    );
}, $passed, $failed);

run_test('v0.7.19 P2-01: 300+ manager receipts are fully retrievable via cursor pagination (after_seq) and direct receipt_ids lookup', function (SignalingService $svc): void {
    $v2 = ['meeting_control_version' => 2];
    $created = $svc->createRoom('300 Receipts Room', null, 8, null, 28000, []);
    $roomId = $created['room_id'];
    $host = $svc->joinRoom($roomId, 'Host', null, $created['host_secret'], 28001, $v2);

    $allIds = [];
    for ($i = 1; $i <= 300; $i += 1) {
        $res = $svc->roomControl($roomId, $host['peer_id'], $host['token'], 'authorize_collab_op', null, 28001 + $i, [
            'target_id'   => 'whiteboard',
            'action'      => 'board_clear',
            'board_epoch' => $i + 1,
            'detail'      => ($i + 1) . ':' . $host['peer_id'] . ':op' . $i,
        ]);
        $allIds[] = $res['receipt']['receipt_id'];
    }

    $late = $svc->joinRoom($roomId, 'LateJoiner', null, null, 28500, $v2);
    assert_same(300, $late['meeting_control']['collab_receipts_total'], 'total 300 reported');
    assert_same(256, count($late['meeting_control']['collab_receipts']), 'latest 256 returned in snapshot');
    assert_same($allIds[299], $late['meeting_control']['collab_receipts'][255]['receipt_id'], '300th receipt included in latest window');

    $pagedIds = [];
    $afterSeq = 0;
    $pages = 0;
    do {
        $page = $svc->roomControl($roomId, $late['peer_id'], $late['token'], 'get_collab_receipts', null, 28501 + $pages, [
            'after_seq' => $afterSeq,
            'limit'     => 120,
        ]);
        foreach ($page['receipts'] as $r) {
            $pagedIds[] = $r['receipt_id'];
        }
        $afterSeq = (int) $page['next_after_seq'];
        $hasMore = !empty($page['has_more']);
        $pages += 1;
    } while ($hasMore && $pages < 10);

    assert_same(300, count($pagedIds), 'cursor pagination retrieved all 300 receipts');
    assert_same($allIds[0], $pagedIds[0], 'first receipt preserved');
    assert_same($allIds[299], $pagedIds[299], '300th receipt preserved');

    $byId = $svc->roomControl($roomId, $late['peer_id'], $late['token'], 'get_collab_receipts', null, 28600, [
        'receipt_ids' => [$allIds[0], $allIds[299], 'rcpt_nonexistent_fake'],
    ]);
    assert_same(2, count($byId['receipts']), 'exact 2 valid receipts found by ID');
    assert_same(['rcpt_nonexistent_fake'], $byId['missing_ids'], 'missing fake receipt reported explicitly');
}, $passed, $failed);

echo sprintf("\nResult: %d passed, %d failed\n", $passed, $failed);
exit($failed > 0 ? 1 : 0);
