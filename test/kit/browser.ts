import vm from 'node:vm';

/**
 * As much of a browser as the pages of the dashboard use: a page runs in it as it is. What a browser passes over in
 * silence is an error here: a number that is none in a drawing. It draws nothing and knows no layout.
 */

type Handler = (event: object) => unknown;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', middot: '·' };
const decoded = (text: string): string =>
  text.replace(/&(?:#(\d+)|(\w+));/g, (all, code: string, name: string) => (code ? String.fromCharCode(Number(code)) : ENTITIES[name] ?? all));
const WITHOUT_END = /^(?:meta|link|input|br|img)$/;

const canvas = new Proxy({}, {
  set: () => true,
  get: (_, method) => (...given: unknown[]) => {
    const isWrong = given.some((value) => typeof value === 'number' && !Number.isFinite(value));
    if (isWrong || (method === 'arc' && (given[2] as number) < 0)) throw new Error(`${String(method)}(${given.join(', ')}) draws nothing`);
  },
});

export class Element {
  children: Array<Element | string> = [];
  attributes: Record<string, string> = {};
  parent?: Element;
  handlers = new Map<string, Handler[]>();
  style = { setProperty() {} };
  value = '';
  open = false;
  [property: string]: unknown;

  constructor(readonly tag: string, readonly run: (code: string, event: object) => unknown) {}

  get id(): string { return this.attributes.id ?? ''; }
  get dataset(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.attributes).filter(([name]) => name.startsWith('data-')).map(([name, value]) => [name.slice(5), value]));
  }
  set className(names: string) { this.attributes.class = names; }
  get classes(): string[] { return (this.attributes.class ?? '').split(/\s+/).filter(Boolean); }
  get classList() {
    const toggle = (name: string, on: boolean): void => { this.className = [...this.classes.filter((other) => other !== name), ...(on ? [name] : [])].join(' '); };
    return { toggle, add: (name: string) => toggle(name, true), remove: (name: string) => toggle(name, false), contains: (name: string) => this.classes.includes(name) };
  }

  get textContent(): string { return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join(''); }
  set textContent(text: string) { this.children = text === '' ? [] : [String(text)]; }
  set innerHTML(html: string) {
    this.children = [];
    let at: Element = this;
    for (const [, end, tag, attributes, text] of html.matchAll(/<(\/?)([a-z][\w-]*)((?:[^<>"]|"[^"]*")*)>|([^<]+|<)/gi)) {
      if (text !== undefined) at.children.push(decoded(text));
      else if (end) at = at.closest(tag)?.parent ?? at;
      else {
        const child = at.appendChild(new Element(tag.toLowerCase(), this.run));
        for (const [, name, value] of attributes.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) child.attributes[name] = decoded(value ?? '');
        if (!WITHOUT_END.test(child.tag)) at = child;
      }
    }
  }
  appendChild<T extends Element | string>(child: T): T {
    if (child instanceof Element) child.parent = this;
    this.children.push(child);
    return child;
  }

  matches(selectors: string): boolean {
    return selectors.split(',').some((selector) => (selector.startsWith('#') ? this.id === selector.slice(1)
      : selector.startsWith('.') ? this.classes.includes(selector.slice(1)) : selector.startsWith('[') ? selector.slice(1, -1) in this.attributes : this.tag === selector));
  }
  closest(selectors: string): Element | null {
    return this.matches(selectors) ? this : this.parent?.closest(selectors) ?? null;
  }
  contains(other: Element | undefined): boolean {
    return other !== undefined && (other === this || this.contains(other.parent));
  }
  querySelectorAll(selectors: string): Element[] {
    return this.children.flatMap((child) => (typeof child === 'string' ? [] : [...(child.matches(selectors) ? [child] : []), ...child.querySelectorAll(selectors)]));
  }
  querySelector(selectors: string): Element | null { return this.querySelectorAll(selectors)[0] ?? null; }

  addEventListener(type: string, handler: Handler): void { this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]); }
  /** Tells this element of an event, and all it is in. */
  fire(type: string, more: object = {}): void {
    const event = { target: this, preventDefault() {}, ...more };
    for (let at: Element | undefined = this; at; at = at.parent) {
      for (const handler of [at[`on${type}`] as Handler | undefined, ...(at.handlers.get(type) ?? [])]) handler?.(event);
      if (at.attributes[`on${type}`]) this.run(at.attributes[`on${type}`], event);
    }
  }
  click(): void { this.fire('click'); }
  focus(): void {}
  select(): void {}
  getContext(): object { return canvas; }
}

/** Opens a page. `globals` are what it finds there besides its document; `run` is what a console would do. */
export function openPage(html: string, globals: object): { document: Element; run: (code: string) => any } {
  let evaluate: (code: string, event?: object) => unknown;
  const run = (code: string, event?: object): unknown => evaluate(code, event);
  const document: Element = new Element('document', run);
  document.innerHTML = html.replace(/<(script|style)\b[^>]*>.*?<\/\1>/gs, '');
  Object.assign(document, {
    body: document.querySelector('body'),
    getElementById: (id: string) => document.querySelector(`#${id}`),
    createElement: (tag: string) => new Element(tag, run),
    createTextNode: String,
  });
  const context = vm.createContext({ document, innerWidth: 1000, innerHeight: 800, addEventListener() {}, ...globals });
  // In a function, for what is global in such a context takes a hundred times as long to reach.
  const [, code] = /<script>(.*?)<\/script>/s.exec(html)!;
  evaluate = vm.runInContext(`window = this; (() => { ${code}\nreturn function () { const event = arguments[1]; return eval(arguments[0]); }; })()`, context);
  return { document, run };
}
