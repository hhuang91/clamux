/**
 * Demo mode (`clamux hub --demo`): three made-up machines, two made-up repos, issues, PRs,
 * sessions, conversations and artifacts, so the UI can be tried and screenshotted without
 * any real session, repo or GitHub account. Nothing here reads ~/.claude, git or gh.
 */
import type { AgentEntities, ArtifactPreview, BranchList, ConversationItem, ConversationPage } from '../shared/protocol.js';
import { PROTOCOL_VERSION } from '../shared/protocol.js';
import type { Issue, MachineInfo, PullRequest, RepoInfo, SessionInfo, WorktreeInfo } from '../shared/types.js';
import type { AgentConn, Hub } from './hub.js';

const MIN = 60_000;
const RELEASE_REPLY =
  'Drafted the release notes in docs/releases/2.14.md and published a preview page for review. Highlights: faster checkout, the new cart summary, and Apple Pay behind a flag.\n\nCommit the notes and push them to the release/2.14 branch?';
const H = 60 * MIN;
const D = 24 * H;

const STOREFRONT = 'github.com/acme/storefront';
const PIPELINE = 'github.com/acme/ml-pipeline';

function machine(id: string, label: string, platform: string, home: string): MachineInfo {
  return {
    id,
    hostname: label,
    label,
    platform,
    user: 'alex',
    homeDir: home,
    claudeDir: platform === 'win32' ? `${home}\\.claude` : `${home}/.claude`,
    agentVersion: 'demo',
    capabilities: { git: true, gh: true, claude: true, terminal: true, terminalName: platform === 'win32' ? 'wt' : 'terminal', editor: true },
  };
}

function repo(machineId: string, id: string, name: string, mainPath: string, sep: string): RepoInfo {
  return { key: `${machineId}|${mainPath}`, id, machineId, name, mainPath, commonDir: `${mainPath}${sep}.git`, github: { host: 'github.com', owner: 'acme', name }, remoteUrl: `git@github.com:acme/${name}.git`, defaultBranch: 'main' };
}

function wt(machineId: string, repoId: string, path: string, branch: string, isMain: boolean, status?: Partial<NonNullable<WorktreeInfo['status']>>): WorktreeInfo {
  return {
    id: `${machineId}|${path.toLowerCase()}`,
    machineId,
    repoId,
    path,
    branch,
    head: 'a1b2c3d4e',
    isMain,
    exists: true,
    status: { changed: 0, untracked: 0, ahead: 0, behind: 0, upstream: `origin/${branch}`, checkedAt: Date.now(), ...status },
  };
}

let n = 0;
function uuid(prefix: string): string {
  n++;
  return `${prefix.padEnd(8, '0').slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function session(machineId: string, w: WorktreeInfo | undefined, cwd: string, p: Partial<SessionInfo> & { id: string }): SessionInfo {
  const now = Date.now();
  return {
    key: `${machineId}|${p.id}`,
    sessionId: p.id,
    machineId,
    presence: 'live',
    activity: 'idle',
    cwd,
    cwdExists: true,
    repoId: w?.repoId,
    worktreeId: w?.id,
    subpath: '',
    entrypoint: 'cli',
    kind: 'interactive',
    model: 'claude-opus-5-5',
    permissionMode: 'auto',
    version: '2.1.337',
    cacheTtlSec: 3600,
    startedAt: now - 3 * H,
    lastActivityAt: now - 2 * MIN,
    promptCount: 6,
    toolCount: 48,
    contextTokens: 182_000,
    hooked: true,
    mailbox: true,
    ...p,
  };
}

function svgChart(): string {
  const before = [380, 410, 520, 2400, 2100, 1900, 2300, 2450, 2200, 2380];
  const after = [360, 330, 350, 640, 590, 610, 600, 655, 620, 640];
  const x = (i: number) => 70 + i * 58;
  const y = (v: number) => 300 - (v / 2600) * 240;
  const line = (vals: number[]) => vals.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v).toFixed(1)}`).join(' ');
  const grid = [0, 500, 1000, 1500, 2000, 2500]
    .map((v) => `<line x1="60" x2="610" y1="${y(v)}" y2="${y(v)}" stroke="#ece8e1"/><text x="52" y="${y(v) + 4}" font-size="11" text-anchor="end" fill="#8c877e">${v}</text>`)
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360" font-family="Segoe UI, Helvetica, Arial, sans-serif">
<rect width="640" height="360" fill="#ffffff"/>
<text x="24" y="32" font-size="16" font-weight="700" fill="#1e1d1b">Checkout p95 latency (ms), k6 · 200 virtual users</text>
${grid}
<path d="${line(before)}" fill="none" stroke="#e5484d" stroke-width="3" stroke-linejoin="round"/>
<path d="${line(after)}" fill="none" stroke="#2b9a66" stroke-width="3" stroke-linejoin="round"/>
<circle cx="430" cy="52" r="5" fill="#e5484d"/><text x="442" y="56" font-size="12" fill="#57534c">before (per-line price rules)</text>
<circle cx="430" cy="72" r="5" fill="#2b9a66"/><text x="442" y="76" font-size="12" fill="#57534c">after (cached per request)</text>
<text x="335" y="340" font-size="11" text-anchor="middle" fill="#8c877e">minutes into the test</text>
</svg>`;
}

function svgFunnel(): string {
  const steps: [string, number, number][] = [
    ['Cart', 100, 100],
    ['Shipping', 74, 81],
    ['Payment', 58, 70],
    ['Confirmed', 41, 56],
  ];
  const bars = steps
    .map(([label, a, b], i) => {
      const y0 = 70 + i * 66;
      return `<text x="24" y="${y0 + 22}" font-size="13" fill="#1e1d1b">${label}</text>
<rect x="120" y="${y0}" width="${a * 4.6}" height="22" rx="4" fill="#d9d4cb"/><text x="${126 + a * 4.6}" y="${y0 + 16}" font-size="11" fill="#57534c">${a}%</text>
<rect x="120" y="${y0 + 26}" width="${b * 4.6}" height="22" rx="4" fill="#d97757"/><text x="${126 + b * 4.6}" y="${y0 + 42}" font-size="11" fill="#57534c">${b}%</text>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360" font-family="Segoe UI, Helvetica, Arial, sans-serif">
<rect width="640" height="360" fill="#ffffff"/>
<text x="24" y="34" font-size="16" font-weight="700" fill="#1e1d1b">Checkout funnel, v2.13 vs v2.14 beta</text>
<rect x="430" y="22" width="12" height="12" rx="2" fill="#d9d4cb"/><text x="448" y="33" font-size="12" fill="#57534c">v2.13</text>
<rect x="500" y="22" width="12" height="12" rx="2" fill="#d97757"/><text x="518" y="33" font-size="12" fill="#57534c">v2.14 beta</text>
${bars}
</svg>`;
}

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

interface Demo {
  machines: { info: MachineInfo; online: boolean; entities: AgentEntities }[];
  issues: Issue[];
  prs: PullRequest[];
  conversations: Record<string, ConversationItem[]>;
  setup: (hub: Hub, keys: Record<string, string>) => void;
}

function build(): Demo {
  const now = Date.now();
  const studio = machine('demo-studio', 'STUDIO-PC', 'win32', 'C:\\Users\\alex');
  const lab = machine('demo-lab', 'lab-gpu-01', 'linux', '/home/alex');
  const mac = machine('demo-mac', 'alex-macbook', 'darwin', '/Users/alex');
  // plan limits as clamux's status line saved them: the same account on both PCs, the lab's older;
  // the laptop has no status line yet
  studio.statusLineScript = 'C:\\Users\\alex\\.clamux\\statusline.mjs';
  studio.statusLine = 'clamux';
  studio.limits = { fiveHour: { usedPct: 62, resetsAt: now + 2 * H + 13 * MIN }, sevenDay: { usedPct: 81, resetsAt: now + 3 * D + 4 * H }, at: now - 2 * MIN };
  lab.statusLineScript = '/home/alex/.clamux/statusline.mjs';
  lab.statusLine = 'clamux';
  lab.limits = { fiveHour: { usedPct: 57, resetsAt: now + 2 * H + 13 * MIN }, sevenDay: { usedPct: 80, resetsAt: now + 3 * D + 4 * H }, at: now - 25 * MIN };
  mac.statusLineScript = '/Users/alex/.clamux/statusline.mjs';
  mac.statusLine = 'none';

  // ── STUDIO-PC
  const sMain = wt(studio.id, STOREFRONT, 'C:\\dev\\storefront', 'main', true, { behind: 3 });
  const s482 = wt(studio.id, STOREFRONT, 'C:\\dev\\storefront-wt\\482', '482-checkout-latency', false, { changed: 4, ahead: 2 });
  const sCart = wt(studio.id, STOREFRONT, 'C:\\dev\\storefront-wt\\cart-redesign', 'feat/cart-redesign', false, { changed: 7, untracked: 2, ahead: 6 });
  const sDocs = wt(studio.id, STOREFRONT, 'C:\\dev\\storefront-wt\\docs-refresh', 'docs/refresh', false);
  const pMain = wt(studio.id, PIPELINE, 'C:\\dev\\ml-pipeline', 'main', true, { untracked: 1 });
  const ids = {
    api: uuid('3fa04c1e'),
    web: uuid('a2c19b77'),
    notes: uuid('5b1e0d42'),
    release: uuid('9d3e5f10'),
    dag: uuid('c41f8a2b'),
    eval: uuid('5c7d21e9'),
    cartApi: uuid('e8a0f6c3'),
    ingest: uuid('7aa93b04'),
    tokens: uuid('2be6d8f1'),
  };
  const studioSessions: SessionInfo[] = [
    session(studio.id, s482, 'C:\\dev\\storefront-wt\\482\\services\\api', {
      id: ids.api,
      activity: 'working',
      subpath: 'services/api',
      aiTitle: 'Fix checkout latency spike',
      // a background session (claude --bg): Show / Close instead of a terminal of its own
      bgId: ids.api.slice(0, 8),
      kind: 'bg',
      firstPrompt: "Checkout p95 jumped to 2.4s after Friday's deploy (#482).",
      lastPrompt: 'Great. Please also add a regression test for the N+1 and open a PR.',
      peerName: 'api-3f',
      gitBranch: '482-checkout-latency',
      lastTool: { name: 'Bash', summary: 'Run the checkout unit tests', at: now - 20_000, done: false },
      todos: [
        { content: 'Reproduce with the k6 checkout scenario', status: 'completed' },
        { content: 'Profile the price-rules lookup', status: 'completed' },
        { content: 'Cache price rules per request', status: 'completed' },
        { content: 'Add a regression test for the N+1 query', status: 'in_progress', activeForm: 'Adding a regression test for the N+1 query' },
        { content: 'Open the PR with before / after numbers', status: 'pending' },
      ],
      contextTokens: 412_000,
      lastActivityAt: now - 15_000,
      cacheExpiresAt: now + 59 * MIN,
      startedAt: now - 2 * H,
      issueMentions: [482],
      artifacts: [
        { kind: 'file', path: 'C:\\dev\\storefront-wt\\482\\services\\api\\load-test-p95.png', title: 'p95 latency before and after caching the price rules (k6, 200 VUs).', at: now - 25 * MIN, source: 'SendUserFile' },
        { kind: 'file', path: 'C:\\dev\\storefront-wt\\482\\services\\api\\docs\\latency-report.md', at: now - 22 * MIN, source: 'Write' },
      ],
    }),
    session(studio.id, sCart, 'C:\\dev\\storefront-wt\\cart-redesign\\apps\\web', {
      id: ids.web,
      activity: 'waiting',
      subpath: 'apps/web',
      aiTitle: 'Cart redesign: summary panel',
      peerName: 'web-a2',
      gitBranch: 'feat/cart-redesign',
      pendingNotice: { kind: 'permission', message: 'Wants to use Bash: npm run e2e -- --headed', at: now - 4 * MIN },
      statusSince: now - 4 * MIN,
      lastActivityAt: now - 4 * MIN,
      cacheExpiresAt: now + 55 * MIN,
      todos: [
        { content: 'Build the summary panel component', status: 'completed' },
        { content: 'Wire totals to the new cart API', status: 'completed' },
        { content: 'Keyboard and screen reader pass', status: 'completed' },
        { content: 'Run the e2e suite', status: 'in_progress', activeForm: 'Running the e2e suite' },
        { content: 'Screenshots for the PR', status: 'pending' },
        { content: 'Update the design doc', status: 'pending' },
      ],
      contextTokens: 268_000,
    }),
    session(studio.id, sMain, 'C:\\dev\\storefront', {
      id: ids.release,
      aiTitle: 'Release notes for v2.14',
      lastAssistantText: RELEASE_REPLY,
      turnEndedAt: now - 4 * MIN,
      lastAssistantAt: now - 4 * MIN,
      lastActivityAt: now - 4 * MIN,
      statusSince: now - 4 * MIN,
      cacheExpiresAt: now + 56 * MIN,
      peerName: 'storefront-9d',
      gitBranch: 'main',
      remote: { url: 'https://claude.ai/code/demo-session' },
      awaySummary: 'You asked for v2.14 release notes. They are drafted from the 23 merged PRs since v2.13, with a preview page published for the team and a funnel chart comparing v2.13 to the beta.',
      awaySummaryAt: now - 4 * MIN,
      artifacts: [
        { kind: 'file', path: 'C:\\dev\\storefront\\docs\\releases\\2.14.md', at: now - 6 * MIN, source: 'Write' },
        { kind: 'file', path: 'C:\\dev\\storefront\\build\\checkout-funnel.png', title: 'Checkout funnel, v2.13 vs the v2.14 beta.', at: now - 5 * MIN, source: 'SendUserFile' },
        { kind: 'link', url: 'https://claude.ai/artifact/demo-release-notes', title: 'v2.14 release notes (preview page)', at: now - 4 * MIN, source: 'link' },
      ],
    }),
    session(studio.id, pMain, 'C:\\dev\\ml-pipeline', {
      id: ids.dag,
      presence: 'interrupted',
      activity: 'unknown',
      aiTitle: 'Nightly training DAG refactor',
      endedAt: now - 2 * H,
      lastActivityAt: now - 2 * H,
      cacheExpiresAt: now - 1 * H,
      gitBranch: 'main',
      lastAssistantText: 'Split the nightly DAG into fetch, train and evaluate stages; the retry policy is next.',
    }),
    session(studio.id, undefined, 'C:\\Users\\alex\\notes', {
      id: ids.notes,
      aiTitle: 'Weekly planning notes',
      // idle for a day on the first plugin release, whose mailbox gave up: messages queue
      mailbox: undefined,
      plugin: { state: 'waiting', version: '0.1.0', installed: '0.2.0', bundled: '0.2.0' },
      lastActivityAt: now - 26 * H,
      turnEndedAt: now - 26 * H,
      cacheExpiresAt: now - 25 * H,
      peerName: 'notes-5b',
      contextTokens: 41_000,
      lastAssistantText: 'Moved the open items to next week and grouped them by project.',
    }),
    // history
    session(studio.id, sCart, 'C:\\dev\\storefront-wt\\cart-redesign\\apps\\web', { id: uuid('11aa22bb'), presence: 'ended', activity: 'unknown', aiTitle: 'Cart redesign: spike on the layout', lastActivityAt: now - 3 * D, endedAt: now - 3 * D }),
    session(studio.id, sCart, 'C:\\dev\\storefront-wt\\cart-redesign\\apps\\web', { id: uuid('33cc44dd'), presence: 'ended', activity: 'unknown', aiTitle: 'Design review notes for the cart', lastActivityAt: now - 4 * D, endedAt: now - 4 * D }),
    session(studio.id, s482, 'C:\\dev\\storefront-wt\\482', { id: uuid('55ee66ff'), presence: 'ended', activity: 'unknown', aiTitle: 'Triage #482 with the on-call notes', lastActivityAt: now - 5 * D, endedAt: now - 5 * D }),
  ];

  // ── lab-gpu-01
  const lMain = wt(lab.id, PIPELINE, '/home/alex/ml-pipeline', 'main', true);
  const lEval = wt(lab.id, PIPELINE, '/home/alex/ml-pipeline-wt/517-eval-harness', '517-eval-harness', false, { changed: 3, ahead: 5 });
  const lCart = wt(lab.id, STOREFRONT, '/home/alex/storefront-wt/cart-redesign', 'feat/cart-redesign', false, { changed: 2 });
  const labSessions: SessionInfo[] = [
    session(lab.id, lEval, '/home/alex/ml-pipeline-wt/517-eval-harness', {
      id: ids.eval,
      activity: 'working',
      aiTitle: 'Eval harness for the ranking model',
      peerName: 'eval-5c',
      gitBranch: '517-eval-harness',
      lastTool: { name: 'Bash', summary: 'Evaluate 3 checkpoints on the holdout set', at: now - 40_000, done: false },
      subagentsActive: 2,
      todos: [
        { content: 'Load the holdout split', status: 'completed' },
        { content: 'Score checkpoints in parallel', status: 'in_progress', activeForm: 'Scoring checkpoints in parallel' },
        { content: 'NDCG@10 and recall@50 report', status: 'pending' },
        { content: 'Plot the comparison', status: 'pending' },
      ],
      remote: { bridgeSessionId: 'session_demo', url: 'https://claude.ai/code/demo-session-2' },
      contextTokens: 238_000,
      lastActivityAt: now - 40_000,
      cacheExpiresAt: now + 59 * MIN,
    }),
    session(lab.id, lCart, '/home/alex/storefront-wt/cart-redesign/services/cart', {
      id: ids.cartApi,
      subpath: 'services/cart',
      aiTitle: 'Cart API endpoints',
      peerName: 'cart-e8',
      gitBranch: 'feat/cart-redesign',
      lastActivityAt: now - 51 * MIN,
      turnEndedAt: now - 51 * MIN,
      cacheExpiresAt: now + 9 * MIN,
      lastAssistantText: 'The summary endpoint returns totals, discounts and shipping estimates in one call; the contract is in docs/api/cart-v2.md.',
    }),
    session(lab.id, lMain, '/home/alex/ml-pipeline', {
      id: ids.ingest,
      presence: 'ended',
      activity: 'unknown',
      aiTitle: 'Dataset v7 ingestion',
      lastActivityAt: now - 5 * H,
      endedAt: now - 5 * H,
      lastAssistantText: 'Ingested 1.2M images into v7; 3.1% were near-duplicates and are flagged for review.',
    }),
  ];

  // ── alex-macbook (offline: last known state)
  const mMain = wt(mac.id, STOREFRONT, '/Users/alex/code/storefront', 'main', true);
  const macSessions: SessionInfo[] = [
    session(mac.id, mMain, '/Users/alex/code/storefront/packages/ui', {
      id: ids.tokens,
      subpath: 'packages/ui',
      aiTitle: 'Design tokens cleanup',
      lastActivityAt: now - 3 * H,
      cacheExpiresAt: now - 2 * H,
    }),
  ];

  const L = (name: string, color: string) => ({ name, color });
  const issue = (repoId: string, number: number, title: string, labels: { name: string; color: string }[], assignees: string[], milestone: string | undefined, age: number): Issue => ({
    id: `${repoId}#${number}`,
    repoId,
    number,
    title,
    state: 'OPEN',
    url: `https://github.com/acme/${repoId.split('/').pop()}/issues/${number}`,
    labels,
    assignees,
    milestone,
    author: assignees[0] ?? 'sam',
    updatedAt: now - age,
  });
  const bug = L('bug', 'd73a4a');
  const perf = L('performance', 'fbca04');
  const p1 = L('P1', 'b60205');
  const feature = L('feature', 'a2eeef');
  const ux = L('ux', '7057ff');
  const issues: Issue[] = [
    issue(STOREFRONT, 482, 'Checkout p95 above 2s at peak since Friday', [bug, perf, p1], ['alex'], 'v2.14', 30 * MIN),
    issue(STOREFRONT, 490, 'Cart redesign: summary panel and API', [feature, ux], ['alex', 'sam'], 'v2.15', 2 * H),
    issue(STOREFRONT, 476, 'Search suggestions flicker on slow networks', [bug, ux], ['sam'], 'v2.14', 5 * H),
    issue(STOREFRONT, 471, 'Apple Pay in checkout', [feature], ['jordan'], 'v2.15', 1 * D),
    issue(STOREFRONT, 469, 'Flaky e2e: wishlist sync', [L('test', '0e8a16'), L('flaky', 'e99695')], [], undefined, 2 * D),
    issue(STOREFRONT, 465, 'Move CI to Node 24', [L('chore', 'cfd3d7')], ['jordan'], undefined, 3 * D),
    issue(STOREFRONT, 460, 'Product page LCP regression on mobile', [perf], ['sam'], 'v2.14', 4 * D),
    issue(STOREFRONT, 455, 'Translate checkout to Japanese', [L('i18n', 'c5def5')], [], 'v2.15', 6 * D),
    issue(STOREFRONT, 452, 'Gift cards: partial redemption', [feature], ['jordan'], 'v2.15', 7 * D),
    issue(STOREFRONT, 447, 'Orders export times out for large shops', [bug, L('P2', 'd93f0b')], ['alex'], undefined, 9 * D),
    issue(STOREFRONT, 441, 'Docs: local dev with docker compose', [L('docs', '0075ca')], [], undefined, 12 * D),
    issue(PIPELINE, 517, 'Eval harness: compare checkpoints on the holdout set', [feature], ['alex'], 'Q1 models', 1 * H),
    issue(PIPELINE, 512, 'Dataset v7: dedupe near-identical images', [L('data', '5319e7')], ['priya'], 'Q1 models', 8 * H),
    issue(PIPELINE, 509, 'Training OOM with batch 64 on 40 GB cards', [bug], ['alex'], undefined, 2 * D),
    // closed already: the badge of the session still linked to it turns solid purple
    { ...issue(PIPELINE, 503, 'Nightly DAG: retry transient storage errors', [L('infra', '1d76db')], [], undefined, 4 * D), state: 'CLOSED' },
  ];
  const pr = (repoId: string, number: number, title: string, head: string, closes: number[], isDraft: boolean, review?: string): PullRequest => ({
    id: `${repoId}!${number}`,
    repoId,
    number,
    title,
    state: 'OPEN',
    url: `https://github.com/acme/${repoId.split('/').pop()}/pull/${number}`,
    headRefName: head,
    isDraft,
    reviewDecision: review,
    closingIssues: closes,
    author: 'alex',
    updatedAt: now - H,
  });
  const prs = [
    pr(STOREFRONT, 493, 'Cart redesign (work in progress)', 'feat/cart-redesign', [490], true),
    pr(STOREFRONT, 488, 'Cache price rules per request', '482-checkout-latency', [482], false, 'APPROVED'),
    pr(PIPELINE, 519, 'Eval harness skeleton', '517-eval-harness', [517], true),
    // merged yesterday: its worktree shows "merged"
    { ...pr(STOREFRONT, 486, 'Refresh the docs landing page', 'docs/refresh', [], false, 'APPROVED'), state: 'MERGED', mergedAt: now - 20 * H, closedAt: now - 20 * H },
  ];

  const apiKey = `${studio.id}|${ids.api}`;
  const evalKey = `${lab.id}|${ids.eval}`;
  const webKey = `${studio.id}|${ids.web}`;
  const cartKey = `${lab.id}|${ids.cartApi}`;
  const releaseKey = `${studio.id}|${ids.release}`;
  const conversations: Record<string, ConversationItem[]> = {
    // ends asking to commit and push: the chat suggests answering where you type
    [releaseKey]: [
      { kind: 'user', text: 'Draft the release notes for v2.14 from the merged PRs, and publish a preview page for the team.', at: now - 3 * H },
      { kind: 'tool', toolName: 'Bash', text: 'List the PRs merged since v2.13', at: now - 3 * H + MIN },
      { kind: 'tool', toolName: 'Write', text: 'docs/releases/2.14.md', at: now - 3 * H + 6 * MIN },
      { kind: 'assistant', text: RELEASE_REPLY, at: now - 4 * MIN },
      // the recap Claude Code adds a few minutes after a turn: the question still waits
      { kind: 'system', text: 'While you were away: the v2.14 release notes are drafted and a preview page is published; it waits for you to approve the commit and push.', at: now - MIN },
    ],
    [apiKey]: [
      ...earlierWork(now - 27 * H),
      { kind: 'system', text: 'Conversation compacted (automatically): 948k → 61k tokens', at: now - 2 * H - 5 * MIN },
      { kind: 'user', text: "Checkout p95 jumped to 2.4s after Friday's deploy (#482). Find the cause and fix it, with a load test before and after.", at: now - 2 * H },
      { kind: 'assistant', text: "I'll reproduce it with the k6 checkout scenario first, then profile the checkout endpoint.", at: now - 2 * H + MIN },
      { kind: 'tool', toolName: 'Read', text: 'price-rules.ts', at: now - 2 * H + 2 * MIN },
      { kind: 'tool', toolName: 'Grep', text: '"loadPriceRules" in src', at: now - 2 * H + 2 * MIN },
      { kind: 'tool', toolName: 'Bash', text: 'Run the k6 checkout scenario (200 VUs)', at: now - 2 * H + 3 * MIN },
      { kind: 'tool', toolName: 'Bash', text: 'Profile POST /checkout with clinic flame', at: now - 2 * H + 9 * MIN },
      {
        kind: 'assistant',
        text: "## Found it\n\nFriday's deploy moved the price-rules lookup inside the cart-line loop, so a 40-line cart runs **40 queries** instead of one.\n\n| | before | after |\n|---|---|---|\n| p50 | 380 ms | 210 ms |\n| p95 | 2.4 s | 640 ms |\n\nThe fix caches the rules once per request (`PriceRuleCache`).",
        at: now - 70 * MIN,
      },
      {
        kind: 'clamux',
        from: 'the Claude session "eval-5c" (Eval harness for the ranking model) on lab-gpu-01, ml-pipeline @ 517-eval-harness, folder /home/alex/ml-pipeline-wt/517-eval-harness',
        text: 'The ranking eval calls /v2/products/score with batches of up to 500 ids. Is that still inside the latency budget after your change?',
        at: now - 50 * MIN,
      },
      { kind: 'assistant', text: 'Yes: a 500-id batch now takes about 180 ms (it was 1.9 s). I sent eval-5c the numbers.', at: now - 48 * MIN },
      { kind: 'tool', toolName: 'SendMessage', text: '→ eval-5c: latency numbers for 500-id batches', at: now - 48 * MIN },
      { kind: 'artifact', files: ['C:\\dev\\storefront-wt\\482\\services\\api\\load-test-p95.png'], text: 'p95 latency before and after caching the price rules (k6, 200 VUs).', at: now - 25 * MIN },
      { kind: 'clamux', from: 'the user, sent from the clamux dashboard', text: 'Great. Please also add a regression test for the N+1 and open a PR.', at: now - 4 * MIN },
      { kind: 'assistant', text: 'On it: a test that asserts one price-rules query per checkout, then I will push the branch and open the PR with these numbers.', at: now - 3 * MIN },
      { kind: 'tool', toolName: 'Edit', text: 'checkout.test.ts', at: now - 2 * MIN },
      { kind: 'tool', toolName: 'Bash', text: 'Run the checkout unit tests', at: now - 20_000 },
    ],
    [webKey]: [
      { kind: 'user', text: 'Build the new cart summary panel from the design in #490. Use the new cart API from the lab session once it lands.', at: now - 3 * H },
      { kind: 'tool', toolName: 'Read', text: 'CartSummary.tsx', at: now - 3 * H + MIN },
      { kind: 'assistant', text: 'The panel is built and wired to `/cart/v2/summary`. Running the e2e suite next to check the checkout flow end to end.', at: now - 5 * MIN },
    ],
    [cartKey]: [
      { kind: 'user', text: 'Design the cart summary endpoint for the redesign (#490). The web session on STUDIO-PC will consume it.', at: now - 4 * H },
      { kind: 'assistant', text: 'The summary endpoint returns totals, discounts and shipping estimates in one call; the contract is in `docs/api/cart-v2.md`.', at: now - 51 * MIN },
    ],
  };

  const setup = (hub: Hub) => {
    const store = hub.store;
    const link = (a: string, b: string, kind: 'user' | 'messages', count?: number, note?: string) =>
      store.data.links.push({ id: `demo-${a}-${b}`, a, b, kind, createdAt: now - 2 * H, messageCount: count, lastMessageAt: count ? now - 48 * MIN : undefined, note });
    link(apiKey, evalKey, 'messages', 3);
    link(webKey, cartKey, 'user', undefined, 'Agree on the cart v2 API contract');
    store.data.messages.push(
      { id: 'demo-m1', from: evalKey, to: apiKey, text: 'The ranking eval calls /v2/products/score with batches of up to 500 ids. Is that still inside the latency budget after your change?', at: now - 50 * MIN, state: 'delivered', deliveredAt: now - 50 * MIN },
      { id: 'demo-m2', from: apiKey, to: evalKey, text: 'Yes: a 500-id batch now takes about 180 ms (it was 1.9 s).', at: now - 48 * MIN, state: 'delivered', deliveredAt: now - 48 * MIN },
      { id: 'demo-m3', from: 'user', to: apiKey, text: 'Great. Please also add a regression test for the N+1 and open a PR.', at: now - 4 * MIN, state: 'delivered', deliveredAt: now - 4 * MIN },
    );
    store.setMeta(apiKey, { issue: { repoId: STOREFRONT, number: 482 }, ackAt: now - MIN });
    store.setMeta(webKey, { issue: { repoId: STOREFRONT, number: 490 } });
    store.setMeta(cartKey, { issue: { repoId: STOREFRONT, number: 490 }, ackAt: now - 30 * MIN });
    store.setMeta(evalKey, { issue: { repoId: PIPELINE, number: 517 } });
    store.setMeta(`${studio.id}|${ids.dag}`, { issue: { repoId: PIPELINE, number: 503 } });
  };

  // made-up usage (USD at API prices over 5 hours / 7 days) for the usage panel
  const usage: Record<string, [number, number]> = {
    [ids.api]: [18.4, 96.2],
    [ids.web]: [9.1, 41.8],
    [ids.cartApi]: [6.3, 22.5],
    [ids.eval]: [3.2, 15.7],
    [ids.dag]: [0, 28.4],
    [ids.release]: [1.9, 12.3],
    [ids.ingest]: [0.8, 9.6],
    [ids.notes]: [0, 3.1],
    [ids.tokens]: [0, 6.2],
  };
  for (const s of [...studioSessions, ...labSessions, ...macSessions]) {
    const u = usage[s.sessionId];
    if (u) s.usage = { h5: { cost: u[0], tokens: Math.round(u[0] * 3.1e6) }, d7: { cost: u[1], tokens: Math.round(u[1] * 3.1e6) } };
  }

  const entities = (machineId: string, repos: RepoInfo[], worktrees: WorktreeInfo[], sessions: SessionInfo[]): AgentEntities => ({ repos, worktrees, sessions: sessions.filter((s) => s.machineId === machineId) });
  return {
    machines: [
      {
        info: studio,
        online: true,
        entities: entities(studio.id, [repo(studio.id, STOREFRONT, 'storefront', 'C:\\dev\\storefront', '\\'), repo(studio.id, PIPELINE, 'ml-pipeline', 'C:\\dev\\ml-pipeline', '\\')], [sMain, s482, sCart, sDocs, pMain], studioSessions),
      },
      {
        info: lab,
        online: true,
        entities: entities(lab.id, [repo(lab.id, PIPELINE, 'ml-pipeline', '/home/alex/ml-pipeline', '/'), repo(lab.id, STOREFRONT, 'storefront', '/home/alex/storefront', '/')], [lMain, lEval, lCart], labSessions),
      },
      { info: mac, online: false, entities: entities(mac.id, [repo(mac.id, STOREFRONT, 'storefront', '/Users/alex/code/storefront', '/')], [mMain], macSessions) },
    ],
    issues,
    prs,
    conversations,
    setup,
  };
}

const DOC_LATENCY = `# Checkout latency report

**Issue:** #482 · **Branch:** 482-checkout-latency

## What happened

Since the v2.13 deploy, checkout p95 sat above 2 s at peak. The price-rules lookup ran once per cart line, so a 40-line cart made 40 queries.

## Fix

Load the rules once per request (\`PriceRuleCache\`) and pass them down.

| | before | after |
|---|---|---|
| p50 | 380 ms | 210 ms |
| p95 | 2.4 s | 640 ms |

## Follow-ups

- Regression test: one price-rules query per checkout
- Alert on p95 above 1 s for 10 minutes
`;

const DOC_RELEASE = `# storefront v2.14

## Highlights

- **Faster checkout:** p95 down from 2.4 s to 640 ms (#482)
- **Cart summary panel** with live totals (#490)
- **Apple Pay** behind the \`applePay\` flag (#471)

## Fixes

- Search suggestions no longer flicker on slow networks (#476)
- Wishlist sync retries on conflict (#469)

## Upgrade notes

Run the price-rules migration before deploying.
`;

/** The day before in the demo's main session, so its chat has history to page back through. */
function earlierWork(start: number): ConversationItem[] {
  const steps: [string, [string, string][], string][] = [
    ['Set up a k6 load test for checkout: 200 virtual users, carts of 5 to 40 lines.', [['Write', 'checkout.k6.js']], 'Added `load/checkout.k6.js`: ramps to 200 virtual users, carts of 5 to 40 lines.'],
    ['Run it against staging first, gently.', [['Bash', 'Run k6 against staging (10 VUs)']], 'Smoke run passed: p95 410 ms at 10 virtual users, no errors.'],
    ['Add a latency panel split by cart size.', [['Read', 'grafana/checkout.json'], ['Edit', 'grafana/checkout.json']], 'The checkout dashboard now splits p50 and p95 by cart-size bucket.'],
    ['Big carts look slower even on staging. Why?', [['Grep', '"cartLines" in services/api'], ['Read', 'checkout.ts']], 'Each cart line triggers its own price lookup. It is cheap on staging only because the rules table there is tiny.'],
    ['Load production-sized price rules into staging.', [['Bash', 'Load the anonymized price-rules dump into staging']], 'Staging now has 180k price rules, like production.'],
    ['Re-run the full test.', [['Bash', 'Run k6 against staging (200 VUs)']], 'With real-sized rules staging matches production: p95 2.3 s for 40-line carts.'],
    ['Is the database the bottleneck?', [['Bash', 'Query pg_stat_statements on staging']], 'The rules query runs 40 times per checkout; each takes about 50 ms. The database itself is fine.'],
    ['Check the error budget for this month.', [['Read', 'slo/checkout.yaml']], 'Checkout latency has used 70% of its monthly error budget, mostly since Friday.'],
    ['Draft the incident note.', [['Write', 'docs/incidents/checkout-latency.md']], 'Drafted the incident note: timeline, impact, the k6 numbers and next steps.'],
    ['Ask the pricing team whether rules can change mid-request.', [['SendMessage', '→ pricing-7e: can price rules change during one checkout?']], 'Asked pricing-7e; they confirmed rules only change on deploys, so caching per request is safe.'],
    ['Stop here for today.', [], 'Stopping. Tomorrow: fix the per-line lookup and prove it with the same load test.'],
  ];
  const out: ConversationItem[] = [];
  let t = start;
  for (const [ask, tools, reply] of steps) {
    out.push({ kind: 'user', text: ask, at: t });
    for (const [toolName, text] of tools) out.push({ kind: 'tool', toolName, text, at: (t += 2 * MIN) });
    out.push({ kind: 'assistant', text: reply, at: (t += 3 * MIN) });
    t += 25 * MIN;
  }
  return out;
}

/** The demo world's branches for one of its worktrees (by path). */
function demoBranches(demo: Demo, machineId: string, wtPath: string): BranchList {
  const m = demo.machines.find((x) => x.info.id === machineId);
  const wt = m?.entities.worktrees.find((w) => w.path === wtPath);
  if (!m || !wt) throw new Error('not a worktree clamux knows about');
  const here = m.entities.worktrees.filter((w) => w.repoId === wt.repoId && w.branch);
  const local = [...here.map((w) => ({ name: w.branch!, worktree: w.path })), { name: 'release/2.13' }, { name: 'spike/edge-cache' }];
  return { current: wt.branch, local, remote: ['origin/main', 'origin/release/2.14', 'origin/feat/apple-pay', 'origin/feat/cart-redesign'] };
}

/** Fill a hub with the demo world. */
export function startDemo(hub: Hub): void {
  const demo = build();
  demo.setup(hub, {});
  for (const m of demo.machines) {
    const conn: AgentConn = {
      machineId: m.info.id,
      local: m.info.id === hub.opts.machineId,
      call: async (method, params) => {
        const p = (params ?? {}) as { sessionId?: string; path?: string; limit?: number; before?: number; branch?: string };
        const key = `${m.info.id}|${p.sessionId ?? ''}`;
        switch (method) {
          case 'session.conversation': {
            // pages of at most 40, so the demo chat shows "Load earlier messages"
            const all = (demo.conversations[key] ?? [{ kind: 'assistant', text: 'This is a demo session: its conversation is not part of the demo.' }]).map((it, i) => ({ ...it, pos: i * 1000 }));
            const before = typeof p.before === 'number' ? p.before : Infinity;
            const items = all.filter((it) => it.pos < before).slice(-Math.min(p.limit ?? 80, 40));
            const start = items[0]?.pos ?? 0;
            return { items, start, more: start > 0 } satisfies ConversationPage;
          }
          case 'git.branches':
            return demoBranches(demo, m.info.id, p.path ?? '');
          case 'worktree.checkout':
            return { ok: true, branch: p.branch };
          case 'mailbox.cancel':
            return { result: 'removed' };
          case 'artifact.preview': {
            const path = p.path ?? '';
            if (/\.png$/i.test(path)) {
              const svg = /funnel/i.test(path) ? svgFunnel() : svgChart();
              return { type: 'image', mime: 'image/svg+xml', data: b64(svg), size: svg.length } satisfies ArtifactPreview;
            }
            const text = /releases/i.test(path) ? DOC_RELEASE : DOC_LATENCY;
            return { type: 'text', text, truncated: false, size: text.length } satisfies ArtifactPreview;
          }
          case 'mailbox.deliver':
            // only sessions whose mailbox listens take it right away
            return { state: m.entities.sessions.find((x) => x.sessionId === p.sessionId)?.mailbox ? 'delivered' : 'queued' };
          default:
            return { ok: true, demo: true };
        }
      },
      close: () => undefined,
    };
    hub.attachAgent(conn, { t: 'hello', protocol: PROTOCOL_VERSION, machine: m.info });
    hub.onSnapshot(m.info.id, m.entities);
    if (!m.online) {
      hub.detachAgent(conn);
      const rec = hub.machines.get(m.info.id);
      if (rec) hub.machines.set(m.info.id, { ...rec, lastSeen: Date.now() - 3 * H });
    }
  }
  hub.github.setDemo(demo.issues, demo.prs);
}
