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

run_test('P1-03: Strict fail-closed storage protection rejects public default, PHP cli-server, and HTTP 200 probes', function (SignalingService $_svc): void {
    $webRoot = dirname(__DIR__);
    // 1. Outside-webroot DB is safe even under standalone Nginx or PHP built-in server
    $outsideCfg = [
        'db_path'   => sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'meetdx_ext.sqlite',
        '_web_root' => $webRoot,
    ];
    $chkOut = meetdx_check_storage_protection($outsideCfg, 'nginx/1.24.0', $webRoot, [], null, 'cli-server');
    assert_true($chkOut['ok'] === true, 'outside-webroot DB is safe');
    assert_true($chkOut['outside_webroot'] === true, 'outside_webroot flag true');

    // 2. Public data/ fails closed by default when allow_public_data_dir is omitted/false
    $pubCfg = [
        'db_path'   => $webRoot . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
        '_web_root' => $webRoot,
    ];
    $chkDefault = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58', $webRoot, ['HTTP_HOST' => 'example.com'], fn () => 403, 'fpm-fcgi');
    assert_true($chkDefault['ok'] === false, 'public data/ fails closed by default');

    // 3. Even with allow_public_data_dir=true, PHP built-in server MUST fail closed
    $pubCfg['allow_public_data_dir'] = true;
    $chkCli = meetdx_check_storage_protection($pubCfg, 'PHP 8.2 Development Server', $webRoot, ['HTTP_HOST' => '127.0.0.1:8080'], fn () => 403, 'cli-server');
    assert_true($chkCli['ok'] === false, 'PHP built-in server fails closed');
    assert_true($chkCli['php_builtin_server'] === true, 'PHP built-in server detected');

    // 4. Apache with AllowOverride None (probe returns HTTP 200) MUST fail closed
    $chkApache200 = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58', $webRoot, ['HTTP_HOST' => 'example.com'], fn () => 200, 'fpm-fcgi');
    assert_true($chkApache200['ok'] === false, 'HTTP 200 probe fails closed');
    assert_same(200, $chkApache200['http_probe_status'], 'probe recorded HTTP 200');

    // 5. Apache with verified HTTP 403 probe passes
    $chkApache403 = meetdx_check_storage_protection($pubCfg, 'Apache/2.4.58', $webRoot, ['HTTP_HOST' => 'example.com'], fn () => 403, 'fpm-fcgi');
    assert_true($chkApache403['ok'] === true, 'Apache passes when HTTP 403 probe verified');
    assert_true($chkApache403['http_probe_verified'] === true, 'http_probe_verified true');

    // 6. Standalone Nginx fails closed without nginx_protected, passes with nginx_protected + 403 probe
    $chkNginxFail = meetdx_check_storage_protection($pubCfg, 'nginx/1.24.0', $webRoot, ['HTTP_HOST' => 'example.com'], fn () => 403, 'fpm-fcgi');
    assert_true($chkNginxFail['ok'] === false, 'standalone Nginx fails closed without nginx_protected');

    $pubCfg['nginx_protected'] = true;
    $chkNginxOk = meetdx_check_storage_protection($pubCfg, 'nginx/1.24.0', $webRoot, ['HTTP_HOST' => 'example.com'], fn () => 403, 'fpm-fcgi');
    assert_true($chkNginxOk['ok'] === true, 'standalone Nginx passes with nginx_protected=true and HTTP 403 probe');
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
        $chkPleskOk = meetdx_check_storage_protection(
            $pubDataCfg,
            'Apache',
            $httpdocs,
            $pleskEnv,
            fn () => 403,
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
        assert_true(!is_file($legacyDbA), 'legacy public data DB removed after migration');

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

echo sprintf("\nResult: %d passed, %d failed\n", $passed, $failed);
exit($failed > 0 ? 1 : 0);
