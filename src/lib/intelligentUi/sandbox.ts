import { HTML_RUNTIME_LIMITS } from "./runtimeLimits";

export const INTELLIGENT_UI_SANDBOX_PATH = "/intelligent-ui/sandbox";
const cdns =
  "https://cdn.jsdelivr.net/npm/ https://cdnjs.cloudflare.com/ajax/libs/ https://unpkg.com";
export const INTELLIGENT_UI_SANDBOX_CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' blob: ${cdns}`,
  "script-src-attr 'unsafe-inline'",
  `style-src 'unsafe-inline' ${cdns} https://fonts.googleapis.com`,
  "img-src data: https:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "font-src data: https:",
  "media-src data: https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-scripts allow-forms",
].join("; ");

const SANDBOX_RUNTIME_PREFIX = String.raw`(function(prepare, createGuards, limits) {
  let connected = false;
  window.addEventListener("message", (event) => {
    if (connected || event.source !== window.parent || event.data?.type !== "intelligent-ui-connect" || !event.ports[0]) return;
    connected = true;
    const port = event.ports[0];
    const post = port.postMessage.bind(port);
    const guards = createGuards(limits);
    const identity = event.data.identity;
    let started = false, stopped = false, gesture = null, usedGesture = false, eligibleGesture = false;
    const eventPhase = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Event.prototype, "eventPhase").get);
    const closest = Function.prototype.call.bind(Element.prototype.closest);
    let sequence = 0, resizeTask, startupTimer, updateTask, observer;
    const updates = new Map(), requests = new Map(), cleanups = new Set();
    const send = (type, value) => { if (!stopped) post({ type, identity, value }); };
    const flushUpdates = () => {
      clearTimeout(updateTask);
      updateTask = undefined;
      for (const [type, value] of updates) send(type, value);
      updates.clear();
    };
    const update = (type, value) => {
      if (stopped) return;
      try {
        const clean = type === "state" ? guards.state(value) : type === "height" ? guards.height(value) : guards.text(value, type === "snapshot" ? limits.snapshotBytes : limits.summaryBytes);
        updates.delete(type);
        updates.set(type, clean);
        updateTask ??= setTimeout(flushUpdates, limits.updateMs);
      } catch { fail("invalid_update"); }
    };
    const environment = (value) => {
      if (!value || typeof value !== "object") return;
      const style = document.documentElement.style;
      style.colorScheme = value.colorScheme;
      style.color = value.color;
      style.fontFamily = value.fontFamily;
      style.fontSize = value.fontSize;
      style.lineHeight = value.lineHeight;
      for (const [name, token] of Object.entries(value.variables || {}))
        if (name.startsWith("--")) style.setProperty(name, token);
    };
    const stop = () => {
      stopped = true;
      clearTimeout(startupTimer);
      clearTimeout(resizeTask);
      clearTimeout(updateTask);
      updates.clear();
      observer?.disconnect();
      for (const cleanup of cleanups) cleanup();
      for (const resolve of requests.values()) resolve({ ok: false, code: "inactive" });
      requests.clear();
    };
    const fail = (code, error) => {
      if (stopped) return;
      try {
        flushUpdates();
        send("error", {
          code,
          name: error?.error?.name || "Error",
          file: error?.filename?.split(/[?#]/)[0],
          line: error?.lineno,
          column: error?.colno,
          stack: typeof error?.error?.stack === "string"
            ? error.error.stack.split("\n").slice(1, 9).map((line) => line.replace(/https?:\/\/[^\s)]+/g, (url) => url.split(/[?#]/)[0])).join("\n")
            : undefined,
        });
      } finally { stop(); }
    };
    window.addEventListener("pagehide", stop, { once: true });
    window.addEventListener("error", (error) => fail("script_error", error));
    window.addEventListener("unhandledrejection", () => fail("unhandled_rejection"));
    document.addEventListener("keydown", (event) => {
      if (event.isTrusted && event.key === "Escape" && started && !stopped) send("host-escape", true);
    }, true);
    document.addEventListener("click", (click) => {
      gesture = click;
      usedGesture = false;
      eligibleGesture = click.isTrusted && click.target instanceof Element && !!closest(click.target, "button[data-neo-ai-action]:not(:disabled)");
      if (click.target instanceof Element && closest(click.target, "a,area")) click.preventDefault();
    }, true);
    document.addEventListener("submit", (submit) => submit.preventDefault(), true);
    const root = document.getElementById("intelligent-ui-root");
    const reportHeight = () => {
      if (resizeTask !== undefined || stopped) return;
      resizeTask = setTimeout(() => {
        resizeTask = undefined;
        update("height", Math.ceil(root.getBoundingClientRect().height));
      }, 0);
    };
    const load = (node) => new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timer);
        node.onload = null;
        node.onerror = null;
        cleanups.delete(cancel);
        if (error) { node.remove(); reject(error); } else resolve();
      };
      const cancel = () => finish(new Error("resource_cancelled"));
      const timer = setTimeout(() => finish(new Error("resource_timeout")), 10000);
      cleanups.add(cancel);
      node.onload = () => finish();
      node.onerror = () => finish(new Error("resource_failed"));
      root.appendChild(node);
    });
    port.onmessage = async (message) => {
      if (stopped || message.data?.identity !== identity) return;
      if (message.data.type === "flush-updates") {
        const requestId = message.data.value?.requestId;
        if (typeof requestId !== "string" || requestId.length > 64) return;
        flushUpdates();
        send("updates-flushed", { requestId });
        return;
      }
      if (message.data.type === "environment") { environment(message.data.value); return; }
      if (message.data.type === "send-result") {
        const { requestId, result } = message.data.value || {};
        requests.get(requestId)?.(result);
        requests.delete(requestId);
        return;
      }
      if (started || message.data.type !== "init") return;
      started = true;
      startupTimer = setTimeout(() => fail("initialization_timeout"), 30000);
      try {
        const { html, resources } = prepare(message.data.source, true);
        environment(message.data.environment);
        const api = Object.freeze({
          initialState: guards.state(message.data.state || {}),
          setState: (state) => update("state", state),
          reportSummary: (summary) => update("summary", summary),
          reportSnapshot: (snapshot) => update("snapshot", snapshot),
          reportHeight,
          sendMessage: (text) => {
            if (stopped) return Promise.resolve({ ok: false, code: "inactive" });
            if (!gesture?.isTrusted || eventPhase(gesture) === 0 || usedGesture || !eligibleGesture)
              return Promise.resolve({ ok: false, code: "user_action_required" });
            usedGesture = true;
            if (typeof text !== "string" || !text.trim() || text.length > 200000)
              return Promise.resolve({ ok: false, code: "invalid_message" });
            if (sequence >= limits.requests) { fail("request_limit"); return Promise.resolve({ ok: false, code: "inactive" }); }
            const requestId = String(++sequence);
            return new Promise((resolve) => {
              requests.set(requestId, resolve);
              flushUpdates();
              send("send-message", { requestId, text });
            });
          },
        });
        Object.defineProperty(window, "intelligentUi", { value: api, writable: false, configurable: false });
        root.innerHTML = html;
        for (const item of resources) {
          if (stopped) return;
          if (item.kind === "style") {
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = item.url;
            link.crossOrigin = "anonymous";
            link.referrerPolicy = "no-referrer";
            if (item.integrity) link.integrity = item.integrity;
            await load(link);
          } else {
            const script = document.createElement("script");
            script.crossOrigin = "anonymous";
            script.referrerPolicy = "no-referrer";
            if (item.integrity) script.integrity = item.integrity;
            if (item.type) script.type = item.type;
            if (item.url) {
              script.src = item.url;
              script.async = false;
              await load(script);
            } else if (item.type === "module") {
              const url = URL.createObjectURL(new Blob([item.source || ""], { type: "text/javascript" }));
              script.src = url;
              try { await load(script); } finally { URL.revokeObjectURL(url); }
            } else {
              script.textContent = item.source || "";
              root.appendChild(script);
            }
          }
        }
        if (stopped) return;
        document.dispatchEvent(new Event("DOMContentLoaded"));
        observer = new ResizeObserver(reportHeight);
        observer.observe(root);
        reportHeight();
        clearTimeout(startupTimer);
        flushUpdates();
        send("ready", true);
      } catch (error) {
        if (!stopped) fail(error instanceof Error && ["resource_timeout", "resource_failed"].includes(error.message) ? error.message : "invalid_interface");
      }
    };
    port.start();
    send("connected", true);
  });
})(function prepareIntelligentHtml(source, executable = false) {
  const template = document.createElement("template");
  template.innerHTML = source;
  const scripts = [], styles = [], resources = [];
  const forbidden = new Set("iframe frame frameset object embed base portal fencedframe".split(" "));
  const isHttps = (value) => { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; } };
  const isCdn = (value, font = false) => {
    if (!isHttps(value)) return false;
    const url = new URL(value);
    return (url.origin === "https://cdn.jsdelivr.net" && url.pathname.startsWith("/npm/")) ||
      (url.origin === "https://cdnjs.cloudflare.com" && url.pathname.startsWith("/ajax/libs/")) ||
      url.origin === "https://unpkg.com" ||
      (font && url.origin === "https://fonts.googleapis.com");
  };
  const safeMedia = (value) => value.startsWith("data:image/") || (executable && isHttps(value));
  const safeSrcset = (value) => {
    let rest = value.trim();
    if (!rest) return false;
    while (rest) {
      const token = rest.match(/^[^\s]+/)?.[0];
      if (!token) return false;
      rest = rest.slice(token.length).trimStart();
      const url = token.replace(/,+$/, "");
      if (!safeMedia(url)) return false;
      if (token.endsWith(",")) continue;
      const comma = rest.indexOf(",");
      const descriptor = (comma < 0 ? rest : rest.slice(0, comma)).trim();
      if (descriptor && !/^(?:[1-9]\d*w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(descriptor)) return false;
      rest = comma < 0 ? "" : rest.slice(comma + 1).trimStart();
    }
    return true;
  };
  const reject = (message) => { if (executable) throw new Error(message); };
  function visit(root, inert = false) {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      const tag = element.localName.toLowerCase();
      if (tag === "meta") { if (element.hasAttribute("http-equiv")) reject("Unsupported capability: http-equiv"); element.remove(); continue; }
      if (forbidden.has(tag)) { reject("Unsupported capability: " + tag); element.remove(); continue; }
      if (tag === "script") {
        const type = (element.getAttribute("type") || "").trim().toLowerCase();
        if (executable && ["application/json", "application/ld+json"].includes(type)) continue;
        const url = element.getAttribute("src");
        if (executable && !inert) {
          if (type && !["text/javascript", "application/javascript", "module"].includes(type)) throw new Error("Unsupported script type");
          if (url && !isCdn(url)) throw new Error("Unsupported script source");
          const script = Object.assign({}, url ? { url } : { source: element.textContent || "" }, type === "module" ? { type: "module" } : {});
          scripts.push(script);
          resources.push(Object.assign({ kind: "script" }, script, { integrity: element.getAttribute("integrity") || undefined }));
        }
        element.remove();
        continue;
      }
      if (tag === "link") {
        const url = element.getAttribute("href") || "";
        if (executable && !inert && element.getAttribute("rel") === "stylesheet") {
          if (!isCdn(url, true)) throw new Error("Unsupported stylesheet source");
          styles.push(url);
          resources.push({ kind: "style", url, integrity: element.getAttribute("integrity") || undefined });
        }
        element.remove();
        continue;
      }
      for (const attr of Array.from(element.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim();
        if (name.startsWith("on")) { if (!executable) element.removeAttribute(attr.name); continue; }
        if (["action","method","enctype","formmethod","formenctype","formaction","target","formtarget","ping","srcdoc","autofocus"].includes(name)) {
          reject("Unsupported capability: " + name);
          element.removeAttribute(attr.name);
          continue;
        }
        if (["src","href","xlink:href","poster","background","srcset"].includes(name)) {
          const fragment = value.startsWith("#");
          const media = ["img","audio","video","source","track","image","feimage","input"].includes(tag);
          const safe = fragment || (media && (name === "srcset" ? safeSrcset(value) : safeMedia(value)));
          if (!safe || (["a","area"].includes(tag) && !fragment)) {
            if (executable && !media) reject("Unsupported URL: " + name);
            element.removeAttribute(attr.name);
          }
        }
      }
      if (!executable && ["button","input","select","textarea"].includes(tag)) element.setAttribute("disabled", "");
      if (tag === "template") visit(element.content, true);
    }
  }
  visit(template.content);
  return { html: template.innerHTML, scripts, styles, resources };
}, function createHtmlRuntimeGuards(limits) {
  const getPrototype = Object.getPrototypeOf, descriptor = Object.getOwnPropertyDescriptor;
  const own = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
  const isArray = Array.isArray, finite = Number.isFinite, create = Object.create;
  const charCode = Function.prototype.call.bind(String.prototype.charCodeAt);
  const WeakSetConstructor = WeakSet, ErrorConstructor = Error;
  function countString(value, maximum, json) {
    let size = json ? 2 : 0;
    for (let index = 0; index < value.length; index++) {
      const code = charCode(value, index);
      if (json && (code === 34 || code === 92)) size += 2;
      else if (json && code < 32) size += [8, 9, 10, 12, 13].includes(code) ? 2 : 6;
      else if (code < 128) size++;
      else if (code < 2048) size += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = charCode(value, index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { size += 4; index++; } else size += json ? 6 : 3;
      } else if (code >= 0xdc00 && code <= 0xdfff) size += json ? 6 : 3;
      else size += 3;
      if (size > maximum) throw new ErrorConstructor("runtime_limit");
    }
    if (size > maximum) throw new ErrorConstructor("runtime_limit");
    return size;
  }
  function state(value) {
    let bytes = 0;
    const ancestors = new WeakSetConstructor();
    const consume = (count) => { bytes += count; if (bytes > limits.stateBytes) throw new ErrorConstructor("runtime_limit"); };
    const plain = (item) => { const prototype = getPrototype(item); return prototype === null || getPrototype(prototype) === null; };
    const visit = (item, depth) => {
      if (depth > limits.depth) throw new ErrorConstructor("runtime_limit");
      if (item === null) { consume(4); return null; }
      if (typeof item === "string") { consume(countString(item, limits.stateBytes - bytes, true)); return item; }
      if (typeof item === "boolean") { consume(item ? 4 : 5); return item; }
      if (typeof item === "number" && finite(item)) { consume(String(item).length); return item; }
      if (typeof item !== "object" || !item) throw new ErrorConstructor("invalid_state");
      if (ancestors.has(item)) throw new ErrorConstructor("invalid_state");
      ancestors.add(item);
      consume(2);
      let output;
      if (isArray(item)) {
        const array = [];
        for (let index = 0; index < item.length; index++) {
          if (index) consume(1);
          const property = descriptor(item, String(index));
          if (!property || !("value" in property)) throw new ErrorConstructor("invalid_state");
          array[index] = visit(property.value, depth + 1);
        }
        output = array;
      } else {
        if (!plain(item)) throw new ErrorConstructor("invalid_state");
        const object = create(null);
        let count = 0;
        for (const key in item) {
          if (!own(item, key)) continue;
          if (count++) consume(1);
          consume(countString(key, limits.stateBytes - bytes, true) + 1);
          const property = descriptor(item, key);
          if (!property || !("value" in property)) throw new ErrorConstructor("invalid_state");
          object[key] = visit(property.value, depth + 1);
        }
        output = object;
      }
      ancestors.delete(item);
      return output;
    };
    if (!value || typeof value !== "object" || isArray(value) || !plain(value)) throw new ErrorConstructor("invalid_state");
    return visit(value, 0);
  }
  return Object.freeze({
    state,
    text(value, maximum) { if (typeof value !== "string") throw new ErrorConstructor("invalid_update"); countString(value, maximum, false); return value; },
    height(value) { if (typeof value !== "number" || !finite(value) || value < 0) throw new ErrorConstructor("invalid_update"); return Math.min(limits.height, Math.ceil(value)); },
  });
}, `;

export function getIntelligentUiSandboxDocument(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{background:transparent;margin:0}body{font:inherit;color:inherit;overflow-wrap:anywhere}#intelligent-ui-root{display:flow-root;width:100%}*{box-sizing:border-box}svg,canvas,img,video{max-width:100%}button,input,select,textarea{font:inherit}:focus-visible{outline:2px solid Highlight}@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}</style></head><body><div id="intelligent-ui-root"></div><script>${SANDBOX_RUNTIME_PREFIX}${JSON.stringify(HTML_RUNTIME_LIMITS)});</script></body></html>`;
}
