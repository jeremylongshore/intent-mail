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
  }),
  z.object({ kind: z.literal('gmail'), historyId: z.string().regex(/^\d+$/) }),
  z.object({
    kind: z.literal('graph'),
    link: z.string().url().startsWith('https://'),
    phase: z.enum(['next', 'delta']),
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
});
export type MessageSource = z.infer<typeof MessageSourceSchema>;

export interface VersionedCursor {
  cursor: FolderCursor;
  revision: number;
  updatedAt: string;
}
