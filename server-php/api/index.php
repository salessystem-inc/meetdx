<?php
declare(strict_types=1);

require_once __DIR__ . '/bootstrap.php';

try {
    $config = meetdx_load_config();
    meetdx_apply_http_headers($config);

    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    $action = (string) ($_GET['action'] ?? 'health');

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
            $meetingOpts = is_array($body['meeting_options'] ?? null) ? $body['meeting_options'] : [];
            foreach (['waiting_room_enabled', 'mute_on_entry', 'screen_share_permission', 'chat_permission', 'camera_permission', 'self_unmute_allowed', 'require_meeting_control_protocol', 'recording_permission', 'annotation_permission'] as $optKey) {
                if (array_key_exists($optKey, $body) && !array_key_exists($optKey, $meetingOpts)) {
                    $meetingOpts[$optKey] = $body[$optKey];
                }
            }
            $res = $service->createRoom(
                title: (string) ($body['title'] ?? ''),
                passcode: isset($body['passcode']) ? (string) $body['passcode'] : null,
                maxPeers: isset($body['max_peers']) ? (int) $body['max_peers'] : null,
                customRoomId: isset($body['room_id']) ? (string) $body['room_id'] : null,
                now: null,
                meetingOptions: $meetingOpts !== [] ? $meetingOpts : null
            );
            meetdx_json_response($res, 201);

        case 'join_room':
        case 'request_join':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $limiter->enforce('join_room', 80, 300);
            $body = meetdx_read_json_body();
            $res = $service->joinRoom(
                roomId: (string) ($body['room_id'] ?? ''),
                displayName: (string) ($body['display_name'] ?? ''),
                passcode: isset($body['passcode']) ? (string) $body['passcode'] : null,
                hostSecret: isset($body['host_secret']) ? (string) $body['host_secret'] : null,
                now: null,
                clientCapabilities: is_array($body['client_capabilities'] ?? null) ? $body['client_capabilities'] : null,
                recoveryIdempotencyKey: isset($body['recovery_idempotency_key']) ? (string) $body['recovery_idempotency_key'] : null
            );
            meetdx_json_response($res);

        case 'waiting_status':
            if ($method !== 'GET') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $res = $service->waitingStatus(
                roomId: (string) ($_GET['room_id'] ?? ''),
                requestId: (string) ($_GET['request_id'] ?? ''),
                waitingToken: meetdx_extract_bearer_token()
            );
            meetdx_json_response($res);

        case 'cancel_join':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body();
            $res = $service->cancelJoin(
                roomId: (string) ($body['room_id'] ?? ''),
                requestId: (string) ($body['request_id'] ?? ''),
                waitingToken: meetdx_extract_bearer_token()
            );
            meetdx_json_response($res);

        case 'ack_waiting_handoff':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body();
            $res = $service->ackWaitingHandoff(
                roomId: (string) ($body['room_id'] ?? ''),
                requestId: (string) ($body['request_id'] ?? ''),
                waitingToken: meetdx_extract_bearer_token()
            );
            meetdx_json_response($res);

        case 'redeem_admission':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $limiter->enforce('redeem_admission', 80, 300);
            $body = meetdx_read_json_body();
            $res = $service->redeemAdmission(
                roomId: (string) ($body['room_id'] ?? ''),
                requestId: (string) ($body['request_id'] ?? ''),
                waitingToken: meetdx_extract_bearer_token(),
                now: null,
                idempotencyKey: isset($body['idempotency_key']) ? (string) $body['idempotency_key'] : null,
                clientCapabilities: is_array($body['client_capabilities'] ?? null) ? $body['client_capabilities'] : null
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
                token: meetdx_extract_bearer_token(),
                now: null,
                transferToPeerId: isset($body['transfer_to_peer_id']) ? (string) $body['transfer_to_peer_id'] : null
            );
            meetdx_json_response($res);

        case 'get_meeting_policy':
            if ($method !== 'GET') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $res = $service->getMeetingPolicy(
                roomId: (string) ($_GET['room_id'] ?? ''),
                peerId: (string) ($_GET['peer_id'] ?? ''),
                token: meetdx_extract_bearer_token()
            );
            meetdx_json_response($res);

        case 'room_control':
        case 'list_waiting':
        case 'approve_join':
        case 'reject_join':
        case 'update_meeting_policy':
        case 'update_peer_permissions':
        case 'assign_cohost':
        case 'revoke_cohost':
        case 'transfer_host':
        case 'end_meeting':
        case 'mute_all':
        case 'move_to_waiting_room':
            if ($method !== 'POST') {
                throw new ApiException('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
            }
            $body = meetdx_read_json_body();
            $cmd = $action === 'room_control' ? (string) ($body['command'] ?? '') : $action;
            $res = $service->roomControl(
                roomId: (string) ($body['room_id'] ?? ''),
                peerId: (string) ($body['peer_id'] ?? ''),
                token: meetdx_extract_bearer_token(),
                command: $cmd,
                targetPeerId: isset($body['target_peer_id']) ? (string) $body['target_peer_id'] : null,
                now: null,
                params: $body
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
