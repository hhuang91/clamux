/**
 * Actions that leave the machine: commit, push, merge, a pull request or issue, a comment,
 * deploying or publishing. Claude Code hands a clamux message to a session as a note, not as you
 * typing, so a session (and auto mode) usually holds back on these until you say so where you
 * type: its terminal, or its page on claude.ai (Remote Control).
 *
 * Basic on purpose: a few action words, matched as words. A message that only mentions one
 * ("before you push back on this…") costs a click on Send anyway.
 */
const ACTIONS: [label: string, re: RegExp][] = [
  ['a commit', /\bcommit(?:s|ted|ting)?\b/i],
  ['a push', /\bpush(?:es|ed|ing)?\b/i],
  ['a merge', /\bmerg(?:e|es|ed|ing)\b/i],
  ['a pull request', /\b(?:open|create|file|raise|submit|close|reopen|update)\w*\s+(?:(?:a|an|the|this|that|new|draft)\s+)*(?:pr|pull request)s?\b/i],
  ['an issue', /\b(?:open|create|file|raise|close|reopen)\w*\s+(?:(?:a|an|the|this|that|new)\s+)*issues?\b/i],
  ['a comment', /\b(?:comment|reply|respond|post)\w*\s+(?:on|to|in)\s+(?:(?:a|the|this|that)\s+)*(?:pr|pull request|issue|review|thread|channel)\b/i],
  ['a deploy or publish', /\b(?:deploy|publish)(?:s|ed|ing)?\b/i],
];

/** Which of the actions a message talks about (labels, in a fixed order). */
export function outwardActions(text: string): string[] {
  return ACTIONS.filter(([, re]) => re.test(text)).map(([label]) => label);
}

/**
 * A reply that asks you to approve one: its last paragraph is a question that names one. Replies
 * that only report what was done ("Committed and pushed …") don't count.
 */
export function asksToAct(text: string): string[] {
  const last = text.trim().split(/\n\s*\n/).pop() ?? '';
  return last.includes('?') ? outwardActions(last) : [];
}

/** "a commit, a push and a merge" */
export function listActions(labels: string[]): string {
  return labels.length <= 1 ? (labels[0] ?? '') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * What the latest reply asks you to approve, if nothing answered it: only notes came after it,
 * like the "while you were away" recap Claude Code adds minutes after a turn, or a compaction.
 * Anything else after it (a message, more tool runs) means it has moved on.
 */
export function pendingAsk(rows: { kind: string; text?: string }[]): string[] {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === 'system') continue;
    return r.kind === 'assistant' && r.text ? asksToAct(r.text) : [];
  }
  return [];
}
