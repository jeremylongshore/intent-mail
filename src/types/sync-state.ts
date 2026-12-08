import { z } from 'zod';

export const FolderSchema = z.object({
  accountId: z.number().int().positive(),
  folderId: z.string().min(1).max(2048),
  displayName: z.string(),
  role: z.string().optional(),
  selected: z.boolean().default(true),
});
export type MailFolder = z.infer<typeof FolderSchema>;

/** Cursor generations are provider state, never message or cross-account identity. */
export const FolderCursorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('imap'),
    uidValidity: z.string().regex(/^[1-9]\d{0,9}$/).refine((value) => Number(value) <= 0xffffffff),
    lastUid: z.number().int().min(0).max(0xffffffff),
    highestModSeq: z.string().regex(/^\d+$/).optional(),
    backfill: z.object({ since: z.string().datetime(), untilUid: z.number().int().min(0).max(0xffffffff) }).optional(),
    scan: z.object({
      cycle: z.string().uuid(), untilUid: z.number().int().min(0).max(0xffffffff),
      phase: z.enum(['new', 'reconcile']), afterId: z.number().int().nonnegative(), untilId: z.number().int().nonnegative(),
    }).optional(),
  }),
  z.object({
    kind: z.literal('gmail'), historyId: z.string().regex(/^\d+$/),
    archiveVersion: z.literal(1).optional(),
    // Missing phase identifies a legacy cursor, which must be reconciled first.
    phase: z.enum(['backfill', 'reconcile', 'history', 'ready']).optional(),
    includeSpamTrash: z.boolean().optional(),
    pageToken: z.string().min(1).max(16384).optional(),
    reconcileAfter: z.number().int().nonnegative().optional(),
    reconcileUntil: z.number().int().nonnegative().optional(),
    pending: z.object({
      ids: z.array(z.string().min(1).max(2048)).max(10000),
      nextPageToken: z.string().min(1).max(16384).optional(),
      endHistoryId: z.string().regex(/^\d+$/),
    }).optional(),
  }),
  z.object({
    kind: z.literal('graph'),
    link: z.string().url().startsWith('https://'),
    phase: z.enum(['next', 'delta']),
    identity: z.literal('immutable').optional(),
    cycle: z.string().optional(),
    reconcile: z.object({ afterId: z.number().int().nonnegative(), untilId: z.number().int().nonnegative() }).optional(),
    pending: z.object({
      ids: z.array(z.string().min(1).max(2048)).max(10000),
      link: z.string().url().startsWith('https:'), phase: z.enum(['next', 'delta']),
    }).optional(),
  }),
]);
export type FolderCursor = z.infer<typeof FolderCursorSchema>;

export const MessageSourceSchema = z.object({
  accountId: z.number().int().positive(),
  folderId: z.string().min(1),
  epoch: z.string().default(''),
  remoteId: z.string().min(1),
  emailId: z.number().int().positive(),
  present: z.boolean().default(true),
  providerFlags: z.array(z.string()).optional(),
});
export type MessageSource = z.infer<typeof MessageSourceSchema>;

export interface VersionedCursor {
  cursor: FolderCursor;
  revision: number;
  updatedAt: string;
}
