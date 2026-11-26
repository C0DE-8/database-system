CREATE TABLE IF NOT EXISTS project_files (
  id CHAR(36) NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  site_id VARCHAR(100) NOT NULL,
  storage_key VARCHAR(500) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_project_files_storage_key (storage_key),
  KEY idx_project_files_project_created_at (project_id, created_at),
  CONSTRAINT fk_project_files_project
    FOREIGN KEY (project_id) REFERENCES projects (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
