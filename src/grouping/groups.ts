import { createHash } from 'node:crypto';
import { GROUPING_VERSION, duplicateKey, type Identification } from './evidence.js';

export const MAX_GROUP_NODES = 5000;
export type GroupKind = 'duplicates' | 'thread';
export class GroupingError extends Error {
  constructor(readonly code: 'GROUP_LIMIT' | 'GROUP_INVALID' | 'GROUP_NOT_FOUND' | 'GROUP_INDEX_INCOMPLETE' | 'GROUP_REVISION_CONFLICT') {
    super(code);
  }
}
export interface GroupNode extends Identification {
  id: number; accountId: number;
  signature: string | null;
  /** Hash of the current verified provider original, not an older version or reconstructed EML. */
  originalHash: string | null;
  /** Already belongs to this account; never comparable across accounts. */
  providerThreadId: string | null;
  duplicatesEnabled: boolean; threadsEnabled: boolean;
}
export interface GroupLink {
  from: number; to: number;
  reason: 'identical-original' | 'message-id-and-content' | 'provider-thread' | 'reference' | 'shared-reference';
  reference?: string;
}
export interface MessageGroup {
  id: string; kind: GroupKind; memberIds: number[]; links: GroupLink[];
  warnings: Array<{ emailId: number; codes: string[] }>;
}

class Components {
  private roots = new Map<number, number>();
  constructor(ids: number[]) { ids.forEach(id => this.roots.set(id, id)); }
  root(id: number): number {
    let root = id;
    while (this.roots.get(root) !== root) root = this.roots.get(root)!;
    while (id !== root) { const next = this.roots.get(id)!; this.roots.set(id, root); id = next; }
    return root;
  }
  join(a: number, b: number): boolean {
    const x = this.root(a); const y = this.root(b);
    if (x === y) return false;
    this.roots.set(Math.max(x, y), Math.min(x, y)); return true;
  }
}
function bucket(map: Map<string, GroupNode[]>, key: string | null, node: GroupNode): void {
  if (key === null) return;
  const values = map.get(key) ?? []; values.push(node); map.set(key, values);
}
const positive = (id: number) => Number.isSafeInteger(id) && id > 0;

/**
 * Pure grouping over a COMPLETE candidate set supplied by the indexed reader.
 * The reader authenticates accountIds before loading candidates. Filtering here also
 * ensures hidden records cannot affect ambiguity, counts, explanations or group IDs.
 * Links form an undirected evidence forest, not a fabricated chronological reply tree.
 */
export function groupMessages(input: readonly GroupNode[], accountIds: readonly number[], anchorId: number, kind: GroupKind): MessageGroup {
  if (!positive(anchorId) || !accountIds.length || accountIds.length > 50 || !accountIds.every(positive) ||
      !['duplicates', 'thread'].includes(kind)) throw new GroupingError('GROUP_INVALID');
  const scope = new Set(accountIds);
  const nodes = input.filter(n => scope.has(n.accountId)).sort((a, b) => a.id - b.id);
  if (nodes.length > MAX_GROUP_NODES) throw new GroupingError('GROUP_LIMIT');
  if (!nodes.some(n => n.id === anchorId)) throw new GroupingError('GROUP_NOT_FOUND');
  const ids = nodes.map(n => n.id);
  if (new Set(ids).size !== ids.length || !ids.every(positive) || nodes.some(n => n.references.length > 100)) throw new GroupingError('GROUP_INVALID');
  const known = new Components(ids); const duplicates = new Components(ids); const threads = new Components(ids);
  const duplicateLinks: GroupLink[] = []; const threadLinks: GroupLink[] = [];
  const warnings = new Map(nodes.map(n => [n.id, new Set(n.warnings)]));
  const byOriginal = new Map<string, GroupNode[]>(); const bySignature = new Map<string, GroupNode[]>();
  const byId = new Map<string, GroupNode[]>(); const byThread = new Map<string, GroupNode[]>();
  const referencing = new Map<string, GroupNode[]>();
  const threadLink = (a: GroupNode, b: GroupNode, reason: GroupLink['reason'], reference?: string) => {
    if (a.threadsEnabled && b.threadsEnabled && threads.join(a.id, b.id)) threadLinks.push({ from: a.id, to: b.id, reason, ...(reference ? { reference } : {}) });
  };
  for (const node of nodes) {
    bucket(byOriginal, node.originalHash, node); bucket(bySignature, duplicateKey(node.messageId, node.signature), node);
    bucket(byId, node.messageId, node);
    bucket(byThread, node.providerThreadId ? JSON.stringify([node.accountId, node.providerThreadId]) : null, node);
    for (const ref of new Set(node.references)) if (ref !== node.messageId) bucket(referencing, ref, node);
  }
  for (const [map, reason] of [[byOriginal, 'identical-original'], [bySignature, 'message-id-and-content']] as const) {
    for (const values of map.values()) {
      // Identity ambiguity is assessed independently of display overrides.
      for (const node of values.slice(1)) known.join(values[0].id, node.id);
      const enabled = values.filter(n => n.duplicatesEnabled);
      for (const node of enabled.slice(1)) if (duplicates.join(enabled[0].id, node.id)) {
        duplicateLinks.push({ from: enabled[0].id, to: node.id, reason });
      }
      // A thread-disabled first member must not disconnect the remaining copies.
      const threaded = enabled.filter(n => n.threadsEnabled);
      for (const node of threaded.slice(1)) threadLink(threaded[0], node, reason);
    }
  }
  const ambiguous = new Set<string>();
  for (const [id, values] of byId) {
    if (new Set(values.map(n => known.root(n.id))).size > 1) {
      ambiguous.add(id); values.forEach(n => warnings.get(n.id)!.add('CONFLICTING_MESSAGE_ID'));
    }
  }
  for (const values of byThread.values()) {
    const enabled = values.filter(n => n.threadsEnabled);
    for (const node of enabled.slice(1)) threadLink(enabled[0], node, 'provider-thread');
  }
  for (const [ref, values] of referencing) {
    if (ambiguous.has(ref)) {
      values.forEach(n => warnings.get(n.id)!.add('AMBIGUOUS_REFERENCE')); continue;
    }
    const targets = (byId.get(ref) ?? []).filter(n => n.threadsEnabled);
    const children = values.filter(n => n.threadsEnabled);
    if (targets.length) {
      // Every forwarded source copy remains addressable, including copies explicitly
      // separated in duplicate display. This is an ancestry link, not a duplicate claim.
      if (children.length) {
        for (const target of targets) threadLink(target, children[0], 'reference', ref);
        for (const child of children.slice(1)) threadLink(targets[0], child, 'reference', ref);
      }
    } else {
      // An absent ancestor can still connect siblings; an explicitly separated known
      // ancestor must not be reintroduced as a virtual node through this fallback.
      if (byId.has(ref)) continue;
      for (const child of children.slice(1)) threadLink(children[0], child, 'shared-reference', ref);
    }
  }
  const components = kind === 'duplicates' ? duplicates : threads;
  const memberIds = ids.filter(id => components.root(id) === components.root(anchorId));
  const members = new Set(memberIds);
  const links = (kind === 'duplicates' ? duplicateLinks : threadLinks).filter(l => members.has(l.from) && members.has(l.to));
  const id = createHash('sha256').update(JSON.stringify([GROUPING_VERSION, kind, memberIds])).digest('hex');
  return { id, kind, memberIds, links, warnings: memberIds.flatMap(emailId => {
    const codes = [...warnings.get(emailId)!].sort(); return codes.length ? [{ emailId, codes }] : [];
  }) };
}
