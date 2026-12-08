/** Derived grouping state. Original/provider rows remain the source of truth. */
export const GROUPING_SCHEMA = `
  -- Group revision/flag writes must not re-tokenize unchanged message bodies.
  DROP TRIGGER emails_fts_update;
  CREATE TRIGGER emails_fts_update AFTER UPDATE ON emails
  WHEN OLD.subject IS NOT NEW.subject OR OLD.body_text IS NOT NEW.body_text
    OR OLD.from_name IS NOT NEW.from_name OR OLD.from_address IS NOT NEW.from_address
  BEGIN
    INSERT INTO emails_fts(emails_fts,rowid,subject,body_text,from_name,from_address)
      VALUES('delete',old.id,old.subject,old.body_text,old.from_name,old.from_address);
    INSERT INTO emails_fts(rowid,subject,body_text,from_name,from_address)
      VALUES(new.id,new.subject,new.body_text,new.from_name,new.from_address);
  END;
  ALTER TABLE emails ADD COLUMN group_revision INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE emails ADD COLUMN current_source_id INTEGER REFERENCES archive_sources(id) ON DELETE SET NULL;
  CREATE INDEX emails_current_source ON emails(current_source_id);
  UPDATE emails SET current_source_id=(SELECT id FROM archive_sources s
    WHERE s.account_id=emails.account_id AND s.email_id=emails.id AND s.parse_status='parsed' ORDER BY id DESC LIMIT 1);
  CREATE TABLE message_group_dirty (
    account_id INTEGER NOT NULL, email_id INTEGER NOT NULL,
    PRIMARY KEY(account_id,email_id),
    FOREIGN KEY(account_id,email_id) REFERENCES emails(account_id,id) ON DELETE CASCADE ON UPDATE CASCADE
  );
  INSERT INTO message_group_dirty SELECT account_id,id FROM emails;
  CREATE TABLE message_group_evidence (
    account_id INTEGER NOT NULL, email_id INTEGER NOT NULL,
    version INTEGER NOT NULL, revision INTEGER NOT NULL,
    message_id TEXT, signature TEXT, duplicate_key TEXT, original_hash TEXT, provider_thread_id TEXT,
    data_json TEXT NOT NULL,
    PRIMARY KEY(account_id,email_id),
    FOREIGN KEY(account_id,email_id) REFERENCES emails(account_id,id) ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE INDEX message_group_by_id ON message_group_evidence(account_id,message_id);
  CREATE INDEX message_group_by_duplicate ON message_group_evidence(account_id,duplicate_key);
  CREATE INDEX message_group_by_original ON message_group_evidence(account_id,original_hash);
  CREATE INDEX message_group_by_thread ON message_group_evidence(account_id,provider_thread_id);
  CREATE TABLE message_group_references (
    account_id INTEGER NOT NULL, email_id INTEGER NOT NULL, token TEXT NOT NULL,
    PRIMARY KEY(account_id,email_id,token),
    FOREIGN KEY(account_id,email_id) REFERENCES message_group_evidence(account_id,email_id) ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE INDEX message_group_by_reference ON message_group_references(account_id,token,email_id);
  CREATE TABLE message_group_overrides (
    account_id INTEGER NOT NULL, email_id INTEGER NOT NULL,
    duplicates_enabled INTEGER NOT NULL DEFAULT 1 CHECK(duplicates_enabled IN (0,1)),
    threads_enabled INTEGER NOT NULL DEFAULT 1 CHECK(threads_enabled IN (0,1)),
    revision INTEGER NOT NULL CHECK(revision>0), updated_at INTEGER NOT NULL,
    PRIMARY KEY(account_id,email_id),
    FOREIGN KEY(account_id,email_id) REFERENCES emails(account_id,id) ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE TRIGGER message_group_new AFTER INSERT ON emails BEGIN
    INSERT INTO message_group_dirty SELECT NEW.account_id,NEW.id
      WHERE NOT EXISTS(SELECT 1 FROM message_group_dirty WHERE account_id=NEW.account_id AND email_id=NEW.id);
  END;
  CREATE TRIGGER message_group_changed AFTER UPDATE OF
    account_id,provider_message_id,thread_id,from_address,from_name,subject,date,body_text,body_html,
    raw_headers,in_reply_to,reference_headers,has_attachments,current_source_id ON emails
  WHEN OLD.account_id IS NOT NEW.account_id OR OLD.provider_message_id IS NOT NEW.provider_message_id
    OR OLD.thread_id IS NOT NEW.thread_id OR OLD.from_address IS NOT NEW.from_address OR OLD.from_name IS NOT NEW.from_name
    OR OLD.subject IS NOT NEW.subject OR OLD.date IS NOT NEW.date OR OLD.body_text IS NOT NEW.body_text OR OLD.body_html IS NOT NEW.body_html
    OR OLD.raw_headers IS NOT NEW.raw_headers OR OLD.in_reply_to IS NOT NEW.in_reply_to
    OR OLD.reference_headers IS NOT NEW.reference_headers OR OLD.has_attachments IS NOT NEW.has_attachments
    OR OLD.current_source_id IS NOT NEW.current_source_id
  BEGIN
    UPDATE emails SET group_revision=group_revision+1 WHERE id=NEW.id;
  END;
  CREATE TRIGGER message_group_revision AFTER UPDATE OF group_revision ON emails WHEN OLD.group_revision<>NEW.group_revision BEGIN
    INSERT INTO message_group_dirty SELECT NEW.account_id,NEW.id
      WHERE NOT EXISTS(SELECT 1 FROM message_group_dirty WHERE account_id=NEW.account_id AND email_id=NEW.id);
  END;
  ${['INSERT', 'UPDATE', 'DELETE'].map(event => `
    CREATE TRIGGER message_group_source_${event.toLowerCase()} AFTER ${event} ON archive_sources
      ${event === 'UPDATE' ? 'WHEN OLD.email_id IS NOT NEW.email_id OR OLD.sha256 IS NOT NEW.sha256 OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.provenance IS NOT NEW.provenance OR OLD.parse_status IS NOT NEW.parse_status' : ''}
    BEGIN
      ${event !== 'INSERT' ? 'UPDATE emails SET group_revision=group_revision+1 WHERE id=OLD.email_id;' : ''}
      ${event !== 'DELETE' ? 'UPDATE emails SET group_revision=group_revision+1 WHERE id=NEW.email_id;' : ''}
    END;
    CREATE TRIGGER message_group_part_${event.toLowerCase()} AFTER ${event} ON archive_parts
      ${event === 'UPDATE' ? 'WHEN OLD.source_id IS NOT NEW.source_id OR OLD.part_id IS NOT NEW.part_id OR OLD.sha256 IS NOT NEW.sha256 OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.unavailable_reason IS NOT NEW.unavailable_reason' : ''}
    BEGIN
      ${event !== 'INSERT' ? 'UPDATE emails SET group_revision=group_revision+1 WHERE id=(SELECT email_id FROM archive_sources WHERE id=OLD.source_id);' : ''}
      ${event !== 'DELETE' ? 'UPDATE emails SET group_revision=group_revision+1 WHERE id=(SELECT email_id FROM archive_sources WHERE id=NEW.source_id);' : ''}
    END;
    CREATE TRIGGER message_group_attachment_${event.toLowerCase()} AFTER ${event} ON attachments
      ${event === 'UPDATE' ? 'WHEN OLD.email_id IS NOT NEW.email_id OR OLD.filename IS NOT NEW.filename OR OLD.mime_type IS NOT NEW.mime_type OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.content_id IS NOT NEW.content_id OR OLD.content_hash IS NOT NEW.content_hash OR OLD.provider_attachment_id IS NOT NEW.provider_attachment_id' : ''}
    BEGIN
      ${event !== 'INSERT' ? 'UPDATE emails SET group_revision=group_revision+1 WHERE id=OLD.email_id;' : ''}
      ${event !== 'DELETE' ? 'UPDATE emails SET group_revision=group_revision+1 WHERE id=NEW.email_id;' : ''}
    END;
  `).join('\n')}
`;
