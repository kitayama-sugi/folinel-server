"""Folinel 健康监控常量与默认阈值定义。"""

MIB = 1024 * 1024
GIB = 1024 * 1024 * 1024
SEVERITY_ORDER = {'ok': 0, 'warn': 1, 'crit': 2}

DEFAULT_THRESHOLDS = {
    'window_seconds': 300,
    'http_502_warn': 1,
    'http_502_crit': 5,
    'http_429_warn': 5,
    'http_429_crit': 50,
    'sse_ratio_warn': 0.80,
    'sse_ratio_crit': 0.90,
    'db_write_p95_warn_ms': 100.0,
    'db_write_p95_crit_ms': 500.0,
    'db_write_max_warn_ms': 500.0,
    'db_write_max_crit_ms': 1500.0,
    'db_write_slow_warn': 3,
    'db_write_slow_crit': 20,
    'caddy_rss_warn_mib': 600.0,
    'caddy_rss_crit_mib': 850.0,
    'disk_warn_percent': 75.0,
    'disk_crit_percent': 85.0,
    'wal_warn_mib': 256.0,
    'wal_crit_mib': 1024.0,
    'library_db_warn_gib': 20.0,
    'library_db_crit_gib': 50.0,
    'cooldown_seconds': 1800,
}

# 读取 Caddy 访问日志时最多回看末尾 16 MiB，避免突发流量下监控脚本自身占过多内存。
MAX_LOG_SCAN_BYTES = 16 * MIB
