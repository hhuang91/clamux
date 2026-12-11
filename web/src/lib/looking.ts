/**
 * Is the user looking at the dashboard? The page is visible, and focused, or touched (a click, a
 * key, a scroll) a moment ago. Some browsers keep keyboard focus outside the page while you read
 * and click in it (Vieb in its normal mode), so focus alone would say "no" all the time. A
 * dashboard left open on another screen, untouched, still counts as not looking.
 */
const RECENT_INPUT_MS = 15_000;
/** A blur this soon after input is the browser taking keyboard focus back, not you leaving. */
const FOCUS_TAKEN_BACK_MS = 300;
// Input that only ever reaches the page you look at (Vieb, too, sends no input to background
// tabs, which it keeps "visible"). Not scroll: clamux scrolls its own panels (the chat follows new
// messages), which would make a dashboard nobody looks at seem watched.
const INPUTS = ['pointerdown', 'mousedown', 'keydown', 'wheel'] as const;

let lastInput = 0;
if (typeof window !== 'undefined') {
  for (const ev of INPUTS) window.addEventListener(ev, () => (lastInput = Date.now()), { capture: true, passive: true });
  // Switching to another app forgets a recent click, as losing focus always did. Vieb (normal
  // mode) gives the page focus for each click and takes it back 2-5 ms later: that blur keeps it.
  window.addEventListener('blur', () => {
    if (Date.now() - lastInput > FOCUS_TAKEN_BACK_MS) lastInput = 0;
  });
}

export function userLooking(now = Date.now()): boolean {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible') return false;
  return document.hasFocus() || now - lastInput < RECENT_INPUT_MS;
}

/** Call `fn` whenever looking may have changed (focus, visibility, input); returns the undo. */
export function onLookingChange(fn: () => void): () => void {
  window.addEventListener('focus', fn);
  window.addEventListener('blur', fn);
  document.addEventListener('visibilitychange', fn);
  for (const ev of INPUTS) window.addEventListener(ev, fn, { passive: true });
  return () => {
    window.removeEventListener('focus', fn);
    window.removeEventListener('blur', fn);
    document.removeEventListener('visibilitychange', fn);
    for (const ev of INPUTS) window.removeEventListener(ev, fn);
  };
}
