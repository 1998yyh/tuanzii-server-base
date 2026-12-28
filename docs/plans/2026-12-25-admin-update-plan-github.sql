-- 团子 Admin · 自定义项目枚举与 GitHub Issue 接入（二三期合并增量迁移）
-- 前六张表已随 docs/plans/2026-12-24-admin-update-plan-studio.sql 上线，切勿修改旧迁移文件。
-- 仅新增两张账号级配置与自填仓库表；所有时间由 Base 以 UTC 写入。

CREATE TABLE IF NOT EXISTS `admin_update_plan_github_configs` (
  `user_id` varchar(36) NOT NULL,
  `token_encrypted` text DEFAULT NULL COMMENT '使用 AGENT_ENCRYPTION_KEY 经 AES-256-GCM 加密的 Fine-grained PAT',
  `token_masked` varchar(64) DEFAULT NULL COMMENT '脱敏掩码，例如 github_pat_11A9...****8f2c',
  `github_login` varchar(100) DEFAULT NULL COMMENT '校验 Token 时从 GET /user 读取的登录名',
  `verified_at` datetime(3) DEFAULT NULL COMMENT '最近一次 Token 校验通过时间',
  `projects_configured` tinyint unsigned NOT NULL DEFAULT 0 COMMENT '用户已显式保存项目列表，允许清空所有项目',
  `version` int unsigned NOT NULL DEFAULT 1,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `CHK_plan_github_cfg_pair` CHECK (
    (`token_encrypted` IS NULL AND `token_masked` IS NULL)
    OR (`token_encrypted` IS NOT NULL AND `token_masked` IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `admin_update_plan_repositories` (
  `user_id` varchar(36) NOT NULL,
  `repository_id` varchar(32) NOT NULL COMMENT 'GitHub 稳定数字 ID 的十进制字符串',
  `full_name` varchar(255) NOT NULL COMMENT 'owner/repo 规范化名称',
  `visibility` varchar(12) NOT NULL COMMENT 'private / public / internal',
  `has_issues` tinyint unsigned NOT NULL DEFAULT 1,
  `archived` tinyint unsigned NOT NULL DEFAULT 0,
  `disabled` tinyint unsigned NOT NULL DEFAULT 0,
  `can_create` tinyint unsigned NOT NULL DEFAULT 1 COMMENT '仅依据 has_issues && !archived && !disabled，不依赖 permissions.push',
  `last_verified_at` datetime(3) NOT NULL,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`user_id`, `repository_id`),
  UNIQUE KEY `UQ_plan_repos_owner_name` (`user_id`, `full_name`),
  KEY `IDX_plan_repos_owner_created` (`user_id`, `created_at`),
  CONSTRAINT `CHK_plan_repos_visibility` CHECK (`visibility` IN ('private','public','internal'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
