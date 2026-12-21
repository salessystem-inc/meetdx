<?php
declare(strict_types=1);

final class RateLimiter
{
    public function __construct(private readonly PDO $pdo)
    {
        $this->pdo->exec(<<<'SQL'
            CREATE TABLE IF NOT EXISTS rate_limits (
                bucket_key TEXT PRIMARY KEY,
                window_start INTEGER NOT NULL,
                count INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_rate_limits_window
                ON rate_limits(window_start);
        SQL);
    }

    public function enforce(
        string $scope,
        int $maxRequests,
        int $windowSec,
        ?string $clientIp = null,
        ?int $now = null
    ): void {
        $now ??= time();
        $ip = $clientIp ?? (string) ($_SERVER['REMOTE_ADDR'] ?? '0.0.0.0');
        $key = hash('sha256', $scope . '|' . $ip);

        $this->pdo->exec('BEGIN IMMEDIATE');
        try {
            $stmt = $this->pdo->prepare(
                'SELECT window_start, count FROM rate_limits WHERE bucket_key = :k'
            );
            $stmt->execute([':k' => $key]);
            $row = $stmt->fetch();
            $stmt->closeCursor();

            if ($row === false || ($now - (int) $row['window_start']) >= $windowSec) {
                $up = $this->pdo->prepare(<<<'SQL'
                    INSERT INTO rate_limits (bucket_key, window_start, count)
                    VALUES (:k, :w, 1)
                    ON CONFLICT(bucket_key) DO UPDATE SET window_start = excluded.window_start, count = 1
                SQL);
                $up->execute([':k' => $key, ':w' => $now]);
                $this->pdo->exec('COMMIT');
                return;
            }

            $nextCount = ((int) $row['count']) + 1;
            if ($nextCount > $maxRequests) {
                $this->pdo->exec('ROLLBACK');
                throw new ApiException(
                    'Too many requests. Please wait a moment and try again.',
                    429,
                    'RATE_LIMITED'
                );
            }

            $upd = $this->pdo->prepare(
                'UPDATE rate_limits SET count = :c WHERE bucket_key = :k'
            );
            $upd->execute([':c' => $nextCount, ':k' => $key]);

            if (($now % 50) === 0) {
                $clean = $this->pdo->prepare('DELETE FROM rate_limits WHERE window_start < :cut');
                $clean->execute([':cut' => $now - max(3600, $windowSec * 2)]);
            }

            $this->pdo->exec('COMMIT');
        } catch (Throwable $e) {
            try {
                $this->pdo->exec('ROLLBACK');
            } catch (Throwable) {
                // ignore
            }
            throw $e;
        }
    }
}
