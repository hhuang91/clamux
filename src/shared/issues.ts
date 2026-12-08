/**
 * Heuristics that connect sessions / branches / folders to GitHub issue numbers.
 * Everything here returns *suggestions*; the user confirms them in the UI.
 *
 * Numbers with 6+ digits are ignored on purpose: they are usually dates (e.g. a
 * branch called 261202_AB_planner_update), not issues.
 */

export interface NumberHit {
  number: number;
  confidence: number;
}

const MAX_ISSUE_DIGITS = 5;

function push(hits: Map<number, number>, raw: string | undefined, confidence: number): void {
  if (!raw || raw.length > MAX_ISSUE_DIGITS) return;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return;
  hits.set(n, Math.max(hits.get(n) ?? 0, confidence));
}

function toList(hits: Map<number, number>): NumberHit[] {
  return [...hits.entries()].map(([number, confidence]) => ({ number, confidence })).sort((a, b) => b.confidence - a.confidence);
}

/** Issue numbers a branch name points at, e.g. `fix/123-login`, `issue-45`, `gh_7`, `feature/login-#88`. */
export function issueNumbersFromBranch(branch: string | undefined): NumberHit[] {
  const hits = new Map<number, number>();
  if (!branch) return [];
  const b = branch.trim();
  // explicit markers
  for (const m of b.matchAll(/(?:^|[^a-z0-9])(?:issues?|gh|bug|ticket)[-_/#]?(\d+)(?!\d)/gi)) push(hits, m[1], 0.8);
  for (const m of b.matchAll(/#(\d+)(?!\d)/g)) push(hits, m[1], 0.8);
  // number as its own path segment / leading token: 123-foo, fix/123-foo, fix/123
  for (const m of b.matchAll(/(?:^|\/)(\d+)(?=$|[-_/.])/g)) push(hits, m[1], 0.6);
  // trailing number: fix-login-123
  for (const m of b.matchAll(/[-_](\d+)$/g)) push(hits, m[1], 0.5);
  return toList(hits);
}

/** Issue numbers a folder name points at, e.g. a worktree folder named `262` or `262_cs_rag`. */
export function issueNumbersFromFolder(folderName: string | undefined): NumberHit[] {
  const hits = new Map<number, number>();
  if (!folderName) return [];
  const f = folderName.trim();
  let m = /^(\d+)$/.exec(f);
  if (m) push(hits, m[1], 0.6);
  m = /^(?:issues?|gh)[-_]?(\d+)(?:$|[-_])/i.exec(f);
  if (m) push(hits, m[1], 0.7);
  m = /^(\d+)[-_]/.exec(f);
  if (m) push(hits, m[1], 0.35);
  return toList(hits);
}

export interface TextMention {
  number: number;
  /** "owner/name" when the mention was a full URL or an owner/name#123 reference. */
  repo?: string;
  kind: 'issue' | 'pull' | 'unknown';
}

/** `#123`, `owner/name#123` and GitHub issue / PR URLs in free text (prompts). */
export function issueMentionsFromText(text: string | undefined): TextMention[] {
  if (!text) return [];
  const out = new Map<string, TextMention>();
  for (const m of text.matchAll(/https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)/gi)) {
    const number = Number(m[4]);
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    out.set(`${repo}#${number}`, { number, repo, kind: m[3]!.toLowerCase() === 'pull' ? 'pull' : 'issue' });
  }
  for (const m of text.matchAll(/(?:^|[\s(\[,;:])(?:([\w.-]+\/[\w.-]+))?#(\d{1,5})(?!\d)\b/g)) {
    const number = Number(m[2]);
    const repo = m[1]?.toLowerCase();
    const key = `${repo ?? ''}#${number}`;
    if (!out.has(key) && !(repo === undefined && [...out.values()].some((v) => v.number === number))) {
      out.set(key, { number, repo, kind: 'unknown' });
    }
  }
  return [...out.values()];
}

/** "Fix login bug!" -> "fix-login-bug" */
export function slugify(text: string, maxLen = 40): string {
  const s = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastDash = cut.lastIndexOf('-');
  return (lastDash > maxLen * 0.5 ? cut.slice(0, lastDash) : cut).replace(/-+$/, '');
}

/** "Fix login bug!" -> "Fix_login_bug" (keeps case, underscores) */
export function snakeTitle(text: string, maxLen = 48): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const last = cut.lastIndexOf('_');
  return (last > maxLen * 0.5 ? cut.slice(0, last) : cut).replace(/_+$/, '');
}

export interface TemplateVars {
  repoPath?: string;
  repoParent?: string;
  repoName?: string;
  issue?: number | string;
  title?: string;
  name?: string;
  user?: string;
  sep?: string;
  now?: Date;
}

/** Expand a worktree path / branch template. Unknown tokens are left as-is. */
export function expandTemplate(template: string, v: TemplateVars): string {
  const now = v.now ?? new Date();
  const yy = String(now.getFullYear() % 100).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const slug = v.title ? slugify(v.title) : '';
  const map: Record<string, string> = {
    repoPath: v.repoPath ?? '',
    repoParent: v.repoParent ?? '',
    repoName: v.repoName ?? '',
    issue: v.issue !== undefined && v.issue !== '' ? String(v.issue) : '',
    slug,
    Slug: v.title ? snakeTitle(v.title) : '',
    name: v.name ?? (v.issue ? String(v.issue) : slug),
    user: v.user ?? '',
    date: `${now.getFullYear()}-${mm}-${dd}`,
    yymmdd: `${yy}${mm}${dd}`,
  };
  let out = template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in map ? map[key]! : whole));
  // tidy separators left behind by empty tokens: "issue--foo" / "x__y" / leading or trailing separators
  out = out.replace(/([-_])\1+/g, '$1').replace(/(^|[\\/])[-_]+/g, '$1').replace(/[-_]+($|[\\/])/g, '$1');
  return out;
}

export const DEFAULT_BRANCH_TEMPLATE = '{issue}-{slug}';
