import IframeView from 'epubjs/src/managers/views/iframe';
import DefaultManager from 'epubjs/src/managers/default/index';

export type WritingMode = 'horizontal-tb' | 'vertical-rl' | 'vertical-lr';
export type LayoutAxis = 'horizontal' | 'vertical';
export type InlineDirection = 'ltr' | 'rtl';

export interface PageMetrics {
  axis: LayoutAxis;
  direction: InlineDirection;
  step: number;
  pageCount: number;
  width: number;
  height: number;
  translateX: number;
  translateY: number;
}

interface ReaderContents {
  document: Document;
  documentElement: HTMLElement;
  content: HTMLElement;
  writingMode: (mode?: string) => string;
  columns: (width: number, height: number, columnWidth: number, gap: number, direction?: string) => void;
  cfiFromRange: (range: Range, ignoreClass?: string) => string;
  cfiFromNode: (node: Node, ignoreClass?: string) => string;
  range: (cfi: string, ignoreClass?: string) => Range;
}

export interface ReaderLayoutState {
  flowRoot: HTMLElement;
  writingMode: WritingMode;
  direction: InlineDirection;
  axis: LayoutAxis;
  metrics: PageMetrics;
  revision: number;
  originalTransform: string;
  pageCfis: Map<number, { start: string; end: string }>;
}

const states = new WeakMap<object, ReaderLayoutState>();
const ignored = 'rt,rp,script,style,noscript';
const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });
const clamp = (value: number, minimum: number, maximum: number) => Math.max(minimum, Math.min(maximum, value));

function modeOf(element: Element): WritingMode {
  const mode = element.ownerDocument.defaultView!.getComputedStyle(element).writingMode;
  return mode === 'vertical-rl' || mode === 'vertical-lr' ? mode : 'horizontal-tb';
}

function baseText(root: Element): Text[] {
  const result: Text[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  const hidden = new WeakMap<Element, boolean>();
  const isHidden = (element: Element): boolean => {
    const cached = hidden.get(element);
    if (cached !== undefined) return cached;
    const style = root.ownerDocument.defaultView!.getComputedStyle(element);
    const value = style.display === 'none' || style.visibility === 'hidden'
      || Boolean(element.parentElement && element !== root && isHidden(element.parentElement));
    hidden.set(element, value);
    return value;
  };
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (!node.textContent?.trim() || (node.parentElement?.closest(ignored))) continue;
    if (node.parentElement && isHidden(node.parentElement)) continue;
    result.push(node as Text);
  }
  return result;
}

/** Follow a sole enclosing flow, never infer a chapter's mode from a ruby/island. */
export function readerFlowRoot(doc: Document): HTMLElement {
  const body = doc.body;
  if (modeOf(body) !== 'horizontal-tb') return body;
  let current = body;
  while (true) {
    const text = baseText(current);
    const children = Array.from(current.children).filter(child =>
      !child.matches(ignored) && text.some(node => child.contains(node)));
    const directText = text.some(node => node.parentElement === current);
    if (directText || children.length !== 1) return body;
    const child = children[0] as HTMLElement;
    const display = doc.defaultView!.getComputedStyle(child).display;
    if (display === 'inline' || display === 'contents' || child.matches('ruby,svg,math')) return body;
    if (modeOf(child) !== 'horizontal-tb') return child;
    current = child;
  }
}

/** Runs after iframe load, before EPUB.js reads mode or formats its first page. */
export function prepareReaderLayout(contents: ReaderContents): ReaderLayoutState {
  const existing = states.get(contents);
  if (existing) return existing;
  const doc = contents.document;
  const flowRoot = readerFlowRoot(doc);
  const style = doc.defaultView!.getComputedStyle(flowRoot);
  const writingMode = modeOf(flowRoot);
  const direction: InlineDirection = style.direction === 'rtl' ? 'rtl' : 'ltr';
  const axis: LayoutAxis = writingMode === 'horizontal-tb' ? 'horizontal' : 'vertical';
  const originalColumns = contents.columns.bind(contents);
  const state: ReaderLayoutState = {
    flowRoot, writingMode, direction, axis,
    metrics: { axis, direction, step: 1, pageCount: 1, width: 1, height: 1, translateX: 0, translateY: 0 },
    revision: 0, originalTransform: style.transform === 'none' ? '' : style.transform,
    pageCfis: new Map(),
  };
  states.set(contents, state);
  contents.content = flowRoot;
  // columns() otherwise reads HTML's mode and copies OPF page progression into
  // HTML direction. Both are independent of the authored reading flow.
  contents.writingMode = () => state.writingMode;
  contents.columns = (width, height, columnWidth, gap) => {
    if (flowRoot !== doc.body) {
      // The selected flow owns the page inset. Retaining body padding would put
      // its full page width outside the iframe and clip the first vertical column.
      doc.body.style.margin = '0';
      doc.body.style.padding = '0';
    }
    originalColumns(width, height, columnWidth, gap, undefined);
    // Body overflow propagates to the document viewport. A nested container's
    // hidden overflow instead clips every subsequent CSS column/page inside it.
    if (flowRoot !== doc.body) flowRoot.style.overflow = 'visible';
    state.metrics.width = width;
    state.metrics.height = height;
    state.metrics.step = axis === 'vertical' ? height : width;
    state.revision += 1;
    state.pageCfis.clear();
  };
  return state;
}

function textRects(state: ReaderLayoutState): DOMRect[] {
  const rects: DOMRect[] = [];
  for (const node of baseText(state.flowRoot)) {
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) rects.push(rect);
  }
  for (const element of state.flowRoot.querySelectorAll('img,svg,math,video,canvas,object')) {
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) rects.push(rect);
  }
  return rects;
}

/** Quantized origin keeps authored RTL/bidi intact while stage scrolling is positive. */
export function measureReaderPages(state: ReaderLayoutState): PageMetrics {
  const { axis, direction } = state;
  const { width, height } = state.metrics;
  const step = Math.max(1, axis === 'vertical' ? height : width);
  const previousTranslation = axis === 'vertical' ? state.metrics.translateY : state.metrics.translateX;
  const rects = textRects(state);
  const starts = rects.map(rect => (axis === 'vertical' ? rect.top : rect.left) - previousTranslation);
  const ends = rects.map(rect => (axis === 'vertical' ? rect.bottom : rect.right) - previousTranslation);
  const firstBand = Math.min(0, Math.floor((starts.reduce((minimum, start) => Math.min(minimum, start), 0) + .5) / step));
  const lastBand = Math.max(1, Math.ceil((ends.reduce((maximum, end) => Math.max(maximum, end), step) - .5) / step));
  const pageCount = Math.max(1, lastBand - firstBand);
  const translation = -firstBand * step;
  const translateX = axis === 'horizontal' ? translation : 0;
  const translateY = axis === 'vertical' ? translation : 0;
  if (translateX !== state.metrics.translateX || translateY !== state.metrics.translateY) {
    state.flowRoot.style.transform = `translate(${translateX}px, ${translateY}px)${state.originalTransform ? ' ' + state.originalTransform : ''}`;
    state.pageCfis.clear();
  }
  state.metrics = { axis, direction, width, height, step, pageCount, translateX, translateY };
  return state.metrics;
}

export function physicalReaderPage(metrics: PageMetrics, logicalPage: number): number {
  const page = clamp(logicalPage, 0, metrics.pageCount - 1);
  return metrics.direction === 'rtl' ? metrics.pageCount - page - 1 : page;
}

export function logicalReaderPage(metrics: PageMetrics, physicalPage: number): number {
  const page = clamp(physicalPage, 0, metrics.pageCount - 1);
  return metrics.direction === 'rtl' ? metrics.pageCount - page - 1 : page;
}

function rangeForCharacter(node: Text, offset: number): Range {
  const segment = graphemes.segment(node.data).containing(Math.min(offset, Math.max(0, node.length - 1)));
  const range = node.ownerDocument.createRange();
  range.setStart(node, segment?.index ?? 0);
  range.setEnd(node, segment ? segment.index + segment.segment.length : node.length);
  return range;
}

function firstSourceRect(range: Range): DOMRect | undefined {
  if (range.startContainer.nodeType === 3) {
    return rangeForCharacter(range.startContainer as Text, range.startOffset).getClientRects()[0];
  }
  const boundaryNode = range.startContainer.childNodes[range.startOffset];
  if (boundaryNode?.nodeType === 3) return rangeForCharacter(boundaryNode as Text, 0).getClientRects()[0];
  const root = boundaryNode?.nodeType === 1 ? boundaryNode as Element
    : range.startContainer.nodeType === 1 ? range.startContainer as Element : range.commonAncestorContainer.parentElement;
  const first = root && baseText(root)[0];
  if (first) return rangeForCharacter(first, 0).getClientRects()[0];
  if (root && root.matches('img,svg,math,video,canvas,object')) return root.getBoundingClientRect();
  const replaced = root?.querySelector('img,svg,math,video,canvas,object');
  return replaced?.getBoundingClientRect() ?? root?.getBoundingClientRect() ?? range.getClientRects()[0];
}

function pageCfis(contents: ReaderContents, state: ReaderLayoutState, logicalPage: number): { start: string; end: string } {
  const cached = state.pageCfis.get(logicalPage);
  if (cached) return cached;
  const { step, axis } = state.metrics;
  const physicalPage = physicalReaderPage(state.metrics, logicalPage);
  const minimum = physicalPage * step, maximum = minimum + step;
  let first: Range | undefined, last: Range | undefined;
  for (const node of baseText(state.flowRoot)) {
    const nodeRange = node.ownerDocument.createRange(); nodeRange.selectNodeContents(node);
    const inside = (rect: DOMRect) => {
      const center = axis === 'vertical' ? (rect.top + rect.bottom) / 2 : (rect.left + rect.right) / 2;
      return rect.width > 0 && rect.height > 0 && center >= minimum && center < maximum;
    };
    // The coarse node fragments are only a filter; page CFIs use individual
    // source graphemes so a long wrapped Japanese node cannot span wrong pages.
    if (!Array.from(nodeRange.getClientRects()).some(rect => {
      const from = axis === 'vertical' ? rect.top : rect.left, to = axis === 'vertical' ? rect.bottom : rect.right;
      return from < maximum && to > minimum;
    })) continue;
    for (const segment of graphemes.segment(node.data)) {
      if (!segment.segment.trim()) continue;
      const range = node.ownerDocument.createRange();
      range.setStart(node, segment.index); range.setEnd(node, segment.index + segment.segment.length);
      if (Array.from(range.getClientRects()).some(inside)) { first ??= range; last = range; }
    }
  }
  // Illustrated and image-only pages still need a content CFI for bookmarks
  // and restart, even though they have no selectable prose graphemes.
  for (const element of state.flowRoot.querySelectorAll('img,svg,math,video,canvas,object')) {
    const rect = element.getBoundingClientRect();
    const center = axis === 'vertical' ? (rect.top + rect.bottom) / 2 : (rect.left + rect.right) / 2;
    if (rect.width <= 0 || rect.height <= 0 || center < minimum || center >= maximum) continue;
    const range = element.ownerDocument.createRange(); range.selectNode(element);
    if (!first || range.compareBoundaryPoints(0, first) < 0) first = range;
    if (!last || range.compareBoundaryPoints(2, last) > 0) last = range;
  }
  if (!first || !last) {
    first = contents.document.createRange(); first.selectNodeContents(state.flowRoot); first.collapse(true); last = first.cloneRange();
  }
  const boundaryCfi = (range: Range, atEnd: boolean) => {
    const node = atEnd ? range.endContainer : range.startContainer;
    const offset = atEnd ? range.endOffset : range.startOffset;
    if (node.nodeType === 1) {
      const child = node.childNodes[atEnd ? offset - 1 : offset];
      // EPUB.js's range serializer appends a synthetic text step to element
      // boundaries. Node CFIs correctly resolve image-only pages without text.
      return contents.cfiFromNode(child?.nodeType === 1 ? child : node);
    }
    const collapsed = range.cloneRange(); collapsed.collapse(!atEnd);
    return contents.cfiFromRange(collapsed);
  };
  const result = { start: boundaryCfi(first, false), end: boundaryCfi(last, true) };
  state.pageCfis.set(logicalPage, result);
  return result;
}

export class ReaderIframeView extends IframeView {
  readerLayout?: ReaderLayoutState;

  async load(source: string): Promise<ReaderContents> {
    // Media queries and body/wrapper writing modes must see the actual viewport
    // instead of the base View's temporary zero-sized loading iframe.
    this.iframe.style.width = this.settings.width + 'px';
    this.iframe.style.height = this.settings.height + 'px';
    const contents = await super.load(source) as ReaderContents;
    this.readerLayout = prepareReaderLayout(contents);
    this.settings.readerPrepareContents?.(contents);
    // First page metrics must use the reader's real font, family and line height,
    // rather than briefly publishing positions from the book's loading styles.
    await contents.document.fonts?.ready;
    this.settings.readerManager?.prepareView(this);
    return contents;
  }

  expand(force?: boolean): void {
    const state = this.readerLayout;
    if (!state || !this.iframe || this._expanding || this.layout?.name === 'pre-paginated') {
      if (!state || this.layout?.name === 'pre-paginated') super.expand(force);
      return;
    }
    this._expanding = true;
    try {
      // Expanding an authored RTL HTML viewport can itself move its body. A
      // second bounded pass observes that movement without accumulating shifts.
      for (let pass = 0; pass < 3; pass += 1) {
        const metrics = measureReaderPages(state);
        const width = metrics.axis === 'horizontal' ? metrics.pageCount * metrics.step : metrics.width;
        const height = metrics.axis === 'vertical' ? metrics.pageCount * metrics.step : metrics.height;
        if (!this._needsReframe && width === this._width && height === this._height) break;
        this.reframe(width, height);
        this._needsReframe = false;
      }
    } finally { this._expanding = false; }
  }

  locationOf(target: string): { left: number; top: number } {
    if (!this.readerLayout || !this.contents) return super.locationOf(target);
    const contents = this.contents as ReaderContents;
    let range: Range | undefined;
    if (target.startsWith('epubcfi(')) range = contents.range(target, this.settings.ignoreClass);
    else if (target.includes('#')) {
      const element = contents.document.getElementById(decodeURIComponent(target.slice(target.indexOf('#') + 1)));
      if (element) { range = contents.document.createRange(); range.selectNodeContents(element); }
    }
    const rect = range && firstSourceRect(range);
    return rect ? { left: rect.left, top: rect.top } : { left: 0, top: 0 };
  }
}

export class ReaderManager extends DefaultManager {
  spineProgression: InlineDirection = 'ltr';

  direction(direction?: string): void {
    this.spineProgression = direction === 'rtl' ? 'rtl' : 'ltr';
    // Stage coordinates are normalized. OPF direction never changes the iframe's
    // authored direction or the meaning of next()/prev().
    super.direction('ltr');
  }

  createView(section: any, forceRight?: boolean): ReaderIframeView {
    this.viewSettings.readerManager = this;
    this.viewSettings.readerPrepareContents = this.settings.readerPrepareContents;
    return super.createView(section, forceRight) as ReaderIframeView;
  }

  prepareView(view: ReaderIframeView): void {
    if (!view.readerLayout) return;
    this.updateAxis(view.readerLayout.axis);
  }

  updateAxis(axis: string, forceUpdate?: boolean): void {
    super.updateAxis(axis, forceUpdate);
    if (this.layout) this.layout.delta = axis === 'vertical' ? this.layout.height : this.layout.width;
  }

  updateLayout(): void {
    super.updateLayout();
    if (this.layout) this.layout.delta = this.settings.axis === 'vertical' ? this.layout.height : this.layout.width;
  }

  private activeView(): ReaderIframeView | undefined {
    return this.views?.first() as ReaderIframeView | undefined;
  }

  private currentPage(view: ReaderIframeView): number {
    const metrics = view.readerLayout!.metrics;
    const offset = metrics.axis === 'vertical' ? this.container.scrollTop : this.container.scrollLeft;
    return logicalReaderPage(metrics, Math.round(offset / metrics.step));
  }

  private showPage(view: ReaderIframeView, logicalPage: number): void {
    const metrics = view.readerLayout!.metrics;
    const offset = physicalReaderPage(metrics, logicalPage) * metrics.step;
    this.scrollTo(metrics.axis === 'horizontal' ? offset : 0, metrics.axis === 'vertical' ? offset : 0, true);
  }

  async display(section: any, target?: string | number): Promise<any> {
    const result = await super.display(section, target);
    const view = this.activeView();
    if (view?.readerLayout && (!target || target === section.href || typeof target === 'number')) this.showPage(view, 0);
    return result;
  }

  moveTo(offset: { left: number; top: number }, width?: number): void {
    const view = this.activeView();
    if (!view?.readerLayout) { super.moveTo(offset, width); return; }
    const metrics = view.readerLayout.metrics;
    const position = metrics.axis === 'vertical' ? offset.top : offset.left;
    const physicalPage = clamp(Math.floor((position + .5) / metrics.step), 0, metrics.pageCount - 1);
    this.showPage(view, logicalReaderPage(metrics, physicalPage));
  }

  async next(): Promise<void> {
    const view = this.activeView();
    if (!view?.readerLayout) { await super.next(); return; }
    const page = this.currentPage(view);
    if (page < view.readerLayout.metrics.pageCount - 1) this.showPage(view, page + 1);
    else { const next = view.section.next(); if (next) await this.display(next); }
  }

  async prev(): Promise<void> {
    const view = this.activeView();
    if (!view?.readerLayout) { await super.prev(); return; }
    const page = this.currentPage(view);
    if (page > 0) this.showPage(view, page - 1);
    else {
      const previous = view.section.prev();
      if (previous) {
        await this.display(previous);
        const displayed = this.activeView();
        if (displayed?.readerLayout) this.showPage(displayed, displayed.readerLayout.metrics.pageCount - 1);
      }
    }
  }

  currentLocation(): any {
    const view = this.activeView();
    if (!view?.readerLayout) return super.currentLocation();
    const state = view.readerLayout;
    const page = this.currentPage(view);
    return [{ index: view.section.index, href: view.section.href, pages: [page + 1], totalPages: state.metrics.pageCount,
      mapping: pageCfis(view.contents as ReaderContents, state, page) }];
  }
}
