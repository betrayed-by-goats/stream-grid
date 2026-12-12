// Multi-key shortcuts ("chords") for the grid. "Mod" is Ctrl+Shift by default, or Ctrl+Alt if
// chosen in Settings (Ctrl+Alt doubles as AltGr on many Windows keyboard layouts, so it can fire
// while typing characters like @ or € - hence Ctrl+Shift as the default):
//
//   Mod+M, then 1-9       toggle mute on that panel
//   Mod+M, then A         mute all (or unmute all, if everything is already muted)
//   Mod+F                 toggle fullscreen for the grid
//   Mod+S, then 1-9, 1-9  swap those two panels
//   Mod+N                 briefly show every panel's number
//   Mod+P, then 1-9       load that saved profile (in Profiles list order)
//   Mod+C, then 1-9, 1-9  load speed-dial channel N into panel M
//
// Fed every key event from every app window by main.js (via Electron's before-input-event,
// which also sees keys typed while focus is inside a panel's page). handle() returns true for
// events that belong to a shortcut, so main.js can stop them from reaching the page.
//
// This is a plain state machine with no Electron dependency, so it's easy to test.

const DIGIT_CODES = /^(?:Digit|Numpad)([1-9])$/;
const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph"]);

// How long to wait for the next key before giving up on a started shortcut.
const DEFAULT_TIMEOUT_MS = 2000;
// How long Mod+N shows panel numbers for.
const DEFAULT_SHOW_NUMBERS_MS = 2500;

function digitOf(input) {
  const match = DIGIT_CODES.exec(input.code || "");
  return match ? Number(match[1]) : null;
}

// `actions`:
//   mute(gridId, index)          toggle mute on panel `index` (0-based)
//   muteAll(gridId)              mute everything, or unmute everything if all are muted
//   fullscreen(gridId)           toggle the grid window's fullscreen
//   swap(gridId, a, b)           swap panels a and b (0-based)
//   profile(gridId, index)       load saved profile `index` (0-based)
//   dial(gridId, slot, panel)    load speed-dial `slot` into panel `panel` (0-based)
//   firstPick(gridId, mode, i)   optional; return false to cancel a two-step shortcut after
//                                its first number (e.g. an empty speed-dial slot)
//   state(gridId, stateOrNull)   a shortcut started/progressed ({ mode, first }) or ended (null),
//                                used to show panel numbers while it's in progress
// `getModifier()` returns "ctrl-shift" or "ctrl-alt" (read on every key press, so a Settings
// change applies immediately).
function createHotkeyHandler(
  actions,
  { timeoutMs = DEFAULT_TIMEOUT_MS, showNumbersMs = DEFAULT_SHOW_NUMBERS_MS, getModifier = () => "ctrl-shift" } = {}
) {
  let pending = null; // { mode: "mute" | "swap" | "profile" | "dial", gridId, first: index | null }
  let timer = null;
  // Mod+N's display, kept separate from `pending` since it doesn't wait for any keys.
  let shown = null; // { gridId, timer }

  function hideNumbers() {
    if (!shown) return;
    clearTimeout(shown.timer);
    const { gridId } = shown;
    shown = null;
    // A chord that started meanwhile now owns the badges, so leave them alone.
    if (!pending || pending.gridId !== gridId) actions.state(gridId, null);
  }

  function showNumbers(gridId) {
    end();
    if (shown) {
      clearTimeout(shown.timer);
      if (shown.gridId !== gridId) actions.state(shown.gridId, null);
    }
    shown = { gridId, timer: setTimeout(hideNumbers, showNumbersMs) };
    actions.state(gridId, { mode: "show", first: null });
  }

  function end() {
    clearTimeout(timer);
    timer = null;
    if (pending) {
      const { gridId } = pending;
      pending = null;
      actions.state(gridId, null);
    }
  }

  function begin(mode, gridId) {
    if (shown) {
      clearTimeout(shown.timer);
      if (shown.gridId !== gridId) actions.state(shown.gridId, null);
      shown = null;
    }
    end();
    pending = { mode, gridId, first: null };
    restartTimer();
    actions.state(gridId, { mode, first: null });
  }

  function restartTimer() {
    clearTimeout(timer);
    timer = setTimeout(end, timeoutMs);
  }

  function handle(input, gridId) {
    if (input.type !== "keyDown") return false;

    // Starting a shortcut. Physical key codes (KeyM/KeyS) keep this working on any
    // keyboard layout.
    const useAlt = getModifier() === "ctrl-alt";
    const modHeld = input.control && !input.meta && (useAlt ? input.alt && !input.shift : input.shift && !input.alt);
    if (modHeld) {
      const starts = { KeyM: "mute", KeyS: "swap", KeyC: "dial", KeyP: "profile" };
      if (starts[input.code]) {
        if (!input.isAutoRepeat) begin(starts[input.code], gridId);
        return true;
      }
      if (input.code === "KeyF") {
        if (!input.isAutoRepeat) {
          end();
          actions.fullscreen(gridId);
        }
        return true;
      }
      if (input.code === "KeyN") {
        if (!input.isAutoRepeat) showNumbers(gridId);
        return true;
      }
    }

    if (!pending) return false;

    // Still holding the modifiers from the first part of the shortcut.
    if (MODIFIER_KEYS.has(input.key)) return false;
    if (input.isAutoRepeat) return true;

    if (input.key === "Escape") {
      end();
      return true;
    }

    if (pending.mode === "mute" && input.code === "KeyA") {
      const { gridId: targetGrid } = pending;
      end();
      actions.muteAll(targetGrid);
      return true;
    }

    const digit = digitOf(input);
    if (digit === null) {
      // Anything else cancels the shortcut and is passed through to the page as normal.
      end();
      return false;
    }

    const index = digit - 1;
    const { mode, gridId: targetGrid } = pending;
    if (mode === "mute") {
      end();
      actions.mute(targetGrid, index);
    } else if (mode === "profile") {
      end();
      actions.profile(targetGrid, index);
    } else if (pending.first === null) {
      // First number of a two-step shortcut (swap, speed dial).
      if (actions.firstPick && !actions.firstPick(targetGrid, mode, index)) {
        end();
        return true;
      }
      pending.first = index;
      restartTimer();
      actions.state(targetGrid, { mode, first: index });
    } else {
      const first = pending.first;
      end();
      if (mode === "dial") actions.dial(targetGrid, first, index);
      else if (first !== index) actions.swap(targetGrid, first, index);
    }
    return true;
  }

  return { handle, cancel: end };
}

module.exports = { createHotkeyHandler };
