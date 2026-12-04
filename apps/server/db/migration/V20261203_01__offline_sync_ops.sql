-- 离线修改回网同步：持久化幂等记录（同一操作 ID 只产生一次业务效果）。
-- 幂等记录按账号隔离：主键 (user_id, id) —— 跨账号使用相同 opId 互不冲突、互不可见。
-- 幂等结果(result_json)与业务修改在应用服务的同一数据库事务中提交（见 OfflineSyncService）。
-- 用户硬删除时级联清理（隐私清理策略；行程软删除不影响本表，按 trip_id 仅作查询索引）。

CREATE TABLE IF NOT EXISTS offline_sync_ops (
    id           TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    trip_id      TEXT NOT NULL,
    op_type      TEXT NOT NULL,
    target_id    TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    result_json  TEXT NOT NULL,
    created_at   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT offline_sync_ops_pkey PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_offline_sync_ops_trip ON offline_sync_ops (user_id, trip_id);

DO $$ BEGIN
  ALTER TABLE offline_sync_ops
    ADD CONSTRAINT offline_sync_ops_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
