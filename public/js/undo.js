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

// Patch fields are strings and numbers. Copy each patch as well as both arrays.
export function snapshotState({ undoOps = [], redoOps = [], lastSnapText = '' }) {
  return {
    undoOps: undoOps.map((op) => ({ ...op })),
    redoOps: redoOps.map((op) => ({ ...op })),
    lastSnapText: String(lastSnapText ?? ''),
  };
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

  const restoreState = (snapshot) => {
    Object.assign(ui, snapshotState(snapshot), { lastUndoAt: 0 });
    updateUndoButtons();
  };

  const recordUndo = (nextText) => {
    if (ui.suppressUndo) return;
    const now = Date.now();
    const patch = diffSimplePatch(ui.lastSnapText, nextText);
    if (!patch) return;
    const last = ui.undoOps[ui.undoOps.length - 1];
    // The editor may assign cached arrays directly. Never mutate them or their patches.
    if (last && now - ui.lastUndoAt < 600 && !patch.removed && !last.removed && patch.start === last.start + last.inserted.length && patch.inserted.length <= 2) {
      ui.undoOps = [...ui.undoOps.slice(0, -1), { ...last, inserted: last.inserted + patch.inserted }];
    } else {
      ui.undoOps = [...ui.undoOps.slice(-199), patch];
    }
    ui.redoOps = [];
    ui.lastSnapText = nextText;
    ui.lastUndoAt = now;
    updateUndoButtons();
  };

  const applyPatch = (redo) => {
    const from = redo ? 'redoOps' : 'undoOps';
    const to = redo ? 'undoOps' : 'redoOps';
    const op = ui[from][ui[from].length - 1];
    if (!op) { toast(redo ? '已至最新' : '无更早记录'); return null; }
    const ta = getTextarea();
    const cur = ta.value;
    const expected = redo ? op.removed : op.inserted;
    const replacement = redo ? op.inserted : op.removed;
    // An empty expected slice alone cannot detect edits elsewhere in the chapter.
    if (!Number.isInteger(op.start) || op.start < 0 || op.start > cur.length ||
        cur.slice(op.start, op.start + expected.length) !== expected || cur !== ui.lastSnapText) {
      toast('正文已变化，无法应用此编辑记录');
      return null;
    }
    const next = cur.slice(0, op.start) + replacement + cur.slice(op.start + expected.length);
    const caret = op.start + replacement.length;
    ui.suppressUndo = true;
    try {
      ta.value = next;
      ui[from] = ui[from].slice(0, -1);
      ui[to] = [...ui[to], { ...op }];
      ui.lastSnapText = next;
      ui.lastUndoAt = 0;
      ta.setSelectionRange(caret, caret);
    } finally {
      ui.suppressUndo = false;
    }
    updateUndoButtons();
    onCommit({ trackWords: false });
    toast(redo ? '已恢复' : '已撤回');
  };

  return {
    updateUndoButtons, resetUndo, recordUndo,
    performUndo: () => applyPatch(false),
    performRedo: () => applyPatch(true),
    snapshotState: () => snapshotState(ui), restoreState,
  };
}
