/**
 * Analytics Module
 *
 * DuckDB-powered high-performance analytics for email data.
 */

export * from './duckdb.js';
export * from './sync-to-duckdb.js';
export * from './queries.js';
export * from './parquet-export.js';
export { withAnalyticsArchive } from './archive-session.js';
