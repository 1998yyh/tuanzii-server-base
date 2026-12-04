-- Agent 软删除字段；DELETE /api/agents/:id 写入 deleted_at，从管理与默认列表隐藏但保留数据库记录。
ALTER TABLE agent_configs
  ADD COLUMN deleted_at DATETIME(6) NULL COMMENT '软删除时间',
  ADD INDEX idx_agent_configs_user_deleted (user_id, deleted_at);
