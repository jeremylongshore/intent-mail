/** Explicit fixture relevance specifications; no SQL/query-parser or search-engine calls. */
export interface QueryJudgment {
  id: string; split: 'development' | 'held-out'; text: string;
  accountId?: number; folderId?: string; topic?: string; project?: string;
  hasAttachments?: boolean; tag?: string;
}
export const JUDGMENT_VERSION = 'intentmail-relevance-v1';
export const QUERY_JUDGMENTS: readonly QueryJudgment[] = [
  { id: 'dev-01', split: 'development', text: 'Find invoices for the Solar project', topic: 'invoice', project: 'Solar' },
  { id: 'dev-02', split: 'development', text: 'Show business receipts with attachments', accountId: 2, topic: 'receipt', hasAttachments: true },
  { id: 'dev-03', split: 'development', text: 'Work mail about shipments', accountId: 3, topic: 'shipment' },
  { id: 'dev-04', split: 'development', text: 'Meeting messages in Sent', folderId: 'sent', topic: 'meeting' },
  { id: 'dev-05', split: 'development', text: 'Messages with multilingual text', tag: 'unicode' },
  { id: 'dev-06', split: 'development', text: 'Forwarded copies in the business account', accountId: 2, tag: 'forwarded-copy' },
  { id: 'dev-07', split: 'development', text: 'Support messages in the nested project folder', folderId: 'project', topic: 'support' },
  { id: 'dev-08', split: 'development', text: 'Suspicious content in the personal inbox', accountId: 1, folderId: 'inbox', tag: 'malicious' },
  { id: 'holdout-01', split: 'held-out', text: 'Travel arrangements for Harbor', topic: 'travel', project: 'Harbor' },
  { id: 'holdout-02', split: 'held-out', text: 'Files attached to work project messages', accountId: 3, folderId: 'project', hasAttachments: true },
  { id: 'holdout-03', split: 'held-out', text: 'Orbit support requests in the business mailbox', accountId: 2, topic: 'support', project: 'Orbit' },
  { id: 'holdout-04', split: 'held-out', text: 'Unicode messages sent from work', accountId: 3, folderId: 'sent', tag: 'unicode' },
];
