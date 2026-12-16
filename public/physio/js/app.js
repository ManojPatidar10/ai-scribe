// Router and app frame for the physio app. Screens are loaded when first opened.
import { html, render, useEffect, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { Busy, navigate, Notice, ToastHost, useRoute } from "/physio/js/ui.js";

const screen = (name) => () => import("/physio/js/screens/" + name + ".js");

// First match wins, so fixed paths come before patterns with an id.
const ROUTES = [
  { re: /^\/login$/, load: screen("auth"), open: true, props: { mode: "login" } },
  { re: /^\/signup$/, load: screen("auth"), open: true, props: { mode: "signup" } },
  { re: /^\/$/, load: screen("home"), nav: "today" },
  { re: /^\/clinic$/, load: screen("clinic"), nav: "clinic" },
  { re: /^\/patients\/([^/]+)\/plan$/, load: screen("plan"), keys: ["id"] },
  { re: /^\/patients\/([^/]+)$/, load: screen("patient"), keys: ["id"] },
  { re: /^\/sessions\/new$/, load: screen("session-new") },
  { re: /^\/sessions\/([^/]+)\/record$/, load: screen("record"), keys: ["id"] },
  { re: /^\/sessions\/([^/]+)$/, load: screen("session"), keys: ["id"] },
  { re: /^\/documents\/([^/]+)$/, load: screen("document"), keys: ["id"] },
];

function match(path) {
  for (const route of ROUTES) {
    const m = route.re.exec(path);
    if (!m) continue;
    const params = {};
    (route.keys || []).forEach((key, i) => (params[key] = decodeURIComponent(m[i + 1])));
    return { route, params };
  }
  return null;
}

const loaded = new Map();

function Lazy({ route, params, query }) {
  const [state, setState] = useState({ Screen: loaded.get(route) || null, failed: false });
  useEffect(() => {
    let live = true;
    if (loaded.has(route)) {
      setState({ Screen: loaded.get(route), failed: false });
      return;
    }
    setState({ Screen: null, failed: false });
    route
      .load()
      .then((mod) => {
        loaded.set(route, mod.default);
        if (live) setState({ Screen: mod.default, failed: false });
      })
      .catch((err) => {
        console.error("Screen failed to load", err);
        if (live) setState({ Screen: null, failed: true });
      });
    return () => {
      live = false;
    };
  }, [route]);
  if (state.failed) {
    return html`<div class="page narrow">
      <${Notice} kind="bad">This screen did not load. Check the internet connection, then <a href="" onClick=${() => location.reload()}>reload the page</a>.<//>
    </div>`;
  }
  if (!state.Screen) return html`<div class="page"><${Busy} /></div>`;
  return html`<${state.Screen} params=${params} query=${query} ...${route.props || {}} />`;
}

function Mark() {
  // The arc from the design system, small, as the brand mark.
  return html`<svg viewBox="0 0 60 36" aria-hidden="true">
    <path d="M6 32 A24 24 0 0 1 54 32" fill="none" stroke="#cbd7da" stroke-width="6" />
    <path d="M6 32 A24 24 0 0 1 42 11.2" fill="none" stroke="#0e2b33" stroke-width="6" />
  </svg>`;
}

function Frame({ nav, children }) {
  const who = auth.practitioner;
  return html`<header class="frame-bar no-print">
      <div class="frame-bar-in">
        <a class="brand" href="#/"><${Mark} />AI Scribe Physio</a>
        <nav class="frame-nav" aria-label="Main">
          <a href="#/" aria-current=${nav === "today" ? "page" : null}>Today</a>
          <a href="#/clinic" aria-current=${nav === "clinic" ? "page" : null}>Clinic</a>
          <span class="frame-who" title=${who?.email}>${who?.name}</span>
          <button
            type="button"
            onClick=${() => {
              api.logout();
              navigate("/login");
            }}
          >
            Sign out
          </button>
        </nav>
      </div>
    </header>
    <main>${children}</main>`;
}

function App() {
  const { path, query } = useRoute();
  const [, bump] = useState(0);
  useEffect(() => auth.onChange(() => bump((n) => n + 1)), []);

  const found = match(path);
  const signedIn = auth.signedIn();

  useEffect(() => {
    if (!found) navigate("/", { replace: true });
    else if (!found.route.open && !signedIn) navigate("/login", { replace: true });
    else if (found.route.open && signedIn) navigate("/", { replace: true });
  }, [path, signedIn]);

  if (!found || (!found.route.open && !signedIn) || (found.route.open && signedIn)) return html`<${ToastHost} />`;

  const body = html`<${Lazy} key=${path} route=${found.route} params=${found.params} query=${query} />`;
  return html`${found.route.open ? html`<main>${body}</main>` : html`<${Frame} nav=${found.route.nav}>${body}<//>`}<${ToastHost} />`;
}

const root = document.getElementById("app");
root.textContent = "";
render(html`<${App} />`, root);
