<?php
declare(strict_types=1);

return [
    'db_path' => __DIR__ . '/data/meetdx.sqlite',
    'cors_origin' => '*',

    'cleanup_interval_sec' => 15,
    'peer_timeout_sec'     => 45,
    'signal_ttl_sec'       => 120,
    'room_idle_ttl_sec'    => 86400,

    'default_max_peers'    => 8,
    'max_peers_limit'      => 32,
    'max_signal_bytes'     => 65536,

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
