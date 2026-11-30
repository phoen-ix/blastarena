import DOMPurify, { type Config } from 'dompurify';

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Controls that use the arrow keys themselves: the caret in a text field, the value of a select
 * or range input, the choice in a radio group. Moving focus away on an arrow press broke them.
 */
const OWNS_ARROW_KEYS = 'input, textarea, select, [role="radio"], [contenteditable="true"]';

/**
 * Trap Tab/Arrow focus within a modal element. Returns a cleanup function, which also hands focus
 * back to `opener` — what had it when the modal opened, usually the button that opened it.
 * Keyboard and screen-reader users used to land on <body>, back at the top of the page.
 */
export function trapFocus(
  modal: HTMLElement,
  opener: Element | null = document.activeElement,
): () => void {
  const returnTo =
    opener instanceof HTMLElement && opener !== document.body && !modal.contains(opener)
      ? opener
      : null;
  const handler = (e: KeyboardEvent) => {
    if (e.key.startsWith('Arrow') && (e.target as Element | null)?.closest?.(OWNS_ARROW_KEYS)) {
      return;
    }
    const focusable = Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => !el.hasAttribute('disabled') && el.offsetParent !== null,
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (e.key === 'Tab') {
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    } else if (
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight'
    ) {
      const idx = focusable.indexOf(document.activeElement as HTMLElement);
      if (idx < 0) return;
      e.preventDefault();
      const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
      const next = (idx + dir + focusable.length) % focusable.length;
      focusable[next].focus();
    }
  };
  modal.addEventListener('keydown', handler);
  // When focus has dropped out of the modal (a button that disabled itself leaves it on <body>),
  // the modal's own listener never sees Tab and focus walked into the page behind the dialog.
  // Bring it back. With stacked modals the last-opened trap runs last and wins. (audit U5)
  const strayHandler = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !modal.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const focusable = Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => !el.hasAttribute('disabled'),
    );
    if (focusable.length === 0) return;
    e.preventDefault();
    (e.shiftKey ? focusable[focusable.length - 1] : focusable[0]).focus();
  };
  document.addEventListener('keydown', strayHandler, true);
  // Auto-focus first focusable element
  const first = modal.querySelector<HTMLElement>(FOCUSABLE);
  if (first && !modal.querySelector(':focus')) first.focus();
  return () => {
    modal.removeEventListener('keydown', handler);
    document.removeEventListener('keydown', strayHandler, true);
    // Only while the modal still holds focus (or nothing does): never take it from an element
    // the user has moved to since, or from another modal opened on top.
    const active = document.activeElement;
    if (returnTo?.isConnected && (!active || active === document.body || modal.contains(active))) {
      returnTo.focus();
    }
  };
}

/**
 * Enable keyboard activation (Enter/Space) for [data-action] elements
 * within a container using event delegation.
 *
 * Returns a disposer, for destroy(): a view that binds this on every render() and never removes
 * it stacks one listener per render. (audit C2)
 */
export function enableKeyboardActions(container: HTMLElement): () => void {
  const handler = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target as HTMLElement;
    const actionEl = target.closest('[data-action]') as HTMLElement | null;
    if (!actionEl) return;
    e.preventDefault();
    actionEl.click();
  };
  container.addEventListener('keydown', handler);
  return () => { container.removeEventListener('keydown', handler); };
}

export function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

export function escapeAttr(text: string): string {
  // `&` first: a value like `a&quot;b` would otherwise be decoded back to `a"b` by the parser.
  return text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const STRICT_HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/**
 * A server-supplied colour for a `style` attribute: kept only when it is a strict `#hex`,
 * otherwise `fallback` (a CSS variable). Anything else could close the declaration and add its own.
 */
export function safeCssColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && STRICT_HEX_COLOR.test(value) ? value : fallback;
}

/** Black or white text, whichever contrasts more with a `#hex` background (WCAG luminance). */
export function contrastText(hex: string): '#000' | '#fff' {
  let h = hex.slice(1);
  if (h.length <= 4) h = [...h].map((c) => c + c).join('');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? '#000' : '#fff';
}

/**
 * `#rrggbb` for a colour stored as a `#rrggbb` / `0xrrggbb` string or a 0xRRGGBB number (cosmetic
 * configs hold both), or null when it is neither.
 */
export function toCssHex(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffff
      ? `#${value.toString(16).padStart(6, '0')}`
      : null;
  }
  if (typeof value !== 'string') return null;
  const hex = value.trim().replace(/^(#|0x)/i, '');
  return /^[0-9a-f]{6}$/i.test(hex) ? `#${hex.toLowerCase()}` : null;
}

/**
 * Make `parent`'s children exactly `order`, in that order, reusing the elements already there.
 *
 * The alternative — reassigning `innerHTML` — throws away and rebuilds every node, which restarts
 * CSS transitions, drops inline styles written by event handlers, and clears focus and selection.
 * That is fine for a list rendered once, and wrong for one rendered at the game tick rate.
 *
 * Elements already in the right place are left untouched; elements that moved are re-inserted;
 * anything not in `order` ends up in the trailing region and is removed. (audit HUD-PLAYERLIST-1)
 */
export function reconcileChildren(parent: Node, order: readonly Node[]): void {
  let ref: ChildNode | null = parent.firstChild;
  for (const node of order) {
    if (ref === node) {
      ref = node.nextSibling;
    } else {
      parent.insertBefore(node, ref);
    }
  }
  while (ref) {
    const next: ChildNode | null = ref.nextSibling;
    parent.removeChild(ref);
    ref = next;
  }
}

/**
 * The single HTML sink for the frontend.
 *
 * Every `innerHTML` assignment outside this file is banned by an ESLint rule, because the CSP
 * sets `require-trusted-types-for 'script'`: assigning a plain string to `innerHTML` throws a
 * TypeError in browsers that implement Trusted Types.
 *
 * Rather than mint a TrustedHTML and keep using `innerHTML`, this sanitises to *nodes* and
 * inserts them with `replaceChildren`. Node insertion is not a Trusted Types sink at all, so
 * there is nothing left to bypass — and it removes the whole class of "someone adds one more
 * innerHTML and enforcement breaks in production only".
 *
 * This does not replace `escapeHtml` on interpolated values — that is what actually keeps a
 * username from becoming markup. Sanitising is the second layer, and the one that holds if an
 * escape is ever forgotten. Both layers are checked by tests/utils/sanitizerFidelity.test.ts.
 * (audit CSP-1)
 */

const SANITIZE_CONFIG: Config = {
  // DOMPurify drops `target` by default, as reverse-tabnabbing protection. Every `target="_blank"`
  // in this app is a hard-coded external link that already carries `rel="noopener"`, which is the
  // actual mitigation — so allow the attribute rather than silently making those links open in
  // the current tab.
  ADD_ATTR: ['target'],
};

/**
 * Table internals have to be parsed inside a table.
 *
 * DOMPurify parses its input in a `<body>` context, where the HTML parser discards `<tr>`, `<td>`
 * and friends and keeps only their text — `<tr><td>a</td><td>b</td></tr>` sanitises to `"ab"`.
 * The `innerHTML` setter does not have this problem because it parses in the *target's* context,
 * so every admin table in this app would have silently rendered as a run of unformatted text.
 *
 * So: wrap the markup in the context its target implies, sanitise, then descend back out.
 */
const TABLE_CONTEXTS: Record<string, { open: string; close: string; depth: number }> = {
  TABLE: { open: '<table>', close: '</table>', depth: 1 },
  THEAD: { open: '<table><thead>', close: '</thead></table>', depth: 2 },
  TBODY: { open: '<table><tbody>', close: '</tbody></table>', depth: 2 },
  TFOOT: { open: '<table><tfoot>', close: '</tfoot></table>', depth: 2 },
  TR: { open: '<table><tbody><tr>', close: '</tr></tbody></table>', depth: 3 },
};

/** Sanitise `html` as if it were being parsed inside `context`, and return the resulting nodes. */
function sanitizeToNodes(context: Element | null, html: string): Node[] {
  if (html === '') return [];

  const wrapper = context ? TABLE_CONTEXTS[context.tagName] : undefined;
  const source = wrapper ? wrapper.open + html + wrapper.close : html;

  const fragment = DOMPurify.sanitize(source, {
    ...SANITIZE_CONFIG,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;

  let container: ParentNode = fragment;
  if (wrapper) {
    for (let i = 0; i < wrapper.depth; i++) {
      const next = container.firstElementChild;
      // Only reachable if the sanitiser dropped the wrapper itself, which would mean the payload
      // was empty or entirely rejected. Either way there is nothing to insert.
      if (!next) return [];
      container = next;
    }
  }
  return Array.from(container.childNodes);
}

/** Replace an element's content with sanitised HTML. */
export function setHtml(el: Element, html: string): void {
  el.replaceChildren(...sanitizeToNodes(el, html));
}

/** Insert sanitised HTML relative to an element, leaving its existing children in place. */
export function insertHtml(el: Element, position: InsertPosition, html: string): void {
  // beforebegin/afterend land among the element's siblings, so the parsing context is the parent.
  const outside = position === 'beforebegin' || position === 'afterend';
  const nodes = sanitizeToNodes(outside ? el.parentElement : el, html);
  if (nodes.length === 0) return;

  switch (position) {
    case 'beforebegin':
      el.before(...nodes);
      break;
    case 'afterbegin':
      el.prepend(...nodes);
      break;
    case 'beforeend':
      el.append(...nodes);
      break;
    case 'afterend':
      el.after(...nodes);
      break;
  }
}
