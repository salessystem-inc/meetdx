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
    $resolved = meetdx_resolve_db_path($defaults, $installDir, $publicRoot);

    $defaults['db_path'] = $resolved['path'];
    $defaults['_db_storage_mode'] = $resolved['mode'];
    $defaults['_db_outside_webroot'] = $resolved['outside_webroot'];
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

    // Walk upwards until an existing ancestor is found, then re-append normalized tail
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

    // Resolve the deepest existing ancestor via realpath() to neutralize symlinks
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
 * Prevents subdirectory installs (e.g. httpdocs/meetdx/) from misidentifying httpdocs/
 * as "outside webroot".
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
 * Resolves SQLite DB path, preferring storage genuinely outside DOCUMENT_ROOT.
 *
 * @param array<string, mixed> $config
 * @return array{path: string, outside_webroot: bool, mode: string}
 */
function meetdx_resolve_db_path(
    array $config,
    ?string $baseDir = null,
    ?string $documentRoot = null
): array {
    $installDir = meetdx_canonicalize_path($baseDir ?? dirname(__DIR__));
    $publicRoot = meetdx_detect_public_web_root($config, $installDir, $documentRoot);
    $configured = trim((string) ($config['db_path'] ?? 'auto'));

    if ($configured !== '' && strtolower($configured) !== 'auto') {
        $normConfigured = meetdx_canonicalize_path($configured);
        $outside = !meetdx_is_path_inside($normConfigured, $publicRoot)
            && !meetdx_is_path_inside($normConfigured, $installDir);
        return [
            'path'            => $normConfigured,
            'outside_webroot' => $outside,
            'mode'            => 'explicit',
        ];
    }

    // 1. Prefer sibling directory outside the ACTUAL public DOCUMENT_ROOT
    $parentOfPublicRoot = dirname($publicRoot);
    if (
        $parentOfPublicRoot !== ''
        && $parentOfPublicRoot !== $publicRoot
        && !meetdx_is_path_inside($parentOfPublicRoot, $publicRoot)
    ) {
        $outsideDir = $parentOfPublicRoot . DIRECTORY_SEPARATOR . 'meetdx-data';
        $isReallyOutside = !meetdx_is_path_inside($outsideDir, $publicRoot)
            && !meetdx_is_path_inside($outsideDir, $installDir);

        $canUseOutside = false;
        if ($isReallyOutside) {
            if (@is_dir($outsideDir) && @is_writable($outsideDir)) {
                $canUseOutside = true;
            } elseif (@is_writable($parentOfPublicRoot)) {
                if (@mkdir($outsideDir, 0750, true) || @is_dir($outsideDir)) {
                    $canUseOutside = @is_writable($outsideDir);
                }
            }
        }
        if ($canUseOutside) {
            return [
                'path'            => meetdx_canonicalize_path($outsideDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite'),
                'outside_webroot' => true,
                'mode'            => 'outside_webroot',
            ];
        }
    }

    // 2. Fallback to MeetDX's own protected data/ directory (never an unprotected sibling inside DOCUMENT_ROOT)
    return [
        'path'            => meetdx_canonicalize_path($installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite'),
        'outside_webroot' => false,
        'mode'            => 'public_data_fallback',
    ];
}

/**
 * Evaluates whether the SQLite database location is safely protected from HTTP download.
 *
 * @param array<string, mixed> $config
 * @param array<string, mixed>|null $serverVars Optional $_SERVER override for testing
 * @return array<string, mixed>
 */
function meetdx_check_storage_protection(
    array $config,
    ?string $serverSoftware = null,
    ?string $documentRoot = null,
    ?array $serverVars = null
): array {
    $env = $serverVars ?? $_SERVER;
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
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'outside_webroot'),
            'root_htaccess_ok'    => true,
            'data_htaccess_ok'    => true,
            'standalone_nginx'    => $isStandaloneNginx,
            'plesk_nginx_proxy'   => $isPleskNginxProxy,
            'note'                => 'Database is stored outside DOCUMENT_ROOT.',
        ];
    }

    $allowPublicDataDir = (bool) ($config['allow_public_data_dir'] ?? true);
    if (!$allowPublicDataDir) {
        return [
            'ok'                  => false,
            'outside_webroot'     => false,
            'public_web_root'     => $publicRoot,
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
            'root_htaccess_ok'    => false,
            'data_htaccess_ok'    => false,
            'standalone_nginx'    => $isStandaloneNginx,
            'plesk_nginx_proxy'   => $isPleskNginxProxy,
            'note'                => 'Database path is inside DOCUMENT_ROOT while allow_public_data_dir is false.',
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

    // If DB sits inside DOCUMENT_ROOT but outside MeetDX's install dir (e.g. httpdocs/meetdx-data/),
    // MeetDX's root .htaccess does NOT cover it -> fail closed unless explicitly protected!
    $apacheProtected = $insideInstallDir ? ($dataHtOk && $rootHtOk) : false;
    $ok = $requiresNginxRule ? $nginxProtected : $apacheProtected;

    if ($ok) {
        $note = 'Database is inside DOCUMENT_ROOT with verified protection rules.';
    } elseif ($requiresNginxRule) {
        $note = 'Nginx / Plesk Nginx proxy can serve .sqlite directly without reading .htaccess. Move db_path outside DOCUMENT_ROOT, or apply nginx.meetdx.conf.example and set nginx_protected=true.';
    } elseif (!$insideInstallDir) {
        $note = 'Database path is inside DOCUMENT_ROOT outside MeetDX install directory and is NOT protected by MeetDX .htaccess.';
    } else {
        $note = 'Missing .htaccess deny rules for data/ or .sqlite/.sqlite-wal/.sqlite-shm files.';
    }

    return [
        'ok'                  => $ok,
        'outside_webroot'     => false,
        'inside_install_dir'  => $insideInstallDir,
        'public_web_root'     => $publicRoot,
        'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
        'root_htaccess_ok'    => $rootHtOk,
        'data_htaccess_ok'    => $dataHtOk,
        'standalone_nginx'    => $isStandaloneNginx,
        'plesk_nginx_proxy'   => $isPleskNginxProxy,
        'nginx_protected'     => $nginxProtected,
        'note'                => $note,
    ];
}

/**
 * Fail-closed guard called by index.php & signal.php BEFORE opening/creating SQLite DB.
 *
 * @param array<string, mixed> $config
 */
function meetdx_enforce_storage_protection(
    array $config,
    ?string $serverSoftware = null,
    ?string $documentRoot = null,
    ?array $serverVars = null
): void {
    $check = meetdx_check_storage_protection($config, $serverSoftware, $documentRoot, $serverVars);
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
