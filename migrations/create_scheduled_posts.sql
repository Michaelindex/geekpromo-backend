CREATE TABLE IF NOT EXISTS scheduled_posts (
  id CHAR(36) PRIMARY KEY,
  config JSON NOT NULL,
  state VARCHAR(16) NOT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  next_at BIGINT NULL,
  manual_at BIGINT NULL,
  occurrences INT UNSIGNED NOT NULL DEFAULT 0,
  product_id VARCHAR(36) NULL,
  actor VARCHAR(255) NOT NULL,
  created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY due_posts (state, next_at),
  KEY manual_posts (manual_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS scheduled_post_runs (
  id CHAR(36) PRIMARY KEY,
  post_id CHAR(36) NOT NULL,
  due_at BIGINT NOT NULL,
  source VARCHAR(16) NOT NULL,
  site JSON NULL,
  whatsapp JSON NULL,
  telegram JSON NULL,
  telegram_pending TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY occurrence (post_id, due_at, source),
  KEY pending_telegram (telegram_pending, due_at),
  FOREIGN KEY (post_id) REFERENCES scheduled_posts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
