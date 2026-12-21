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
 * Resolves a stable, installation-specific identifier so multiple MeetDX installs
 * under the same webroot never share one SQLite DB.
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
 * Reads optional `owner_instance_id` recorded in an existing SQLite DB's `meta` table.
 */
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
 * Collects row counts for core MeetDX tables to verify migration completeness.
 * @return array<string, int>
 */
function meetdx_collect_db_table_counts(PDO $pdo): array
{
    $counts = [];
    foreach (['rooms', 'peers', 'signals', 'meta'] as $table) {
        $chk = $pdo->query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='{$table}'");
        $exists = $chk !== false && $chk->fetchColumn() !== false;
        if ($chk !== false) {
            $chk->closeCursor();
        }
        if ($exists) {
            $cStmt = $pdo->query("SELECT COUNT(*) FROM {$table}");
            $counts[$table] = $cStmt !== false ? (int) $cStmt->fetchColumn() : 0;
            if ($cStmt !== false) {
                $cStmt->closeCursor();
            }
        }
    }
    return $counts;
}

/**
 * P1-02: Safe, exclusively locked, integrity-verified SQLite migration with non-public backup
 * and full rollback guarantee. Uses SQLite VACUUM INTO (or verified TRUNCATE checkpoint fallback),
 * verifies PRAGMA integrity_check === 'ok' and table row counts, commits atomically, and archives
 * the original DB into `$backupRoot` outside webroot instead of deleting without backup.
 *
 * @param callable(string): void|null $beforeCommitHook Optional hook for testing failure/rollback
 * @return array{migrated: bool, status: string, from: string|null, backup: string|null, error: string|null}
 */
function meetdx_migrate_legacy_sqlite(
    string $sourcePath,
    string $targetPath,
    string $backupRoot,
    string $ownerInstanceId,
    ?callable $beforeCommitHook = null
): array {
    $resultBase = [
        'migrated' => false,
        'status'   => 'none',
        'from'     => null,
        'backup'   => null,
        'error'    => null,
    ];

    if (!is_file($sourcePath) || is_file($targetPath)) {
        return $resultBase;
    }

    if (!extension_loaded('pdo_sqlite')) {
        return [
            'migrated' => false,
            'status'   => 'failed',
            'from'     => $sourcePath,
            'backup'   => null,
            'error'    => 'PDO SQLite extension is required for safe DB migration.',
        ];
    }

    $targetDir = dirname($targetPath);
    if (!is_dir($targetDir) && !@mkdir($targetDir, 0750, true) && !is_dir($targetDir)) {
        return [
            'migrated' => false,
            'status'   => 'failed',
            'from'     => $sourcePath,
            'backup'   => null,
            'error'    => 'Failed to create target instance directory: ' . $targetDir,
        ];
    }

    if (!is_dir($backupRoot) && !@mkdir($backupRoot, 0750, true) && !is_dir($backupRoot)) {
        return [
            'migrated' => false,
            'status'   => 'failed',
            'from'     => $sourcePath,
            'backup'   => null,
            'error'    => 'Failed to create non-public migration backup directory: ' . $backupRoot,
        ];
    }

    // Step 1: Acquire cross-process exclusive file lock
    $lockPath = $backupRoot . DIRECTORY_SEPARATOR . '.migration.lock';
    $lockFp = @fopen($lockPath, 'c+');
    if ($lockFp === false) {
        return [
            'migrated' => false,
            'status'   => 'failed',
            'from'     => $sourcePath,
            'backup'   => null,
            'error'    => 'Failed to open migration lock file.',
        ];
    }

    if (!flock($lockFp, LOCK_EX)) {
        fclose($lockFp);
        return [
            'migrated' => false,
            'status'   => 'failed',
            'from'     => $sourcePath,
            'backup'   => null,
            'error'    => 'Failed to acquire exclusive migration lock.',
        ];
    }

    $tmpTarget = $targetPath . '.migrating.' . bin2hex(random_bytes(6));
    $backupDir = null;

    try {
        clearstatcache(true);
        // Double-check after acquiring lock: another PHP process may have completed migration
        if (is_file($targetPath)) {
            return [
                'migrated' => false,
                'status'   => 'already_migrated',
                'from'     => null,
                'backup'   => null,
                'error'    => null,
            ];
        }
        if (!is_file($sourcePath)) {
            return $resultBase;
        }

        // Step 2: Open source DB, inspect integrity & row counts, produce consistent snapshot via VACUUM INTO
        $srcPdo = new PDO('sqlite:' . $sourcePath, null, null, [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
        $srcPdo->exec('PRAGMA busy_timeout = 5000;');

        $srcIntegrityStmt = $srcPdo->query('PRAGMA integrity_check;');
        $srcIntegrity = $srcIntegrityStmt !== false ? strtolower((string) $srcIntegrityStmt->fetchColumn()) : '';
        if ($srcIntegrityStmt !== false) {
            $srcIntegrityStmt->closeCursor();
        }
        if ($srcIntegrity !== 'ok') {
            throw new RuntimeException('Source SQLite integrity_check failed: ' . $srcIntegrity);
        }

        $sourceCounts = meetdx_collect_db_table_counts($srcPdo);

        // Prefer atomic SQLite VACUUM INTO (includes all WAL frames into one clean snapshot file)
        $vacuumOk = false;
        try {
            $quotedTmp = $srcPdo->quote($tmpTarget);
            $srcPdo->exec('VACUUM INTO ' . $quotedTmp);
            $vacuumOk = is_file($tmpTarget) && filesize($tmpTarget) > 0;
        } catch (Throwable) {
            $vacuumOk = false;
        }

        if (!$vacuumOk) {
            if (is_file($tmpTarget)) {
                @unlink($tmpTarget);
            }
            // Fallback: require complete TRUNCATE WAL checkpoint (busy=0 and log==checkpointed)
            $cpStmt = $srcPdo->query('PRAGMA wal_checkpoint(TRUNCATE);');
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
            $srcPdo = null;

            if (!@copy($sourcePath, $tmpTarget)) {
                throw new RuntimeException('Failed to copy source SQLite file.');
            }
            if (filesize($tmpTarget) !== filesize($sourcePath)) {
                throw new RuntimeException('Copied SQLite file size mismatch.');
            }
        } else {
            // Also flush source WAL cleanly before archiving
            try {
                $cpStmt = $srcPdo->query('PRAGMA wal_checkpoint(TRUNCATE);');
                if ($cpStmt !== false) {
                    $cpStmt->fetchAll();
                    $cpStmt->closeCursor();
                }
            } catch (Throwable) {
                // Source snapshot in $tmpTarget is already complete from VACUUM INTO
            }
            $srcPdo = null;
        }

        // Step 3: Verify migrated snapshot integrity + row counts + stamp owner_instance_id
        $dstPdo = new PDO('sqlite:' . $tmpTarget, null, null, [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
        $dstPdo->exec('PRAGMA busy_timeout = 5000;');
        $dstIntegrityStmt = $dstPdo->query('PRAGMA integrity_check;');
        $dstIntegrity = $dstIntegrityStmt !== false ? strtolower((string) $dstIntegrityStmt->fetchColumn()) : '';
        if ($dstIntegrityStmt !== false) {
            $dstIntegrityStmt->closeCursor();
        }
        if ($dstIntegrity !== 'ok') {
            $dstPdo = null;
            throw new RuntimeException('Migrated SQLite integrity_check failed: ' . $dstIntegrity);
        }

        $targetCounts = meetdx_collect_db_table_counts($dstPdo);
        foreach ($sourceCounts as $tbl => $expectedCount) {
            if (($targetCounts[$tbl] ?? -1) !== $expectedCount) {
                $dstPdo = null;
                throw new RuntimeException(sprintf(
                    'Row count mismatch after migration on table %s (source=%d, target=%d).',
                    $tbl,
                    $expectedCount,
                    $targetCounts[$tbl] ?? -1
                ));
            }
        }

        // Stamp owner_instance_id in meta table so future upgrades know ownership unambiguously
        $dstPdo->exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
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
        // Clean up temp sidecar files created during verification before rename
        foreach (['-wal', '-shm'] as $suffix) {
            if (is_file($tmpTarget . $suffix)) {
                @unlink($tmpTarget . $suffix);
            }
        }

        // Step 4: Create verified non-public backup of original source DB BEFORE switching
        $backupDir = $backupRoot . DIRECTORY_SEPARATOR . 'backup_' . date('Ymd_His') . '_' . bin2hex(random_bytes(4));
        if (!@mkdir($backupDir, 0750, true) && !is_dir($backupDir)) {
            throw new RuntimeException('Failed to create legacy backup subdirectory.');
        }
        $backupMain = $backupDir . DIRECTORY_SEPARATOR . basename($sourcePath);
        if (!@copy($sourcePath, $backupMain) || filesize($backupMain) !== filesize($sourcePath)) {
            throw new RuntimeException('Failed to create verified backup of legacy SQLite file.');
        }
        foreach (['-wal', '-shm'] as $suffix) {
            $srcSide = $sourcePath . $suffix;
            if (is_file($srcSide)) {
                $bakSide = $backupMain . $suffix;
                if (!@copy($srcSide, $bakSide)) {
                    throw new RuntimeException('Failed to back up legacy SQLite sidecar ' . $suffix);
                }
            }
        }

        if ($beforeCommitHook !== null) {
            $beforeCommitHook($tmpTarget);
        }

        // Step 5: Atomically promote verified snapshot to targetPath
        if (!@rename($tmpTarget, $targetPath)) {
            throw new RuntimeException('Failed to atomically commit migrated SQLite file.');
        }

        // Step 6: Remove original source (and its sidecars) only AFTER both target & backup are verified
        foreach (['', '-wal', '-shm'] as $suffix) {
            $orig = $sourcePath . $suffix;
            if (is_file($orig) && !@unlink($orig)) {
                @rename($orig, $orig . '.migrated.' . time());
            }
        }

        return [
            'migrated' => true,
            'status'   => 'migrated',
            'from'     => $sourcePath,
            'backup'   => $backupMain,
            'error'    => null,
        ];
    } catch (Throwable $e) {
        // Rollback: remove partial temp target and partial backup; NEVER touch original $sourcePath
        foreach (['', '-wal', '-shm'] as $suffix) {
            if (is_file($tmpTarget . $suffix)) {
                @unlink($tmpTarget . $suffix);
            }
        }
        if ($backupDir !== null && is_dir($backupDir)) {
            foreach (@scandir($backupDir) ?: [] as $f) {
                if ($f !== '.' && $f !== '..') {
                    @unlink($backupDir . DIRECTORY_SEPARATOR . $f);
                }
            }
            @rmdir($backupDir);
        }

        return [
            'migrated' => false,
            'status'   => 'failed',
            'from'     => $sourcePath,
            'backup'   => null,
            'error'    => $e->getMessage(),
        ];
    } finally {
        flock($lockFp, LOCK_UN);
        fclose($lockFp);
    }
}

/**
 * Resolves SQLite DB path with per-instance isolation outside DOCUMENT_ROOT.
 * P1-01: Never auto-migrates an unowned shared v0.2.8 DB (`meetdx-data/meetdx.sqlite`) on first access.
 *
 * @param array<string, mixed> $config
 * @return array{path: string, outside_webroot: bool, mode: string, instance_id: string, migration: array{migrated: bool, status: string, from: string|null, backup: string|null, error: string|null}}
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
    $noMigration = ['migrated' => false, 'status' => 'none', 'from' => null, 'backup' => null, 'error' => null];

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
            $migration = $noMigration;

            if (!is_file($targetPath)) {
                // Case A: This installation's own legacy v0.2.7 DB (<installDir>/data/meetdx.sqlite) -> unambiguous owner
                $legacyPublicDb = $installDir . DIRECTORY_SEPARATOR . 'data' . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
                if (is_file($legacyPublicDb)) {
                    $migration = meetdx_migrate_legacy_sqlite(
                        $legacyPublicDb,
                        $targetPath,
                        $backupRoot,
                        $resolvedInstanceId
                    );
                } else {
                    // Case B: Legacy shared v0.2.8 DB (<outsideRoot>/meetdx.sqlite) -> NEVER guess owner on first access!
                    $legacySharedDb = $outsideRoot . DIRECTORY_SEPARATOR . 'meetdx.sqlite';
                    if (is_file($legacySharedDb)) {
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
                                'migrated' => false,
                                'status'   => 'ambiguous_shared_db',
                                'from'     => $legacySharedDb,
                                'backup'   => null,
                                'error'    => sprintf(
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

/**
 * Validates admin-configured `trusted_base_url` to prevent Host-header spoofing and SSRF (P1-03).
 * Only accepts `https://...` (or `http://127.0.0.1` / `http://localhost` for local testing),
 * with no credentials, query string, or fragment.
 */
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
 * Performs a live HTTP GET probe with strict TLS verification against non-sensitive temporary
 * `.sqlite`, `.sqlite-wal`, and `.sqlite-shm` files using ONLY admin-configured `trusted_base_url`.
 * Caches successful verification keyed on URL + .htaccess hashes to avoid per-request worker exhaustion.
 *
 * @param array<string, mixed> $config
 * @param callable(string): int|null $httpProber Optional callback returning HTTP status for tests
 * @return array{verified: bool, cached: bool, statuses: array<string, int|null>, note: string}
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
            'verified' => false,
            'cached'   => false,
            'statuses' => [],
            'note'     => 'Public data/ requires an explicit admin-configured trusted_base_url (https://...) in config.php; incoming Host headers are never trusted (SSRF protection).',
        ];
    }

    if (!is_dir($dataDir) && !@mkdir($dataDir, 0750, true) && !is_dir($dataDir)) {
        return [
            'verified' => false,
            'cached'   => false,
            'statuses' => [],
            'note'     => 'Unable to create data directory for HTTP access probe.',
        ];
    }

    $normDataDir = meetdx_canonicalize_path($dataDir);
    $normInstall = meetdx_canonicalize_path($installDir);
    if (!meetdx_is_path_inside($normDataDir, $normInstall)) {
        return [
            'verified' => false,
            'cached'   => false,
            'statuses' => [],
            'note'     => 'Public data directory must reside inside MeetDX install directory.',
        ];
    }

    $relFromInstall = ltrim(substr($normDataDir, strlen($normInstall)), '/');
    $baseProbeUrl = $trustedBase . ($relFromInstall !== '' ? '/' . $relFromInstall : '');

    // Compute fingerprint of current config + .htaccess files for safe cache invalidation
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
                && (time() - (int) ($cached['verified_at'] ?? 0)) < $cacheTtl
            ) {
                return [
                    'verified' => true,
                    'cached'   => true,
                    'statuses' => is_array($cached['statuses'] ?? null) ? $cached['statuses'] : [],
                    'note'     => 'Verified HTTP denial (cached; invalidated automatically on .htaccess/config change).',
                ];
            }
        }
    }

    $token = bin2hex(random_bytes(6));
    $extensions = ['.sqlite', '.sqlite-wal', '.sqlite-shm'];
    $probeFiles = [];
    $statuses = [];

    try {
        foreach ($extensions as $ext) {
            $fname = 'meetdx_access_probe_' . $token . $ext;
            $fpath = $dataDir . DIRECTORY_SEPARATOR . $fname;
            if (@file_put_contents($fpath, "meetdx-non-sensitive-access-probe\n") === false) {
                return [
                    'verified' => false,
                    'cached'   => false,
                    'statuses' => $statuses,
                    'note'     => 'Unable to write non-sensitive probe file in data/.',
                ];
            }
            $probeFiles[] = $fpath;

            $probeUrl = $baseProbeUrl . '/' . $fname;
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
                            // P1-03: Strict TLS certificate verification enabled
                            CURLOPT_SSL_VERIFYPEER => true,
                            CURLOPT_SSL_VERIFYHOST => 2,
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
                            'verify_peer'      => true,
                            'verify_peer_name' => true,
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

            $statuses[$ext] = $status;
            $denied = in_array($status, [401, 403, 404, 410], true);
            if (!$denied) {
                $msg = $status === 200
                    ? sprintf('CRITICAL: Web server served probe %s file with HTTP 200!', $ext)
                    : sprintf('Could not verify HTTP denial for %s (status=%s); failing closed.', $ext, var_export($status, true));
                return [
                    'verified' => false,
                    'cached'   => false,
                    'statuses' => $statuses,
                    'note'     => $msg,
                ];
            }
        }

        if ($cacheTtl > 0 && $httpProber === null) {
            @file_put_contents(
                $cachePath,
                json_encode([
                    'fingerprint' => $fingerprint,
                    'verified'    => true,
                    'verified_at' => time(),
                    'statuses'    => $statuses,
                ]),
                LOCK_EX
            );
        }

        return [
            'verified' => true,
            'cached'   => false,
            'statuses' => $statuses,
            'note'     => 'Verified HTTP denial on .sqlite, .sqlite-wal, and .sqlite-shm via trusted_base_url.',
        ];
    } finally {
        foreach ($probeFiles as $pf) {
            @unlink($pf);
        }
    }
}

/**
 * Strict fail-closed storage & migration readiness check.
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

    // P1-01 / P1-02: Fail closed immediately if DB migration failed or legacy shared DB ownership is ambiguous
    $migration = is_array($config['_db_migration'] ?? null) ? $config['_db_migration'] : [];
    if (!empty($migration['error'])) {
        $status = (string) ($migration['status'] ?? 'failed');
        return [
            'ok'                  => false,
            'outside_webroot'     => !meetdx_is_path_inside($dbPath, $publicRoot),
            'public_web_root'     => $publicRoot,
            'instance_id'         => (string) ($config['instance_id'] ?? ''),
            'mode'                => (string) ($config['_db_storage_mode'] ?? 'outside_webroot'),
            'migration_status'    => $status,
            'error_code'          => $status === 'ambiguous_shared_db' ? 'MIGRATION_REQUIRED' : 'MIGRATION_FAILED',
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

    // P1-03: Probe .sqlite, .sqlite-wal, .sqlite-shm via admin-configured trusted_base_url (never HTTP_HOST)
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
        'http_probe_verified' => $probe['verified'],
        'http_probe_cached'   => $probe['cached'],
        'http_probe_statuses' => $probe['statuses'],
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

    if ($ownerInstanceId !== null && $ownerInstanceId !== '') {
        $pdo->exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
        $stmt = $pdo->prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('owner_instance_id', :owner)");
        $stmt->execute([':owner' => $ownerInstanceId]);
    }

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
