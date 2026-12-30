-- 循势观察池专用。只存股票公共价格，个人 B/S 与用户归属仍在 stock_watchlist。
-- 旧唯一索引以 user_id 开头。这里的按代码查询和清理覆盖全体用户。
SET @watchlist_index_sql = IF(EXISTS(
  SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stock_watchlist' AND COLUMN_NAME = 'code' AND SEQ_IN_INDEX = 1
), 'SELECT 1', 'ALTER TABLE stock_watchlist ADD INDEX IDX_watchlist_code (code)');
PREPARE watchlist_index FROM @watchlist_index_sql;
EXECUTE watchlist_index;
DEALLOCATE PREPARE watchlist_index;

-- 按股票串行化入池、移出、写入与回收。unused_since 一律用 UTC。
-- 两张新表同 stock_watchlist 一样沿用数据库默认字符集及排序规则。
CREATE TABLE IF NOT EXISTS stock_daily_cache_state (
  code char(6) NOT NULL PRIMARY KEY,
  unused_since datetime(3) NULL,
  INDEX IDX_daily_unused (unused_since)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS stock_watchlist_daily (
  code char(6) NOT NULL,
  source varchar(24) NOT NULL,
  trade_date date NOT NULL,
  open_price decimal(18,6) NOT NULL,
  close_price decimal(18,6) NOT NULL,
  prev_close decimal(18,6) NULL,
  basis varchar(36) NOT NULL,
  fetched_at datetime(3) NOT NULL,
  PRIMARY KEY (code, source, trade_date),
  CONSTRAINT FK_daily_cache_code FOREIGN KEY (code)
    REFERENCES stock_daily_cache_state (code) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 已有观察池继续有效，重复执行不覆盖正在保留期内的历史价格。
INSERT IGNORE INTO stock_daily_cache_state (code) SELECT DISTINCT code FROM stock_watchlist;
