import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { deadlineLine, deadlineMessage, maskSecrets, maxToolInputChars, pendingToolCall } from '../src/deadline.js';

const assistant = (...content: unknown[]) => JSON.stringify({ type: 'assistant', message: { content } });
const result = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const bash = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });

describe('maskSecrets', () => {
  it('masks secret-shaped values and keeps the rest of the command readable', () => {
    expect(maskSecrets('API_TOKEN=abc123 npm test')).toBe('API_TOKEN=*** npm test');
    expect(maskSecrets('export password="p a s s"; make')).toBe('export password=***; make');
    expect(maskSecrets('curl -H "Authorization: Bearer abc.def" https://x')).toBe('curl -H "Authorization: *** ***" https://x');
    expect(maskSecrets('curl -H "x-api-key: sk-ant-api03-abcdefgh" x')).toBe('curl -H "x-api-key: ***" x');
    expect(maskSecrets('git push https://user:ghp_0123456789abcdefABCDEF@github.com/a/b')).toBe('git push https://***@github.com/a/b');
    expect(maskSecrets('echo ghp_0123456789abcdefABCDEF github_pat_0123456789abcdefABCDEF xoxb-12345678-abc')).toBe('echo *** *** ***');
    expect(maskSecrets('tool --token abc --api-key=xyz --verbose')).toBe('tool --token *** --api-key=*** --verbose');
    expect(maskSecrets('echo aB3dE6gH9jK2mN5pQ8rS1tU4vW7xY0zA1bC2')).toBe('echo ***');
    expect(maskSecrets('ls\u0000\u001b[31m x')).toBe('ls [31m x');
  });
  it('leaves commit hashes, paths and plain words alone', () => {
    const sha = 'a'.repeat(40);
    expect(maskSecrets(`git show ${sha} -- src/deadline.ts`)).toBe(`git show ${sha} -- src/deadline.ts`);
    expect(maskSecrets('npx vitest run tests/deadline.test.ts --reporter verbose')).toBe('npx vitest run tests/deadline.test.ts --reporter verbose');
    expect(maskSecrets('cat node_modules/some-long-package-name-without-digits/index.js')).toBe('cat node_modules/some-long-package-name-without-digits/index.js');
  });
});

describe('pendingToolCall', () => {
  it('names the last tool call without a result, masked and bounded', () => {
    const lines = [assistant(bash('a', 'npm ci')), result('a'), assistant(bash('b', `SECRET_KEY=s3cr3t npm test ${'x'.repeat(300)}`)), 'not json', ''];
    const tool = pendingToolCall(lines)!;
    expect(tool.name).toBe('Bash');
    expect(tool.input.startsWith('SECRET_KEY=*** npm test x')).toBe(true);
    expect(tool.input).toHaveLength(maxToolInputChars);
  });
  it('uses the file or pattern of other tools and picks the latest of parallel calls', () => {
    const lines = [assistant({ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/w/a.ts' } },
      { type: 'tool_use', id: 'b', name: 'Grep', input: { pattern: 'TODO' } })];
    expect(pendingToolCall(lines)).toEqual({ name: 'Grep', input: 'TODO' });
    expect(pendingToolCall([...lines, result('b')])).toEqual({ name: 'Read', input: '/w/a.ts' });
    expect(pendingToolCall([assistant({ type: 'tool_use', id: 'c', name: 'bad name!', input: null })])).toEqual({ name: 'unknown', input: '' });
  });
  it('is null when every tool call has its result', () => {
    expect(pendingToolCall([assistant(bash('a', 'ls')), result('a'), assistant({ type: 'text', text: 'thinking' })])).toBeNull();
    expect(pendingToolCall([])).toBeNull();
  });
});

describe('deadline result', () => {
  it('reports a failed run that names the hanging call', () => {
    const deadline = { reason: 'CODING_DEADLINE' as const, tool: { name: 'Bash', input: 'npm test' } };
    expect(deadlineLine(deadline)).toBe('CODING_DEADLINE: last tool call Bash: npm test');
    expect(deadlineMessage(deadline)).toEqual({ status: 'failed', summary: expect.stringContaining('Tool call still running: Bash: npm test') });
    expect(deadlineLine({ reason: 'CODING_DEADLINE', tool: null })).toContain('waiting for the model');
    expect(deadlineMessage({ reason: 'CODING_DEADLINE', tool: null }).summary).toContain('waiting for the model');
  });
  it('sets both limits in the Claude run and writes the deadline before the hard kill starts', async () => {
    const script = await readFile('scripts/claude-run.sh', 'utf8');
    for (const part of ['BASH_DEFAULT_TIMEOUT_MS=300000', 'BASH_MAX_TIMEOUT_MS=600000', 'BASH_DEFAULT_TIMEOUT_MS="$BASH_DEFAULT_TIMEOUT_MS"',
      'DEADLINE_GRACE_SECONDS=180', 'pkill -TERM -u', 'node "$2" deadline']) expect(script).toContain(part);
    const action = parse(await readFile('action.yml', 'utf8'));
    const account = (action.runs.steps as { name?: string; run?: string }[]).find(step => step.name === 'Create isolated coding account')!.run!;
    expect(account.indexOf('/deadline"')).toBeGreaterThan(0);
    expect(account.indexOf('/deadline"')).toBeLessThan(account.indexOf('coding-deadline.sh'));
  });
});
