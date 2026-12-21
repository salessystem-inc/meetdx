<?php
declare(strict_types=1);

return [
    // 'auto' prefers an outside-webroot directory (dirname(__DIR__) . '/meetdx-data/meetdx.sqlite')
    // and falls back to __DIR__ . '/data/meetdx.sqlite' only when the parent is not writable
    // (such as shared hosting with open_basedir) and allow_public_data_dir is true.
    'db_path'               => 'auto',
    'allow_public_data_dir' => true,
    // Set to true only after applying nginx.meetdx.conf.example when running behind standalone Nginx
    'nginx_protected'       => false,

    'cors_origin' => '*',

    'cleanup_interval_sec' => 15,
    'peer_timeout_sec'     => 45,
    'signal_ttl_sec'       => 120,
    'room_idle_ttl_sec'    => 86400,

    'default_max_peers'    => 8,
    'max_peers_limit'      => 32,
    'max_signal_bytes'     => 65536,

    // P2-06: Signaling abuse protection (generous enough for normal ICE + screen share bursts)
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
