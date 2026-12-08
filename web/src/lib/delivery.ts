/** Can a clamux message reach a session right now, and if not, what would fix it. */
import type { Machine, SessionView } from '@shared/types';
import { cmpVersion, FIRST_PLUGIN_VERSION } from '@shared/version';

export interface Delivery {
  /** its mailbox is listening: a message arrives right away */
  ready: boolean;
  /** a few words for the details panel */
  short: string;
  /** a sentence for the chat window (why messages wait, or something to update) */
  note?: string;
}

export function deliveryOf(s: SessionView, machine: Machine | undefined): Delivery {
  const where = machine?.label ?? 'its machine';
  if (s.presence !== 'live') {
    return { ready: false, short: 'not running', note: 'This session is not running: messages wait until it is resumed (with the clamux plugin).' };
  }
  const p = s.plugin;
  if (!p) {
    // agents before 0.2 do not report the plugin state
    if (s.mailbox) return { ready: true, short: 'mailbox listening' };
    return s.hooked
      ? { ready: false, short: 'mailbox not listening', note: 'Its mailbox is not listening right now: messages wait until the session ends a turn.' }
      : { ready: false, short: 'no plugin activity seen', note: `No clamux plugin activity seen from this session, so messages wait. Install the plugin on ${where} (clamux plugin install), or type /reload-plugins in the session.` };
  }
  const running = p.version ?? FIRST_PLUGIN_VERSION;
  const update = p.installed && p.bundled && cmpVersion(p.installed, p.bundled) < 0 ? `${where} has clamux plugin ${p.installed}; this clamux ships ${p.bundled}: run clamux plugin install there, then /reload-plugins in its sessions.` : undefined;
  const stale =
    p.installed && cmpVersion(running, p.installed) < 0
      ? `This session still runs plugin ${running}${cmpVersion(running, '0.2.0') < 0 ? ', whose mailbox stops listening 10 minutes after each turn' : ''}: type /reload-plugins in it, then send it any prompt.`
      : undefined;
  switch (p.state) {
    case 'listening':
      return { ready: true, short: 'mailbox listening', note: stale ?? update };
    case 'waiting':
      return {
        ready: false,
        short: 'mailbox not armed',
        note:
          (s.activity === 'working'
            ? 'It picks messages up when its current turn ends.'
            : 'Its mailbox is not running yet: it starts with the next prompt you send the session, or when a turn ends (reloading plugins alone does not start it). Messages wait until then.') +
          (stale ? ` ${stale}` : update ? ` ${update}` : ''),
      };
    case 'reload':
      return { ready: false, short: 'plugin not loaded', note: 'The clamux plugin was installed after this session started: type /reload-plugins in it, then send it any prompt.' };
    case 'disabled':
      return { ready: false, short: 'plugin disabled', note: `The clamux plugin is disabled on ${where}: run claude plugin enable clamux@clamux there.` };
    case 'missing':
    default:
      return { ready: false, short: 'plugin not installed', note: `The clamux plugin is not installed on ${where}: run clamux plugin install there.` };
  }
}
