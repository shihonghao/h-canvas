// Minimal DOM environment for mounting React 19 client trees (`createRoot` + `act`) in Node tests without external DOM packages.

class MiniNode {
    nodeType: number;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    ownerDocument: MiniDocument | null;
    private _nodeValue = "";

    constructor(nodeType: number, ownerDocument: MiniDocument | null) {
        this.nodeType = nodeType;
        this.ownerDocument = ownerDocument;
    }

    get nodeValue() { return this._nodeValue; }
    set nodeValue(v: string) { this._nodeValue = String(v ?? ""); }
    get data() { return this._nodeValue; }
    set data(v: string) { this._nodeValue = String(v ?? ""); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
    }
    get textContent(): string {
        if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue;
        return this.childNodes.map((child) => child.textContent).join("");
    }
    set textContent(v: string) {
        if (this.nodeType === 3 || this.nodeType === 8) {
            this._nodeValue = String(v ?? "");
            return;
        }
        for (const child of this.childNodes) child.parentNode = null;
        this.childNodes = [];
        if (v) this.appendChild(new MiniNode(3, this.ownerDocument).setText(String(v)));
    }
    setText(v: string) { this._nodeValue = v; return this; }
    get isConnected(): boolean {
        let cur: MiniNode | null = this;
        while (cur) {
            if (cur.nodeType === 9) return true;
            cur = cur.parentNode;
        }
        return false;
    }
    appendChild<T extends MiniNode>(child: T): T {
        if (child.nodeType === 11) {
            for (const item of [...child.childNodes]) this.appendChild(item);
            return child;
        }
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
        if (!ref) return this.appendChild(child);
        if (child.nodeType === 11) {
            for (const item of [...child.childNodes]) this.insertBefore(item, ref);
            return child;
        }
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(ref);
        if (idx < 0) return this.appendChild(child);
        child.parentNode = this;
        this.childNodes.splice(idx, 0, child);
        return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            child.parentNode = null;
        }
        return child;
    }
    contains(other: MiniNode | null): boolean {
        let cur = other;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true; }
}

class MiniElement extends MiniNode {
    tagName: string;
    nodeName: string;
    namespaceURI: string;
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    value = "";
    checked = false;
    disabled = false;
    private listeners = new Map<string, Set<(event: unknown) => void>>();

    constructor(tag: string, ownerDocument: MiniDocument, ns = "http://www.w3.org/1999/xhtml") {
        super(1, ownerDocument);
        this.tagName = ns === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag;
        this.nodeName = this.tagName;
        this.namespaceURI = ns;
    }

    get children() { return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1); }
    get className() { return this.attributes.get("class") ?? ""; }
    set className(v: string) { this.attributes.set("class", String(v)); }
    get id() { return this.attributes.get("id") ?? ""; }
    set id(v: string) { this.attributes.set("id", String(v)); }
    get innerHTML() { return this.textContent; }
    set innerHTML(v: string) { this.textContent = v; }

    setAttribute(name: string, value: string) {
        this.attributes.set(name, String(value));
        if (name.startsWith("data-")) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
            this.dataset[key] = String(value);
        }
    }
    setAttributeNS(_ns: string | null, name: string, value: string) { this.setAttribute(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    override addEventListener(type: string, listener: (event: unknown) => void) {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(listener);
    }
    override removeEventListener(type: string, listener: (event: unknown) => void) {
        this.listeners.get(type)?.delete(listener);
    }
    override dispatchEvent(event: { type: string; bubbles?: boolean; target?: unknown; currentTarget?: unknown; stopPropagation?: () => void; preventDefault?: () => void; _stopped?: boolean }) {
        event.target ??= this;
        event.stopPropagation = () => { event._stopped = true; };
        event.preventDefault ??= () => {};
        let cur: MiniNode | null = this;
        while (cur && !event._stopped) {
            if (cur instanceof MiniElement) {
                event.currentTarget = cur;
                for (const fn of [...(cur.listeners.get(event.type) ?? [])]) fn(event);
            }
            if (event.bubbles === false) break;
            cur = cur.parentNode;
        }
        return true;
    }
    append(...items: Array<MiniNode | string>) {
        for (const item of items) {
            this.appendChild(typeof item === "string" ? new MiniNode(3, this.ownerDocument).setText(item) : item);
        }
    }
    replaceChildren(...items: Array<MiniNode | string>) {
        for (const child of this.childNodes) child.parentNode = null;
        this.childNodes = [];
        this.append(...items);
    }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    blur() { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
    click() { this.dispatchEvent({ type: "click", bubbles: true }); }
    getBoundingClientRect() { return { top: 0, left: 0, right: 320, bottom: 32, width: 320, height: 32, x: 0, y: 0 }; }
    querySelectorAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
        const out: MiniElement[] = [];
        const walk = (node: MiniNode) => {
            for (const child of node.childNodes) {
                if (child instanceof MiniElement) {
                    if (predicate(child)) out.push(child);
                    walk(child);
                }
            }
        };
        walk(this);
        return out;
    }
}

class MiniDocument extends MiniNode {
    documentElement: MiniElement;
    head: MiniElement;
    body: MiniElement;
    activeElement: MiniElement;
    defaultView: Record<string, unknown>;
    readyState = "complete";

    constructor(win: Record<string, unknown>) {
        super(9, null);
        this.ownerDocument = this;
        this.defaultView = win;
        this.documentElement = new MiniElement("html", this);
        this.head = new MiniElement("head", this);
        this.body = new MiniElement("body", this);
        this.activeElement = this.body;
        this.appendChild(this.documentElement);
        this.documentElement.appendChild(this.head);
        this.documentElement.appendChild(this.body);
    }

    createElement(tag: string) { return new MiniElement(tag, this); }
    createElementNS(ns: string, tag: string) { return new MiniElement(tag, this, ns); }
    createTextNode(text: string) { return new MiniNode(3, this).setText(String(text)); }
    createComment(text: string) { return new MiniNode(8, this).setText(String(text)); }
    createDocumentFragment() { return new MiniNode(11, this); }
    getElementById(id: string) {
        return this.documentElement.querySelectorAll((el) => el.id === id)[0] ?? null;
    }
}

let installed = false;
let sharedDoc: MiniDocument;

export function installTestDom() {
    if (installed) return sharedDoc;
    installed = true;
    const g = globalThis as unknown as Record<string, unknown>;
    const winListeners = new Map<string, Set<(event: unknown) => void>>();
    const win: Record<string, unknown> = {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
        cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        innerWidth: 1280,
        innerHeight: 800,
        location: { origin: "http://localhost", pathname: "/", search: "", hash: "" },
        history: { replaceState() {} },
        addEventListener(type: string, fn: (event: unknown) => void) {
            let set = winListeners.get(type);
            if (!set) { set = new Set(); winListeners.set(type, set); }
            set.add(fn);
        },
        removeEventListener(type: string, fn: (event: unknown) => void) {
            winListeners.get(type)?.delete(fn);
        },
        dispatchEvent(event: { type: string }) {
            for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
            return true;
        },
        Node: MiniNode,
        Element: MiniElement,
        HTMLElement: MiniElement,
        HTMLIFrameElement: class MiniIFrameElement extends MiniElement {},
        SVGElement: MiniElement,
        ShadowRoot: class MiniShadowRoot extends MiniNode {},
        DocumentFragment: class MiniDocumentFragment extends MiniNode {},
        Text: MiniNode,
        Comment: MiniNode,
        Event: globalThis.Event,
        CustomEvent: globalThis.CustomEvent,
    };
    const doc = new MiniDocument(win);
    win.document = doc;
    sharedDoc = doc;

    const lsStore = new Map<string, string>();
    const ls = {
        getItem: (k: string) => lsStore.get(k) ?? null,
        setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
        removeItem: (k: string) => { lsStore.delete(k); },
        clear: () => { lsStore.clear(); },
        key: (i: number) => [...lsStore.keys()][i] ?? null,
        get length() { return lsStore.size; },
    };
    win.localStorage = ls;
    g.localStorage = ls;

    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.window = win;
    g.document = doc;
    g.Node = MiniNode;
    g.Element = MiniElement;
    g.HTMLElement = MiniElement;
    g.HTMLIFrameElement = win.HTMLIFrameElement;
    g.SVGElement = MiniElement;
    g.ShadowRoot = win.ShadowRoot;
    g.DocumentFragment = win.DocumentFragment;
    if (!("Image" in g)) {
        g.Image = class MiniImage {
            naturalWidth = 512;
            naturalHeight = 512;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            set src(_value: string) {
                queueMicrotask(() => { this.onload?.(); });
            }
        };
    }
    if (!("FileReader" in g)) {
        g.FileReader = class MiniFileReader {
            result: string | null = null;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            readAsDataURL(blob: Blob) {
                void blob.arrayBuffer().then((buf) => {
                    const mime = blob.type || "application/octet-stream";
                    this.result = `data:${mime};base64,${Buffer.from(buf).toString("base64")}`;
                    this.onload?.();
                }, () => { this.onerror?.(); });
            }
        };
    }
    if (!("location" in g)) g.location = win.location;
    if (!("history" in g)) g.history = win.history;
    return doc;
}

export type TestDomElement = MiniElement;
