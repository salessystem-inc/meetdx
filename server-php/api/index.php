<?php
declare(strict_types=1);

require_once __DIR__ . '/bootstrap.php';

try {
    $config = meetdx_load_config();
    meetdx_apply_http_headers($config);

    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    $action = (string) ($_GET['action'] ?? 'health');

    // P1-02: Non-DB origin ownership probe used by public data/ HTTP verification
    if ($action === 'origin_probe') {
        meetdx_handle_origin_probe($config);
    }

    meetdx_enforce_storage_protection($config);
    $pdo     = meetdx_open_db((string) $config['db_path'], (string) ($config['instance_id'] ?? ''));
    $service = new SignalingService($pdo, $config);
    $limiter = new RateLimiter($pdo);

    switch ($action) {
        case 'health':
            meetdx_json_response($service->health());

        case 'room_info':
            if ($method !== 'GET') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $roomId = (string) ($_GET['room_id'] ?? '');
            meetdx_json_response($service->getRoomInfo($roomId));

        case 'create_room':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $limiter->enforce('create_room', 20, 600);
            $body = meetdx_read_json_body();
            $res = $service->createRoom(
                title: (string) ($body['title'] ?? ''),
                passcode: isset($body['passcode']) ? (string) $body['passcode'] : null,
                maxPeers: isset($body['max_peers']) ? (int) $body['max_peers'] : null,
                customRoomId: isset($body['room_id']) ? (string) $body['room_id'] : null
            );
            meetdx_json_response($res, 201);

        case 'join_room':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $limiter->enforce('join_room', 40, 300);
            $body = meetdx_read_json_body();
            $res = $service->joinRoom(
                roomId: (string) ($body['room_id'] ?? ''),
                displayName: (string) ($body['display_name'] ?? ''),
                passcode: isset($body['passcode']) ? (string) $body['passcode'] : null,
                hostSecret: isset($body['host_secret']) ? (string) $body['host_secret'] : null
            );
            meetdx_json_response($res);

        case 'leave_room':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body();
            $res = $service->leaveRoom(
                roomId: (string) ($body['room_id'] ?? ''),
                peerId: (string) ($body['peer_id'] ?? ''),
                token: meetdx_extract_bearer_token()
            );
            meetdx_json_response($res);

        case 'room_control':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body();
            $res = $service->roomControl(
                roomId: (string) ($body['room_id'] ?? ''),
                peerId: (string) ($body['peer_id'] ?? ''),
                token: meetdx_extract_bearer_token(),
                command: (string) ($body['command'] ?? ''),
                targetPeerId: isset($body['target_peer_id']) ? (string) $body['target_peer_id'] : null
            );
            meetdx_json_response($res);

        case 'get_network_config':
            if ($method !== 'GET') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            try {
                meetdx_json_response($service->getNetworkConfigPublic());
            } catch (ApiException $e) {
                if (in_array($e->errorCode, ['NETWORK_POLICY_CORRUPT', 'NETWORK_POLICY_IO_ERROR'], true)) {
                    $adminStatus = $service->getAdminStatusPublic();
                    meetdx_json_response(array_merge([
                        'ok'           => false,
                        'error'        => $e->errorCode,
                        'message'      => $e->getMessage(),
                        'policy_state' => $e->errorCode === 'NETWORK_POLICY_IO_ERROR' ? 'io_error' : 'corrupt',
                        'server_time'  => time(),
                    ], $adminStatus), $e->statusCode);
                }
                throw $e;
            }

        case 'save_network_config':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $limiter->enforce('save_network_config', 10, 300);
            $body = meetdx_read_json_body();
            meetdx_json_response(
                $service->saveNetworkConfig(
                    $body,
                    meetdx_extract_admin_secret(),
                    null,
                    meetdx_extract_setup_token()
                )
            );

        case 'refresh_ice':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            // Enterprise shared-NAT/VPN IP ceiling (300/5m); authenticated per-peer limit (20/5m) is enforced inside SignalingService.
            $limiter->enforce('refresh_ice', 300, 300);
            $body = meetdx_read_json_body();
            meetdx_json_response($service->refreshIceCredentials(
                roomId: (string) ($body['room_id'] ?? ''),
                peerId: (string) ($body['peer_id'] ?? ''),
                token: meetdx_extract_bearer_token()
            ));

        default:
            throw new ApiException('Unknown action', 404, 'UNKNOWN_ACTION');
    }
} catch (Throwable $e) {
    meetdx_handle_exception($e);
}
