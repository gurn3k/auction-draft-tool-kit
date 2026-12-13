// A short guided tour: one real control at a time, with a ring around it, the rest
// of the page dimmed, and a card that says what it's for.
// Steps whose control isn't on the page (or isn't visible) when the tour starts are
// passed over. Keyboard: focus stays in the card, Tab cycles its buttons, Escape ends it.

const PAD = 6;   // space between a control and its ring
const GAP = 10;  // space between the ring and the card
const EDGE = 12; // the card's minimum distance from the window's edge

let endActive = null; // the running tour's end(), so a new tour never stacks on an old one

const make = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
};

const shown = (n) => {
  if (!n) return false;
  const r = n.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

// Ends the running tour, if any: call it before opening a modal, which an inert page would trap.
export function endTour() { endActive?.(); }

/**
 * @param {{ target: () => Element | null, text: string, before?: () => void }[]} steps
 *   target must have no side effects; before runs as its step is shown.
 * @param {{ returnFocus?: HTMLElement, onEnd?: () => void }} [options]
 *   returnFocus gets focus when the tour ends; onEnd puts back anything the steps changed.
 */
export function startTour(steps, { returnFocus, onEnd } = {}) {
  endActive?.();

  const live = steps.filter((s) => shown(s.target()));
  if (!live.length) { onEnd?.(); return; }

  const root = make('div', 'tour');
  const ring = make('div', 'tour-ring');
  const card = make('div', 'tour-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.tabIndex = -1;
  const step = make('p', 'tour-step');
  const text = make('p', 'tour-text');
  text.setAttribute('aria-live', 'polite');
  const buttons = make('div', 'tour-buttons');
  const skip = make('button', 'quiet tour-skip', 'Skip tour');
  const back = make('button', 'quiet tour-back', 'Back');
  const next = make('button', 'primary tour-next', 'Next');
  for (const b of [skip, back, next]) b.type = 'button';
  buttons.append(skip, back, next);
  card.append(step, text, buttons);
  root.append(ring, card);

  // The page behind the tour can't be clicked or reached by keyboard or screen reader.
  const behind = [...document.body.children].filter((n) => !n.inert);
  for (const n of behind) n.inert = true;
  document.body.append(root);

  let at = -1;
  let target = null;

  function place() {
    if (!target) return;
    const r = target.getBoundingClientRect();
    const top = Math.max(r.top - PAD, 2);
    const bottom = Math.min(r.bottom + PAD, innerHeight - 2);
    const left = Math.max(r.left - PAD, 2);
    const right = Math.min(r.right + PAD, innerWidth - 2);
    Object.assign(ring.style, { top: `${top}px`, left: `${left}px`, width: `${Math.max(right - left, 0)}px`, height: `${Math.max(bottom - top, 0)}px` });

    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    let y;
    if (bottom + GAP + ch <= innerHeight - EDGE) y = bottom + GAP;      // below
    else if (top - GAP - ch >= EDGE) y = top - GAP - ch;                // above
    else y = innerHeight - EDGE - ch;                                    // over the lower part
    const x = Math.min(Math.max(left, EDGE), innerWidth - EDGE - cw);
    Object.assign(card.style, { top: `${Math.max(y, EDGE)}px`, left: `${Math.max(x, EDGE)}px` });
  }

  function show(i) {
    at = i;
    const s = live[i];
    s.before?.();
    target = s.target() ?? target;
    step.textContent = `${i + 1} of ${live.length}`;
    card.setAttribute('aria-label', `Tour, step ${i + 1} of ${live.length}`);
    text.textContent = s.text;
    back.disabled = i === 0;
    next.textContent = i === live.length - 1 ? 'Done' : 'Next';
    const tall = target.getBoundingClientRect().height > innerHeight * 0.6;
    target.scrollIntoView({ block: tall ? 'start' : 'center', inline: 'nearest' });
    place();
    requestAnimationFrame(place);
    next.focus();
  }

  function end() {
    endActive = null;
    removeEventListener('resize', place);
    removeEventListener('scroll', place, true);
    document.removeEventListener('keydown', onKey, true);
    root.remove();
    for (const n of behind) n.inert = false;
    onEnd?.();
    returnFocus?.focus();
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      end();
    } else if (e.key === 'Tab') {
      const order = [skip, back, next].filter((b) => !b.disabled);
      const i = order.indexOf(document.activeElement);
      e.preventDefault();
      order[(i + (e.shiftKey ? -1 : 1) + order.length) % order.length].focus();
    }
  }

  skip.addEventListener('click', end);
  back.addEventListener('click', () => { if (at > 0) show(at - 1); });
  next.addEventListener('click', () => { if (at < live.length - 1) show(at + 1); else end(); });
  // A click on the dimmed page keeps focus in the card, so the keyboard still works.
  root.addEventListener('mousedown', (e) => { if (!card.contains(e.target)) e.preventDefault(); });
  document.addEventListener('keydown', onKey, true);
  addEventListener('resize', place);
  addEventListener('scroll', place, true);
  endActive = end;

  show(0);
}
