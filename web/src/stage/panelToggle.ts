export interface PanelToggleOptions {
  /** Start shown (default true). */
  visible?: boolean;
  /** Button text for each state. */
  label?: (visible: boolean) => string;
  /** Accessible name / tooltip for each state (defaults to the label). */
  title?: (visible: boolean) => string;
  /** Shortcut key (default 'h'). */
  key?: string;
  /** Extra class on the button. */
  className?: string;
}

export interface PanelToggle {
  readonly visible: boolean;
  set(visible: boolean): void;
  toggle(): void;
}

/** Adds a corner button (and a shortcut key) that shows / hides every overlay panel at once. */
export function mountPanelToggle(
  panels: HTMLElement[],
  onChange?: (visible: boolean) => void,
  options: PanelToggleOptions = {},
): PanelToggle {
  const label = options.label ?? ((v) => (v ? 'Hide panels (H)' : 'Show panels (H)'));
  const title = options.title ?? label;
  const button = document.createElement('button');
  button.className = ['panel-toggle', options.className].filter(Boolean).join(' ');
  button.type = 'button';
  document.body.append(button);

  let visible = options.visible ?? true;
  const apply = () => {
    for (const panel of panels) panel.style.display = visible ? '' : 'none';
    button.textContent = label(visible);
    button.title = title(visible);
    button.setAttribute('aria-label', title(visible));
    button.setAttribute('aria-expanded', String(visible));
    onChange?.(visible);
  };
  const handle: PanelToggle = {
    get visible() {
      return visible;
    },
    set(next) {
      if (next === visible) return;
      visible = next;
      apply();
    },
    toggle() {
      handle.set(!visible);
    },
  };

  button.addEventListener('click', () => handle.toggle());
  document.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== (options.key ?? 'h') || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target;
    if (target instanceof Element && target.closest('input, select, textarea, [contenteditable]')) return;
    handle.toggle();
  });
  apply();
  return handle;
}
