// Regenerate only in an isolated directory with duckdb@1.4.4 installed.
// Usage: node tests/fixtures/create-legacy-analytics.cjs /path/to/legacy/node_modules/duckdb
// This fixture contains synthetic example.test mail only; never pass a real database.
const duckdb = require(process.argv[2]);
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');
const temp = mkdtempSync(join(tmpdir(), 'intentmail-legacy-fixture-'));
const file = join(temp, 'legacy.duckdb');
const db = new duckdb.Database(file);
const conn = db.connect();
const run = sql => new Promise((resolve, reject) => conn.run(sql, e => e ? reject(e) : resolve()));
(async () => {
  // Schema frozen from the pre-Neo manager; not read from the replacement implementation.
  await run(`CREATE TABLE emails_analytics (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, provider_message_id VARCHAR NOT NULL,
    thread_id VARCHAR, from_address VARCHAR NOT NULL, from_name VARCHAR, from_domain VARCHAR,
    subject VARCHAR NOT NULL, snippet VARCHAR, date TIMESTAMP NOT NULL, received_at TIMESTAMP,
    is_read BOOLEAN DEFAULT FALSE, is_flagged BOOLEAN DEFAULT FALSE, is_draft BOOLEAN DEFAULT FALSE,
    is_answered BOOLEAN DEFAULT FALSE, size_bytes INTEGER, has_attachments BOOLEAN DEFAULT FALSE,
    labels VARCHAR[], synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  await run(`CREATE TABLE attachments_analytics (
    id INTEGER PRIMARY KEY, email_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
    filename VARCHAR NOT NULL, mime_type VARCHAR NOT NULL, size_bytes INTEGER NOT NULL,
    content_hash VARCHAR, extracted_at TIMESTAMP,
    FOREIGN KEY (email_id) REFERENCES emails_analytics(id)
  )`);
  await run(`INSERT INTO emails_analytics(id,account_id,provider_message_id,from_address,subject,date,labels,size_bytes,is_read,synced_at)
    VALUES (1,1,'legacy-synthetic','sender@example.test','Legacy 日本語','2026-01-02 03:04:05',['INBOX','Project'],42,true,'2026-01-02')`);
  await run(`INSERT INTO attachments_analytics(id,email_id,account_id,filename,mime_type,size_bytes)
    VALUES (1,1,1,'fixture.txt','text/plain',7)`);
  await run('CHECKPOINT');
  await new Promise((resolve, reject) => conn.close(e => e ? reject(e) : resolve()));
  await new Promise((resolve, reject) => db.close(e => e ? reject(e) : resolve()));
  writeFileSync(join(__dirname, 'legacy-analytics-1.4.4.duckdb.gz'), gzipSync(readFileSync(file)));
  rmSync(temp, { recursive: true });
})().catch(error => { console.error(error); process.exitCode = 1; });
