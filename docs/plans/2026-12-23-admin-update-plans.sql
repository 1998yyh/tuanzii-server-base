-- 团子 Admin 更新计划模块。DDL 仅前进；不要在执行后修改此文件名。
CREATE TABLE IF NOT EXISTS `admin_update_plans` (
  `id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `client_request_id` varchar(36) NOT NULL,
  `create_digest` char(64) NOT NULL,
  `raw` text NOT NULL,
  `title` varchar(120) NOT NULL,
  `goal` text NOT NULL,
  `criteria` text NOT NULL,
  `project` varchar(64) NOT NULL DEFAULT '未分类',
  `stage` varchar(20) NOT NULL DEFAULT 'inbox',
  `level` varchar(12) NOT NULL DEFAULT 'unset',
  `target_version` varchar(40) NULL,
  `revision` int unsigned NOT NULL DEFAULT 1,
  `archived_at` datetime(3) NULL,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_admin_update_plans_user_req` (`user_id`, `client_request_id`),
  KEY `IDX_admin_update_plans_user_archived_updated` (`user_id`, `archived_at`, `updated_at`, `id`),
  KEY `IDX_admin_update_plans_user_archived_stage_updated` (`user_id`, `archived_at`, `stage`, `updated_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
