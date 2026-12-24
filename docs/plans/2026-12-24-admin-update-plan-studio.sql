-- 团子 Admin · 对话整理与 GitHub Issue（前进式增量迁移）
-- 按 MySQL 8.0 / InnoDB 编写；前置表为 admin_update_plans。
-- 执行后请勿修改此文件名。

CREATE TABLE IF NOT EXISTS `admin_update_plan_workspaces` (
  `plan_id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `version` int unsigned NOT NULL DEFAULT 0,
  `next_seq` int unsigned NOT NULL DEFAULT 1 COMMENT '下一个可分配的消息序号',
  `draft_title` varchar(120) NOT NULL DEFAULT '',
  `draft_body` mediumtext NOT NULL,
  `draft_repository_id` varchar(32) DEFAULT NULL,
  `draft_label` varchar(100) DEFAULT NULL,
  `manual` tinyint unsigned NOT NULL DEFAULT 0 COMMENT '标题或正文已手改',
  `open_question_id` varchar(36) DEFAULT NULL COMMENT '当前可回答的助手消息 ID',
  `reselect_answer_id` varchar(36) DEFAULT NULL COMMENT '最近一个可重选的用户消息 ID',
  `pending_suggestion_turn_id` varchar(36) DEFAULT NULL,
  `undoable_turn_id` varchar(36) DEFAULT NULL,
  `active_turn_id` varchar(36) DEFAULT NULL,
  `active_publication_id` varchar(36) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`plan_id`),
  KEY `IDX_plan_workspaces_owner` (`user_id`, `plan_id`),
  CONSTRAINT `CHK_plan_workspaces_one_operation` CHECK (`active_turn_id` IS NULL OR `active_publication_id` IS NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `admin_update_plan_turns` (
  `id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `plan_id` varchar(36) NOT NULL,
  `client_request_id` varchar(36) NOT NULL,
  `request_digest` char(64) NOT NULL,
  `run_id` varchar(36) NOT NULL COMMENT '来自内部令牌的 run_id',
  `plan_revision` int unsigned NOT NULL,
  `begin_version` int unsigned NOT NULL COMMENT 'begin 取得执行权后的工作区版本',
  `status` varchar(16) NOT NULL COMMENT 'running / succeeded / failed / undone',
  `lease_until` datetime(3) NOT NULL,
  `model_name` varchar(255) DEFAULT NULL,
  `error_code` varchar(64) DEFAULT NULL,
  `suggestion` json DEFAULT NULL COMMENT '校验后的标题和正文建议',
  `before_snapshot` json DEFAULT NULL COMMENT '仅在可撤回窗口保存草稿、手改和指针，不复制历史全文',
  `replaces_answer_id` varchar(36) DEFAULT NULL COMMENT '成功重选时替代的旧用户消息',
  `created_at` datetime(3) NOT NULL,
  `finished_at` datetime(3) DEFAULT NULL,
  `undone_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_plan_turns_request` (`user_id`, `client_request_id`),
  UNIQUE KEY `UQ_plan_turns_run` (`run_id`),
  KEY `IDX_plan_turns_owner_plan` (`user_id`, `plan_id`, `created_at`, `id`),
  KEY `IDX_plan_turns_lease` (`status`, `lease_until`),
  KEY `IDX_plan_turns_replacement` (`plan_id`, `replaces_answer_id`, `status`),
  CONSTRAINT `CHK_plan_turns_status` CHECK (`status` IN ('running','succeeded','failed','undone'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `admin_update_plan_messages` (
  `id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `plan_id` varchar(36) NOT NULL,
  `turn_id` varchar(36) NOT NULL,
  `seq` int unsigned NOT NULL,
  `role` varchar(12) NOT NULL COMMENT 'user / assistant',
  `content` mediumtext NOT NULL COMMENT '正文或可读回答，模型隐藏推理不入库',
  `payload_version` smallint unsigned NOT NULL DEFAULT 1,
  `interaction` json DEFAULT NULL COMMENT '助手问题和候选快照，questionId 等于本消息 ID',
  `answer` json DEFAULT NULL COMMENT '回答所对应的问题 ID、选中 ID、标签及补充文字快照',
  `created_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_plan_messages_seq` (`plan_id`, `seq`),
  UNIQUE KEY `UQ_plan_messages_turn_role` (`turn_id`, `role`),
  KEY `IDX_plan_messages_owner_page` (`user_id`, `plan_id`, `seq`),
  CONSTRAINT `CHK_plan_messages_role` CHECK (
    (`role` = 'user' AND `interaction` IS NULL)
    OR (`role` = 'assistant' AND `answer` IS NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `admin_update_plan_repo_defaults` (
  `user_id` varchar(36) NOT NULL,
  `project` varchar(64) NOT NULL,
  `repository_id` varchar(32) DEFAULT NULL COMMENT '十进制字符串，NULL 表示已清除默认值',
  `version` int unsigned NOT NULL DEFAULT 1,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`user_id`, `project`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `admin_update_plan_issues` (
  `id` varchar(36) NOT NULL COMMENT '每次新绑定生成新 linkId',
  `user_id` varchar(36) NOT NULL,
  `plan_id` varchar(36) NOT NULL,
  `source` varchar(16) NOT NULL COMMENT 'created / existing / reconciled',
  `repository_id` varchar(32) NOT NULL,
  `repository_name` varchar(255) NOT NULL COMMENT 'owner/repo 最近一次授权快照',
  `github_issue_id` varchar(32) NOT NULL,
  `issue_number` int unsigned NOT NULL,
  `issue_title` text NOT NULL,
  `issue_state` varchar(12) NOT NULL,
  `issue_labels` json NOT NULL,
  `html_url` varchar(1024) NOT NULL,
  `remote_updated_at` datetime(3) NOT NULL,
  `etag` varchar(255) DEFAULT NULL,
  `sync_version` int unsigned NOT NULL DEFAULT 1,
  `sync_status` varchar(24) NOT NULL COMMENT 'ok / stale / inaccessible / rate_limited',
  `last_synced_at` datetime(3) NOT NULL,
  `last_checked_at` datetime(3) NOT NULL,
  `created_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_plan_issues_plan` (`plan_id`),
  UNIQUE KEY `UQ_plan_issues_repo_number` (`user_id`, `repository_id`, `issue_number`),
  UNIQUE KEY `UQ_plan_issues_stable_id` (`user_id`, `github_issue_id`),
  KEY `IDX_plan_issues_owner_number` (`user_id`, `issue_number`),
  KEY `IDX_plan_issues_owner_sync` (`user_id`, `last_checked_at`),
  CONSTRAINT `CHK_plan_issues_state` CHECK (`issue_state` IN ('open','closed')),
  CONSTRAINT `CHK_plan_issues_number` CHECK (`issue_number` > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `admin_update_plan_publications` (
  `id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `plan_id` varchar(36) NOT NULL,
  `client_request_id` varchar(36) NOT NULL,
  `request_digest` char(64) NOT NULL COMMENT '规范化请求摘要，含计划、版本、仓库及可见性和已确认内容',
  `plan_revision` int unsigned NOT NULL,
  `workspace_version` int unsigned NOT NULL COMMENT '确认时的版本',
  `repository_id` varchar(32) NOT NULL,
  `repository_name` varchar(255) NOT NULL,
  `visibility` varchar(12) NOT NULL,
  `approved_title` varchar(120) NOT NULL,
  `approved_body` mediumtext NOT NULL,
  `approved_label` varchar(100) DEFAULT NULL,
  `status` varchar(16) NOT NULL COMMENT 'sending / linked / rejected / unknown / released',
  `lease_until` datetime(3) NOT NULL COMMENT '超期仅转 unknown，不重新获得发送权',
  `error_code` varchar(64) DEFAULT NULL,
  `github_issue_id` varchar(32) DEFAULT NULL,
  `issue_number` int unsigned DEFAULT NULL,
  `link_id` varchar(36) DEFAULT NULL COMMENT '保留首次成功的关联 ID，解绑后不复用',
  `label_applied` tinyint unsigned DEFAULT NULL COMMENT '未选标签或未取得结果时为 NULL',
  `resolution` varchar(16) DEFAULT NULL COMMENT '手工核对 bind / release',
  `resolved_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_plan_publications_request` (`user_id`, `client_request_id`),
  KEY `IDX_plan_publications_owner_plan` (`user_id`, `plan_id`, `created_at`),
  KEY `IDX_plan_publications_lease` (`status`, `lease_until`),
  CONSTRAINT `CHK_plan_publications_status` CHECK (`status` IN ('sending','linked','rejected','unknown','released'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
