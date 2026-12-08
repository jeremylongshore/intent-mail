/** Shared analytics schema; no archive paths, configuration or credentials. */
import type { DuckDBConnection } from '@duckdb/node-api';

export async function createAnalyticsTables(conn: DuckDBConnection): Promise<void> {
  // Emails analytics table - optimized for OLAP queries
  await conn.run(`
    CREATE TABLE IF NOT EXISTS emails_analytics (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL,
      provider_message_id VARCHAR NOT NULL,
      thread_id VARCHAR,

      -- Core fields
      from_address VARCHAR NOT NULL,
      from_name VARCHAR,
      from_domain VARCHAR,  -- Extracted from from_address
      subject VARCHAR NOT NULL,
      snippet VARCHAR,

      -- Metadata
      date TIMESTAMP NOT NULL,
      received_at TIMESTAMP,

      -- Flags (as boolean columns for fast filtering)
      is_read BOOLEAN DEFAULT FALSE,
      is_flagged BOOLEAN DEFAULT FALSE,
      is_draft BOOLEAN DEFAULT FALSE,
      is_answered BOOLEAN DEFAULT FALSE,

      -- Size
      size_bytes INTEGER,
      has_attachments BOOLEAN DEFAULT FALSE,

      -- Labels as array
      labels VARCHAR[],

      -- Sync metadata
      synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Attachments analytics table
  await conn.run(`
    CREATE TABLE IF NOT EXISTS attachments_analytics (
      id INTEGER PRIMARY KEY,
      email_id INTEGER NOT NULL,
      account_id INTEGER NOT NULL,

      filename VARCHAR NOT NULL,
      mime_type VARCHAR NOT NULL,
      size_bytes INTEGER NOT NULL,

      -- Content-based dedup
      content_hash VARCHAR,
      extracted_at TIMESTAMP,

      FOREIGN KEY (email_id) REFERENCES emails_analytics(id)
    )
  `);

  // Create indexes for common analytics queries
  await conn.run('CREATE INDEX IF NOT EXISTS idx_emails_date ON emails_analytics(date)');
  await conn.run('CREATE INDEX IF NOT EXISTS idx_emails_from_domain ON emails_analytics(from_domain)');
  await conn.run('CREATE INDEX IF NOT EXISTS idx_emails_account ON emails_analytics(account_id)');
  await conn.run('CREATE INDEX IF NOT EXISTS idx_attachments_email ON attachments_analytics(email_id)');
  await conn.run('CREATE INDEX IF NOT EXISTS idx_attachments_mime ON attachments_analytics(mime_type)');
}

