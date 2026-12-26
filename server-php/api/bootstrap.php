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
            // v0.4.0: Prevent array_replace_recursive() from preserving default Google STUN / example TURN URLs
            // when config.php explicitly specifies `'ice_servers' => []`, `null`, or a custom list!
            if (array_key_exists('ice_servers', $custom)) {
                // Preserve null (explicit empty) and arrays (list-reindexed); pass invalid scalar types untouched
                // so SignalingService strict validation rejects them with 503 NETWORK_POLICY_CORRUPT!
                $defaults['ice_servers'] = is_array($custom['ice_servers'])
                    ? array_values($custom['ice_servers'])
                    : $custom['ice_servers'];
            }
            if (
                isset($custom['turn'])
                && is_array($custom['turn'])
                && array_key_exists('urls', $custom['turn'])
            ) {
                $defaults['turn']['urls'] = is_array($custom['turn']['urls'])
                    ? array_values($custom['turn']['urls'])
                    : $custom['turn']['urls'];
            }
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

const MEETDX_MIGRATED_SENTINEL_PREFIX = 'MEETDX_DB_MIGRATED_READONLY_SENTINEL';

/**
 * Checks whether a path is a MeetDX retired-DB read-only sentinel (>=4KiB non-SQLite marker).
 */
function meetdx_is_migrated_sentinel(string $path): bool
{
    if (!is_file($path)) {
        return false;
    }
    $fp = @fopen($path, 'rb');
    if ($fp === false) {
        return false;
    }
    $head = (string) @fread($fp, strlen(MEETDX_MIGRATED_SENTINEL_PREFIX));
    fclose($fp);
    return $head === MEETDX_MIGRATED_SENTINEL_PREFIX;
}

/**
 * Generates a >=4KiB non-SQLite sentinel payload so SQLite (even under privileged UIDs)
 * immediately rejects legacy opens/writes with SQLITE_NOTADB (26) instead of creating an empty DB.
 */
function meetdx_build_migrated_sentinel_payload(?string $ownerInstanceId = null): string
{
    $header = MEETDX_MIGRATED_SENTINEL_PREFIX . "\n";
    if ($ownerInstanceId !== null && trim($ownerInstanceId) !== '') {
        $header .= 'owner_instance_id=' . trim($ownerInstanceId) . "\n";
    }
    return $header . str_repeat(MEETDX_MIGRATED_SENTINEL_PREFIX . "\n", 120);
}

/**
 * Reads the owning instance_id embedded in a retired sentinel file (null if absent/legacy sentinel).
 */
function meetdx_read_sentinel_owner_instance_id(string $path): ?string
{
    if (!meetdx_is_migrated_sentinel($path)) {
        return null;
    }
    $fp = @fopen($path, 'rb');
    if ($fp === false) {
        return null;
    }
    $chunk = (string) @fread($fp, 256);
    fclose($fp);
    if (preg_match('/^owner_instance_id=([a-zA-Z0-9_-]{1,64})$/m', $chunk, $m) === 1) {
        return $m[1];
    }
    return null;
}

/**
 * Fast O(1) validation that an existing target SQLite file is a non-empty SQLite 3 database.
 */
function meetdx_has_valid_sqlite_header(string $path): bool
{
    if (!is_file($path)) {
        return false;
    }
    $size = @filesize($path);
    if (!is_int($size) || $size < 100) {
        return false;
    }
    $fp = @fopen($path, 'rb');
    if ($fp === false) {
        return false;
    }
    $magic = (string) @fread($fp, 16);
    fclose($fp);
    return $magic === "SQLite format 3\0";
}

function meetdx_read_db_owner_instance_id(string $dbPath): ?string
{
    if (!is_file($dbPath) || !extension_loaded('pdo_sqlite')) {
        return null;
    }
    try {
        $pdo = new PDO('sqlite:' . $dbPath, null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        ]);
        $pdo->exec('PRAGMA busy_timeout = 3000;');
        $tbl = $pdo->query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'");
        $hasMeta = $tbl !== false && $tbl->fetchColumn() !== false;
        if ($tbl !== false) {
            $tbl->closeCursor();
        }
        if (!$hasMeta) {
            return null;
        }
        $stmt = $pdo->query("SELECT value FROM meta WHERE key = 'owner_instance_id'");
        $val = $stmt !== false ? $stmt->fetchColumn() : false;
        if ($stmt !== false) {
            $stmt->closeCursor();
        }
        $owner = is_string($val) ? trim($val) : '';
        return $owner !== '' ? $owner : null;
    } catch (Throwable) {
        return null;
    }
}

/**
 * Computes both row counts and a deterministic SHA-256 content digest across core tables
 * (ignoring transient migration markers) so UPDATE-in-place drift is always caught.
 *
 * @return array{counts: array<string, int>, digest: string}
 */
function meetdx_compute_db_fingerprint(PDO $pdo): array
{
    $counts = [];
    $ctx = hash_init('sha256');

    $tables = [
        'rooms'   => 'SELECT * FROM rooms ORDER BY room_id ASC',
        'peers'   => 'SELECT * FROM peers ORDER BY peer_id ASC',
        'signals' => 'SELECT * FROM signals ORDER BY id ASC',
        'meta'    => "SELECT key, value FROM meta WHERE key NOT IN ('migration_in_progress', 'owner_instance_id') ORDER BY key ASC",
    ];

    foreach ($tables as $table => $sql) {
        $chk = $pdo->query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='{$table}'");
        $exists = $chk !== false && $chk->fetchColumn() !== false;
        if ($chk !== false) {
            $chk->closeCursor();
        }
        if (!$exists) {
            continue;
        }
        $stmt = $pdo->query($sql);
        $rows = $stmt !== false ? $stmt->fetchAll(PDO::FETCH_ASSOC) : [];
        if ($stmt !== false) {
            $stmt->closeCursor();
        }
        $counts[$table] = count($rows);
        hash_update($ctx, $table . ':' . json_encode($rows, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
    }

    return [
        'counts' => $counts,
        'digest' => hash_final($ctx),
    ];
}

/**
 * Verifies an exported SQLite file passes PRAGMA integrity_check === 'ok' and matches
 * the source database's row counts AND deterministic content SHA-256 fingerprint.
 *
 * @param array{counts: array<string, int>, digest: string} $expectedFingerprint
 */
function meetdx_verify_sqlite_snapshot(string $sqlitePath, array $expectedFingerprint, string $label): void
{
    $pdo = new PDO('sqlite:' . $sqlitePath, null, null, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    try {
        $pdo->exec('PRAGMA busy_timeout = 5000;');
        $icStmt = $pdo->query('PRAGMA integrity_check;');
        $ic = $icStmt !== false ? strtolower((string) $icStmt->fetchColumn()) : '';
        if ($icStmt !== false) {
            $icStmt->closeCursor();
        }
        if ($ic !== 'ok') {
            throw new RuntimeException("{$label} SQLite integrity_check failed: {$ic}");
        }

        $actual = meetdx_compute_db_fingerprint($pdo);
        foreach ($expectedFingerprint['counts'] as $tbl => $expectedCount) {
            if (($actual['counts'][$tbl] ?? -1) !== $expectedCount) {
                throw new RuntimeException(sprintf(
                    '%s row count mismatch on table %s (expected=%d, actual=%d).',
                    $label,
                    $tbl,
                    $expectedCount,
                    $actual['counts'][$tbl] ?? -1
                ));
            }
        }
        if (!hash_equals($expectedFingerprint['digest'], $actual['digest'])) {
            throw new RuntimeException("{$label} content SHA-256 fingerprint mismatch against source DB.");
        }
    } finally {
        $pdo = null;
    }
}

/**
 * Atomically writes the migration state file inside the instance directory so concurrent
 * PHP requests never read/write a partially switched database.
 *
 * @param array<string, mixed> $state
 */
function meetdx_write_migration_state(string $statePath, array $state): void
{
    $dir = dirname($statePath);
    if (!is_dir($dir)) {
        @mkdir($dir, 0750, true);
    }
    $tmp = $statePath . '.tmp.' . bin2hex(random_bytes(4));
    $json = json_encode($state, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
    if ($json === false || @file_put_contents($tmp, $json) === false) {
        @unlink($tmp);
        throw new RuntimeException('Failed to write migration state file: ' . $statePath);
    }
    if (!@rename($tmp, $statePath)) {
        @unlink($tmp);
        throw new RuntimeException('Failed to commit migration state file: ' . $statePath);
    }
}

/**
 * P1-02 (v0.2.20): Strict fail-closed migration state reader distinguishing:
 *  - 'absent'  : state file genuinely does not exist
 *  - 'valid'   : readable JSON object containing a recognized 'state' string
 *  - 'corrupt' : exists (or non-regular file), unreadable, empty, malformed JSON, or invalid schema
 *
 * @return array{status: 'absent'|'valid'|'corrupt', state: array<string, mixed>|null, error: string|null}
 */
function meetdx_read_migration_state(string $statePath): array
{
    clearstatcache(true, $statePath);
    if (!file_exists($statePath) && !is_link($statePath)) {
        return ['status' => 'absent', 'state' => null, 'error' => null];
    }
    if (!is_file($statePath)) {
        return [
            'status' => 'corrupt',
            'state'  => null,
            'error'  => 'Migration state path exists but is not a readable regular file.',
        ];
    }
    $raw = @file_get_contents($statePath);
    if (!is_string($raw)) {
        return [
            'status' => 'corrupt',
            'state'  => null,
            'error'  => 'Migration state file exists but cannot be read (check permissions).',
        ];
    }
    if (trim($raw) === '') {
        return [
            'status' => 'corrupt',
            'state'  => null,
            'error'  => 'Migration state file is empty (possible interrupted write).',
        ];
    }
    try {
        $decoded = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        return [
            'status' => 'corrupt',
            'state'  => null,
            'error'  => 'Migration state file contains corrupted JSON.',
        ];
    }
    $allowedStates = ['preparing', 'verifying', 'switching', 'failed', 'completed'];
    if (
        !is_array($decoded)
        || !isset($decoded['state'])
        || !is_string($decoded['state'])
        || !in_array($decoded['state'], $allowedStates, true)
    ) {
        return [
            'status' => 'corrupt',
            'state'  => null,
            'error'  => 'Migration state file schema is invalid or unrecognized.',
        ];
    }
    return ['status' => 'valid', 'state' => $decoded, 'error' => null];
}

/**
 * Converts a non-absent, non-completed migration state read result into a fail-closed migration array.
 *
 * @param array{status: 'absent'|'valid'|'corrupt', state: array<string, mixed>|null, error: string|null} $read
 * @return array{migrated: bool, status: string, from: string|null, backup: string|null, source_restored: bool, error: string|null}|null
 */
function meetdx_migration_error_from_state_read(
    array $read,
    ?string $defaultSource = null,
    ?string $expectedTargetPath = null
): ?array {
    if ($read['status'] === 'absent') {
        return null;
    }
    if ($read['status'] === 'corrupt') {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $defaultSource,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'Corrupted or unreadable migration state file: '
                . (string) ($read['error'] ?? 'manual recovery required'),
        ];
    }
    $state = $read['state'];
    if (!is_array($state)) {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $defaultSource,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'Invalid migration state payload.',
        ];
    }

    // P1-01 (v0.2.22): Permanent "completed" migration record MUST verify the migrated DB still exists & is valid!
    if (($state['state'] ?? '') === 'completed') {
        $targetToCheck = $expectedTargetPath
            ?? (isset($state['target']) && is_string($state['target']) && trim($state['target']) !== ''
                ? $state['target']
                : null);
        if ($targetToCheck !== null) {
            clearstatcache(true, $targetToCheck);
            if (!is_file($targetToCheck)) {
                return [
                    'migrated'        => false,
                    'status'          => 'failed',
                    'from'            => isset($state['source']) ? (string) $state['source'] : $defaultSource,
                    'backup'          => isset($state['backup']) ? (string) $state['backup'] : null,
                    'source_restored' => false,
                    'error'           => sprintf(
                        'Migrated SQLite DB is missing at "%s". Refusing to create a blank DB; restore from backup (%s).',
                        $targetToCheck,
                        isset($state['backup']) ? (string) $state['backup'] : 'check _legacy_backups'
                    ),
                ];
            }
            if (!meetdx_has_valid_sqlite_header($targetToCheck)) {
                return [
                    'migrated'        => false,
                    'status'          => 'failed',
                    'from'            => isset($state['source']) ? (string) $state['source'] : $defaultSource,
                    'backup'          => isset($state['backup']) ? (string) $state['backup'] : null,
                    'source_restored' => false,
                    'error'           => sprintf(
                        'Migrated SQLite DB at "%s" is empty or corrupted. Refusing API startup; restore from backup.',
                        $targetToCheck
                    ),
                ];
            }
        }
        return null;
    }

    return [
        'migrated'        => false,
        'status'          => 'failed',
        'from'            => isset($state['source']) ? (string) $state['source'] : $defaultSource,
        'backup'          => isset($state['backup']) ? (string) $state['backup'] : null,
        'source_restored' => (bool) ($state['source_restored'] ?? false),
        'error'           => sprintf(
            'Database migration state is "%s": %s',
            (string) ($state['state'] ?? 'unknown'),
            (string) ($state['error'] ?? 'refusing API startup until recovery completes')
        ),
    ];
}

/**
 * P1-01 (v0.2.19): Admin/recovery utility that restores a verified SQLite backup safely
 * (even over a 0444 retired sentinel) with integrity_check verification before atomic promotion.
 *
 * @return array{restored: bool, path: string, error: string|null}
 */
/**
 * P2-01 (v0.2.29): Returns a collision-free per-DB initialized marker path combining a readable
 * filename prefix with a 12-hex SHA-256 hash of the canonicalized DB path so distinct filenames
 * like `prod test.sqlite` vs `prod_test.sqlite` or non-ASCII names NEVER collide.
 */
function meetdx_db_initialized_marker_path(string $dbPath): string
{
    $dir = dirname($dbPath);
    $base = basename($dbPath);
    $safeBase = preg_replace('/[^a-zA-Z0-9._-]/', '_', $base) ?: 'db';
    $canonical = meetdx_canonicalize_path($dbPath);
    $hashKey = DIRECTORY_SEPARATOR === '\\' ? strtolower($canonical) : $canonical;
    $shortHash = substr(hash('sha256', $hashKey), 0, 12);
    return $dir . DIRECTORY_SEPARATOR . '.' . substr($safeBase, 0, 48) . '.' . $shortHash . '.initialized.json';
}

/**
 * Legacy v0.2.27 unhashed per-DB marker path (for backward-compatible target-matched lookup only).
 */
function meetdx_legacy_v0227_db_initialized_marker_path(string $dbPath): string
{
    $dir = dirname($dbPath);
    $base = basename($dbPath);
    $safeBase = preg_replace('/[^a-zA-Z0-9._-]/', '_', $base) ?: 'db';
    return $dir . DIRECTORY_SEPARATOR . '.' . $safeBase . '.initialized.json';
}

/**
 * P2-02 (v0.2.29): Reads a persistent initial-setup marker with strict 3-way status
 * (`absent` | `valid` | `corrupt`). Requires BOTH non-empty `target` AND non-empty `instance`.
 *
 * @return array{status: 'absent'|'valid'|'corrupt', data: array<string, mixed>|null, error: string|null}
 */
function meetdx_read_db_initialized_marker(string $markerPath): array
{
    clearstatcache(true, $markerPath);
    if (!file_exists($markerPath) && !is_link($markerPath)) {
        return ['status' => 'absent', 'data' => null, 'error' => null];
    }
    if (!is_file($markerPath)) {
        return [
            'status' => 'corrupt',
            'data'   => null,
            'error'  => 'DB initialized marker path exists but is not a regular file.',
        ];
    }
    $raw = @file_get_contents($markerPath);
    if (!is_string($raw) || trim($raw) === '') {
        return [
            'status' => 'corrupt',
            'data'   => null,
            'error'  => 'DB initialized marker file is empty or unreadable.',
        ];
    }
    try {
        $decoded = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        return [
            'status' => 'corrupt',
            'data'   => null,
            'error'  => 'DB initialized marker contains corrupted JSON.',
        ];
    }
    if (
        !is_array($decoded)
        || ($decoded['initialized'] ?? false) !== true
        || !isset($decoded['target'])
        || !is_string($decoded['target'])
        || trim($decoded['target']) === ''
        || !isset($decoded['instance'])
        || !is_string($decoded['instance'])
        || trim($decoded['instance']) === ''
    ) {
        return [
            'status' => 'corrupt',
            'data'   => null,
            'error'  => 'DB initialized marker schema is invalid or missing required owner instance.',
        ];
    }
    return ['status' => 'valid', 'data' => $decoded, 'error' => null];
}

/**
 * Atomically persists the collision-free per-DB initialized marker.
 */
function meetdx_write_db_initialized_marker(string $dbPath, string $ownerInstanceId): void
{
    $owner = trim($ownerInstanceId);
    if ($owner === '') {
        throw new RuntimeException('Cannot write DB initialized marker without a non-empty owner instance ID.');
    }

    $markerPath = meetdx_db_initialized_marker_path($dbPath);
    $canonicalTarget = meetdx_canonicalize_path($dbPath);

    $existing = meetdx_read_db_initialized_marker($markerPath);
    if (
        $existing['status'] === 'valid'
        && is_array($existing['data'])
        && meetdx_canonicalize_path((string) ($existing['data']['target'] ?? '')) === $canonicalTarget
        && trim((string) ($existing['data']['instance'] ?? '')) === $owner
    ) {
        return;
    }

    meetdx_write_migration_state($markerPath, [
        'initialized'    => true,
        'instance'       => $owner,
        'target'         => $canonicalTarget,
        'initialized_at' => time(),
    ]);
}

/**
 * P2-01 & P2-02 (v0.2.29): Verifies BOTH the per-DB initialized marker AND the SQLite internal
 * `meta.owner_instance_id` against the expected instance ID.
 * - Rejects missing/empty owner in marker (`corrupt` -> fail closed).
 * - Rejects mismatched owner in marker OR inside SQLite `meta.owner_instance_id` (`DB_MISMATCH`),
 *   even if the marker file was lost or copied alongside the DB.
 *
 * @return array{migrated: bool, status: string, from: string|null, backup: string|null, source_restored: bool, error_code: string, error: string}|null
 */
function meetdx_check_db_initialized_integrity(
    string $dbPath,
    string $instanceDir,
    ?string $expectedInstanceId = null
): ?array {
    $canonicalTarget = meetdx_canonicalize_path($dbPath);
    $expectedInst = $expectedInstanceId !== null ? trim($expectedInstanceId) : '';

    $perDbMarker = meetdx_db_initialized_marker_path($dbPath);
    $read = meetdx_read_db_initialized_marker($perDbMarker);
    $activeMarkerPath = $perDbMarker;

    // Backward-compatible lookup of legacy markers ONLY when their recorded target matches $dbPath
    if ($read['status'] === 'absent') {
        $legacyCandidates = [
            meetdx_legacy_v0227_db_initialized_marker_path($dbPath),
            $instanceDir . DIRECTORY_SEPARATOR . '.db.initialized.json',
        ];
        foreach ($legacyCandidates as $legacyMarker) {
            if ($legacyMarker === $perDbMarker) {
                continue;
            }
            $legacyRead = meetdx_read_db_initialized_marker($legacyMarker);
            if ($legacyRead['status'] === 'corrupt') {
                // Only treat a corrupt legacy marker as fatal if it belongs to this path (or shared legacy .db)
                $read = $legacyRead;
                $activeMarkerPath = $legacyMarker;
                break;
            }
            if ($legacyRead['status'] === 'valid' && is_array($legacyRead['data'])) {
                $legacyTarget = meetdx_canonicalize_path((string) ($legacyRead['data']['target'] ?? ''));
                if ($legacyTarget === $canonicalTarget) {
                    $read = $legacyRead;
                    $activeMarkerPath = $legacyMarker;
                    break;
                }
            }
        }
    }

    if ($read['status'] === 'corrupt') {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => null,
            'backup'          => null,
            'source_restored' => false,
            'error_code'      => 'DB_MISMATCH',
            'error'           => sprintf(
                'Corrupted or incomplete DB initialization marker (%s): %s',
                basename($activeMarkerPath),
                (string) ($read['error'] ?? 'manual recovery required')
            ),
        ];
    }

    if ($read['status'] === 'valid') {
        $data = $read['data'];
        if (!is_array($data)) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISSING',
                'error'           => 'Invalid DB initialization marker payload.',
            ];
        }

        $markerTarget = meetdx_canonicalize_path((string) ($data['target'] ?? ''));
        if ($markerTarget !== $canonicalTarget) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISMATCH',
                'error'           => sprintf(
                    'DB initialization marker (%s) target mismatch: expected "%s", marker records "%s".',
                    basename($activeMarkerPath),
                    $canonicalTarget,
                    $markerTarget
                ),
            ];
        }

        $markerInstance = trim((string) ($data['instance'] ?? ''));
        if ($markerInstance === '') {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISMATCH',
                'error'           => sprintf(
                    'DB initialization marker (%s) is missing owner instance metadata.',
                    basename($activeMarkerPath)
                ),
            ];
        }

        if ($expectedInst !== '' && $markerInstance !== $expectedInst) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISMATCH',
                'error'           => sprintf(
                    'DB initialization marker (%s) belongs to instance "%s", not "%s". Refusing shared DB startup.',
                    basename($activeMarkerPath),
                    $markerInstance,
                    $expectedInst
                ),
            ];
        }

        clearstatcache(true, $dbPath);
        if (!is_file($dbPath)) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISSING',
                'error'           => sprintf(
                    'Initialized SQLite DB is missing at "%s". Refusing to auto-create an empty DB; restore from backup or explicitly remove %s to re-initialize.',
                    $dbPath,
                    basename($activeMarkerPath)
                ),
            ];
        }
        if (!meetdx_has_valid_sqlite_header($dbPath)) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISSING',
                'error'           => sprintf(
                    'Initialized SQLite DB at "%s" is empty or corrupted. Refusing API startup; restore from backup.',
                    $dbPath
                ),
            ];
        }
    }

    // P2-02: Always cross-check SQLite internal `meta.owner_instance_id` when DB exists (even if marker was lost!)
    if ($expectedInst !== '' && is_file($dbPath) && meetdx_has_valid_sqlite_header($dbPath)) {
        $internalOwner = meetdx_read_db_owner_instance_id($dbPath);
        if ($internalOwner !== null && $internalOwner !== $expectedInst) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error_code'      => 'DB_MISMATCH',
                'error'           => sprintf(
                    'SQLite internal owner_instance_id is "%s", which does not match current instance "%s". Refusing startup; perform an explicit migration or backup restore.',
                    $internalOwner,
                    $expectedInst
                ),
            ];
        }
    }

    return null;
}

/**
 * Admin helper to explicitly clear the per-DB initialization marker (and matching legacy markers)
 * when intentionally re-initializing an installation.
 */
function meetdx_reset_db_initialized_marker(string $dbPath): bool
{
    $ok = true;
    $perDb = meetdx_db_initialized_marker_path($dbPath);
    if (file_exists($perDb) || is_link($perDb)) {
        @chmod($perDb, 0644);
        $ok = @unlink($perDb) && $ok;
    }

    $canonicalTarget = meetdx_canonicalize_path($dbPath);
    $legacyCandidates = [
        meetdx_legacy_v0227_db_initialized_marker_path($dbPath),
        dirname($dbPath) . DIRECTORY_SEPARATOR . '.db.initialized.json',
    ];
    foreach ($legacyCandidates as $legacy) {
        if ($legacy !== $perDb && is_file($legacy)) {
            $read = meetdx_read_db_initialized_marker($legacy);
            if (
                $read['status'] === 'valid'
                && is_array($read['data'])
                && meetdx_canonicalize_path((string) ($read['data']['target'] ?? '')) === $canonicalTarget
            ) {
                @chmod($legacy, 0644);
                $ok = @unlink($legacy) && $ok;
            }
        }
    }
    return $ok;
}

function meetdx_restore_sqlite_from_backup(string $backupPath, string $destPath, ?string $statePath = null): array
{
    if (!is_file($backupPath)) {
        return ['restored' => false, 'path' => $destPath, 'error' => 'Backup file not found: ' . $backupPath];
    }
    if (!extension_loaded('pdo_sqlite')) {
        return ['restored' => false, 'path' => $destPath, 'error' => 'PDO SQLite extension is required.'];
    }

    $destDir = dirname($destPath);
    if (!is_dir($destDir) && !@mkdir($destDir, 0750, true) && !is_dir($destDir)) {
        return ['restored' => false, 'path' => $destPath, 'error' => 'Failed to create destination directory.'];
    }

    $tmpRestore = $destPath . '.restoring.' . bin2hex(random_bytes(6));
    try {
        // 1. Verify backup integrity BEFORE touching destination
        $bakPdo = new PDO('sqlite:' . $backupPath, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $icStmt = $bakPdo->query('PRAGMA integrity_check;');
        $ic = $icStmt !== false ? strtolower((string) $icStmt->fetchColumn()) : '';
        if ($icStmt !== false) {
            $icStmt->closeCursor();
        }
        $expectedFp = meetdx_compute_db_fingerprint($bakPdo);
        $bakPdo = null;
        if ($ic !== 'ok') {
            throw new RuntimeException('Backup integrity_check failed: ' . $ic);
        }

        // 2. Copy to temp file in destination directory and re-verify
        if (!@copy($backupPath, $tmpRestore) || filesize($tmpRestore) !== filesize($backupPath)) {
            throw new RuntimeException('Failed to copy backup into temp restore file.');
        }
        meetdx_verify_sqlite_snapshot($tmpRestore, $expectedFp, 'Restored DB');

        // 3. Ensure read-only sentinel (if present) is writable before atomic replace
        if (is_file($destPath)) {
            @chmod($destPath, 0644);
        }
        foreach (['-wal', '-shm'] as $suffix) {
            if (is_file($destPath . $suffix)) {
                @chmod($destPath . $suffix, 0644);
                @unlink($destPath . $suffix);
            }
        }
        if (DIRECTORY_SEPARATOR === '\\' && is_file($destPath)) {
            @unlink($destPath);
        }
        if (!@rename($tmpRestore, $destPath)) {
            throw new RuntimeException('Failed to promote restored SQLite file.');
        }

        // Record permanent completed migration state after verified admin restore
        if ($statePath !== null) {
            meetdx_write_migration_state($statePath, [
                'state'       => 'completed',
                'target'      => $destPath,
                'backup'      => $backupPath,
                'restored_at' => time(),
            ]);
        }

        return ['restored' => true, 'path' => $destPath, 'error' => null];
    } catch (Throwable $e) {
        if (is_file($tmpRestore)) {
            @unlink($tmpRestore);
        }
        return ['restored' => false, 'path' => $destPath, 'error' => $e->getMessage()];
    }
}

/**
 * P1-01 (v0.2.19): State-machine SQLite migration guaranteeing ZERO data loss on any failure:
 *  States: preparing -> verifying -> switching -> completed (state file removed) | failed (state file kept).
 *  - Concurrent requests block on `.migration.lock` and fail closed if `.migration.state.json` reports `failed`/`switching`.
 *  - Verified non-public backup is NEVER deleted once verified, even on rollback/error.
 *  - If failure occurs AFTER sentinel replacement, source DB is safely restored from verified backup
 *    before rolling back target; if source cannot be restored, BOTH target and backup are preserved.
 *
 * @param callable(string, PDO): void|null $beforeCommitHook Test hook invoked while EXCLUSIVE lock held before promotion
 * @param callable(string, string): void|null $afterSentinelHook Test hook invoked AFTER sentinel replacement (simulates step-6 failure)
 * @return array{migrated: bool, status: string, from: string|null, backup: string|null, source_restored: bool, error: string|null}
 */
function meetdx_migrate_legacy_sqlite(
    string $sourcePath,
    string $targetPath,
    string $backupRoot,
    string $ownerInstanceId,
    ?callable $beforeCommitHook = null,
    ?callable $afterSentinelHook = null
): array {
    $resultBase = [
        'migrated'        => false,
        'status'          => 'none',
        'from'            => null,
        'backup'          => null,
        'source_restored' => false,
        'error'           => null,
    ];

    $statePath = dirname($targetPath) . DIRECTORY_SEPARATOR . '.migration.state.json';

    if (!extension_loaded('pdo_sqlite')) {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $sourcePath,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'PDO SQLite extension is required for safe DB migration.',
        ];
    }

    $targetDir = dirname($targetPath);
    if (!is_dir($targetDir) && !@mkdir($targetDir, 0750, true) && !is_dir($targetDir)) {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $sourcePath,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'Failed to create target instance directory: ' . $targetDir,
        ];
    }

    if (!is_dir($backupRoot) && !@mkdir($backupRoot, 0750, true) && !is_dir($backupRoot)) {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $sourcePath,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'Failed to create non-public migration backup directory: ' . $backupRoot,
        ];
    }

    // Step 1: Acquire cross-process flock to serialize competing migration & API workers
    $lockPath = $backupRoot . DIRECTORY_SEPARATOR . '.migration.lock';
    $lockFp = @fopen($lockPath, 'c+');
    if ($lockFp === false) {
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $sourcePath,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'Failed to open migration lock file.',
        ];
    }

    if (!flock($lockFp, LOCK_EX)) {
        fclose($lockFp);
        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $sourcePath,
            'backup'          => null,
            'source_restored' => false,
            'error'           => 'Failed to acquire exclusive migration lock.',
        ];
    }

    $tmpTarget = $targetPath . '.migrating.' . bin2hex(random_bytes(6));
    $sentinelTmp = dirname($sourcePath) . DIRECTORY_SEPARATOR . '.meetdx_sentinel_' . bin2hex(random_bytes(6)) . '.tmp';
    $backupDir = null;
    $backupMain = null;
    $backupVerified = false;
    $srcPdo = null;
    $promotedTarget = false;
    $sentinelReplaced = false;
    $sourceFingerprint = null;

    try {
        clearstatcache(true);

        // Check persistent state file first under LOCK_EX: fail closed on ANY corrupt, incomplete, or missing-target state
        $existingStateErr = meetdx_migration_error_from_state_read(
            meetdx_read_migration_state($statePath),
            $sourcePath,
            $targetPath
        );
        if ($existingStateErr !== null) {
            return $existingStateErr;
        }

        if (is_file($targetPath)) {
            return [
                'migrated'        => false,
                'status'          => 'already_migrated',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error'           => null,
            ];
        }
        if (!is_file($sourcePath) || meetdx_is_migrated_sentinel($sourcePath)) {
            return $resultBase;
        }

        // State: preparing
        meetdx_write_migration_state($statePath, [
            'state'      => 'preparing',
            'instance'   => $ownerInstanceId,
            'source'     => $sourcePath,
            'target'     => $targetPath,
            'backup'     => null,
            'started_at' => time(),
        ]);

        // Step 2: Acquire SQLite EXCLUSIVE locking_mode on source DB
        $srcPdo = new PDO('sqlite:' . $sourcePath, null, null, [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
        $srcPdo->exec('PRAGMA busy_timeout = 5000;');
        $lmStmt = $srcPdo->query('PRAGMA locking_mode = EXCLUSIVE;');
        $lmVal = $lmStmt !== false ? strtolower((string) $lmStmt->fetchColumn()) : '';
        if ($lmStmt !== false) {
            $lmStmt->closeCursor();
        }
        if ($lmVal !== 'exclusive') {
            throw new RuntimeException('Failed to enter SQLite EXCLUSIVE locking mode: ' . $lmVal);
        }

        $srcPdo->exec('BEGIN EXCLUSIVE;');
        try {
            $srcPdo->exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
            $fence = $srcPdo->prepare(<<<'SQL'
                INSERT INTO meta (key, value) VALUES ('migration_in_progress', :ts)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
            SQL);
            $fence->execute([':ts' => (string) time()]);
            $srcPdo->exec('COMMIT;');
        } catch (Throwable $txErr) {
            try {
                $srcPdo->exec('ROLLBACK;');
            } catch (Throwable) {
                // ignore
            }
            throw $txErr;
        }

        $srcIntegrityStmt = $srcPdo->query('PRAGMA integrity_check;');
        $srcIntegrity = $srcIntegrityStmt !== false ? strtolower((string) $srcIntegrityStmt->fetchColumn()) : '';
        if ($srcIntegrityStmt !== false) {
            $srcIntegrityStmt->closeCursor();
        }
        if ($srcIntegrity !== 'ok') {
            throw new RuntimeException('Source SQLite integrity_check failed: ' . $srcIntegrity);
        }

        $sourceFingerprint = meetdx_compute_db_fingerprint($srcPdo);

        // Step 3: Export BOTH target snapshot AND non-public backup while EXCLUSIVE lock is held
        $backupDir = $backupRoot . DIRECTORY_SEPARATOR . 'backup_' . date('Ymd_His') . '_' . bin2hex(random_bytes(4));
        if (!@mkdir($backupDir, 0750, true) && !is_dir($backupDir)) {
            throw new RuntimeException('Failed to create legacy backup subdirectory.');
        }
        $backupMain = $backupDir . DIRECTORY_SEPARATOR . basename($sourcePath);

        $exportSnapshot = static function (PDO $pdo, string $destPath) use ($sourcePath): void {
            $vacuumOk = false;
            try {
                $pdo->exec('VACUUM INTO ' . $pdo->quote($destPath));
                $vacuumOk = is_file($destPath) && filesize($destPath) > 0;
            } catch (Throwable) {
                $vacuumOk = false;
            }
            if ($vacuumOk) {
                return;
            }
            if (is_file($destPath)) {
                @unlink($destPath);
            }
            $cpStmt = $pdo->query('PRAGMA wal_checkpoint(TRUNCATE);');
            $cpRow = $cpStmt !== false ? $cpStmt->fetch(PDO::FETCH_NUM) : false;
            if ($cpStmt !== false) {
                $cpStmt->closeCursor();
            }
            if (!is_array($cpRow) || count($cpRow) < 3) {
                throw new RuntimeException('SQLite WAL checkpoint returned an invalid response.');
            }
            $busy = (int) $cpRow[0];
            $logFrames = (int) $cpRow[1];
            $checkpointed = (int) $cpRow[2];
            if ($busy !== 0 || ($logFrames > 0 && $checkpointed < $logFrames)) {
                throw new RuntimeException(sprintf(
                    'Incomplete WAL checkpoint before copy (busy=%d, log=%d, checkpointed=%d).',
                    $busy,
                    $logFrames,
                    $checkpointed
                ));
            }
            if (!@copy($sourcePath, $destPath) || filesize($destPath) !== filesize($sourcePath)) {
                throw new RuntimeException('Failed to copy source SQLite file cleanly.');
            }
        };

        $exportSnapshot($srcPdo, $tmpTarget);
        $exportSnapshot($srcPdo, $backupMain);

        // State: verifying
        meetdx_write_migration_state($statePath, [
            'state'      => 'verifying',
            'instance'   => $ownerInstanceId,
            'source'     => $sourcePath,
            'target'     => $targetPath,
            'backup'     => $backupMain,
            'updated_at' => time(),
        ]);

        // Step 4: Verify integrity_check + row counts + content SHA-256 on BOTH target AND backup!
        meetdx_verify_sqlite_snapshot($tmpTarget, $sourceFingerprint, 'Migrated target');
        meetdx_verify_sqlite_snapshot($backupMain, $sourceFingerprint, 'Non-public backup');
        // Point of backup permanence: from this line onward, $backupMain is NEVER deleted on failure!
        $backupVerified = true;

        $dstPdo = new PDO('sqlite:' . $tmpTarget, null, null, [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
        $dstPdo->exec('PRAGMA busy_timeout = 5000;');
        $dstPdo->exec("DELETE FROM meta WHERE key = 'migration_in_progress';");
        $stamp = $dstPdo->prepare(<<<'SQL'
            INSERT INTO meta (key, value) VALUES ('owner_instance_id', :owner)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
        SQL);
        $stamp->execute([':owner' => $ownerInstanceId]);
        $dstPdo->exec('PRAGMA journal_mode = WAL;');
        $cpDst = $dstPdo->query('PRAGMA wal_checkpoint(TRUNCATE);');
        if ($cpDst !== false) {
            $cpDst->fetchAll();
            $cpDst->closeCursor();
        }
        $dstPdo = null;
        foreach (['-wal', '-shm'] as $suffix) {
            if (is_file($tmpTarget . $suffix)) {
                @unlink($tmpTarget . $suffix);
            }
        }

        if ($beforeCommitHook !== null) {
            $beforeCommitHook($tmpTarget, $srcPdo);
        }

        if (@file_put_contents($sentinelTmp, meetdx_build_migrated_sentinel_payload($ownerInstanceId)) === false) {
            throw new RuntimeException('Failed to write legacy DB retirement sentinel file.');
        }
        @chmod($sentinelTmp, 0444);

        // State: switching (blocks normal API requests from accessing $targetPath until switch finishes)
        meetdx_write_migration_state($statePath, [
            'state'      => 'switching',
            'instance'   => $ownerInstanceId,
            'source'     => $sourcePath,
            'target'     => $targetPath,
            'backup'     => $backupMain,
            'updated_at' => time(),
        ]);

        // Step 5: Promote verified snapshot to $targetPath while source EXCLUSIVE lock & switching state are active
        if (!@rename($tmpTarget, $targetPath)) {
            throw new RuntimeException('Failed to atomically commit migrated SQLite file.');
        }
        $promotedTarget = true;

        // Step 6: Atomically retire $sourcePath into the >=4KiB read-only non-SQLite sentinel
        if (DIRECTORY_SEPARATOR === '/') {
            if (!@rename($sentinelTmp, $sourcePath)) {
                throw new RuntimeException('Failed to retire legacy SQLite DB into read-only sentinel.');
            }
            $sentinelReplaced = true;
            if ($afterSentinelHook !== null) {
                $afterSentinelHook($sourcePath, $targetPath);
            }
            foreach (['-wal', '-shm'] as $suffix) {
                $side = $sourcePath . $suffix;
                if (is_file($side) && !@unlink($side)) {
                    throw new RuntimeException('Failed to remove legacy SQLite sidecar: ' . $suffix);
                }
            }
            $srcPdo = null;
        } else {
            $srcPdo = null;
            if (is_file($sourcePath) && !@unlink($sourcePath)) {
                throw new RuntimeException('Failed to remove legacy SQLite DB prior to sentinel placement.');
            }
            if (!@rename($sentinelTmp, $sourcePath)) {
                throw new RuntimeException('Failed to place legacy DB retirement sentinel.');
            }
            $sentinelReplaced = true;
            if ($afterSentinelHook !== null) {
                $afterSentinelHook($sourcePath, $targetPath);
            }
            foreach (['-wal', '-shm'] as $suffix) {
                $side = $sourcePath . $suffix;
                if (is_file($side) && !@unlink($side)) {
                    throw new RuntimeException('Failed to remove legacy SQLite sidecar: ' . $suffix);
                }
            }
        }

        // State: completed -> persist permanent completion record so missing migrated DB is ALWAYS detected (P1-01)
        meetdx_write_migration_state($statePath, [
            'state'        => 'completed',
            'instance'     => $ownerInstanceId,
            'source'       => $sourcePath,
            'target'       => $targetPath,
            'backup'       => $backupMain,
            'completed_at' => time(),
        ]);
        meetdx_write_db_initialized_marker($targetPath, $ownerInstanceId);

        return [
            'migrated'        => true,
            'status'          => 'migrated',
            'from'            => $sourcePath,
            'backup'          => $backupMain,
            'source_restored' => false,
            'error'           => null,
        ];
    } catch (Throwable $e) {
        if ($srcPdo !== null) {
            try {
                if (!$sentinelReplaced) {
                    $srcPdo->exec("DELETE FROM meta WHERE key = 'migration_in_progress';");
                }
            } catch (Throwable) {
                // ignore
            }
            $srcPdo = null;
        }

        if (is_file($sentinelTmp)) {
            @chmod($sentinelTmp, 0644);
            @unlink($sentinelTmp);
        }
        foreach (['', '-wal', '-shm'] as $suffix) {
            if (is_file($tmpTarget . $suffix)) {
                @unlink($tmpTarget . $suffix);
            }
        }

        // P1-01 CRITICAL DATA PROTECTION:
        // 1. NEVER delete a verified backup ($backupVerified === true).
        // 2. If $sentinelReplaced is true, restore $sourcePath from $backupMain BEFORE rolling back $targetPath.
        //    If restoration fails, preserve BOTH $backupMain AND $targetPath!
        $sourceRestored = false;
        $targetPreserved = false;

        if ($sentinelReplaced && $backupVerified && is_string($backupMain) && is_file($backupMain)) {
            $restoreRes = meetdx_restore_sqlite_from_backup($backupMain, $sourcePath, null);
            $sourceRestored = $restoreRes['restored'];
        }

        if ($promotedTarget && is_file($targetPath)) {
            if (!$sentinelReplaced || $sourceRestored) {
                @unlink($targetPath);
            } else {
                // Source could not be restored -> keep verified targetPath intact too!
                $targetPreserved = true;
            }
        }

        // Only remove an UNVERIFIED partial backup directory
        if (!$backupVerified && $backupDir !== null && is_dir($backupDir)) {
            foreach (@scandir($backupDir) ?: [] as $f) {
                if ($f !== '.' && $f !== '..') {
                    @chmod($backupDir . DIRECTORY_SEPARATOR . $f, 0644);
                    @unlink($backupDir . DIRECTORY_SEPARATOR . $f);
                }
            }
            @rmdir($backupDir);
            $backupMain = null;
        }

        // Record failure state if sentinel was touched or target was preserved so API stays safely fenced
        if ($sentinelReplaced || $targetPreserved) {
            try {
                meetdx_write_migration_state($statePath, [
                    'state'            => 'failed',
                    'instance'         => $ownerInstanceId,
                    'source'           => $sourcePath,
                    'target'           => $targetPath,
                    'backup'           => $backupVerified ? $backupMain : null,
                    'source_restored'  => $sourceRestored,
                    'target_preserved' => $targetPreserved,
                    'error'            => $e->getMessage(),
                    'failed_at'        => time(),
                ]);
            } catch (Throwable) {
                // ignore secondary write errors
            }
        } elseif (is_file($statePath)) {
            // Failed cleanly before sentinel replacement; source DB is untouched -> clear transient preparing/verifying state
            @unlink($statePath);
        }

        return [
            'migrated'        => false,
            'status'          => 'failed',
            'from'            => $sourcePath,
            'backup'          => $backupVerified ? $backupMain : null,
            'source_restored' => $sourceRestored,
            'error'           => $e->getMessage(),
        ];
    } finally {
        flock($lockFp, LOCK_UN);
        fclose($lockFp);
    }
}

/**
 * Checks whether an instance directory currently has a pending/failed migration state.
 * Waits briefly on `.migration.lock` if another worker is actively finishing a migration,
 * ensuring concurrent API requests never open `$targetPath` mid-switch.
 *
 * @return array{migrated: bool, status: string, from: string|null, backup: string|null, source_restored: bool, error: string|null}|null
 */
function meetdx_check_pending_migration_state(
    string $instanceDir,
    string $backupRoot,
    ?string $expectedTargetPath = null
): ?array {
    $statePath = $instanceDir . DIRECTORY_SEPARATOR . '.migration.state.json';
    $lockPath = $backupRoot . DIRECTORY_SEPARATOR . '.migration.lock';
    $targetToCheck = $expectedTargetPath ?? ($instanceDir . DIRECTORY_SEPARATOR . 'meetdx.sqlite');

    clearstatcache(true);
    $requiresLock = is_dir($backupRoot)
        || file_exists($lockPath)
        || is_link($lockPath)
        || file_exists($statePath)
        || is_link($statePath);

    if ($requiresLock) {
        if (!is_dir($backupRoot) && !@mkdir($backupRoot, 0750, true) && !is_dir($backupRoot)) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error'           => 'Failed to access migration backup/lock directory (fail-closed).',
            ];
        }
        if (is_dir($lockPath)) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error'           => 'Migration lock path is a directory instead of a lock file (fail-closed).',
            ];
        }
        $lockFp = @fopen($lockPath, 'c+');
        if ($lockFp === false) {
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error'           => 'Failed to open migration lock file (fail-closed).',
            ];
        }
        if (!flock($lockFp, LOCK_SH)) {
            fclose($lockFp);
            return [
                'migrated'        => false,
                'status'          => 'failed',
                'from'            => null,
                'backup'          => null,
                'source_restored' => false,
                'error'           => 'Failed to acquire shared migration lock (fail-closed).',
            ];
        }
        try {
            clearstatcache(true);
            $read = meetdx_read_migration_state($statePath);
        } finally {
            flock($lockFp, LOCK_UN);
            fclose($lockFp);
        }
    } else {
        $read = meetdx_read_migration_state($statePath);
    }

    return meetdx_migration_error_from_state_read($read, null, $targetToCheck);
}

/**
 * @param array<string, mixed> $config
 * @return array{path: string, outside_webroot: bool, mode: string, instance_id: string, migration: array{migrated: bool, status: string, from: string|null, backup: string|null, source_restored: bool, error: string|null}}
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
    $noMigration = [
        'migrated'        => false,
        'status'          => 'none',
        'from'            => null,
        'backup'          => null,
        'source_restored' => false,
        'error'           => null,
    ];

    if ($configured !== '' && strtolower($configured) !== 'auto') {
        $normConfigured = meetdx_canonicalize_path($configured);
        $outside = !meetdx_is_path_inside($normConfigured, $publicRoot)
            && !meetdx_is_path_inside($normConfigured, $installDir);
        $initErr = meetdx_check_db_initialized_integrity($normConfigured, dirname($normConfigured), $resolvedInstanceId);
        return [
            'path'            => $normConfigured,
            'outside_webroot' => $outside,
            'mode'            => 'explicit',
            'instance_id'     => $resolvedInstanceId,
            'migration'       => $initErr ?? $noMigration,
        ];
    }

    $parentOfPublicRoot = dirname($publicRoot);
    if (
        $parentOfPublicRoot !== ''
        && $parentOfPublicRoot !== $publicRoot
        && !meetdx_is_path_inside($parentOfPublicRoot, $publicRoot)
    ) {
        $outsideRoot = $parentOfPublicRoot . DIRECTORY_SEPARATOR . 'meetdx-data';
        $instanceDir = $outsideRoot . DIRECTORY_SEPARATOR . $resolvedInstanceId;
        $backupRoot = $outsideRoot . DIRECTORY_SEPARATOR . '_legacy_backups';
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
            $statePath = $instanceDir . DIRECTORY_SEPARATOR . '.migration.state.json';
            $migration = $noMigration;

            // P1-01 / P2-01 (v0.2.22): Strict fail-closed LOCK_SH synchronization around state + target check.
            if (!is_dir($backupRoot) && !@mkdir($backupRoot, 0750, true) && !is_dir($backupRoot)) {
                $pendingState = [
                    'migrated'        => false,
                    'status'          => 'failed',
                    'from'            => null,
                    'backup'          => null,
                    'source_restored' => false,
                    'error'           => 'Failed to create/access migration lock directory (fail-closed).',
                ];
                $targetExists = false;
            } else {
                $pendingState = null;
                $targetExists = false;
                $lockPath = $backupRoot . DIRECTORY_SEPARATOR . '.migration.lock';
                $shLockFp = is_dir($lockPath) ? false : @fopen($lockPath, 'c+');
                if ($shLockFp === false) {
                    $pendingState = [
                        'migrated'        => false,
                        'status'          => 'failed',
                        'from'            => null,
                        'backup'          => null,
                        'source_restored' => false,
                        'error'           => 'Failed to open migration lock file during DB resolution (fail-closed).',
                    ];
                } elseif (!flock($shLockFp, LOCK_SH)) {
                    fclose($shLockFp);
                    $pendingState = [
                        'migrated'        => false,
                        'status'          => 'failed',
                        'from'            => null,
                        'backup'          => null,
                        'source_restored' => false,
                        'error'           => 'Failed to acquire shared migration lock during DB resolution (fail-closed).',
                    ];
                } else {
                    try {
                        clearstatcache(true);
                        $pendingState = meetdx_migration_error_from_state_read(
                            meetdx_read_migration_state($statePath),
                            null,
                            $targetPath
                        );
                        if ($pendingState === null) {
                            $pendingState = meetdx_check_db_initialized_integrity($targetPath, $instanceDir, $resolvedInstanceId);
                        }
                        $targetExists = is_file($targetPath);
                    } finally {
                        flock($shLockFp, LOCK_UN);
                        fclose($shLockFp);
                    }
                }
            }

            if ($pendingState !== null) {
                $migration = $pendingState;
            } elseif (!$targetExists) {
                $legacyPublicDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
                $legacySharedDb = $outsideRoot . DIRECTORY_SEPARATOR . 'meetdx.sqlite';

                if (meetdx_is_migrated_sentinel($legacyPublicDb)) {
                    // P1-01 (v0.2.22): Legacy DB for THIS install was already retired to a sentinel,
                    // yet the migrated target DB is missing -> NEVER auto-create a blank DB!
                    $migration = [
                        'migrated'        => false,
                        'status'          => 'failed',
                        'from'            => $legacyPublicDb,
                        'backup'          => null,
                        'source_restored' => false,
                        'error'           => sprintf(
                            'Legacy DB (%s) was already migrated, but target SQLite DB (%s) is missing. Refusing to create an empty DB; restore from _legacy_backups.',
                            $legacyPublicDb,
                            $targetPath
                        ),
                    ];
                } elseif (is_file($legacyPublicDb)) {
                    $migration = meetdx_migrate_legacy_sqlite(
                        $legacyPublicDb,
                        $targetPath,
                        $backupRoot,
                        $resolvedInstanceId
                    );
                } elseif (meetdx_is_migrated_sentinel($legacySharedDb)) {
                    $sentinelOwner = meetdx_read_sentinel_owner_instance_id($legacySharedDb);
                    $explicitAdopt = (bool) ($config['adopt_legacy_shared_db'] ?? false);
                    if ($sentinelOwner === $resolvedInstanceId || ($sentinelOwner === null && $explicitAdopt)) {
                        $migration = [
                            'migrated'        => false,
                            'status'          => 'failed',
                            'from'            => $legacySharedDb,
                            'backup'          => null,
                            'source_restored' => false,
                            'error'           => sprintf(
                                'Shared legacy DB (%s) was already migrated for instance "%s", but target SQLite DB (%s) is missing. Refusing to create an empty DB.',
                                $legacySharedDb,
                                $resolvedInstanceId,
                                $targetPath
                            ),
                        ];
                    }
                } else {
                    if (is_file($legacySharedDb) && !meetdx_is_migrated_sentinel($legacySharedDb)) {
                        $dbOwner = meetdx_read_db_owner_instance_id($legacySharedDb);
                        $explicitAdopt = (bool) ($config['adopt_legacy_shared_db'] ?? false);
                        $ignoreShared = (bool) ($config['ignore_legacy_shared_db'] ?? false);

                        if ($dbOwner === $resolvedInstanceId || $explicitAdopt) {
                            $migration = meetdx_migrate_legacy_sqlite(
                                $legacySharedDb,
                                $targetPath,
                                $backupRoot,
                                $resolvedInstanceId
                            );
                        } elseif (!$ignoreShared) {
                            $migration = [
                                'migrated'        => false,
                                'status'          => 'ambiguous_shared_db',
                                'from'            => $legacySharedDb,
                                'backup'          => null,
                                'source_restored' => false,
                                'error'           => sprintf(
                                    'Legacy shared SQLite DB detected (%s). Refusing automatic migration to avoid moving production data into the wrong instance (%s). Set "adopt_legacy_shared_db" => true in config.php of the owning installation, or "ignore_legacy_shared_db" => true on secondary instances.',
                                    $legacySharedDb,
                                    $resolvedInstanceId
                                ),
                            ];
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

    return [
        'path'            => meetdx_canonicalize_path($installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite'),
        'outside_webroot' => false,
        'mode'            => 'public_data_fallback',
        'instance_id'     => $resolvedInstanceId,
        'migration'       => $noMigration,
    ];
}

function meetdx_validate_trusted_base_url(string $rawUrl): ?string
{
    $url = trim($rawUrl);
    if ($url === '') {
        return null;
    }
    $parts = @parse_url($url);
    if (!is_array($parts)) {
        return null;
    }
    $scheme = strtolower((string) ($parts['scheme'] ?? ''));
    $host = strtolower((string) ($parts['host'] ?? ''));
    if ($host === '' || isset($parts['user']) || isset($parts['pass']) || isset($parts['query']) || isset($parts['fragment'])) {
        return null;
    }
    if ($scheme !== 'https') {
        $isLocal = in_array($host, ['localhost', '127.0.0.1', '::1'], true);
        if (!($scheme === 'http' && $isLocal)) {
            return null;
        }
    }
    return rtrim($url, '/');
}

/**
 * Handles `GET /api/index.php?action=origin_probe&nonce=<hex>` BEFORE opening SQLite.
 * Proves that `trusted_base_url` actually routes to THIS exact MeetDX installation.
 *
 * @param array<string, mixed> $config
 */
function meetdx_handle_origin_probe(array $config): never
{
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'GET') {
        throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
    }
    $nonce = trim((string) ($_GET['nonce'] ?? ''));
    if (preg_match('/^[0-9a-f]{16,32}$/', $nonce) !== 1) {
        throw new ApiException('Invalid probe nonce', 400, 'INVALID_PROBE_NONCE');
    }

    $installDir = (string) ($config['_web_root'] ?? dirname(__DIR__));
    $challengeFile = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . '.meetdx_origin_challenge_' . $nonce . '.txt';
    if (!is_file($challengeFile)) {
        throw new ApiException('Origin probe challenge not found', 404, 'CHALLENGE_NOT_FOUND');
    }

    $proof = trim((string) @file_get_contents($challengeFile));
    if ($proof === '') {
        throw new ApiException('Origin probe challenge empty', 404, 'CHALLENGE_NOT_FOUND');
    }

    meetdx_json_response([
        'ok'    => true,
        'proof' => $proof,
    ]);
}

/**
 * Performs an HTTP GET with strict TLS verification and returns status + body.
 * @return array{status: int|null, body: string}
 */
function meetdx_http_get_strict(string $url, int $timeoutSec): array
{
    $timeout = max(1, $timeoutSec);
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        if ($ch !== false) {
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_NOBODY         => false,
                CURLOPT_FOLLOWLOCATION => false,
                CURLOPT_TIMEOUT        => $timeout,
                CURLOPT_CONNECTTIMEOUT => $timeout,
                CURLOPT_SSL_VERIFYPEER => true,
                CURLOPT_SSL_VERIFYHOST => 2,
            ]);
            $body = curl_exec($ch);
            $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            curl_close($ch);
            if ($code > 0) {
                return ['status' => $code, 'body' => is_string($body) ? $body : ''];
            }
        }
    }

    $ctx = stream_context_create([
        'http' => [
            'method'          => 'GET',
            'timeout'         => $timeout,
            'ignore_errors'   => true,
            'follow_location' => 0,
        ],
        'ssl' => [
            'verify_peer'      => true,
            'verify_peer_name' => true,
        ],
    ]);
    $raw = @file_get_contents($url, false, $ctx);
    $status = null;
    if (isset($http_response_header) && is_array($http_response_header)) {
        foreach ($http_response_header as $hdr) {
            if (preg_match('/^HTTP\/\S+\s+(\d{3})/', $hdr, $m) === 1) {
                $status = (int) $m[1];
                break;
            }
        }
    }
    return ['status' => $status, 'body' => is_string($raw) ? $raw : ''];
}

/**
 * P1-02 (v0.2.14): Two-phase HTTP protection verification for public data/ fallback:
 *  Phase 1: Proves `trusted_base_url` actually reaches THIS MeetDX installation via a one-time
 *           random challenge file verified through `api/index.php?action=origin_probe`.
 *  Phase 2: Proves direct HTTP GET to `.sqlite`, `.sqlite-wal`, and `.sqlite-shm` returns 401/403/404/410.
 *
 * @param array<string, mixed> $config
 * @param callable(string): (int|array{status: int|null, body?: string})|null $httpProber Optional test callback
 * @return array{verified: bool, origin_verified: bool, cached: bool, statuses: array<string, int|null>, note: string}
 */
function meetdx_verify_public_dir_http_blocked(
    string $dataDir,
    string $installDir,
    array $config,
    ?callable $httpProber = null,
    bool $bypassCache = false
): array {
    $trustedBase = meetdx_validate_trusted_base_url((string) ($config['trusted_base_url'] ?? ''));
    if ($trustedBase === null) {
        return [
            'verified'        => false,
            'origin_verified' => false,
            'cached'          => false,
            'statuses'        => [],
            'note'            => 'Public data/ requires an explicit admin-configured trusted_base_url (https://...) in config.php; incoming Host headers are never trusted (SSRF protection).',
        ];
    }

    if (!is_dir($dataDir) && !@mkdir($dataDir, 0750, true) && !is_dir($dataDir)) {
        return [
            'verified'        => false,
            'origin_verified' => false,
            'cached'          => false,
            'statuses'        => [],
            'note'            => 'Unable to create data directory for HTTP access probe.',
        ];
    }

    $normDataDir = meetdx_canonicalize_path($dataDir);
    $normInstall = meetdx_canonicalize_path($installDir);
    if (!meetdx_is_path_inside($normDataDir, $normInstall)) {
        return [
            'verified'        => false,
            'origin_verified' => false,
            'cached'          => false,
            'statuses'        => [],
            'note'            => 'Public data directory must reside inside MeetDX install directory.',
        ];
    }

    $relFromInstall = ltrim(substr($normDataDir, strlen($normInstall)), '/');
    $baseProbeUrl = $trustedBase . ($relFromInstall !== '' ? '/' . $relFromInstall : '');

    $rootHt = $installDir . DIRECTORY_SEPARATOR . '.htaccess';
    $dataHt = $dataDir . DIRECTORY_SEPARATOR . '.htaccess';
    $fingerprint = hash('sha256', json_encode([
        'trusted_base'    => $trustedBase,
        'rel'             => $relFromInstall,
        'nginx_protected' => (bool) ($config['nginx_protected'] ?? false),
        'root_ht_sha'     => is_file($rootHt) ? hash_file('sha256', $rootHt) : '',
        'data_ht_sha'     => is_file($dataHt) ? hash_file('sha256', $dataHt) : '',
    ]));

    $cacheTtl = max(0, (int) ($config['http_probe_cache_ttl_sec'] ?? 300));
    $cachePath = rtrim(sys_get_temp_dir(), '/\\')
        . DIRECTORY_SEPARATOR
        . 'meetdx_probe_cache_' . substr(hash('sha256', $normDataDir), 0, 16) . '.json';

    if (!$bypassCache && $cacheTtl > 0 && $httpProber === null && is_file($cachePath)) {
        $rawCache = @file_get_contents($cachePath);
        if (is_string($rawCache)) {
            $cached = @json_decode($rawCache, true);
            if (
                is_array($cached)
                && ($cached['fingerprint'] ?? '') === $fingerprint
                && ($cached['verified'] ?? false) === true
                && ($cached['origin_verified'] ?? false) === true
                && (time() - (int) ($cached['verified_at'] ?? 0)) < $cacheTtl
            ) {
                return [
                    'verified'        => true,
                    'origin_verified' => true,
                    'cached'          => true,
                    'statuses'        => is_array($cached['statuses'] ?? null) ? $cached['statuses'] : [],
                    'note'            => 'Verified installation origin and HTTP denial (cached; invalidated on .htaccess/config change).',
                ];
            }
        }
    }

    $invokeHttp = static function (string $url) use ($httpProber, $config): array {
        if ($httpProber !== null) {
            $res = $httpProber($url);
            if (is_array($res)) {
                return [
                    'status' => isset($res['status']) ? (int) $res['status'] : null,
                    'body'   => (string) ($res['body'] ?? ''),
                ];
            }
            return ['status' => $res !== null ? (int) $res : null, 'body' => ''];
        }
        return meetdx_http_get_strict($url, (int) ($config['http_probe_timeout_sec'] ?? 2));
    };

    $probeFiles = [];
    $statuses = [];

    try {
        // --- Phase 1: Prove trusted_base_url reaches THIS exact MeetDX installation ---
        $originNonce = bin2hex(random_bytes(12));
        $expectedProof = 'meetdx-origin-' . bin2hex(random_bytes(16));
        $challengePath = $dataDir . DIRECTORY_SEPARATOR . '.meetdx_origin_challenge_' . $originNonce . '.txt';
        if (@file_put_contents($challengePath, $expectedProof) === false) {
            return [
                'verified'        => false,
                'origin_verified' => false,
                'cached'          => false,
                'statuses'        => $statuses,
                'note'            => 'Unable to write origin verification challenge in data/.',
            ];
        }
        $probeFiles[] = $challengePath;

        $originUrl = $trustedBase . '/api/index.php?action=origin_probe&nonce=' . $originNonce;
        $originRes = $invokeHttp($originUrl);
        $statuses['origin_probe'] = $originRes['status'];

        $originJson = @json_decode($originRes['body'], true);
        $returnedProof = is_array($originJson) ? (string) ($originJson['proof'] ?? '') : '';
        $originOk = ($originRes['status'] === 200)
            && is_array($originJson)
            && ($originJson['ok'] ?? false) === true
            && hash_equals($expectedProof, $returnedProof);

        if (!$originOk) {
            return [
                'verified'        => false,
                'origin_verified' => false,
                'cached'          => false,
                'statuses'        => $statuses,
                'note'            => sprintf(
                    'trusted_base_url (%s) failed installation ownership proof (status=%s). Verify that trusted_base_url points to this exact MeetDX directory, not a wrong/404 path.',
                    $trustedBase,
                    var_export($originRes['status'], true)
                ),
            ];
        }

        // --- Phase 2: Verify .sqlite, .sqlite-wal, and .sqlite-shm are denied over HTTP ---
        $token = bin2hex(random_bytes(6));
        foreach (['.sqlite', '.sqlite-wal', '.sqlite-shm'] as $ext) {
            $fname = 'meetdx_access_probe_' . $token . $ext;
            $fpath = $dataDir . DIRECTORY_SEPARATOR . $fname;
            if (@file_put_contents($fpath, "meetdx-non-sensitive-access-probe\n") === false) {
                return [
                    'verified'        => false,
                    'origin_verified' => true,
                    'cached'          => false,
                    'statuses'        => $statuses,
                    'note'            => 'Unable to write non-sensitive probe file in data/.',
                ];
            }
            $probeFiles[] = $fpath;

            $probeUrl = $baseProbeUrl . '/' . $fname;
            $res = $invokeHttp($probeUrl);
            $status = $res['status'];
            $statuses[$ext] = $status;

            $denied = in_array($status, [401, 403, 404, 410], true);
            if (!$denied) {
                $msg = $status === 200
                    ? sprintf('CRITICAL: Web server served probe %s file with HTTP 200!', $ext)
                    : sprintf('Could not verify HTTP denial for %s (status=%s); failing closed.', $ext, var_export($status, true));
                return [
                    'verified'        => false,
                    'origin_verified' => true,
                    'cached'          => false,
                    'statuses'        => $statuses,
                    'note'            => $msg,
                ];
            }
        }

        if ($cacheTtl > 0 && $httpProber === null) {
            @file_put_contents(
                $cachePath,
                json_encode([
                    'fingerprint'     => $fingerprint,
                    'verified'        => true,
                    'origin_verified' => true,
                    'verified_at'     => time(),
                    'statuses'        => $statuses,
                ]),
                LOCK_EX
            );
        }

        return [
            'verified'        => true,
            'origin_verified' => true,
            'cached'          => false,
            'statuses'        => $statuses,
            'note'            => 'Verified installation origin and HTTP denial on .sqlite, .sqlite-wal, and .sqlite-shm via trusted_base_url.',
        ];
    } finally {
        foreach ($probeFiles as $pf) {
            @unlink($pf);
        }
    }
}

/**
 * @param array<string, mixed> $config
 * @param array<string, mixed>|null $serverVars
 * @param callable(string): (int|array{status: int|null, body?: string})|null $httpProber
 * @return array<string, mixed>
 */
function meetdx_check_storage_protection(
    array $config,
    ?string $serverSoftware = null,
    ?string $documentRoot = null,
    ?array $serverVars = null,
    ?callable $httpProber = null,
    ?string $sapiName = null,
    bool $bypassProbeCache = false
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

    $migration = is_array($config['_db_migration'] ?? null) ? $config['_db_migration'] : [];
    if (!empty($migration['error'])) {
        $status = (string) ($migration['status'] ?? 'failed');
        $errCode = isset($migration['error_code']) && is_string($migration['error_code']) && $migration['error_code'] !== ''
            ? $migration['error_code']
            : ($status === 'ambiguous_shared_db' ? 'MIGRATION_REQUIRED' : 'MIGRATION_FAILED');
        return [
            'ok'                  => false,
            'outside_webroot'     => !meetdx_is_path_inside($dbPath, $publicRoot),
            'public_web_root'     => $publicRoot,
            'instance_id'         => (string) ($config['instance_id'] ?? ''),
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'outside_webroot'),
            'migration_status'    => $status,
            'error_code'          => $errCode,
            'note'                => (string) $migration['error'],
        ];
    }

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

    $probe = meetdx_verify_public_dir_http_blocked(
        $dataDir,
        $installDir,
        $config,
        $httpProber,
        $bypassProbeCache
    );

    return [
        'ok'                  => $probe['verified'],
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
        'origin_verified'     => $probe['origin_verified'],
        'http_probe_verified' => $probe['verified'],
        'http_probe_cached'   => $probe['cached'],
        'http_probe_statuses' => $probe['statuses'],
        'note'                => $probe['note'],
    ];
}

/**
 * @param array<string, mixed> $config
 * @param array<string, mixed>|null $serverVars
 * @param callable(string): (int|array{status: int|null, body?: string})|null $httpProber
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
        $code = (string) ($check['error_code'] ?? 'STORAGE_UNSAFE');
        throw new ApiException(
            'Refusing to start API: ' . (string) ($check['note'] ?? 'unsafe SQLite storage configuration.'),
            503,
            $code
        );
    }
}

function meetdx_open_db(string $dbPath, ?string $ownerInstanceId = null): PDO
{
    if (meetdx_is_migrated_sentinel($dbPath)) {
        throw new ApiException(
            'This legacy SQLite path has been migrated to isolated storage and retired.',
            503,
            'DB_MIGRATED'
        );
    }

    $dir = dirname($dbPath);
    $parentBackupRoot = dirname($dir) . DIRECTORY_SEPARATOR . '_legacy_backups';
    $pendingErr = meetdx_check_pending_migration_state($dir, $parentBackupRoot, $dbPath);
    if ($pendingErr !== null) {
        throw new ApiException(
            'Refusing to open SQLite DB: ' . (string) ($pendingErr['error'] ?? 'incomplete/corrupt migration state'),
            503,
            'MIGRATION_FAILED'
        );
    }
    $initErr = meetdx_check_db_initialized_integrity($dbPath, $dir, $ownerInstanceId);
    if ($initErr !== null) {
        throw new ApiException(
            'Refusing to open SQLite DB: ' . $initErr['error'],
            503,
            $initErr['error_code']
        );
    }
    if (!is_dir($dir)) {
        if (!mkdir($dir, 0750, true) && !is_dir($dir)) {
            throw new RuntimeException('Failed to create data directory: ' . $dir);
        }
    }

    // P2-01 (v0.2.32): Serialize first-time DB creation & owner claim across concurrent PHP workers
    // while keeping normal already-initialized opens lock-free on the fast path.
    $initLockFp = null;
    $hasOwner = $ownerInstanceId !== null && $ownerInstanceId !== '';
    $markerPath = $hasOwner ? meetdx_db_initialized_marker_path($dbPath) : null;
    if ($hasOwner && $markerPath !== null && !is_file($markerPath)) {
        $canonicalKey = meetdx_canonicalize_path($dbPath);
        if (DIRECTORY_SEPARATOR === '\\') {
            $canonicalKey = strtolower($canonicalKey);
        }
        $initLockPath = rtrim(sys_get_temp_dir(), '/\\')
            . DIRECTORY_SEPARATOR
            . 'meetdx_db_init_' . substr(hash('sha256', $canonicalKey), 0, 16) . '.lock';
        $fp = @fopen($initLockPath, 'c+');
        if ($fp !== false) {
            if (flock($fp, LOCK_EX)) {
                $initLockFp = $fp;
            } else {
                fclose($fp);
            }
        }
    }

    try {
        // Re-check marker under init lock in case another worker just completed initialization!
        if ($initLockFp !== null) {
            clearstatcache(true);
            $recheckErr = meetdx_check_db_initialized_integrity($dbPath, $dir, $ownerInstanceId);
            if ($recheckErr !== null) {
                throw new ApiException(
                    'Refusing to open SQLite DB: ' . $recheckErr['error'],
                    503,
                    $recheckErr['error_code']
                );
            }
        }

        $pdo = new PDO('sqlite:' . $dbPath, null, null, [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES   => false,
            PDO::ATTR_TIMEOUT            => 5,
        ]);

        // Set busy_timeout FIRST before WAL switch so concurrent opens never hit immediate SQLITE_BUSY!
        $pdo->exec('PRAGMA busy_timeout = 5000;');

        // Switch to WAL mode with retry if a sibling process is simultaneously initializing page 1
        for ($walAttempt = 0; $walAttempt < 10; $walAttempt++) {
            try {
                $jmStmt = $pdo->query('PRAGMA journal_mode;');
                $curMode = $jmStmt !== false ? strtolower((string) $jmStmt->fetchColumn()) : '';
                if ($jmStmt !== false) {
                    $jmStmt->closeCursor();
                }
                if ($curMode !== 'wal') {
                    $pdo->exec('PRAGMA journal_mode = WAL;');
                }
                break;
            } catch (PDOException $walErr) {
                if ($walAttempt === 9 || stripos($walErr->getMessage(), 'locked') === false) {
                    throw $walErr;
                }
                usleep(25_000);
            }
        }

        $pdo->exec('PRAGMA synchronous = NORMAL;');
        $pdo->exec('PRAGMA foreign_keys = ON;');
        $pdo->exec('PRAGMA temp_store = MEMORY;');

        if ($hasOwner) {
            // P2-04 (v0.2.33): Read-only fast path for already-initialized DBs (ZERO write lock!).
            // In SQLite WAL mode, SELECT runs concurrently even while another worker holds BEGIN IMMEDIATE.
            $actualOwnerStr = '';
            try {
                $fastStmt = $pdo->query("SELECT value FROM meta WHERE key = 'owner_instance_id'");
                $fastOwner = $fastStmt !== false ? $fastStmt->fetchColumn() : false;
                if ($fastStmt !== false) {
                    $fastStmt->closeCursor();
                }
                $actualOwnerStr = is_string($fastOwner) ? trim($fastOwner) : '';
            } catch (PDOException) {
                // `meta` table does not exist yet on a brand-new DB -> fall through to atomic init
                $actualOwnerStr = '';
            }

            if ($actualOwnerStr === '') {
                // First-time initialization only: atomically create `meta`, claim owner, and re-verify
                $pdo->exec('BEGIN IMMEDIATE;');
                try {
                    $pdo->exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
                    $stmt = $pdo->prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('owner_instance_id', :owner)");
                    $stmt->execute([':owner' => $ownerInstanceId]);

                    $ownerStmt = $pdo->query("SELECT value FROM meta WHERE key = 'owner_instance_id'");
                    $actualOwner = $ownerStmt !== false ? $ownerStmt->fetchColumn() : false;
                    if ($ownerStmt !== false) {
                        $ownerStmt->closeCursor();
                    }
                    $actualOwnerStr = is_string($actualOwner) ? trim($actualOwner) : '';
                    $pdo->exec('COMMIT;');
                } catch (Throwable $txErr) {
                    try {
                        $pdo->exec('ROLLBACK;');
                    } catch (Throwable) {
                        // ignore
                    }
                    $pdo = null;
                    throw $txErr;
                }
            }

            if ($actualOwnerStr !== $ownerInstanceId) {
                $pdo = null;
                throw new ApiException(
                    sprintf(
                        'Refusing to open SQLite DB: internal owner_instance_id "%s" does not match "%s".',
                        $actualOwnerStr,
                        $ownerInstanceId
                    ),
                    503,
                    'DB_MISMATCH'
                );
            }
            if ($markerPath === null || !is_file($markerPath)) {
                meetdx_write_db_initialized_marker($dbPath, $ownerInstanceId);
            }
        }

        return $pdo;
    } finally {
        if ($initLockFp !== null) {
            flock($initLockFp, LOCK_UN);
            fclose($initLockFp);
        }
    }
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
    header('Access-Control-Allow-Headers: Content-Type, Authorization, X-MeetDX-Token, X-MeetDX-Admin-Secret, X-MeetDX-Setup-Token');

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

function meetdx_extract_admin_secret(): string
{
    $hdr = $_SERVER['HTTP_X_MEETDX_ADMIN_SECRET'] ?? '';
    if (is_string($hdr) && trim($hdr) !== '') {
        return trim($hdr);
    }
    return '';
}

function meetdx_extract_setup_token(): string
{
    $hdr = $_SERVER['HTTP_X_MEETDX_SETUP_TOKEN'] ?? '';
    if (is_string($hdr) && trim($hdr) !== '') {
        return trim($hdr);
    }
    return '';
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
        $payload = array_merge($e->extra, [
            'ok'      => false,
            'error'   => $e->errorCode,
            'message' => $e->getMessage(),
        ]);
        meetdx_json_response($payload, $e->statusCode);
    }

    error_log('[MeetDX API Error] ' . $e->getMessage());
    meetdx_json_response([
        'ok'      => false,
        'error'   => 'INTERNAL_ERROR',
        'message' => 'Internal server error',
    ], 500);
}
