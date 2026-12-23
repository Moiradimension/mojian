// Compact delta patch Undo / Redo engine (avoids storing full chapter snapshots per keystroke)
export function diffSimplePatch(prev, next) {
  if (prev === next) return null;
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) start++;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev.charCodeAt(endPrev - 1) === next.charCodeAt(endNext - 1)) {
    endPrev--; endNext--;
  }
  return { start, removed: prev.slice(start, endPrev), inserted: next.slice(start, endNext) };
}

export function createUndoController({ ui, getTextarea, onStateChange, onCommit, toast }) {
  const updateUndoButtons = () => onStateChange?.(ui.undoOps.length, ui.redoOps.length);

  const resetUndo = (text) => {
    ui.undoOps = [];
    ui.redoOps = [];
    ui.lastSnapText = String(text ?? '');
    ui.lastUndoAt = 0;
    updateUndoButtons();
  };

  const recordUndo = (nextText) => {
    if (ui.suppressUndo) return;
    const now = Date.now();
    const patch = diffSimplePatch(ui.lastSnapText, nextText);
    if (!patch) return;
    const last = ui.undoOps[ui.undoOps.length - 1];
    // Merge rapid sequential single-char inserts within 600ms
    if (last && now - ui.lastUndoAt < 600 && !patch.removed && !last.removed && patch.start === last.start + last.inserted.length && patch.inserted.length <= 2) {
      last.inserted += patch.inserted;
    } else {
      ui.undoOps.push(patch);
      if (ui.undoOps.length > 200) ui.undoOps.shift();
    }
    ui.redoOps = [];
    ui.lastSnapText = nextText;
    ui.lastUndoAt = now;
    updateUndoButtons();
  };

  const performUndo = () => {
    const op = ui.undoOps.pop();
    if (!op) { toast('无更早记录'); return; }
    const ta = getTextarea();
    const cur = ta.value;
    const next = cur.slice(0, op.start) + op.removed + cur.slice(op.start + op.inserted.length);
    ui.redoOps.push(op);
    ui.suppressUndo = true;
    ta.value = next;
    ta.setSelectionRange(op.start + op.removed.length, op.start + op.removed.length);
    ui.lastSnapText = next;
    ui.suppressUndo = false;
    updateUndoButtons();
    onCommit({ trackWords: false });
    toast('已撤回');
  };

  const performRedo = () => {
    const op = ui.redoOps.pop();
    if (!op) { toast('已至最新'); return; }
    const ta = getTextarea();
    const cur = ta.value;
    const next = cur.slice(0, op.start) + op.inserted + cur.slice(op.start + op.removed.length);
    ui.undoOps.push(op);
    ui.suppressUndo = true;
    ta.value = next;
    ta.setSelectionRange(op.start + op.inserted.length, op.start + op.inserted.length);
    ui.lastSnapText = next;
    ui.suppressUndo = false;
    updateUndoButtons();
    onCommit({ trackWords: false });
    toast('已恢复');
  };

  return { updateUndoButtons, resetUndo, recordUndo, performUndo, performRedo };
}
