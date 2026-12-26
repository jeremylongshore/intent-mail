import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';

it('registers every tool without loading the Google library', () => {
  const script = `import { createRequire } from 'node:module';
    const { allTools } = await import('./src/mcp/registry.ts');
    const loaded = Object.keys(createRequire(import.meta.url).cache).some(path => path.includes('/node_modules/googleapis/'));
    process.stdout.write('RESULT' + JSON.stringify({ tools: allTools.length, loaded })); process.exit(0);`;
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 25_000 });
  const result = JSON.parse(output.split('RESULT')[1]) as { tools: number; loaded: boolean };
  expect(result.tools).toBeGreaterThan(50); expect(result.loaded).toBe(false);
}, 30_000);
