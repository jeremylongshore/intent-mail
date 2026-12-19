import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, createReadStream, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { generateCorpusDirectory } from './generate.js';

const directory = mkdtempSync(join(tmpdir(), 'intentmail-corpus-artifacts-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
describe('corpus artifact publication', () => {
  it('writes complete checksummed standard artifacts and reserves held-out answers', async () => {
    const output = join(directory, 'standard');
    const manifest = await generateCorpusDirectory(output, 'qualification-v1', 'standard');
    expect(manifest.digest).toBe('e72f5554b714a4be4d0266d9810bcecf02303239a2b001ed93b666c264110f7b');
    expect(manifest.heldOutReserved).toBe(true);
    expect(existsSync(join(output, 'judgments-held-out.jsonl'))).toBe(false);
    expect(JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'))).toEqual(manifest);
    const artifacts = manifest.artifacts as Record<string, { count: number; sha256: string }>;
    const names = { messages: 'messages', changes: 'changes', baseline: 'expected-baseline', judgments: 'judgments-development', final: 'expected-after-changes' };
    for (const [kind, file] of Object.entries(names)) {
      const hash = createHash('sha256'); let count = 0;
      for await (const chunk of createReadStream(join(output, `${file}.jsonl`))) {
        hash.update(chunk); for (const byte of chunk as Buffer) if (byte === 10) count++;
      }
      expect({ count, sha256: hash.digest('hex') }).toEqual(artifacts[kind]);
    }
    // Existing artifacts must survive an accidental repeated invocation unchanged.
    await expect(generateCorpusDirectory(output, 'another-seed', 'standard')).rejects.toThrow();
    expect(JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8')).digest).toBe(manifest.digest);
  }, 120_000);
  it('rejects invalid profiles before creating an output directory', async () => {
    const output = join(directory, 'invalid');
    await expect(generateCorpusDirectory(output, 'seed', '__proto__' as 'standard')).rejects.toThrow('valid profile');
    expect(existsSync(output)).toBe(false);
  });
});
