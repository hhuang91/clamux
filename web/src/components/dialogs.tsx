import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AlertTriangle, CircleDot, Globe, Link2, MonitorUp, Play, RotateCcw, Send, Settings } from 'lucide-react';
import type { BranchList } from '@shared/protocol';
import type { SessionView, WorktreeInfo } from '@shared/types';
import { DEFAULT_BRANCH_TEMPLATE, expandTemplate, slugify } from '@shared/issues';
import { baseName, dirName, joinPath, pathSep } from '@shared/paths';
import { CLIENT_KEY_COMMAND, deviceKey, forwardCommand, shortKey } from '@shared/remote';
import { api, type StartParams } from '../api';
import { launchPrefs, saveLaunchPrefs } from '../lib/launchPrefs';
import { askNotificationPermission } from '../lib/notify';
import { ago, copyText, hueColor } from '../lib/format';
import { repoFullName, statusOf, titleOf, worktreeLabel } from '../lib/model';
import { toast, ui, useStore, type Dialog, type NewSessionPreset } from '../store';
import { Code, Field, Modal, StatusDot, Toggle } from './ui';

// ───────────────────────────── new session ─────────────────────────────

function inferPathTemplate(wts: WorktreeInfo[], mainPath: string | undefined): string {
  const parents = new Map<string, number>();
  for (const w of wts) {
    if (w.isMain || /[\\/]\.claude[\\/]worktrees[\\/]/.test(w.path)) continue;
    const p = dirName(w.path);
    parents.set(p, (parents.get(p) ?? 0) + 1);
  }
  const best = [...parents.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) return joinPath(best[0], '{name}');
  if (!mainPath) return '';
  return joinPath(dirName(mainPath), `${baseName(mainPath)}-worktrees`, '{name}');
}


export function NewSessionDialog({ preset }: { preset?: NewSessionPreset }) {
  const st = useStore(useShallow((s) => ({ machines: s.machines, repos: s.repos, worktrees: s.worktrees, sessions: s.sessions, issues: s.issues, settings: s.settings, hub: s.hub })));
  const online = Object.values(st.machines).filter((m) => m.online);
  const presetWt = preset?.worktreeId ? st.worktrees[preset.worktreeId] : undefined;
  const initialMachine =
    preset?.machineId ??
    presetWt?.machineId ??
    (preset?.repoId ? st.repos[preset.repoId]?.checkouts.find((c) => c.machineId === st.hub?.machineId)?.machineId ?? st.repos[preset.repoId]?.checkouts[0]?.machineId : undefined) ??
    st.hub?.machineId ??
    online[0]?.id ??
    '';
  const [machineId, setMachineId] = useState(initialMachine);
  const lastUse = (repoId: string) => Math.max(0, ...Object.values(st.sessions).filter((s) => s.repoId === repoId && s.machineId === machineId).map((s) => s.lastActivityAt ?? 0));
  const reposHere = Object.values(st.repos)
    .filter((r) => r.checkouts.some((c) => c.machineId === machineId))
    .sort((a, b) => lastUse(b.id) - lastUse(a.id) || a.name.localeCompare(b.name));
  const [repoId, setRepoId] = useState(preset?.repoId ?? presetWt?.repoId ?? reposHere[0]?.id ?? '');
  const repo = st.repos[repoId];
  const checkout = repo?.checkouts.find((c) => c.machineId === machineId);
  const wts = Object.values(st.worktrees)
    .filter((w) => w.machineId === machineId && w.repoId === repoId && w.exists)
    .sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.path.localeCompare(b.path));
  const [mode, setMode] = useState<'existing' | 'new'>(preset?.issue && !preset.worktreeId ? 'new' : 'existing');
  const [wtId, setWtId] = useState(preset?.worktreeId ?? '');
  const wt = st.worktrees[wtId] ?? wts[0];
  const [subpath, setSubpath] = useState(preset?.subpath ?? '');
  const [issueNum, setIssueNum] = useState<number | ''>(preset?.issue?.number ?? '');
  const issue = issueNum ? st.issues[`${repoId}#${issueNum}`] : undefined;
  const repoIssues = Object.values(st.issues)
    .filter((i) => i.repoId === repoId && i.state === 'OPEN')
    .sort((a, b) => b.number - a.number);
  const prefs = st.settings.repoPrefs[repoId] ?? {};
  const pathTemplate = prefs.worktreePathTemplate || inferPathTemplate(wts, checkout?.mainPath);

  const [branch, setBranch] = useState('');
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  // model, effort and Remote Control start from what was picked last time
  const [model, setModel] = useState(() => launchPrefs().model ?? '');
  const [effort, setEffort] = useState(() => launchPrefs().effort ?? '');
  const [remote, setRemote] = useState(() => !!launchPrefs().remoteControl);
  const [background, setBackground] = useState(() => launchPrefs().background);
  const [prompt, setPrompt] = useState('');
  const [base, setBase] = useState('');
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  /** existing worktree: keep its branch, create a new one, or check out another */
  const [branchMode, setBranchMode] = useState<'keep' | 'new' | 'switch'>('keep');
  const [switchTo, setSwitchTo] = useState('');
  const [branchList, setBranchList] = useState<BranchList | null>(null);
  const [branchErr, setBranchErr] = useState('');

  useEffect(() => {
    setBranchList(null);
    setBranchErr('');
    if (mode !== 'existing' || branchMode === 'keep' || !wt) return;
    let live = true;
    api
      .branches(wt.id)
      .then((b) => live && setBranchList(b))
      .catch((e: Error) => live && setBranchErr(e.message));
    return () => {
      live = false;
    };
  }, [mode, branchMode, wt?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const samePath = (a: string, b: string) => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  /** why the chosen branch cannot be used in this worktree (checked again on the machine) */
  const branchProblem = useMemo((): { title: string; body: string } | undefined => {
    // While starting, the checks stay as they were on Start (there was no problem, or it would not
    // have started): the machine creates the branch, which would then show as "already exists".
    if (busy || mode !== 'existing' || !wt || branchMode === 'keep') return undefined;
    const others = Object.values(st.worktrees).filter((w) => w.machineId === machineId && w.repoId === repoId && w.id !== wt.id && w.exists);
    if (branchMode === 'new') {
      const name = branch.trim();
      if (name && (branchList?.local.some((b) => b.name === name) || others.some((w) => w.branch === name) || wt.branch === name)) {
        return { title: `"${name}" already exists`, body: 'Choose "Another branch" to check it out, or pick a new name.' };
      }
      return undefined;
    }
    const target = switchTo.trim();
    if (!target) return undefined;
    // a remote branch ("origin/x") is checked out as a local "x"
    const fromRemote = !!branchList?.remote.includes(target) && !branchList.local.some((b) => b.name === target);
    const name = fromRemote ? target.slice(target.indexOf('/') + 1) : target;
    if (fromRemote && branchList?.local.some((b) => b.name === name)) return { title: `There is already a local "${name}"`, body: `Pick "${name}" itself instead of ${target}.` };
    const elsewhere = branchList?.local.find((b) => b.name === name && b.worktree && !samePath(b.worktree, wt.path))?.worktree ?? others.find((w) => w.branch === name)?.path;
    if (elsewhere) {
      return {
        title: `"${name}" is checked out in another worktree`,
        body: `${elsewhere} has it. Git lets a branch be checked out in only one worktree at a time: create a new branch instead, or switch that worktree to a different branch first (outside clamux).`,
      };
    }
    return undefined;
  }, [busy, mode, wt, branchMode, branch, switchTo, branchList, st.worktrees, machineId, repoId]); // eslint-disable-line react-hooks/exhaustive-deps

  const subpaths = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of Object.values(st.sessions)) if (s.repoId === repoId && s.subpath) counts.set(s.subpath, (counts.get(s.subpath) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  }, [st.sessions, repoId]);

  // fill in defaults until the user edits a field
  useEffect(() => {
    const title = issue?.title ?? '';
    const b = expandTemplate(prefs.branchTemplate || DEFAULT_BRANCH_TEMPLATE, { issue: issueNum || undefined, title, user: '' }) || (title ? slugify(title) : '');
    const folderName = issueNum ? String(issueNum) : slugify(b || title || 'work', 32);
    if (!touched.branch) setBranch(b);
    if (!touched.path) setPath(pathTemplate ? expandTemplate(pathTemplate, { name: folderName, issue: issueNum || undefined, title, repoName: repo?.name, repoPath: checkout?.mainPath, repoParent: checkout ? dirName(checkout.mainPath) : '' }) : '');
    if (!touched.name) setName(issueNum ? `#${issueNum} ${title}`.slice(0, 60).trim() : '');
    if (!touched.prompt)
      setPrompt(
        issueNum && repo?.github
          ? `Work on GitHub issue #${issueNum} in ${repo.github.owner}/${repo.github.name}: "${title}".\nRead the whole issue first (gh issue view ${issueNum} --repo ${repo.github.owner}/${repo.github.name} --comments), then propose a plan before changing code.`
          : '',
      );
    if (!touched.base) setBase(checkout?.defaultBranch ? `origin/${checkout.defaultBranch}` : '');
  }, [issueNum, issue?.title, repoId, machineId, pathTemplate]); // eslint-disable-line react-hooks/exhaustive-deps

  const touch = (k: string) => setTouched((t) => ({ ...t, [k]: true }));
  const sep = checkout ? pathSep(checkout.mainPath) : '/';
  const cwdPreview = mode === 'existing' ? (wt ? (subpath ? joinPath(wt.path, subpath) : wt.path) : '') : path ? (subpath ? joinPath(path, subpath) : path) : '';

  const busyFor = (w: WorktreeInfo) => Object.values(st.sessions).filter((s) => s.worktreeId === w.id && s.presence === 'live').length;
  // live sessions in the chosen worktree, as on Start while starting (the new session is not one to warn about)
  const liveBefore = useRef(0);
  const liveNow = wt ? busyFor(wt) : 0;
  if (!busy) liveBefore.current = liveNow;
  const liveInWt = busy ? liveBefore.current : liveNow;

  const submit = async () => {
    if (!machineId) return;
    const p: StartParams = { machineId, name: name.trim() || undefined, prompt: prompt.trim() || undefined, issue: issueNum && repoId ? { repoId, number: issueNum } : undefined, model: model.trim() || undefined, effort: effort || undefined, remoteControl: remote || undefined, background };
    if (p.model && !MODEL_RE.test(p.model)) return toast({ level: 'error', title: 'That does not look like a model name', body: 'Use an alias such as opus or sonnet, or a full model name.' });
    saveLaunchPrefs({ model: p.model, effort: p.effort, remoteControl: p.remoteControl, background });
    if (mode === 'existing') {
      if (!wt) return toast({ level: 'error', title: 'Pick a worktree' });
      p.cwd = cwdPreview;
      if (branchMode !== 'keep') {
        if (branchProblem) return toast({ level: 'error', title: branchProblem.title, body: branchProblem.body });
        const name = branchMode === 'new' ? branch.trim() : switchTo.trim();
        if (!name) return toast({ level: 'error', title: branchMode === 'new' ? 'Name the new branch' : 'Pick a branch to check out' });
        if (name !== wt.branch || branchMode === 'new') {
          p.worktreeId = wt.id;
          p.checkout = branchMode === 'new' ? { branch: name, create: true, base: base.trim() || undefined } : { branch: name, create: false };
        }
      }
    } else {
      if (!branch.trim() || !path.trim()) return toast({ level: 'error', title: 'A new worktree needs a branch and a folder' });
      p.worktree = { repoId, path: path.trim(), branch: branch.trim(), base: base.trim() || undefined, createBranch: true };
      p.subpath = subpath || undefined;
    }
    setBusy(true);
    const r = await api.start(p);
    setBusy(false);
    if (r) {
      ui.close();
      ui.setView('map');
    }
  };

  const conflictSessions = issueNum
    ? Object.values(st.sessions).filter((s) => s.presence !== 'ended' && s.meta.issue?.number === issueNum && s.meta.issue.repoId === repoId)
    : [];

  return (
    <Modal
      title="New Claude session"
      icon={<Play size={17} color="var(--accent)" />}
      onClose={ui.close}
      wide
      footer={
        <>
          <span className="hint ellipsis" title={cwdPreview} style={{ flex: 1 }}>
            {cwdPreview ? `${background ? 'Starts in the background in' : 'Opens a terminal in'} ${cwdPreview}` : ''}
          </span>
          <button className="btn" onClick={ui.close}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={busy || !machineId || !repoId || !!branchProblem}>
            <Play size={13} /> {mode === 'new' ? 'Create worktree & start' : branchMode === 'new' ? 'Create branch & start' : branchMode === 'switch' ? 'Switch branch & start' : 'Start session'}
          </button>
        </>
      }
    >
      <div className="field-row">
        <Field label="Machine">
          <select className="select" value={machineId} onChange={(e) => setMachineId(e.target.value)}>
            {online.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.isHub ? ' (this PC)' : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Repository">
          <select className="select" value={repoId} onChange={(e) => (setRepoId(e.target.value), setWtId(''), setIssueNum(''))}>
            {!reposHere.length && <option value="">No repos known on this machine yet</option>}
            {reposHere.map((r) => (
              <option key={r.id} value={r.id}>
                {repoFullName(r)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {repo?.github && (
        <Field label="GitHub issue (optional)" hint={issue ? <a href={issue.url} target="_blank" rel="noreferrer">{issue.title}</a> : 'Links the new session to the issue right away.'}>
          <select className="select" value={issueNum} onChange={(e) => setIssueNum(e.target.value ? Number(e.target.value) : '')}>
            <option value="">No issue</option>
            {repoIssues.map((i) => (
              <option key={i.id} value={i.number}>
                #{i.number} {i.title}
              </option>
            ))}
          </select>
        </Field>
      )}
      {conflictSessions.length > 0 && (
        <div className="callout waiting">
          <AlertTriangle size={16} color="var(--c-waiting)" />
          <div className="grow">
            <b>#{issueNum} already has a session</b>
            {conflictSessions.map((s) => `${titleOf(s)} on ${st.machines[s.machineId]?.label ?? '?'}`).join('; ')}. Consider continuing that one instead.
          </div>
        </div>
      )}
      <div>
        <span className="label">Where</span>
        <div className="choice">
          <button className={mode === 'existing' ? 'on' : ''} onClick={() => setMode('existing')}>
            <b>Existing worktree</b>
            <span>Work in a checkout that already exists</span>
          </button>
          <button className={mode === 'new' ? 'on' : ''} onClick={() => setMode('new')}>
            <b>New worktree</b>
            <span>Fresh branch + folder, isolated from the others</span>
          </button>
        </div>
      </div>
      {mode === 'existing' ? (
        <>
          <Field label="Worktree">
            <select className="select" value={wt?.id ?? ''} onChange={(e) => setWtId(e.target.value)}>
              {wts.map((w) => {
                const n = busyFor(w);
                return (
                  <option key={w.id} value={w.id}>
                    {w.branch ?? baseName(w.path)} · {worktreeLabel(w, repo)}
                    {n ? ` · ${n} live session${n > 1 ? 's' : ''}` : ''}
                  </option>
                );
              })}
            </select>
          </Field>
          {wt && (
            <div>
              <span className="label">Branch</span>
              <div className="seg">
                <button className={branchMode === 'keep' ? 'on' : ''} onClick={() => setBranchMode('keep')}>
                  Keep <span className="mono">{wt.branch ?? (wt.detached ? 'detached HEAD' : 'its branch')}</span>
                </button>
                <button className={branchMode === 'new' ? 'on' : ''} onClick={() => setBranchMode('new')}>
                  New branch
                </button>
                <button className={branchMode === 'switch' ? 'on' : ''} onClick={() => setBranchMode('switch')}>
                  Another branch
                </button>
              </div>
            </div>
          )}
          {wt && branchMode === 'new' && (
            <div className="field-row">
              <Field label="New branch">
                <input className="input mono" value={branch} onChange={(e) => (touch('branch'), setBranch(e.target.value))} placeholder="issue-123-fix-login" />
              </Field>
              <Field label="From">
                <input className="input mono" value={base} onChange={(e) => (touch('base'), setBase(e.target.value))} placeholder={wt.branch ?? 'origin/main'} />
              </Field>
            </div>
          )}
          {wt && branchMode === 'switch' && (
            <Field
              label="Check out"
              hint={branchErr ? `Could not list branches: ${branchErr}` : branchList ? 'A local branch, or a remote one (origin/…) to track it locally.' : 'Reading branches…'}
            >
              <input className="input mono" list="branch-options" value={switchTo} onChange={(e) => setSwitchTo(e.target.value)} placeholder="feature/x" autoFocus />
              <datalist id="branch-options">
                {(branchList?.local ?? [])
                  .filter((b) => b.name !== wt.branch)
                  .map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.worktree ? `checked out in ${baseName(b.worktree)}` : b.at ? `local · ${ago(b.at)} ago` : 'local'}
                    </option>
                  ))}
                {(branchList?.remote ?? [])
                  .filter((r) => !branchList?.local.some((b) => b.name === r.slice(r.indexOf('/') + 1)))
                  .map((r) => (
                    <option key={r} value={r}>
                      remote
                    </option>
                  ))}
              </datalist>
            </Field>
          )}
          {branchProblem && (
            <div className="callout waiting">
              <AlertTriangle size={16} color="var(--c-waiting)" />
              <div className="grow">
                <b>{branchProblem.title}.</b> {branchProblem.body}
              </div>
            </div>
          )}
          {wt && branchMode !== 'keep' && !branchProblem && (liveInWt > 0 || (wt.status?.changed ?? 0) > 0) && (
            <div className="callout warn">
              <AlertTriangle size={16} color="var(--c-cache)" />
              <div className="grow">
                {liveInWt > 0 && (
                  <div>
                    {liveInWt === 1 ? 'A live session works' : `${liveInWt} live sessions work`} in this worktree: switching its branch changes the files under {liveInWt === 1 ? 'it' : 'them'}.
                  </div>
                )}
                {(wt.status?.changed ?? 0) > 0 && (
                  <div>
                    It has {wt.status!.changed} uncommitted change{wt.status!.changed === 1 ? '' : 's'}: they come along to the {branchMode === 'new' ? 'new ' : ''}branch, and git refuses the switch if they clash with it.
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="field-row">
            <Field label="New branch">
              <input className="input mono" value={branch} onChange={(e) => (touch('branch'), setBranch(e.target.value))} placeholder="issue-123-fix-login" />
            </Field>
            <Field label="From">
              <input className="input mono" value={base} onChange={(e) => (touch('base'), setBase(e.target.value))} placeholder="origin/main" />
            </Field>
          </div>
          <Field label="Worktree folder" hint={prefs.worktreePathTemplate ? 'From your template for this repo (Settings).' : `Guessed from where your other worktrees live${sep === '\\' ? '' : ''}. Set a template in Settings.`}>
            <input className="input mono" value={path} onChange={(e) => (touch('path'), setPath(e.target.value))} />
          </Field>
        </>
      )}
      <Field label="Sub-folder (optional)" hint="For monorepos: start the session inside a project folder.">
        <input className="input mono" list="subpaths" value={subpath} onChange={(e) => setSubpath(e.target.value)} placeholder="projects/my-app" />
        <datalist id="subpaths">
          {subpaths.map((p) => (
            <option key={p} value={p} />
          ))}
        </datalist>
      </Field>
      <Field label="Session name (optional)" hint="Shown everywhere, including to other sessions (claude --name).">
        <input className="input" value={name} onChange={(e) => (touch('name'), setName(e.target.value))} placeholder="e.g. #42 login fix" />
      </Field>
      <LaunchOptions model={model} effort={effort} onModel={setModel} onEffort={setEffort} remote={remote} onRemote={setRemote} background={background} onBackground={setBackground} />
      <Field label="First prompt (optional)">
        <textarea className="textarea" value={prompt} onChange={(e) => (touch('prompt'), setPrompt(e.target.value))} placeholder="What should Claude do? Leave empty to just open the session." />
      </Field>
    </Modal>
  );
}

// ───────────────────────────── session picker ─────────────────────────────

function SessionPicker({ exclude, value, onPick }: { exclude: string; value?: string; onPick: (key: string) => void }) {
  const { sessions, machines, settings, now } = useStore(useShallow((s) => ({ sessions: s.sessions, machines: s.machines, settings: s.settings, now: s.now })));
  const [q, setQ] = useState('');
  const list = Object.values(sessions)
    .filter((s) => s.key !== exclude && !s.meta.hidden && (s.presence !== 'ended' || now - (s.lastActivityAt ?? 0) < 3 * 86_400_000))
    .filter((s) => !q || `${titleOf(s)} ${s.cwd} ${s.handle} ${machines[s.machineId]?.label}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => Number(b.presence === 'live') - Number(a.presence === 'live') || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  return (
    <>
      <input className="input" placeholder="Find a session…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <div className="pick-list">
        {list.slice(0, 60).map((s) => {
          const m = machines[s.machineId];
          const st = statusOf(s, settings, now);
          return (
            <button key={s.key} className={`pick-item${value === s.key ? ' on' : ''}`} onClick={() => onPick(s.key)}>
              <StatusDot tone={st.tone} />
              <span className="grow">
                <div style={{ fontWeight: 600 }}>{titleOf(s)}</div>
                <div className="hint">
                  {baseName(s.cwd)} · {s.handle} · {ago(s.lastActivityAt, now)}
                </div>
              </span>
              {m && <span className="chip" style={{ color: hueColor(m.hue, 40) }}>{m.label}</span>}
            </button>
          );
        })}
        {!list.length && <div className="empty">No other sessions.</div>}
      </div>
    </>
  );
}

function introText(a: SessionView, b: SessionView, machineLabel: (id: string) => string): string {
  const same = a.machineId === b.machineId;
  return [
    `Please coordinate with another Claude Code session: "${titleOf(b)}" on ${machineLabel(b.machineId)}, working in ${b.cwd}${b.gitBranch ? ` (branch ${b.gitBranch})` : ''}.`,
    same && b.peerName
      ? `It is on this machine; reach it with SendMessage to "${b.peerName}".`
      : `It is on another machine; use ListAgents to find it (Remote Control must be on in both), or clamux-msg send ${b.handle} "<message>" if the clamux plugin is installed.`,
    'Introduce yourself and what you are working on.',
  ].join('\n');
}

export function ConnectDialog({ from, to: preset }: { from: string; to?: string }) {
  const sessions = useStore((s) => s.sessions);
  const machines = useStore((s) => s.machines);
  const [to, setTo] = useState(preset ?? '');
  const [note, setNote] = useState('');
  const a = sessions[from];
  const b = sessions[to];
  if (!a) return null;
  const noPlugin = [a, b].filter((x): x is SessionView => !!x && !x.hooked);
  const label = (id: string) => machines[id]?.label ?? 'another machine';
  return (
    <Modal
      title={`Connect "${titleOf(a)}"`}
      icon={<Link2 size={17} color="var(--c-link)" />}
      onClose={ui.close}
      footer={
        <>
          {b && (
            <button className="btn ghost" title="Copy an introduction to paste into the session yourself" onClick={() => void copyText(introText(a, b, label)).then(() => toast({ level: 'success', title: 'Introduction copied: paste it into the first session' }, 3000))}>
              Copy intro instead
            </button>
          )}
          <span className="spacer" />
          <button className="btn" disabled={!b} onClick={() => void api.link(from, to, note || undefined).then((r) => r && ui.close())}>
            Just draw the link
          </button>
          <button className="btn primary" disabled={!b} onClick={() => void api.connect(from, to, note || undefined).then((r) => r && ui.close())}>
            <Link2 size={13} /> Connect & introduce
          </button>
        </>
      }
    >
      <div className="hint">
        Both sessions get a short message introducing the other one (its handle, machine, repo and folder), so they can message each other with <code>clamux-msg send</code>, across machines too. The link is drawn on the map.
      </div>
      <SessionPicker exclude={from} value={to} onPick={setTo} />
      <Field label="Why (optional)" hint="Included in the introduction.">
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. the backend session owns the API; agree on the new endpoint" />
      </Field>
      {noPlugin.length > 0 && (
        <div className="callout">
          <AlertTriangle size={16} color="var(--c-cache)" />
          <div className="grow">
            <b>The clamux plugin has not reported from {noPlugin.map((s) => `"${titleOf(s)}"`).join(' and ')}</b>
            Messages wait until that session runs the plugin (run <code>clamux plugin install</code>, then /reload-plugins in it). Or use "Copy intro instead" and paste it yourself.
          </div>
        </div>
      )}
    </Modal>
  );
}

export function LinkIssueDialog({ sessionKey }: { sessionKey: string }) {
  const s = useStore((st) => st.sessions[sessionKey]);
  const issues = useStore((st) => st.issues);
  const repo = useStore((st) => (s?.repoId ? st.repos[s.repoId] : undefined));
  const [q, setQ] = useState('');
  const [num, setNum] = useState('');
  if (!s || !repo) return null;
  const list = Object.values(issues)
    .filter((i) => i.repoId === repo.id && (i.state === 'OPEN' || s.meta.issue?.number === i.number))
    .filter((i) => !q || `#${i.number} ${i.title}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.number - a.number);
  const pick = (number: number) => void api.meta(s.key, { issue: { repoId: repo.id, number } }).then(() => ui.close());
  return (
    <Modal title={`Link an issue · ${repoFullName(repo)}`} icon={<CircleDot size={17} color="var(--gh-open)" />} onClose={ui.close}>
      <input className="input" placeholder="Search open issues…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <div className="pick-list">
        {s.suggestions.map((g) => (
          <button key={`sg${g.number}`} className="pick-item" onClick={() => pick(g.number)}>
            <CircleDot size={14} color="var(--gh-open)" />
            <span className="grow">
              <div>
                <b>#{g.number}</b> {issues[`${repo.id}#${g.number}`]?.title ?? ''}
              </div>
              <div className="hint">suggested from the {g.source}</div>
            </span>
          </button>
        ))}
        {list.slice(0, 100).map((i) => (
          <button key={i.id} className={`pick-item${s.meta.issue?.number === i.number ? ' on' : ''}`} onClick={() => pick(i.number)}>
            <CircleDot size={14} color="var(--gh-open)" />
            <span className="grow">
              <div>
                <b>#{i.number}</b> {i.title}
              </div>
            </span>
          </button>
        ))}
        {!list.length && <div className="empty">No open issues{q ? ' match' : ''}.</div>}
      </div>
      <div className="row">
        <input className="input" style={{ width: 160 }} placeholder="Other issue #" value={num} onChange={(e) => setNum(e.target.value.replace(/\D/g, ''))} />
        <button className="btn" disabled={!num} onClick={() => pick(Number(num))}>
          Link #{num || '…'}
        </button>
        <span className="spacer" />
        <button className="btn ghost" onClick={() => void api.meta(s.key, { issue: null }).then(() => ui.close())}>
          No issue
        </button>
      </div>
    </Modal>
  );
}

export function AddMachineDialog() {
  const hub = useStore((s) => s.hub);
  if (!hub) return null;
  const host = hub.urls[0]?.replace(/^https?:\/\//, '').replace(/:\d+$/, '') ?? '<this-pc-address>';
  const base = `http://${host}:${hub.port}`;
  const token = hub.token ?? '<token: run `clamux token` on this PC>';
  return (
    <Modal title="Add another machine" icon={<MonitorUp size={17} color="var(--accent)" />} onClose={ui.close} wide>
      <div className="hint">
        Run the clamux helper on the other computer. It watches that machine's Claude sessions and lets you open terminals, resume and start sessions there from here. It needs Node.js 22 or newer.
      </div>
      {!hub.lanEnabled && (
        <div className="callout waiting">
          <AlertTriangle size={16} color="var(--c-waiting)" />
          <div className="grow">
            <b>This hub only accepts connections from this PC</b>
            Restart it with <code>clamux hub --lan</code> (allow Node through the firewall when Windows asks). Use your LAN or VPN address (e.g. Tailscale) below.
          </div>
        </div>
      )}
      <div>
        <span className="label">Windows (PowerShell)</span>
        <Code text={`Invoke-WebRequest "${base}/clamux.mjs?token=${token}" -OutFile clamux.mjs\nnode clamux.mjs agent --hub ws://${host}:${hub.port} --token ${token}`} />
      </div>
      <div>
        <span className="label">macOS / Linux</span>
        <Code text={`curl -fLo clamux.mjs "${base}/clamux.mjs?token=${token}"\nnode clamux.mjs agent --hub ws://${host}:${hub.port} --token ${token}`} />
      </div>
      <div className="hint">
        For permission alerts and messaging on that machine too, also run <code>node clamux.mjs plugin install</code> there. {hub.urls.length > 1 ? `This PC's addresses: ${hub.urls.join(', ')}.` : ''}
      </div>
      <div className="hint">
        <b>Optional: open its sessions and terminals on this PC.</b> Show and the terminal buttons open on the machine a session runs on. To get them here instead, let
        this PC log in to that machine with an ssh key (<code>ssh you@that-machine</code> works without a password), then enter that target under Settings → Machines. Step by step: the
        README, under More machines.
      </div>
    </Modal>
  );
}

/**
 * Remote access (hub/remote.ts): this dashboard on the user's other computers, through tailcat.
 * Only computers added here (their tailcat client key) can connect.
 */
export function RemoteAccessDialog() {
  const { remote, hub } = useStore(useShallow((s) => ({ remote: s.remote, hub: s.hub })));
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [tcPath, setTcPath] = useState('');
  const [busy, setBusy] = useState(false);
  if (!hub) return null;
  if (!remote)
    return (
      <Modal title="Remote access" icon={<Globe size={17} color="var(--accent)" />} onClose={ui.close}>
        <div className="hint">The hub that runs this dashboard is older than this page: restart it (stop it, then start it again with the same command) to use remote access.</div>
      </Modal>
    );
  const viaTunnel = hub.client === 'tunnel';
  const keyOk = !!deviceKey(key);
  const toggle = (on: boolean) => {
    if (!on && viaTunnel && !window.confirm('You are using this dashboard through remote access: turning it off disconnects you. Turn it off?')) return;
    void api.remote.update({ enabled: on });
  };
  const add = async () => {
    if (!keyOk) return toast({ level: 'error', title: 'That is not a tailcat key', body: 'It looks like nodekey: and 64 letters and digits, as the command above prints it.' });
    setBusy(true);
    const r = await api.remote.addDevice(key, name);
    setBusy(false);
    if (r) {
      setKey('');
      setName('');
    }
  };
  const remove = (d: { key: string; name: string }) => {
    const warn = viaTunnel ? ' If it is the computer you are using now, you are disconnected.' : '';
    if (window.confirm(`Remove ${d.name}? It can no longer connect.${warn}`)) void api.remote.removeDevice(d.key);
  };
  const newAddress = () => {
    const warn = viaTunnel ? ' You are disconnected too: run the new command to come back.' : '';
    if (window.confirm(`Make a new address? Every saved command stops working, on every computer.${warn}`)) void api.remote.newAddress();
  };
  const status = remote.state === 'on' ? <span className="chip ok">on</span> : remote.state === 'starting' ? <span className="chip">starting…</span> : remote.state === 'error' ? <span className="chip warn">not working</span> : <span className="muted">off</span>;
  return (
    <Modal title="Remote access" icon={<Globe size={17} color="var(--accent)" />} onClose={ui.close} wide>
      <div className="hint">
        Use this dashboard from your other computers through <b>tailcat</b> (github.com/tailscale/tailcat): an encrypted tunnel over Tailscale's relays, with no account or VPN to
        set up. Only computers you add below can connect, and the address stays the same when the hub restarts.
      </div>
      {!remote.tailcat && (
        <div className="callout waiting">
          <AlertTriangle size={16} color="var(--c-waiting)" />
          <div className="grow">
            <b>tailcat is not installed on this PC (or not on PATH).</b> Install it (github.com/tailscale/tailcat, INSTALL.md: Scoop on Windows, Homebrew on macOS), or say where it is:
            <div className="row" style={{ marginTop: 6 }}>
              <input className="input mono grow" value={tcPath} onChange={(e) => setTcPath(e.target.value)} placeholder="C:\path\to\tailcat.exe" />
              <button className="btn small" disabled={!tcPath.trim()} onClick={() => void api.remote.update({ tailcatPath: tcPath })}>
                Use it
              </button>
            </div>
          </div>
        </div>
      )}
      <label className="row">
        <Toggle on={remote.enabled} onChange={toggle} /> <b>Remote access</b> {status}
      </label>
      {remote.state === 'error' && remote.error && (
        <div className="callout waiting">
          <AlertTriangle size={16} color="var(--c-waiting)" />
          <div className="grow">{remote.error}. It tries again by itself.</div>
        </div>
      )}
      {viaTunnel && <div className="hint">You are connected through remote access: turning it off, a new address or removing this computer disconnects you.</div>}
      <div>
        <span className="label">1. Add each computer, once</span>
        <div className="hint">
          On that computer, install tailcat and run this. It makes the computer's key and prints it (if it says the key already exists, <code>tailcat printpub</code> prints it).
        </div>
        <Code text={CLIENT_KEY_COMMAND} />
        <div className="row" style={{ marginTop: 8 }}>
          <input className="input" style={{ width: 150 }} value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Laptop" />
          <input className="input mono grow" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add()} placeholder="nodekey:…" />
          <button className="btn small primary" disabled={!keyOk || busy} onClick={() => void add()}>
            Add
          </button>
        </div>
        <div style={{ marginTop: 8 }}>
          {remote.devices.length === 0 ? (
            <div className="hint">No computer yet: nobody can connect.</div>
          ) : (
            remote.devices.map((d) => (
              <div key={d.key} className="row" style={{ padding: '3px 0' }}>
                <b>{d.name}</b>
                <span className="mono muted">{shortKey(d.key)}</span>
                <span className="muted">added {ago(d.addedAt, Date.now())}</span>
                <span className="spacer" />
                <button className="btn small ghost" onClick={() => remove(d)}>
                  Remove
                </button>
              </div>
            ))
          )}
        </div>
      </div>
      <div>
        <span className="label">2. Open the dashboard there</span>
        {remote.state === 'on' && remote.address ? (
          <Code text={forwardCommand(remote.address, remote.port)} />
        ) : (
          <div className="hint">{remote.enabled ? 'The command shows up once tailcat runs.' : 'Turn remote access on to get the command.'}</div>
        )}
        <div className="hint">
          It keeps the tunnel open while it runs (Ctrl+C ends it) and opens the dashboard at <code>http://localhost:{remote.port}</code>. Save it on that computer: the address does not change. It only works
          from the computers above; keep it to yourself anyway.
        </div>
        {remote.address && (
          <div className="row" style={{ marginTop: 6 }}>
            <button className="btn small ghost" onClick={newAddress}>
              New address
            </button>
            <span className="hint">If a command got around: every saved one stops working.</span>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Is this font installed where the browser runs? (It then draws text of another width than the generic ones.) */
function fontInstalled(name: string): boolean {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return true;
  const width = (font: string) => {
    ctx.font = `72px ${font}`;
    return ctx.measureText('mmmmwwwwiiiillllMW@#0123').width;
  };
  return ['monospace', 'serif', 'sans-serif'].some((g) => width(`"${name}", ${g}`) !== width(g));
}

function FontNameField({ label, value, placeholder, save }: { label: string; value?: string; placeholder: string; save: (v: string) => void }) {
  const [text, setText] = useState(value ?? '');
  useEffect(() => setText(value ?? ''), [value]);
  const commit = () => {
    if (text.trim() !== (value ?? '')) save(text);
  };
  const names = value ? value.split(', ') : [];
  return (
    <Field label={label} hint={names.length && !names.some(fontInstalled) ? `Not installed on this computer: ${value}. The default font shows instead.` : undefined}>
      <input className="input" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} placeholder={placeholder} />
    </Field>
  );
}

function FontSetting() {
  const { font = 'default', customFont, customMono } = useStore(useShallow((s) => ({ font: s.settings.font, customFont: s.settings.customFont, customMono: s.settings.customMono })));
  const save = async (patch: { font?: 'default' | 'comic' | 'custom'; customFont?: string; customMono?: string }) => {
    const r = await api.settings(patch);
    // a hub from before this setting ignores it
    if (r && patch.font && r.font !== patch.font) toast({ level: 'warning', title: 'The hub did not keep the font', body: 'It is older than this page: restart it, then choose the font again.' }, 9000);
  };
  return (
    <div>
      <Field label="Font" hint={font === 'custom' ? 'Names of fonts installed on the computer you browse from. Several, separated by commas: the first one installed is used.' : undefined}>
        <div className="seg">
          {([['default', 'Default'], ['comic', 'Comic'], ['custom', 'Custom']] as const).map(([v, t]) => (
            <button key={v} className={font === v ? 'on' : ''} onClick={() => void save({ font: v })} title={v === 'comic' ? 'Comic Shanns Mono, for text and code (comes with clamux)' : undefined}>
              {t}
            </button>
          ))}
        </div>
      </Field>
      {font === 'custom' && (
        <div className="field-row" style={{ marginTop: 8 }}>
          <FontNameField label="Text" value={customFont} placeholder="e.g. Comic Sans MS" save={(v) => void save({ customFont: v })} />
          <FontNameField label="Code, paths and branches" value={customMono} placeholder="e.g. ComicShannsMono Nerd Font" save={(v) => void save({ customMono: v })} />
        </div>
      )}
    </div>
  );
}

export function SettingsDialog() {
  const { settings, machines, repos, github } = useStore(useShallow((s) => ({ settings: s.settings, machines: s.machines, repos: s.repos, github: s.github })));
  const [perm, setPerm] = useState(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  const num = (v: string, min: number, max: number) => Math.max(min, Math.min(max, Number(v) || min));
  const ghRepos = Object.values(repos).filter((r) => r.checkouts.length);
  return (
    <Modal title="Settings" icon={<Settings size={17} />} onClose={ui.close} wide>
      <div className="field-row">
        <Field label="Theme">
          <div className="seg">
            {(['system', 'light', 'dark'] as const).map((t) => (
              <button key={t} className={settings.theme === t ? 'on' : ''} onClick={() => void api.settings({ theme: t })}>
                {t[0]!.toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Desktop notifications" hint={perm === 'denied' ? 'Blocked in this browser: allow them in the site settings.' : undefined}>
          {perm === 'granted' ? (
            <span className="chip ok">allowed</span>
          ) : (
            <button className="btn small" onClick={() => void askNotificationPermission().then((p) => setPerm(p))}>
              Allow notifications
            </button>
          )}
        </Field>
      </div>
      <FontSetting />
      <div className="field-row">
        <label className="row">
          <Toggle on={settings.notifyNeedsYou} onChange={(v) => void api.settings({ notifyNeedsYou: v })} /> Notify when a session needs me
        </label>
        <label className="row">
          <Toggle on={settings.notifyDone} onChange={(v) => void api.settings({ notifyDone: v })} /> Notify when a session finishes
        </label>
      </div>
      <div className="field-row">
        <Field label="Warn when the prompt cache expires within (minutes)">
          <input className="input" type="number" value={settings.cacheWarnMinutes} onChange={(e) => void api.settings({ cacheWarnMinutes: num(e.target.value, 1, 59) })} />
        </Field>
        <Field label="Show ended sessions on the map for (hours)">
          <input className="input" type="number" value={settings.recentHours} onChange={(e) => void api.settings({ recentHours: num(e.target.value, 1, 24 * 30) })} />
        </Field>
      </div>
      <label className="row">
        <Toggle on={settings.hideHeadless} onChange={(v) => void api.settings({ hideHeadless: v })} /> Hide headless sessions (claude -p, SDK)
      </label>
      <div className="row">
        <span className="hint" style={{ flex: 1 }}>
          Repo order on the map: {settings.repoOrder?.length ? 'as you arranged it (drag a repo by the grip next to its name)' : 'repos with live sessions first, then by name. Drag a repo by the grip next to its name to arrange them.'}
        </span>
        {settings.repoOrder?.length ? (
          <button className="btn small" onClick={() => void api.settings({ repoOrder: null as unknown as undefined })}>
            Reset order
          </button>
        ) : null}
      </div>
      <div>
        <span className="label">Machines</span>
        {Object.values(machines).map((m) => (
          <div key={m.id} className="row" style={{ marginBottom: 6 }}>
            <span className="dot" style={{ background: hueColor(m.hue) }} />
            <input className="input" style={{ width: 220 }} defaultValue={m.label} onBlur={(e) => e.target.value !== m.label && void api.machine(m.id, { label: e.target.value })} />
            <input type="range" min={0} max={359} defaultValue={m.hue} title="Color" onMouseUp={(e) => void api.machine(m.id, { hue: Number((e.target as HTMLInputElement).value) })} />
            {!m.isHub && (
              <input
                className="input mono"
                style={{ width: 200 }}
                defaultValue={m.ssh ?? ''}
                placeholder="ssh: you@host or alias"
                title="How this PC reaches it with ssh (key login, no password): Show and the terminal buttons then open here, logged in to it. Empty: they open on that machine. See More machines in the README."
                // Enter saves too (closing Settings with Esc right after typing would not)
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (v === (m.ssh ?? '')) return;
                  void api.machine(m.id, { ssh: v }).then((r) => {
                    if (!r) return;
                    const kept = (r as { ssh?: string }).ssh;
                    // a hub started before ssh targets existed answers without one: it did not keep it
                    if (v && !kept) toast({ level: 'warning', title: 'The hub did not keep it', body: 'It runs an older clamux: restart the hub, reload this page, then enter it again.' }, 9000);
                    else
                      toast(
                        kept
                          ? { level: 'success', title: `${m.label}: Show and terminals open here`, body: `Over ssh to ${kept}. The first connection may ask you to trust that PC's key.` }
                          : { level: 'success', title: `${m.label}: Show and terminals open there again` },
                        4200,
                      );
                  });
                }}
              />
            )}
            <span className="hint">
              {m.hostname} · {m.platform} · {m.online ? 'online' : `offline ${ago(m.lastSeen)}`}
            </span>
            {!m.online && (
              <button className="btn small ghost danger" onClick={() => void api.forgetMachine(m.id)}>
                Forget
              </button>
            )}
          </div>
        ))}
      </div>
      <div>
        <span className="label">New worktree templates</span>
        <div className="hint" style={{ marginBottom: 6 }}>
          Folder tokens: {'{name}'} (issue number or slug), {'{issue}'}, {'{slug}'}, {'{repoName}'}, {'{repoParent}'}. Branch tokens: {'{issue}'}, {'{slug}'}, {'{Slug}'}, {'{yymmdd}'}, {'{date}'}.
        </div>
        {ghRepos.map((r) => {
          const p = settings.repoPrefs[r.id] ?? {};
          return (
            <div key={r.id} className="row" style={{ marginBottom: 6 }}>
              <span className="ellipsis" style={{ width: 170, fontWeight: 600 }}>
                {r.name}
              </span>
              <input className="input mono" placeholder="folder, e.g. C:\dev\repo-worktree\{name}" defaultValue={p.worktreePathTemplate ?? ''} onBlur={(e) => void api.settings({ repoPrefs: { [r.id]: { ...p, worktreePathTemplate: e.target.value || undefined } } })} />
              <input className="input mono" style={{ width: 230 }} placeholder={`branch, e.g. ${DEFAULT_BRANCH_TEMPLATE}`} defaultValue={p.branchTemplate ?? ''} onBlur={(e) => void api.settings({ repoPrefs: { [r.id]: { ...p, branchTemplate: e.target.value || undefined } } })} />
            </div>
          );
        })}
      </div>
      <div className="hint">
        GitHub: {github.available ? `connected as ${github.user ?? 'you'} via gh` : (github.error ?? 'not connected')}. Claude Code plugin (permission alerts, messaging): run <code>clamux plugin install</code> on each machine.
      </div>
    </Modal>
  );
}

// ───────────────────────────── resume with model / effort ─────────────────────────────

/** A model alias or name that is safe to pass to claude --model. */
const MODEL_RE = /^[A-Za-z0-9][\w.-]{0,63}(\[\w{1,8}\])?$/;

/** Model and effort for claude --model / --effort (empty: Claude Code's defaults), and Remote Control. */
function LaunchOptions(p: {
  model: string;
  effort: string;
  onModel: (v: string) => void;
  onEffort: (v: string) => void;
  lastModel?: string;
  remote: boolean;
  onRemote: (v: boolean) => void;
  background: boolean;
  onBackground: (v: boolean) => void;
}) {
  const { model, effort, onModel, onEffort, lastModel, remote, onRemote, background, onBackground } = p;
  return (
    <>
      <div className="field-row">
        <Field label="Model" hint={`An alias (opus, sonnet, fable, haiku) or a full model name. Empty: Claude Code's default${lastModel ? `; it last used ${lastModel}` : ''}.`}>
          <input className="input mono" list="model-options" value={model} onChange={(e) => onModel(e.target.value)} placeholder="default" />
          <datalist id="model-options">
            {['opus', 'sonnet', 'fable', 'haiku'].map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </Field>
        <Field label="Effort">
          <select className="select" value={effort} onChange={(e) => onEffort(e.target.value)}>
            <option value="">Default</option>
            {['low', 'medium', 'high', 'xhigh', 'max'].map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <label className="row" title="claude --bg: no terminal window. Show opens it in one when you want it (Ctrl+Z leaves it running); Close stops it. A folder Claude Code has not been told to trust opens a terminal once to ask.">
        <Toggle on={background} onChange={onBackground} /> Run in the background: no terminal; Show opens one when you want it
      </label>
      <label className="row" title="claude --remote-control. Needs a claude.ai plan (Pro, Max, Ultra, Team or Enterprise). What you type there counts like typing in its terminal.">
        <Toggle on={remote} onChange={onRemote} /> Remote Control: also continue it from claude.ai or the Claude app
      </label>
    </>
  );
}

function ResumeDialog({ sessionKey }: { sessionKey: string }) {
  const s = useStore((st) => st.sessions[sessionKey]);
  const machine = useStore((st) => (s ? st.machines[s.machineId] : undefined));
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  // on when it had Remote Control (resuming reconnects it anyway), else as last time
  const [remote, setRemote] = useState(() => !!s?.remote?.url || !!launchPrefs().remoteControl);
  const [background, setBackground] = useState(() => launchPrefs().background);
  const [busy, setBusy] = useState(false);
  if (!s) return null;
  const submit = async () => {
    const m = model.trim();
    if (m && !MODEL_RE.test(m)) return toast({ level: 'error', title: 'That does not look like a model name', body: 'Use an alias such as opus or sonnet, or a full model name.' });
    setBusy(true);
    const r = await api.resume(s.key, { model: m || undefined, effort: effort || undefined, remoteControl: remote || undefined, background });
    setBusy(false);
    if (r) ui.close();
  };
  return (
    <Modal
      title="Resume with…"
      icon={<RotateCcw size={17} color="var(--accent)" />}
      onClose={ui.close}
      footer={
        <>
          <span className="hint ellipsis" title={s.cwd} style={{ flex: 1 }}>
            {background ? 'Continues in the background in' : 'Opens a terminal in'} {s.cwd}
          </span>
          <button className="btn" onClick={ui.close}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={busy || !machine?.online}>
            <RotateCcw size={13} /> Resume
          </button>
        </>
      }
    >
      <p className="hint" style={{ marginTop: 0 }}>
        <b>{titleOf(s)}</b> on {machine?.label ?? 'its machine'}: the conversation continues in a new terminal (claude --resume) with the model and effort you pick here.
      </p>
      <LaunchOptions model={model} effort={effort} onModel={setModel} onEffort={setEffort} lastModel={s.model} remote={remote} onRemote={setRemote} background={background} onBackground={setBackground} />
    </Modal>
  );
}

export function Dialogs() {
  const dialog = useStore((s) => s.dialog) as Dialog;
  if (!dialog) return null;
  switch (dialog.kind) {
    case 'new-session':
      return <NewSessionDialog preset={dialog.preset} />;
    case 'connect':
      return <ConnectDialog from={dialog.from} to={dialog.to} />;
    case 'link-issue':
      return <LinkIssueDialog sessionKey={dialog.key} />;
    case 'resume':
      return <ResumeDialog sessionKey={dialog.key} />;
    case 'add-machine':
      return <AddMachineDialog />;
    case 'remote-access':
      return <RemoteAccessDialog />;
    case 'settings':
      return <SettingsDialog />;
  }
}
