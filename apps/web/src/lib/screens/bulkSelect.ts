// Bulk row selection model for the contacts table. Pure functions so the
// rules (toggle, shift range, select all on the page, clear) are unit tested
// without rendering.

export type BulkSelection = {
  // Selected record ids. Order follows first selection for stable display.
  ids: string[];
  // The row clicked without shift, used as the anchor for the next range pick.
  anchor: string | null;
};

export const EMPTY_SELECTION: BulkSelection = { ids: [], anchor: null };

export function isSelected(selection: BulkSelection, id: string): boolean {
  return selection.ids.includes(id);
}

export function selectionCount(selection: BulkSelection): number {
  return selection.ids.length;
}

// Plain click or Space/x: toggles one row and moves the anchor to it.
export function toggleRow(selection: BulkSelection, id: string): BulkSelection {
  const ids = selection.ids.includes(id)
    ? selection.ids.filter((item) => item !== id)
    : [...selection.ids, id];
  return { ids, anchor: id };
}

// Shift click: adds every row between the anchor and the target, in table
// order. Existing selections outside the range are kept.
export function rangeSelect(
  selection: BulkSelection,
  pageIds: readonly string[],
  targetId: string,
): BulkSelection {
  const anchor = selection.anchor;
  if (anchor === null) return toggleRow(selection, targetId);
  const anchorIndex = pageIds.indexOf(anchor);
  const targetIndex = pageIds.indexOf(targetId);
  if (anchorIndex < 0 || targetIndex < 0) return toggleRow(selection, targetId);
  const [from, to] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
  const range = pageIds.slice(from, to + 1);
  const ids = [...selection.ids];
  for (const id of range) {
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, anchor };
}

// Header checkbox: checks selects every id on the current page, unchecks
// clears the whole selection (including rows picked on earlier pages).
export function setPageSelection(selection: BulkSelection, pageIds: readonly string[], checked: boolean): BulkSelection {
  if (!checked) return { ids: [], anchor: null };
  const ids = [...selection.ids];
  for (const id of pageIds) {
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, anchor: selection.anchor };
}

export function clearSelection(): BulkSelection {
  return EMPTY_SELECTION;
}
