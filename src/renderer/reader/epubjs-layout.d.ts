// EPUB.js supports custom view/manager classes, but does not publish declarations
// for its concrete implementations. Keep the untyped dependency boundary local.
declare module 'epubjs/src/managers/views/iframe' {
  export default class IframeView {
    [key: string]: any;
    constructor(section: any, settings?: any);
    load(contents: string): Promise<any>;
    expand(force?: boolean): void;
    setLayout(layout: any): void;
    locationOf(target: string): { left: number; top: number };
    destroy(): void;
  }
}

declare module 'epubjs/src/managers/default/index' {
  export default class DefaultManager {
    [key: string]: any;
    constructor(options: any);
    createView(section: any, forceRight?: boolean): any;
    direction(direction?: string): void;
    updateLayout(): void;
    updateAxis(axis: string, forceUpdate?: boolean): void;
    display(section: any, target?: string | number): Promise<any>;
    next(): Promise<any> | void;
    prev(): Promise<any> | void;
    currentLocation(): any;
    moveTo(offset: { left: number; top: number }, width?: number): void;
  }
}
