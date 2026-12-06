// The graceful end of a Claude run at its coding deadline. scripts/claude-run.sh stops Claude Code some minutes before
// the hard kill (scripts/coding-deadline.sh) and records here which tool call was still running, so the run ends with a
// failed result and a fixed reason instead of no result at all, and a person can see what hung.
import { z } from 'zod';

export const codingDeadlineCode = 'CODING_DEADLINE';
/** Characters of a tool input the record keeps (after masking). */
export const maxToolInputChars = 200;

export const deadlineSchema = z.strictObject({
  reason: z.literal(codingDeadlineCode),
  /** The tool call that had no result yet when the run was stopped; null when the agent was waiting for the model. */
  tool: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,60}$/), input: z.string().max(maxToolInputChars) }).nullable()
});
export type Deadline = z.infer<typeof deadlineSchema>;

const secretName = /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|PASS|AUTH|CREDENTIALS?|COOKIE)[A-Za-z0-9_]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"']+)/gi;

/**
 * A command or path with anything secret-shaped replaced by ***: known key and token formats, bearer and basic
 * credentials, values of variables or options named like a secret, URL user info, and long random-looking strings.
 * Control characters become spaces. Best effort: GitHub Actions additionally masks registered secrets in the log.
 */
export function maskSecrets(text: string): string {
  return text
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+)/g, '***')
    .replace(/\b(Bearer|Basic|token)(\s+)[^\s"']+/gi, '$1$2***')
    .replace(secretName, '$1$2***')
    .replace(/(--?[A-Za-z-]*(?:key|token|secret|password|auth)[A-Za-z-]*)(\s+)(?!-)("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1$2***')
    .replace(/:\/\/[^\s/@:]+(:[^\s/@]*)?@/g, '://***@')
    .replace(/[A-Za-z0-9+_-]{32,}={0,2}/g, word => /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(word) ? '***' : word);
}

function toolInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const i = input as Record<string, unknown>;
  const value = name === 'Bash' ? i.command : i.file_path ?? i.notebook_path ?? i.path ?? i.pattern ?? i.description ?? i.prompt;
  return typeof value === 'string' ? maskSecrets(value).slice(0, maxToolInputChars) : '';
}

/** The last tool call of Claude Code's stream-json output that has no tool result yet. */
export function pendingToolCall(lines: string[]): Deadline['tool'] {
  const pending = new Map<string, NonNullable<Deadline['tool']>>();
  for (const line of lines) {
    let event: unknown;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    const e = event as { type?: unknown; message?: { content?: unknown } };
    const content = Array.isArray(e.message?.content) ? e.message.content as unknown[] : [];
    for (const block of content) {
      const b = block as { type?: unknown; name?: unknown; id?: unknown; input?: unknown; tool_use_id?: unknown };
      if (e.type === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        const name = /^[A-Za-z0-9_.-]{1,60}$/.test(b.name) ? b.name : 'unknown';
        pending.delete(b.id); pending.set(b.id, { name, input: toolInput(name, b.input) });
      } else if (e.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string') pending.delete(b.tool_use_id);
    }
  }
  return [...pending.values()].at(-1) ?? null;
}

export function deadlineLine(deadline: Deadline): string {
  return deadline.tool ? `${codingDeadlineCode}: last tool call ${deadline.tool.name}: ${deadline.tool.input || '-'}`
    : `${codingDeadlineCode}: no tool call was running (waiting for the model)`;
}

/** The structured message the harness reports for a run it stopped at the deadline. */
export function deadlineMessage(deadline: Deadline): { status: 'failed'; summary: string } {
  return { status: 'failed', summary: `The coding run reached its time limit and was stopped before it finished. ${deadline.tool
    ? `Tool call still running: ${deadline.tool.name}: ${deadline.tool.input || '-'}` : 'No tool call was running; the agent was waiting for the model.'}` };
}
