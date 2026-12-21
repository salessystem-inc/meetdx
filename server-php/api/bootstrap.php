<?php
declare(strict_types=1);

require_once __DIR__ . '/SignalingService.php';
require_once __DIR__ . '/rate_limit.php';

/**
 * @return array<string, mixed>
 */
function meetdx_load_config(?string $baseDir = null, ?string $documentRoot = null): array
{
    $installDir = $baseDir ?? dirname(__DIR__);
    $defaults = require $installDir . '/config.example.php';
    $customFile = $installDir . '/config.php';

    if (is_file($customFile)) {
        $custom = require $customFile;
        if (is_array($custom)) {
            $defaults = array_replace_recursive($defaults, $custom);
        }
    }

    $publicRoot = meetdx_detect_public_web_root($defaults, $installDir, $documentRoot);
    $instanceId = meetdx_resolve_instance_id($defaults, $installDir, $publicRoot);
    $resolved = meetdx_resolve_db_path($defaults, $installDir, $publicRoot, $instanceId);

    $defaults['db_path'] = $resolved['path'];
    $defaults['instance_id'] = $instanceId;
    $defaults['_db_storage_mode'] = $resolved['mode'];
    $defaults['_db_outside_webroot'] = $resolved['outside_webroot'];
    $defaults['_db_migration'] = $resolved['migration'];
    $defaults['_web_root'] = $installDir;
    $defaults['_public_web_root'] = $publicRoot;

    return $defaults;
}

/**
 * Canonically normalizes a filesystem path, resolving existing prefixes with realpath()
 * and collapsing '.' and '..' segments lexically for non-existent suffixes.
 */
function meetdx_canonicalize_path(string $path): string
{
    $trimmed = trim($path);
    if ($trimmed === '') {
        return '';
    }

    $real = @realpath($trimmed);
    if ($real !== false) {
        return rtrim(str_replace('\\', '/', $real), '/');
    }

    $norm = str_replace('\\', '/', $trimmed);
    $prefix = '';
    if (preg_match('/^([A-Za-z]:)(\/.*)?$/', $norm, $m) === 1) {
        $prefix = $m[1];
        $rest = $m[2] ?? '';
    } elseif (str_starts_with($norm, '/')) {
        $prefix = '/';
        $rest = substr($norm, 1);
    } else {
        $rest = $norm;
    }

    $parts = array_values(array_filter(explode('/', $rest), static fn (string $s): bool => $s !== '' && $s !== '.'));
    $resolved = [];
    foreach ($parts as $seg) {
        if ($seg === '..') {
            if ($resolved !== [] && end($resolved) !== '..') {
                array_pop($resolved);
            } elseif ($prefix === '') {
                $resolved[] = '..';
            }
        } else {
            $resolved[] = $seg;
        }
    }

    $lexical = $prefix === '/'
        ? '/' . implode('/', $resolved)
        : ($prefix !== '' ? $prefix . '/' . implode('/', $resolved) : implode('/', $resolved));

    $probe = $lexical;
    $tail = [];
    while ($probe !== '' && $probe !== '/' && !preg_match('/^[A-Za-z]:$/', $probe)) {
        $r = @realpath($probe);
        if ($r !== false) {
            $base = rtrim(str_replace('\\', '/', $r), '/');
            if ($tail === []) {
                return $base;
            }
            return $base . '/' . implode('/', array_reverse($tail));
        }
        $tail[] = basename($probe);
        $next = dirname($probe);
        if ($next === $probe) {
            break;
        }
        $probe = $next;
    }

    return rtrim($lexical, '/');
}

function meetdx_is_path_inside(string $candidatePath, string $parentDir): bool
{
    $parentNorm = meetdx_canonicalize_path($parentDir);
    $candNorm = meetdx_canonicalize_path($candidatePath);
    if ($parentNorm === '' || $candNorm === '') {
        return false;
    }

    if (DIRECTORY_SEPARATOR === '\\') {
        $parentNorm = strtolower($parentNorm);
        $candNorm = strtolower($candNorm);
    }

    return $candNorm === $parentNorm || str_starts_with($candNorm, $parentNorm . '/');
}

/**
 * Determines the actual HTTP public web root using DOCUMENT_ROOT (or explicit config).
 *
 * @param array<string, mixed> $config
 */
function meetdx_detect_public_web_root(
    array $config,
    string $installDir,
    ?string $documentRoot = null
): string {
    $configuredDocRoot = trim((string) ($config['document_root'] ?? ''));
    $rawDocRoot = $configuredDocRoot !== ''
        ? $configuredDocRoot
        : trim((string) ($documentRoot ?? ($_SERVER['DOCUMENT_ROOT'] ?? '')));

    $normInstall = meetdx_canonicalize_path($installDir);
    if ($rawDocRoot === '') {
        return $normInstall;
    }

    $normDocRoot = meetdx_canonicalize_path($rawDocRoot);
    if ($normDocRoot !== '' && meetdx_is_path_inside($normInstall, $normDocRoot)) {
        return $normDocRoot;
    }

    return $normInstall;
}

/**
 * P1-02: Resolves a stable, installation-specific identifier so multiple MeetDX installs
 * under the same webroot (e.g. httpdocs/a/ and httpdocs/b/) never share one SQLite DB.
 *
 * @param array<string, mixed> $config
 */
function meetdx_resolve_instance_id(
    array $config,
    string $installDir,
    ?string $publicRoot = null
): string {
    $explicit = trim((string) ($config['instance_id'] ?? ''));
    if ($explicit !== '') {
        $safe = preg_replace('/[^a-zA-Z0-9_-]/', '_', $explicit) ?? '';
        $safe = trim($safe, '_-');
        if ($safe !== '') {
            return substr($safe, 0, 48);
        }
    }

    $normInstall = meetdx_canonicalize_path($installDir);
    $normPublic = $publicRoot !== null ? meetdx_canonicalize_path($publicRoot) : $normInstall;

    $hashKey = DIRECTORY_SEPARATOR === '\\' ? strtolower($normInstall) : $normInstall;
    $shortHash = substr(hash('sha256', $hashKey), 0, 12);

    $slug = 'root';
    if ($normPublic !== '' && $normInstall !== $normPublic && meetdx_is_path_inside($normInstall, $normPublic)) {
        $rel = ltrim(substr($normInstall, strlen($normPublic)), '/');
        $clean = strtolower((string) (preg_replace('/[^a-zA-Z0-9_-]+/', '-', $rel) ?? ''));
        $clean = trim($clean, '-_');
        if ($clean !== '') {
            $slug = substr($clean, 0, 24);
        }
    }

    return 'inst_' . $slug . '_' . $shortHash;
}

/**
 * Safely migrates a legacy SQLite database file into the isolated target path:
 * flushes WAL into the main DB file before moving so no WAL frames are lost.
 *
 * @return array{migrated: bool, from: string|null, error: string|null}
 */
function meetdx_migrate_legacy_sqlite(string $sourcePath, string $targetPath): array
{
    if (!is_file($sourcePath) || is_file($targetPath)) {
        return ['migrated' => false, 'from' => null, 'error' => null];
    }

    $targetDir = dirname($targetPath);
    if (!is_dir($targetDir) && !@mkdir($targetDir, 0750, true) && !is_dir($targetDir)) {
        return ['migrated' => false, 'from' => $sourcePath, 'error' => 'Failed to create target instance dir'];
    }

    // Flush any pending WAL pages into the main .sqlite file before moving
    if (extension_loaded('pdo_sqlite')) {
        try {
            $srcPdo = new PDO('sqlite:' . $sourcePath, null, null, [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            ]);
            $srcPdo->exec('PRAGMA busy_timeout = 5000;');
            $cp = $srcPdo->query('PRAGMA wal_checkpoint(TRUNCATE);');
            if ($cp !== false) {
                $cp->fetchAll();
                $cp->closeCursor();
            }
            $srcPdo = null;
        } catch (Throwable) {
            // Proceed with file-level copy including -wal/-shm if SQLite checkpoint could not run
        }
    }

    $tmpTarget = $targetPath . '.migrating.' . bin2hex(random_bytes(4));
    if (!@copy($sourcePath, $tmpTarget)) {
        return ['migrated' => false, 'from' => $sourcePath, 'error' => 'Failed to copy legacy SQLite file'];
    }
    if (!@rename($tmpTarget, $targetPath)) {
        @unlink($tmpTarget);
        return ['migrated' => false, 'from' => $sourcePath, 'error' => 'Failed to commit migrated SQLite file'];
    }

    // Copy any residual WAL/SHM if non-empty
    foreach (['-wal', '-shm'] as $suffix) {
        $srcSide = $sourcePath . $suffix;
        if (is_file($srcSide) && filesize($srcSide) > 0) {
            @copy($srcSide, $targetPath . $suffix);
        }
    }

    // Move legacy source out of the way (prevents duplicate migration AND clears exposed public data/ file)
    if (!@unlink($sourcePath)) {
        @rename($sourcePath, $sourcePath . '.migrated.' . time());
    }
    foreach (['-wal', '-shm'] as $suffix) {
        if (is_file($sourcePath . $suffix)) {
            @unlink($sourcePath . $suffix);
        }
    }

    return ['migrated' => true, 'from' => $sourcePath, 'error' => null];
}

/**
 * Resolves SQLite DB path with per-instance isolation outside DOCUMENT_ROOT,
 * performing safe one-time migration from v0.2.7 (install/data) or single-instance v0.2.8 (meetdx-data).
 *
 * @param array<string, mixed> $config
 * @return array{path: string, outside_webroot: bool, mode: string, instance_id: string, migration: array{migrated: bool, from: string|null, error: string|null}}
 */
function meetdx_resolve_db_path(
    array $config,
    ?string $baseDir = null,
    ?string $documentRoot = null,
    ?string $instanceId = null
): array {
    $installDir = meetdx_canonicalize_path($baseDir ?? dirname(__DIR__));
    $publicRoot = meetdx_detect_public_web_root($config, $installDir, $documentRoot);
    $resolvedInstanceId = $instanceId ?: meetdx_resolve_instance_id($config, $installDir, $publicRoot);
    $configured = trim((string) ($config['db_path'] ?? 'auto'));
    $noMigration = ['migrated' => false, 'from' => null, 'error' => null];

    if ($configured !== '' && strtolower($configured) !== 'auto') {
        $normConfigured = meetdx_canonicalize_path($configured);
        $outside = !meetdx_is_path_inside($normConfigured, $publicRoot)
            && !meetdx_is_path_inside($normConfigured, $installDir);
        return [
            'path'            => $normConfigured,
            'outside_webroot' => $outside,
            'mode'            => 'explicit',
            'instance_id'     => $resolvedInstanceId,
            'migration'       => $noMigration,
        ];
    }

    // 1. Prefer per-instance directory outside DOCUMENT_ROOT: <parent(DOCUMENT_ROOT)>/meetdx-data/<instance_id>/meetdx.sqlite
    $parentOfPublicRoot = dirname($publicRoot);
    if (
        $parentOfPublicRoot !== ''
        && $parentOfPublicRoot !== $publicRoot
        && !meetdx_is_path_inside($parentOfPublicRoot, $publicRoot)
    ) {
        $outsideRoot = $parentOfPublicRoot . DIRECTORY_SEPARATOR . 'meetdx-data';
        $instanceDir = $outsideRoot . DIRECTORY_SEPARATOR . $resolvedInstanceId;
        $isReallyOutside = !meetdx_is_path_inside($instanceDir, $publicRoot)
            && !meetdx_is_path_inside($instanceDir, $installDir);

        $canUseOutside = false;
        if ($isReallyOutside) {
            if (@is_dir($instanceDir) && @is_writable($instanceDir)) {
                $canUseOutside = true;
            } elseif ((@is_dir($outsideRoot) && @is_writable($outsideRoot)) || @is_writable($parentOfPublicRoot)) {
                if (@mkdir($instanceDir, 0750, true) || @is_dir($instanceDir)) {
                    $canUseOutside = @is_writable($instanceDir);
                }
            }
        }

        if ($canUseOutside) {
            $targetPath = meetdx_canonicalize_path($instanceDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite');
            $migration = $noMigration;

            if (!is_file($targetPath)) {
                // Priority A: migrate this installation's own legacy v0.2.7 DB (installDir/data/meetdx.sqlite)
                $legacyPublicDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
                if (is_file($legacyPublicDb)) {
                    $migration = meetdx_migrate_legacy_sqlite($legacyPublicDb, $targetPath);
                } else {
                    // Priority B: migrate single-instance v0.2.8 shared outside DB only if no sibling instance dirs have DBs yet
                    $legacySharedDb = $outsideRoot . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
                    if (is_file($legacySharedDb)) {
                        $otherInstanceDbs = 0;
                        $entries = @scandir($outsideRoot) ?: [];
                        foreach ($entries as $entry) {
                            if ($entry === '.' || $entry === '..' || $entry === $resolvedInstanceId) {
                                continue;
                            }
                            $candDir = $outsideRoot . DIRECTORY_SEPARATOR . $entry;
                            if (is_dir($candDir) && is_file($candDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite')) {
                                $otherInstanceDbs++;
                            }
                        }
                        if ($otherInstanceDbs === 0) {
                            $migration = meetdx_migrate_legacy_sqlite($legacySharedDb, $targetPath);
                        }
                    }
                }
            }

            return [
                'path'            => $targetPath,
                'outside_webroot' => true,
                'mode'            => 'outside_webroot',
                'instance_id'     => $resolvedInstanceId,
                'migration'       => $migration,
            ];
        }
    }

    // 2. Public fallback path (will be refused by meetdx_check_storage_protection unless explicitly opted-in AND verified blocked)
    return [
        'path'            => meetdx_canonicalize_path($installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite'),
        'outside_webroot' => false,
        'mode'            => 'public_data_fallback',
        'instance_id'     => $resolvedInstanceId,
        'migration'       => $noMigration,
    ];
}

/**
 * Performs an actual HTTP GET probe against a non-sensitive temporary `.sqlite` file inside
 * the public data directory to verify that the web server rejects direct downloads (403/404).
 *
 * @param array<string, mixed> $config
 * @param array<string, mixed> $env
 * @param callable(string): int|null $httpProber Optional callback returning HTTP status code for tests
 * @return array{verified: bool, http_status: int|null, probe_url: string|null, note: string}
 */
function meetdx_verify_public_dir_http_blocked(
    string $dataDir,
    string $publicRoot,
    array $config,
    array $env,
    ?callable $httpProber = null
): array {
    if (!is_dir($dataDir) && !@mkdir($dataDir, 0750, true) && !is_dir($dataDir)) {
        return [
            'verified'    => false,
            'http_status' => null,
            'probe_url'   => null,
            'note'        => 'Unable to create data directory for HTTP access probe.',
        ];
    }

    $probeName = 'meetdx_access_probe_' . bin2hex(random_bytes(6)) . '.sqlite';
    $probePath = $dataDir . DIRECTORY_SEPARATOR . $probeName;

    $normDataDir = meetdx_canonicalize_path($dataDir);
    $normPublic = meetdx_canonicalize_path($publicRoot);
    $relPath = ltrim(substr($normDataDir, strlen($normPublic)), '/');
    $urlPath = '/' . ($relPath !== '' ? $relPath . '/' : '') . $probeName;

    $scheme = ((!empty($env['HTTPS']) && $env['HTTPS'] !== 'off')
        || strtolower((string) ($env['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https')
        ? 'https'
        : 'http';
    $host = trim((string) ($env['HTTP_HOST'] ?? ($env['SERVER_NAME'] ?? '')));
    if ($host === '') {
        return [
            'verified'    => false,
            'http_status' => null,
            'probe_url'   => null,
            'note'        => 'Cannot determine HTTP_HOST to verify public data/ protection.',
        ];
    }
    $probeUrl = $scheme . '://' . $host . $urlPath;

    if (@file_put_contents($probePath, "meetdx-non-sensitive-access-probe\n") === false) {
        return [
            'verified'    => false,
            'http_status' => null,
            'probe_url'   => $probeUrl,
            'note'        => 'Unable to write non-sensitive probe file in data/.',
        ];
    }

    try {
        $status = null;
        if ($httpProber !== null) {
            $status = (int) $httpProber($probeUrl);
        } else {
            $timeout = max(1, (int) ($config['http_probe_timeout_sec'] ?? 2));
            if (function_exists('curl_init')) {
                $ch = curl_init($probeUrl);
                if ($ch !== false) {
                    curl_setopt_array($ch, [
                        CURLOPT_RETURNTRANSFER => true,
                        CURLOPT_NOBODY         => false,
                        CURLOPT_FOLLOWLOCATION => false,
                        CURLOPT_TIMEOUT        => $timeout,
                        CURLOPT_CONNECTTIMEOUT => $timeout,
                        CURLOPT_SSL_VERIFYPEER => false,
                        CURLOPT_SSL_VERIFYHOST => 0,
                    ]);
                    curl_exec($ch);
                    $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
                    curl_close($ch);
                    if ($code > 0) {
                        $status = $code;
                    }
                }
            }
            if ($status === null) {
                $ctx = stream_context_create([
                    'http' => [
                        'method'          => 'GET',
                        'timeout'         => $timeout,
                        'ignore_errors'   => true,
                        'follow_location' => 0,
                    ],
                    'ssl' => [
                        'verify_peer'      => false,
                        'verify_peer_name' => false,
                    ],
                ]);
                @file_get_contents($probeUrl, false, $ctx);
                if (isset($http_response_header) && is_array($http_response_header)) {
                    foreach ($http_response_header as $hdr) {
                        if (preg_match('/^HTTP\/\S+\s+(\d{3})/', $hdr, $m) === 1) {
                            $status = (int) $m[1];
                            break;
                        }
                    }
                }
            }
        }

        if ($status === 403 || $status === 404 || $status === 401 || $status === 410) {
            return [
                'verified'    => true,
                'http_status' => $status,
                'probe_url'   => $probeUrl,
                'note'        => sprintf('Verified HTTP denial (status %d) on non-sensitive .sqlite probe.', $status),
            ];
        }

        if ($status === 200) {
            return [
                'verified'    => false,
                'http_status' => 200,
                'probe_url'   => $probeUrl,
                'note'        => 'CRITICAL: Web server served probe .sqlite file with HTTP 200! Check AllowOverride / Nginx deny rules or move db_path outside DOCUMENT_ROOT.',
            ];
        }

        return [
            'verified'    => false,
            'http_status' => $status,
            'probe_url'   => $probeUrl,
            'note'        => 'Could not verify HTTP denial of public .sqlite probe (fail-closed). Move db_path outside DOCUMENT_ROOT.',
        ];
    } finally {
        @unlink($probePath);
    }
}

/**
 * P1-03: Strict fail-closed storage protection evaluation.
 *
 * @param array<string, mixed> $config
 * @param array<string, mixed>|null $serverVars Optional $_SERVER override for testing
 * @param callable(string): int|null $httpProber Optional probe callback returning HTTP status
 * @param string|null $sapiName Optional PHP_SAPI override for testing
 * @return array<string, mixed>
 */
function meetdx_check_storage_protection(
    array $config,
    ?string $serverSoftware = null,
    ?string $documentRoot = null,
    ?array $serverVars = null,
    ?callable $httpProber = null,
    ?string $sapiName = null
): array {
    $env = $serverVars ?? $_SERVER;
    $sapi = $sapiName ?? PHP_SAPI;
    $dbPath = meetdx_canonicalize_path((string) ($config['db_path'] ?? ''));
    $installDir = meetdx_canonicalize_path((string) ($config['_web_root'] ?? dirname(__DIR__)));
    $publicRoot = meetdx_detect_public_web_root(
        $config,
        $installDir,
        $documentRoot ?? (string) ($config['_public_web_root'] ?? ($env['DOCUMENT_ROOT'] ?? ''))
    );

    $outside = $dbPath !== ''
        && !meetdx_is_path_inside($dbPath, $publicRoot)
        && !meetdx_is_path_inside($dbPath, $installDir);

    $software = $serverSoftware ?? (string) ($env['SERVER_SOFTWARE'] ?? '');
    $isPhpBuiltinServer = ($sapi === 'cli-server')
        || stripos($software, 'Development Server') !== false;
    $isStandaloneNginx = stripos($software, 'nginx') !== false && stripos($software, 'apache') === false;
    $isPleskNginxProxy = (bool) ($config['plesk_nginx_proxy'] ?? false)
        || !empty($env['HTTP_X_ACCEL_INTERNAL'])
        || !empty($env['HTTP_X_ACCEL_VERSION'])
        || (stripos($software, 'nginx') !== false && stripos($software, 'apache') !== false);
    $requiresNginxRule = $isStandaloneNginx || $isPleskNginxProxy;
    $nginxProtected = (bool) ($config['nginx_protected'] ?? false);

    if ($outside) {
        return [
            'ok'                  => true,
            'outside_webroot'     => true,
            'public_web_root'     => $publicRoot,
            'instance_id'         => (string) ($config['instance_id'] ?? ''),
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'outside_webroot'),
            'root_htaccess_ok'    => true,
            'data_htaccess_ok'    => true,
            'php_builtin_server'  => $isPhpBuiltinServer,
            'standalone_nginx'    => $isStandaloneNginx,
            'plesk_nginx_proxy'   => $isPleskNginxProxy,
            'http_probe_verified' => null,
            'note'                => 'Database is stored outside DOCUMENT_ROOT.',
        ];
    }

    // Fail-closed by default: public webroot DB is disallowed unless explicitly opted in
    $allowPublicDataDir = (bool) ($config['allow_public_data_dir'] ?? false);
    if (!$allowPublicDataDir) {
        return [
            'ok'                  => false,
            'outside_webroot'     => false,
            'public_web_root'     => $publicRoot,
            'instance_id'         => (string) ($config['instance_id'] ?? ''),
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
            'root_htaccess_ok'    => false,
            'data_htaccess_ok'    => false,
            'php_builtin_server'  => $isPhpBuiltinServer,
            'standalone_nginx'    => $isStandaloneNginx,
            'plesk_nginx_proxy'   => $isPleskNginxProxy,
            'http_probe_verified' => false,
            'note'                => 'Database path is inside DOCUMENT_ROOT while allow_public_data_dir is false (default fail-closed). Configure db_path outside DOCUMENT_ROOT.',
        ];
    }

    // PHP built-in web server NEVER enforces .htaccess -> always fail closed for public DB
    if ($isPhpBuiltinServer) {
        return [
            'ok'                  => false,
            'outside_webroot'     => false,
            'public_web_root'     => $publicRoot,
            'instance_id'         => (string) ($config['instance_id'] ?? ''),
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
            'root_htaccess_ok'    => false,
            'data_htaccess_ok'    => false,
            'php_builtin_server'  => true,
            'standalone_nginx'    => false,
            'plesk_nginx_proxy'   => false,
            'http_probe_verified' => false,
            'note'                => 'PHP built-in Development Server does not honor .htaccess; SQLite inside DOCUMENT_ROOT is unsafe.',
        ];
    }

    $dataDir = dirname($dbPath);
    $insideInstallDir = meetdx_is_path_inside($dbPath, $installDir);

    $dataHt = $dataDir . DIRECTORY_SEPARATOR . '.htaccess';
    $rootHt = $installDir . DIRECTORY_SEPARATOR . '.htaccess';

    $dataHtContent = is_file($dataHt) ? (string) @file_get_contents($dataHt) : '';
    $rootHtContent = is_file($rootHt) ? (string) @file_get_contents($rootHt) : '';

    $dataHtOk = stripos($dataHtContent, 'Require all denied') !== false
        || stripos($dataHtContent, 'Deny from all') !== false;
    $rootHtOk = $insideInstallDir
        && stripos($rootHtContent, 'sqlite') !== false
        && (stripos($rootHtContent, 'Require all denied') !== false
            || stripos($rootHtContent, 'Deny from all') !== false);

    $configRulesOk = $requiresNginxRule
        ? $nginxProtected
        : ($insideInstallDir && $dataHtOk && $rootHtOk);

    if (!$configRulesOk) {
        $note = $requiresNginxRule
            ? 'Nginx / Plesk Nginx proxy does not read .htaccess. Move db_path outside DOCUMENT_ROOT, or apply nginx.meetdx.conf.example and set nginx_protected=true.'
            : (!$insideInstallDir
                ? 'Database path is inside DOCUMENT_ROOT outside MeetDX install directory and is NOT protected by MeetDX .htaccess.'
                : 'Missing .htaccess deny rules for data/ or .sqlite files.');

        return [
            'ok'                  => false,
            'outside_webroot'     => false,
            'inside_install_dir'  => $insideInstallDir,
            'public_web_root'     => $publicRoot,
            'instance_id'         => (string) ($config['instance_id'] ?? ''),
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
            'root_htaccess_ok'    => $rootHtOk,
            'data_htaccess_ok'    => $dataHtOk,
            'php_builtin_server'  => false,
            'standalone_nginx'    => $isStandaloneNginx,
            'plesk_nginx_proxy'   => $isPleskNginxProxy,
            'nginx_protected'     => $nginxProtected,
            'http_probe_verified' => false,
            'note'                => $note,
        ];
    }

    // Even when config files exist (e.g. Apache with AllowOverride None), verify HTTP access is actually denied
    $probe = meetdx_verify_public_dir_http_blocked($dataDir, $publicRoot, $config, $env, $httpProber);
    $ok = $probe['verified'];

    return [
        'ok'                  => $ok,
        'outside_webroot'     => false,
        'inside_install_dir'  => $insideInstallDir,
        'public_web_root'     => $publicRoot,
        'instance_id'         => (string) ($config['instance_id'] ?? ''),
        'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
        'root_htaccess_ok'    => $rootHtOk,
        'data_htaccess_ok'    => $dataHtOk,
        'php_builtin_server'  => false,
        'standalone_nginx'    => $isStandaloneNginx,
        'plesk_nginx_proxy'   => $isPleskNginxProxy,
        'nginx_protected'     => $nginxProtected,
        'http_probe_verified' => $probe['verified'],
        'http_probe_status'   => $probe['http_status'],
        'note'                => $probe['note'],
    ];
}

/**
 * Fail-closed guard called by index.php & signal.php BEFORE opening/creating SQLite DB.
 *
 * @param array<string, mixed> $config
 * @param array<string, mixed>|null $serverVars
 * @param callable(string): int|null $httpProber
 */
function meetdx_enforce_storage_protection(
    array $config,
    ?string $serverSoftware = null,
    ?string $documentRoot = null,
    ?array $serverVars = null,
    ?callable $httpProber = null,
    ?string $sapiName = null
): void {
    $check = meetdx_check_storage_protection(
        $config,
        $serverSoftware,
        $documentRoot,
        $serverVars,
        $httpProber,
        $sapiName
    );
    if (empty($check['ok'])) {
        throw new ApiException(
            'Refusing to start API: unsafe SQLite storage configuration. ' . (string) ($check['note'] ?? ''),
            503,
            'STORAGE_UNSAFE'
        );
    }
}

function meetdx_open_db(string $dbPath): PDO
{
    $dir = dirname($dbPath);
    if (!is_dir($dir)) {
        if (!mkdir($dir, 0750, true) && !is_dir($dir)) {
            throw new RuntimeException('Failed to create data directory: ' . $dir);
        }
    }

    $pdo = new PDO('sqlite:' . $dbPath, null, null, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
    ]);

    $pdo->exec('PRAGMA journal_mode = WAL;');
    $pdo->exec('PRAGMA synchronous = NORMAL;');
    $pdo->exec('PRAGMA busy_timeout = 5000;');
    $pdo->exec('PRAGMA foreign_keys = ON;');
    $pdo->exec('PRAGMA temp_store = MEMORY;');

    return $pdo;
}

/**
 * @param array<string, mixed> $config
 */
function meetdx_apply_http_headers(array $config): void
{
    $origin = (string) ($config['cors_origin'] ?? '*');
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('X-Content-Type-Options: nosniff');
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type, Authorization, X-MeetDX-Token');

    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
}

/**
 * @return array<string, mixed>
 */
function meetdx_read_json_body(int $maxBytes = 131072): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    if (strlen($raw) > $maxBytes) {
        throw new ApiException('Request body too large', 413, 'PAYLOAD_TOO_LARGE');
    }

    try {
        $decoded = json_decode($raw, true, 64, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        throw new ApiException('Invalid JSON payload', 400, 'INVALID_JSON');
    }

    if (!is_array($decoded)) {
        throw new ApiException('JSON body must be an object', 400, 'INVALID_JSON');
    }

    return $decoded;
}

function meetdx_extract_bearer_token(): string
{
    $header = $_SERVER['HTTP_AUTHORIZATION']
        ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION']
        ?? '';

    if ($header === '' && function_exists('apache_request_headers')) {
        $headers = apache_request_headers();
        if (is_array($headers)) {
            foreach ($headers as $k => $v) {
                if (strtolower((string) $k) === 'authorization') {
                    $header = (string) $v;
                    break;
                }
            }
        }
    }

    if (preg_match('/^\s*Bearer\s+(\S+)\s*$/i', $header, $m) === 1) {
        return $m[1];
    }

    $alt = (string) ($_SERVER['HTTP_X_MEETDX_TOKEN'] ?? '');
    if ($alt !== '') {
        return trim($alt);
    }

    return '';
}

/**
 * @param array<string, mixed> $payload
 */
function meetdx_json_response(array $payload, int $status = 200): never
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function meetdx_handle_exception(Throwable $e): never
{
    if ($e instanceof ApiException) {
        meetdx_json_response([
            'ok'      => false,
            'error'   => $e->errorCode,
            'message' => $e->getMessage(),
        ], $e->statusCode);
    }

    error_log('[MeetDX API Error] ' . $e->getMessage());
    meetdx_json_response([
        'ok'      => false,
        'error'   => 'INTERNAL_ERROR',
        'message' => 'Internal server error',
    ], 500);
}
