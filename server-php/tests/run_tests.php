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

run_test('Storage protection check validates outside-webroot and .htaccess / Nginx rules', function (SignalingService $_svc): void {
    $webRoot = dirname(__DIR__);
    // 1. Explicit outside-webroot DB is safe even under standalone Nginx
    $outsideCfg = [
        'db_path'   => sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_ext.sqlite',
        '_web_root' => $webRoot,
    ];
    $chkOut = meetdx_check_storage_protection($outsideCfg, 'nginx/1.24.0');
    assert_true($chkOut['ok'] === true, 'outside-webroot DB is safe');
    assert_true($chkOut['outside_webroot'] === true, 'outside_webroot flag true');

    // 2. Public data/ under Apache passes because repo has .htaccess deny rules
    $pubCfg = [
        'db_path'   => $webRoot . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
        '_web_root' => $webRoot,
    ];
    $chkApache = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58');
    assert_true($chkApache['ok'] === true, 'public data/ protected under Apache');
    assert_true($chkApache['data_htaccess_ok'] === true, 'data/.htaccess verified');
    assert_true($chkApache['root_htaccess_ok'] === true, 'root .htaccess verified');

    // 3. Public data/ under standalone Nginx without nginx_protected=true fails closed
    $chkNginx = meetdx_check_storage_protection($pubCfg, 'nginx/1.24.0');
    assert_true($chkNginx['ok'] === false, 'standalone Nginx fails closed without nginx_protected');

    // 4. Explicit nginx_protected=true passes after admin applies nginx.meetdx.conf.example
    $pubCfg['nginx_protected'] = true;
    $chkNginxOk = meetdx_check_storage_protection($pubCfg, 'nginx/1.24.0');
    assert_true($chkNginxOk['ok'] === true, 'standalone Nginx passes when nginx_protected=true');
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
            'db_path'          => $dataDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
            '_web_root'        => $installDir,
            '_public_web_root' => $httpdocs,
        ];
        $chkPlesk = meetdx_check_storage_protection(
            $pubDataCfg,
            'Apache',
            $httpdocs,
            ['HTTP_X_ACCEL_INTERNAL' => '/internal']
        );
        assert_true($chkPlesk['plesk_nginx_proxy'] === true, 'Plesk Nginx proxy detected');
        assert_true($chkPlesk['ok'] === false, 'Plesk Nginx proxy fails closed without nginx_protected');

        $pubDataCfg['nginx_protected'] = true;
        $chkPleskOk = meetdx_check_storage_protection(
            $pubDataCfg,
            'Apache',
            $httpdocs,
            ['HTTP_X_ACCEL_INTERNAL' => '/internal']
        );
        assert_true($chkPleskOk['ok'] === true, 'Plesk Nginx proxy passes once nginx_protected=true');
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
                @unlink($entry->getPathname());
            }
        }
        @rmdir($sandbox);
    }
}, $passed, $failed);

echo sprintf("\nResult: %d passed, %d failed\n", $passed, $failed);
exit($failed > 0 ? 1 : 0);
