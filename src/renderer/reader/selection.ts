export interface SelectionEndpoints {
  anchor: number;
  focus: number;
}

export interface SelectionSnapshot {
  start: number;
  end: number;
  text: string;
}

const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

/** Derive one display/copy/collection range without changing gesture direction. */
export function selectionSnapshot(text: string, endpoints: SelectionEndpoints): SelectionSnapshot | null {
  const { anchor, focus } = endpoints;
  if (![anchor, focus].every(offset => Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length)
    || anchor === focus) return null;
  const segments = graphemes.segment(text);
  let start = Math.min(anchor, focus), end = Math.max(anchor, focus);
  const isBoundary = (offset: number) => offset === 0 || offset === text.length || segments.containing(offset)?.index === offset;
  if (!isBoundary(start) || !isBoundary(end)) return null;

  while (start < end) {
    const segment = segments.containing(start)!;
    if (!/^\s+$/u.test(segment.segment)) break;
    start = segment.index + segment.segment.length;
  }
  while (start < end) {
    const segment = segments.containing(end - 1)!;
    if (!/^\s+$/u.test(segment.segment)) break;
    end = segment.index;
  }
  return end > start ? { start, end, text: text.slice(start, end) } : null;
}

/** The untouched endpoint stays fixed while the adjusted endpoint can cross it. */
export function selectionForAdjustment(
  snapshot: Pick<SelectionSnapshot, 'start' | 'end'>,
  edge: 'start' | 'end',
): SelectionEndpoints {
  return edge === 'start'
    ? { anchor: snapshot.end, focus: snapshot.start }
    : { anchor: snapshot.start, focus: snapshot.end };
}

export function withSelectionFocus(endpoints: SelectionEndpoints, focus: number): SelectionEndpoints {
  return { anchor: endpoints.anchor, focus };
}

export function selectionFocusEdge(endpoints: SelectionEndpoints): 'start' | 'end' {
  return endpoints.focus < endpoints.anchor ? 'start' : 'end';
}
