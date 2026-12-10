/**
 * What the New session / Resume with… dialogs picked last, in this browser. One-click resumes
 * follow the background choice too.
 */
export interface LaunchPrefs {
  model?: string;
  effort?: string;
  remoteControl?: boolean;
  /** claude --bg: no terminal, Show opens one. On unless turned off. */
  background: boolean;
}

export function launchPrefs(): LaunchPrefs {
  try {
    const p = JSON.parse(localStorage.getItem('clamux.launch') ?? '{}') as Partial<LaunchPrefs>;
    return { model: p.model, effort: p.effort, remoteControl: p.remoteControl, background: p.background !== false };
  } catch {
    return { background: true };
  }
}

export function saveLaunchPrefs(p: Partial<LaunchPrefs>): void {
  try {
    localStorage.setItem('clamux.launch', JSON.stringify({ ...launchPrefs(), ...p }));
  } catch {
    /* storage full or blocked: only the remembered choice is lost */
  }
}
