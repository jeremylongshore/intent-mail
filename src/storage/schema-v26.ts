/** Bounded, account-scoped attachment text extraction and FTS projection. */
export const ATTACHMENT_TEXT_SCHEMA = `
ALTER TABLE attachments ADD COLUMN text_extraction_status TEXT NOT NULL DEFAULT 'not_requested'
  CHECK (text_extraction_status IN ('not_requested','indexed','unsupported','too_large','encrypted','timeout','failed'));
ALTER TABLE attachments ADD COLUMN extracted_text TEXT;
ALTER TABLE attachments ADD COLUMN text_source_sha256 TEXT;
ALTER TABLE attachments ADD COLUMN text_extractor_version TEXT;
ALTER TABLE attachments ADD COLUMN text_extracted_at TEXT;
CREATE INDEX IF NOT EXISTS idx_attachments_text_status ON attachments(text_extraction_status, id);
CREATE VIRTUAL TABLE IF NOT EXISTS attachment_text_fts USING fts5(
  attachment_id UNINDEXED, email_id UNINDEXED, extracted_text, tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS attachment_text_insert AFTER INSERT ON attachments
WHEN new.extracted_text IS NOT NULL AND new.text_extraction_status='indexed' BEGIN
  INSERT INTO attachment_text_fts(rowid, attachment_id, email_id, extracted_text)
  VALUES(new.id, new.id, new.email_id, new.extracted_text);
END;
CREATE TRIGGER IF NOT EXISTS attachment_text_update AFTER UPDATE OF extracted_text, text_extraction_status, email_id ON attachments BEGIN
  DELETE FROM attachment_text_fts WHERE rowid=old.id;
  INSERT INTO attachment_text_fts(rowid, attachment_id, email_id, extracted_text)
  SELECT new.id, new.id, new.email_id, new.extracted_text
  WHERE new.extracted_text IS NOT NULL AND new.text_extraction_status='indexed';
END;
CREATE TRIGGER IF NOT EXISTS attachment_text_delete AFTER DELETE ON attachments BEGIN
  DELETE FROM attachment_text_fts WHERE rowid=old.id;
END;
`;
