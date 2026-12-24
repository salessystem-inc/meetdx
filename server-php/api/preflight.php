<?php
declare(strict_types=1);

require_once __DIR__ . '/bootstrap.php';

try {
    $config = meetdx_load_config();
    meetdx_apply_http_headers($config);

    $phpOk     = version_compare(PHP_VERSION, '8.2.0', '>=');
    $pdoSqlite = extension_loaded('pdo_sqlite');
    $mbstring  = extension_loaded('mbstring');
    $https     = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https'
        || in_array($_SERVER['SERVER_NAME'] ?? '', ['localhost', '127.0.0.1'], true);

    $storageProtection = meetdx_check_storage_protection($config, null, null, null, null, null, true);
    $storageSafe = (bool) ($storageProtection['ok'] ?? false);

    $dbPath     = (string) $config['db_path'];
    $dataDir    = dirname($dbPath);
    $dbWritable          = false;
    $walMode             = '';
    $dbError             = '';
    $networkPolicy       = null;
    $networkPolicyHealth = ['ok' => true, 'state' => 'valid', 'error' => ''];

    // Only create/open SQLite DB when storage location is verified safe (fail closed)
    if ($pdoSqlite && $storageSafe) {
        try {
            $pdo = meetdx_open_db($dbPath, (string) ($config['instance_id'] ?? ''));
            $service = new SignalingService($pdo, $config);
            $health = $service->health();
            $walMode = (string) ($health['journal_mode'] ?? '');
            $networkPolicy = $health['network_policy'] ?? null;
            if (isset($health['network_policy_health']) && is_array($health['network_policy_health'])) {
                $networkPolicyHealth = $health['network_policy_health'];
            }
            $dbWritable = is_writable($dataDir) && is_file($dbPath);
        } catch (Throwable $e) {
            $dbError = $e->getMessage();
        }
    } elseif (!$storageSafe) {
        $dbError = 'Skipped DB creation because storage_protection check failed.';
    }

    $walOk = $dbWritable && $walMode === 'wal';
    $policyOk = (bool) ($networkPolicyHealth['ok'] ?? false);
    $ready = $phpOk && $pdoSqlite && $walOk && $https && $storageSafe && $policyOk;

    meetdx_json_response([
        'ok'     => $ready,
        'ready'  => $ready,
        'checks' => [
            'php_version'        => ['ok' => $phpOk, 'value' => PHP_VERSION, 'required' => '>= 8.2.0'],
            'pdo_sqlite'         => ['ok' => $pdoSqlite],
            'mbstring'           => ['ok' => $mbstring, 'recommended' => true],
            'https'              => ['ok' => $https, 'note' => 'WebRTC camera/mic requires HTTPS'],
            'sqlite_wal'         => ['ok' => $walOk, 'mode' => $walMode, 'error' => $dbError],
            'storage_protection' => $storageProtection,
            'db_migration'       => $config['_db_migration'] ?? ['migrated' => false, 'from' => null, 'error' => null],
            'network_policy'     => $networkPolicyHealth,
        ],
        'network_policy' => $networkPolicy,
        'server_time'    => time(),
    ], $ready ? 200 : 503);
} catch (Throwable $e) {
    meetdx_handle_exception($e);
}
