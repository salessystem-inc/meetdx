<?php
declare(strict_types=1);

require_once __DIR__ . '/SignalingService.php';
require_once __DIR__ . '/rate_limit.php';

/**
 * @return array<string, mixed>
 */
function meetdx_load_config(?string $baseDir = null): array
{
    $root = $baseDir ?? dirname(__DIR__);
    $defaults = require $root . '/config.example.php';
    $customFile = $root . '/config.php';

    if (is_file($customFile)) {
        $custom = require $customFile;
        if (is_array($custom)) {
            $defaults = array_replace_recursive($defaults, $custom);
        }
    }

    $resolved = meetdx_resolve_db_path($defaults, $root);
    $defaults['db_path'] = $resolved['path'];
    $defaults['_db_storage_mode'] = $resolved['mode'];
    $defaults['_db_outside_webroot'] = $resolved['outside_webroot'];
    $defaults['_web_root'] = $root;

    return $defaults;
}

function meetdx_normalize_path(string $path): string
{
    $norm = str_replace('\\', '/', $path);
    return rtrim($norm, '/');
}

function meetdx_is_path_inside(string $candidatePath, string $parentDir): bool
{
    $realParent = realpath($parentDir);
    $parentNorm = meetdx_normalize_path($realParent !== false ? $realParent : $parentDir);

    $candDir = dirname($candidatePath);
    $realCandDir = realpath($candDir);
    $candNorm = meetdx_normalize_path(
        ($realCandDir !== false ? $realCandDir : $candDir) . '/' . basename($candidatePath)
    );

    if (DIRECTORY_SEPARATOR === '\\') {
        $parentNorm = strtolower($parentNorm);
        $candNorm = strtolower($candNorm);
    }

    return $candNorm === $parentNorm || str_starts_with($candNorm, $parentNorm . '/');
}

/**
 * Resolves SQLite DB path, preferring outside-webroot storage when writable.
 * @param array<string, mixed> $config
 * @return array{path: string, outside_webroot: bool, mode: string}
 */
function meetdx_resolve_db_path(array $config, ?string $baseDir = null): array
{
    $webRoot = $baseDir ?? dirname(__DIR__);
    $configured = trim((string) ($config['db_path'] ?? 'auto'));

    if ($configured !== '' && strtolower($configured) !== 'auto') {
        return [
            'path'            => $configured,
            'outside_webroot' => !meetdx_is_path_inside($configured, $webRoot),
            'mode'            => 'explicit',
        ];
    }

    $realWebRoot = realpath($webRoot) ?: $webRoot;
    $parentOfWebRoot = dirname($realWebRoot);

    // 1. Prefer sibling directory outside webroot when parent is writable (safe against HTTP exposure)
    if ($parentOfWebRoot !== '' && $parentOfWebRoot !== $realWebRoot) {
        $outsideDir = $parentOfWebRoot . DIRECTORY_SEPARATOR . 'meetdx-data';
        $canUseOutside = false;
        if (@is_dir($outsideDir) && @is_writable($outsideDir)) {
            $canUseOutside = true;
        } elseif (@is_writable($parentOfWebRoot)) {
            if (@mkdir($outsideDir, 0750, true) || @is_dir($outsideDir)) {
                $canUseOutside = @is_writable($outsideDir);
            }
        }
        if ($canUseOutside) {
            return [
                'path'            => $outsideDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
                'outside_webroot' => true,
                'mode'            => 'outside_webroot',
            ];
        }
    }

    // 2. Fallback to protected public data/ directory on restricted shared hosts
    $allowFallback = (bool) ($config['allow_public_data_dir'] ?? true);
    if (!$allowFallback) {
        throw new RuntimeException(
            'Unable to write outside-webroot database directory and allow_public_data_dir is false.'
        );
    }

    return [
        'path'            => $webRoot . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite',
        'outside_webroot' => false,
        'mode'            => 'public_data_fallback',
    ];
}

/**
 * Evaluates whether the SQLite database location is safely protected from HTTP download.
 * @param array<string, mixed> $config
 * @return array<string, mixed>
 */
function meetdx_check_storage_protection(array $config, ?string $serverSoftware = null): array
{
    $dbPath = (string) ($config['db_path'] ?? '');
    $webRoot = (string) ($config['_web_root'] ?? dirname(__DIR__));
    $outside = !meetdx_is_path_inside($dbPath, $webRoot);

    $software = $serverSoftware ?? (string) ($_SERVER['SERVER_SOFTWARE'] ?? '');
    $isStandaloneNginx = stripos($software, 'nginx') !== false && stripos($software, 'apache') === false;
    $nginxProtected = (bool) ($config['nginx_protected'] ?? false);

    if ($outside) {
        return [
            'ok'                  => true,
            'outside_webroot'     => true,
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'outside_webroot'),
            'root_htaccess_ok'    => true,
            'data_htaccess_ok'    => true,
            'standalone_nginx'    => $isStandaloneNginx,
            'note'                => 'Database is stored outside the web root.',
        ];
    }

    $dataDir = dirname($dbPath);
    $dataHt = $dataDir . DIRECTORY_SEPARATOR . '.htaccess';
    $rootHt = $webRoot . DIRECTORY_SEPARATOR . '.htaccess';

    $dataHtContent = is_file($dataHt) ? (string) @file_get_contents($dataHt) : '';
    $rootHtContent = is_file($rootHt) ? (string) @file_get_contents($rootHt) : '';

    $dataHtOk = stripos($dataHtContent, 'Require all denied') !== false
        || stripos($dataHtContent, 'Deny from all') !== false;
    $rootHtOk = stripos($rootHtContent, 'sqlite') !== false
        && (stripos($rootHtContent, 'Require all denied') !== false
            || stripos($rootHtContent, 'Deny from all') !== false);

    $apacheProtected = $dataHtOk && $rootHtOk;
    $ok = $isStandaloneNginx ? $nginxProtected : $apacheProtected;

    $note = $ok
        ? 'Database is inside webroot with verified protection rules.'
        : ($isStandaloneNginx
            ? 'Standalone Nginx does not read .htaccess. Move db_path outside webroot or apply nginx.meetdx.conf.example and set nginx_protected=true.'
            : 'Missing .htaccess deny rules for data/ or .sqlite files.');

    return [
        'ok'                  => $ok,
        'outside_webroot'     => false,
        'mode'                => (string) ($config['_db_storage_mode'] ?? 'public_data_fallback'),
        'root_htaccess_ok'    => $rootHtOk,
        'data_htaccess_ok'    => $dataHtOk,
        'standalone_nginx'    => $isStandaloneNginx,
        'nginx_protected'     => $nginxProtected,
        'note'                => $note,
    ];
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
