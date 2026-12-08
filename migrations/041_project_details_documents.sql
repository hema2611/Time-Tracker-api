-- Project master: type of project, country codes on contact numbers, an optional secondary contact, documents.
CREATE TABLE project_types (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(80) NOT NULL UNIQUE,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT INTO project_types (name) VALUES ('Web App'), ('Mobile App'), ('Website'), ('UI/UX Design'), ('SEO');

ALTER TABLE project_master
  ADD COLUMN project_type VARCHAR(80) NULL AFTER ticket_prefix,
  ADD COLUMN contact_dial VARCHAR(6) NULL COMMENT 'country calling code, e.g. +91' AFTER contact_person,
  ADD COLUMN secondary_contact_person VARCHAR(160) NULL AFTER contact_phone,
  ADD COLUMN secondary_contact_dial VARCHAR(6) NULL AFTER secondary_contact_person,
  ADD COLUMN secondary_contact_phone VARCHAR(20) NULL AFTER secondary_contact_dial;
-- Existing numbers were Indian.
UPDATE project_master SET contact_dial = '+91' WHERE contact_phone IS NOT NULL AND contact_phone <> '';

-- Documents attached to a project (up to 2 MB each); emailed to employees when they are assigned.
CREATE TABLE project_documents (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  project_id INT UNSIGNED NOT NULL,
  stored_name VARCHAR(500) NOT NULL COMMENT 'disk file name, or Blob URL on Vercel',
  original_name VARCHAR(255) NOT NULL,
  mime VARCHAR(120) NULL,
  size_bytes INT UNSIGNED NOT NULL,
  uploaded_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_project_documents_project (project_id),
  CONSTRAINT fk_project_documents_project FOREIGN KEY (project_id) REFERENCES project_master(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
