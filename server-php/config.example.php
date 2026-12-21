<?php
declare(strict_types=1);

return [
    // 'auto' resolves DOCUMENT_ROOT and isolates each MeetDX installation into
    // dirname(DOCUMENT_ROOT) . '/meetdx-data/<instance_id>/meetdx.sqlite'.
    // Public webroot fallback is DISABLED by default (fail-closed, P1-03).
    // Only set allow_public_data_dir => true if your hosting prevents writing outside
    // DOCUMENT_ROOT AND you have verified direct HTTP access to data/*.sqlite is denied (403/404).
    'db_path'               => 'auto',
    'document_root'         => '',
    'instance_id'           => '',
    'allow_public_data_dir' => false,
    // Set to true only after applying nginx.meetdx.conf.example on standalone Nginx
    // or Plesk Nginx reverse-proxy serving static files.
    'nginx_protected'       => false,
    'plesk_nginx_proxy'     => false,
    // Internal HTTP self-probe timeout (seconds) when verifying public data/ protection
    'http_probe_timeout_sec' => 2,

    'cors_origin' => '*',

    'cleanup_interval_sec' => 15,
    'peer_timeout_sec'     => 45,
    'signal_ttl_sec'       => 120,
    'room_idle_ttl_sec'    => 86400,

    'default_max_peers'    => 8,
    'max_peers_limit'      => 32,
    'max_signal_bytes'     => 65536,

    // Signaling abuse protection (generous enough for normal ICE + screen share bursts)
    'signal_rate_peer_max'         => 180,
    'signal_rate_peer_window_sec'  => 60,
    'signal_rate_room_max'         => 600,
    'signal_rate_room_window_sec'  => 60,
    'max_pending_signals_per_peer' => 100,
    'max_pending_signals_per_room' => 500,

    'poll_interval_ms'      => 400,
    'heartbeat_interval_ms' => 5000,

    'ice_servers' => [
        ['urls' => ['stun:stun.l.google.com:19302']],
    ],

    // Optional coturn TURN REST ephemeral HMAC-SHA1 credentials (UDP -> TCP -> TLS)
    'turn' => [
        'enabled'       => false,
        'urls'          => [
            'turn:turn.example.com:3478?transport=udp',
            'turn:turn.example.com:3478?transport=tcp',
            'turns:turn.example.com:5349?transport=tcp',
        ],
        'shared_secret' => '',
        'ttl_sec'       => 600,
    ],

    // Optional external SFU node for larger meetings
    'sfu' => [
        'enabled'  => false,
        'endpoint' => '',
    ],
];
