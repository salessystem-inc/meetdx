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
            return array_replace_recursive($defaults, $custom);
        }
    }

    return $defaults;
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
