/**
 * @file src/stage/native-drawer.js
 * On-demand floating slide-over drawer wrapper for SillyTavern's native `#top-settings-holder`.
 *
 * Keeps `#top-settings-holder` in its exact native DOM location (zero re-parenting, zero rewritten
 * settings forms) so API keys, Presets, Worldbooks, Regex, and TavernHelper (`JS-Slash-Runner`)
 * settings remain 100% functional inside Stage Mode.
 */

export function createNativeDrawer({ bridge, stageBus = null }) {
  let isOpen = false;
  let stageEnabled = false;
  let backdropEl = null;
  let keydownBound = false;

  function ensureBackdrop() {
    const doc = bridge.getDocument();
    if (!doc || !doc.body) return null;
    if (backdropEl && backdropEl.isConnected) return backdropEl;

    const existing = doc.getElementById('st-drawer-backdrop');
    if (existing) {
      backdropEl = existing;
    } else {
      backdropEl = doc.createElement('div');
      backdropEl.id = 'st-drawer-backdrop';
      backdropEl.className = 'st-drawer-backdrop';
      backdropEl.hidden = true;
      backdropEl.addEventListener('click', () => {
        close();
      });
      doc.body.appendChild(backdropEl);
    }
    return backdropEl;
  }

  function syncDomClasses() {
    const doc = bridge.getDocument();
    if (!doc?.body) return;

    const activeOpen = stageEnabled && isOpen;
    (doc.documentElement?.classList ?? doc.body.classList).toggle('st-native-drawer-open', activeOpen);

    const backdrop = ensureBackdrop();
    if (backdrop) {
      backdrop.hidden = !activeOpen;
    }

    const holder = doc.getElementById('top-settings-holder');
    if (holder) {
      if (stageEnabled) {
        holder.setAttribute('data-st-stage-drawer', activeOpen ? 'open' : 'closed');
      } else {
        holder.removeAttribute('data-st-stage-drawer');
      }
    }
  }

  function onKeyDown(ev) {
    if (!stageEnabled || !isOpen) return;
    if (ev.key === 'Escape') {
      close();
    }
  }

  function open() {
    if (!stageEnabled) return false;
    isOpen = true;
    syncDomClasses();
    stageBus?.emit?.('drawer:change', { isOpen: true });
    return true;
  }

  function close() {
    if (!isOpen) return false;
    isOpen = false;
    syncDomClasses();
    stageBus?.emit?.('drawer:change', { isOpen: false });
    return false;
  }

  function toggle() {
    return isOpen ? close() : open();
  }

  function enable() {
    stageEnabled = true;
    ensureBackdrop();
    const win = bridge.getWindow();
    if (!keydownBound && win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', onKeyDown);
      keydownBound = true;
    }
    syncDomClasses();
  }

  function disable() {
    isOpen = false;
    stageEnabled = false;
    syncDomClasses();
  }

  function destroy() {
    disable();
    const win = bridge.getWindow();
    if (keydownBound && win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('keydown', onKeyDown);
      keydownBound = false;
    }
    if (backdropEl?.parentNode) {
      backdropEl.parentNode.removeChild(backdropEl);
    }
    backdropEl = null;
  }

  return {
    enable,
    disable,
    destroy,
    open,
    close,
    toggle,
    isOpen: () => Boolean(stageEnabled && isOpen),
  };
}
