<?php
declare(strict_types=1);

return [
    // 'auto' resolves DOCUMENT_ROOT and isolates each MeetDX installation into
    // dirname(DOCUMENT_ROOT) . '/meetdx-data/<instance_id>/meetdx.sqlite'.
    // Public webroot fallback is DISABLED by default (fail-closed, P1-03).
    'db_path'                => 'auto',
    'document_root'          => '',
    'instance_id'            => '',

    // P1-01: Explicit administrator authorization required to adopt a legacy shared v0.2.8 DB
    // (dirname(DOCUMENT_ROOT) . '/meetdx-data/meetdx.sqlite'). Never auto-claimed on first access.
    'adopt_legacy_shared_db' => false,
    // Set to true on secondary/staging instances if a legacy shared DB exists for another instance
    // and this instance should start fresh without touching the legacy shared DB.
    'ignore_legacy_shared_db' => false,

    // P1-03: Public webroot fallback requires BOTH explicit opt-in AND an admin-configured
    // trusted_base_url (never derived from incoming request Host header) verified over TLS.
    'allow_public_data_dir'  => false,
    'trusted_base_url'       => '',
    'nginx_protected'        => false,
    'plesk_nginx_proxy'      => false,
    'http_probe_timeout_sec' => 2,
    'http_probe_cache_ttl_sec' => 300,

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

    // Admin password for editing network routing policy from the MeetDX UI.
    // Leave empty to configure an initial admin password from the UI on first save.
    // Set 'allow_ui_network_config' => false to lock network routing strictly to config.php.
    'allow_ui_network_config' => true,
    'admin_secret'            => '',

    // Communication routing mode:
    //   'standard' : Uses Google STUN by default (+ optional TURN)
    //   'private'  : No external/Google STUN; self-hosted STUN & TURN only
    //   'closed'   : Closed intranet mode (no external STUN; optional forced self-hosted TURN relay)
    'network_mode'     => 'standard',
    'force_turn_relay' => false,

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
