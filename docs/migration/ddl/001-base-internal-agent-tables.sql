-- Gate 1: Base 内部 Agent 服务支撑表（仅源码交付，需在隔离库验证并经维护者授权后执行）
-- 1. agent_channel_references: 跨服务 AI 渠道引用保护与版本化绑定（ADR-012）
-- 2. agent_tool_invocations: 远程写/生成工具 operationId 幂等回执与租约状态（ADR-011）

CREATE TABLE IF NOT EXISTS `agent_channel_references` (
  `id` varchar(36) NOT NULL,
  `agent_config_id` varchar(36) NOT NULL,
  `channel_id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `agent_name` varchar(100) NULL,
  `binding_version` bigint NOT NULL DEFAULT 1,
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_agent_channel_references_agent_channel` (`agent_config_id`, `channel_id`),
  KEY `IDX_agent_channel_references_channel_id` (`channel_id`),
  KEY `IDX_agent_channel_references_user_id` (`user_id`),
  CONSTRAINT `FK_agent_channel_references_channel`
    FOREIGN KEY (`channel_id`) REFERENCES `ai_channels` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `agent_tool_invocations` (
  `operation_id` varchar(64) NOT NULL,
  `actor_user_id` varchar(36) NOT NULL,
  `agent_id` varchar(36) NULL,
  `tool_name` varchar(100) NOT NULL,
  `args_hash` char(64) NOT NULL,
  `state` enum('running', 'succeeded', 'failed', 'unknown') NOT NULL DEFAULT 'running',
  `lease_expires_at` datetime(6) NOT NULL,
  `result_json` mediumtext NULL,
  `error_code` varchar(64) NULL,
  `error_message` varchar(500) NULL,
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`operation_id`),
  KEY `IDX_agent_tool_invocations_actor_created` (`actor_user_id`, `created_at`),
  KEY `IDX_agent_tool_invocations_state_lease` (`state`, `lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
