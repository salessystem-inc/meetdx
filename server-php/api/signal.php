<?php
declare(strict_types=1);

require_once __DIR__ . '/bootstrap.php';

try {
    $config = meetdx_load_config();
    meetdx_apply_http_headers($config);

    meetdx_enforce_storage_protection($config);
    $pdo     = meetdx_open_db((string) $config['db_path'], (string) ($config['instance_id'] ?? ''));
    $service = new SignalingService($pdo, $config);

    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    $action = (string) ($_GET['action'] ?? ($method === 'GET' ? 'poll' : 'send'));
    $token  = meetdx_extract_bearer_token();

    switch ($action) {
        case 'poll':
            if ($method !== 'GET') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $res = $service->pollSignals(
                roomId: (string) ($_GET['room_id'] ?? ''),
                peerId: (string) ($_GET['peer_id'] ?? ''),
                token: $token,
                afterId: (int) ($_GET['after_id'] ?? 0),
                ackId: (int) ($_GET['ack_id'] ?? 0)
            );
            meetdx_json_response($res);

        case 'send':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body((int) ($config['max_signal_bytes'] ?? 65536) + 4096);
            $payload = $body['payload'] ?? null;
            if (!is_array($payload)) {
                throw new ApiException('Signal payload must be a JSON object', 400, 'INVALID_PAYLOAD');
            }
            $res = $service->sendSignal(
                roomId: (string) ($body['room_id'] ?? ''),
                fromPeerId: (string) ($body['from_peer_id'] ?? ''),
                token: $token,
                toPeerId: (string) ($body['to_peer_id'] ?? ''),
                type: (string) ($body['type'] ?? ''),
                payload: $payload,
                clientSignalId: isset($body['client_signal_id']) ? (string) $body['client_signal_id'] : null
            );
            meetdx_json_response($res);

        case 'heartbeat':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body();
            $res = $service->heartbeat(
                roomId: (string) ($body['room_id'] ?? ''),
                peerId: (string) ($body['peer_id'] ?? ''),
                token: $token,
                afterId: (int) ($body['after_id'] ?? 0)
            );
            meetdx_json_response($res);

        default:
            throw new ApiException('Unknown action', 404, 'UNKNOWN_ACTION');
    }
} catch (Throwable $e) {
    meetdx_handle_exception($e);
}
