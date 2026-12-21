// Router and app frame for the physio app. Screens are loaded when first opened.
import { html, render, useEffect, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { Busy, navigate, Notice, toast, ToastHost, useRoute } from "/physio/js/ui.js";
import { outbox } from "/physio/js/outbox.js";
import { takeGoogleReturn } from "/physio/js/google.js";
import { FeedbackButton } from "/physio/js/feedback.js";

outbox.tidy();

const screen = (name) => () => import("/physio/js/screens/" + name + ".js");

// First match wins, so fixed paths come before patterns with an id.
const ROUTES = [
  { re: /^\/login$/, load: screen("auth"), open: true, props: { mode: "login" } },
  { re: /^\/signup$/, load: screen("auth"), open: true, props: { mode: "signup" } },
  { re: /^\/reset$/, load: screen("reset"), open: true },
  { re: /^\/start$/, load: screen("start"), open: true },
  { re: /^\/$/, load: screen("home"), nav: "today" },
  { re: /^\/clinic$/, load: screen("clinic"), nav: "clinic" },
  { re: /^\/schedule$/, load: screen("schedule"), nav: "schedule" },
  { re: /^\/patients$/, load: screen("patients"), nav: "patients" },
  { re: /^\/patients\/([^/]+)\/plan$/, load: screen("plan"), keys: ["id"], nav: "patients" },
  { re: /^\/patients\/([^/]+)$/, load: screen("patient"), keys: ["id"], nav: "patients" },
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

const ICONS = {
  today: "M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  schedule: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
  patients: "M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M21 20v-1a4 4 0 0 0-3-3.8M16 4.2a3.5 3.5 0 0 1 0 6.6",
  clinic: "M4 21V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v16M14 9h5a1 1 0 0 1 1 1v11M3 21h18M8 8h2M8 12h2M8 16h2",
};

/**
 * Signs a person out after the clinic's set time without use. A recording in progress
 * counts as use: the screen is open for the whole visit and nobody touches it.
 */
function useIdleSignOut(signedIn) {
  const minutes = auth.practitioner?.clinic?.settings?.idle_minutes ?? 30;
  useEffect(() => {
    if (!signedIn || !minutes) return undefined;
    let last = Date.now();
    const touch = () => {
      last = Date.now();
    };
    const events = ["pointerdown", "keydown", "visibilitychange"];
    events.forEach((name) => window.addEventListener(name, touch, { passive: true }));
    const timer = setInterval(() => {
      if (/\/sessions\/[^/]+\/record/.test(location.hash)) touch();
      else if (Date.now() - last > minutes * 60_000) {
        api.logout();
        navigate("/login");
        toast("You were signed out after " + minutes + " minutes without use.");
      }
    }, 30_000);
    return () => {
      clearInterval(timer);
      events.forEach((name) => window.removeEventListener(name, touch));
    };
  }, [signedIn, minutes]);
}

function Frame({ nav, children }) {
  const who = auth.practitioner;
  const desk = who?.role === "front_desk";
  const items = [
    { key: "today", href: "#/", label: "Today" },
    { key: "schedule", href: "#/schedule", label: "Schedule" },
    ...(desk ? [] : [{ key: "patients", href: "#/patients", label: "Patients" }]),
    { key: "clinic", href: "#/clinic", label: who?.role === "owner" ? "Organisation" : "Clinic" },
  ];
  return html`<div class="shell"><header class="frame-bar no-print">
      <div class="frame-bar-in">
        <a class="brand" href="#/"><${Mark} /><span class="brand-name">AI Scribe Physio</span></a>
        <nav class="frame-nav" aria-label="Main">
          ${items.map(
            (item) => html`<a key=${item.key} href=${item.href} aria-current=${nav === item.key ? "page" : null}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${ICONS[item.key]} /></svg><span>${item.label}</span>
            </a>`,
          )}
          <span class="frame-who" title=${who?.email}>${who?.name}</span>
          <button
            type="button"
            onClick=${() => {
              outbox.clearAll(); // no patient's audio stays on a device after signing out
              api.logout();
              navigate("/login");
            }}
          >
            Sign out
          </button>
        </nav>
      </div>
    </header>
    <main>
      ${children}
      <footer class="frame-foot no-print">
        <${FeedbackButton} />
        <a href="/physio/data" target="_blank" rel="noopener">Where your data goes</a>
        <a href="/physio/privacy" target="_blank" rel="noopener">Privacy</a>
        <a href="/physio/terms" target="_blank" rel="noopener">Terms</a>
      </footer>
    </main></div>`;
}

/**
 * Finishes a return from Google before the first screen is drawn: signs in (or joins with
 * an invite), or connects Google to the account that is already signed in. Answers a
 * message to show once the app is on screen, if there is one.
 */
async function finishGoogle(back) {
  const connecting = back.pending?.mode === "connect" && auth.signedIn();
  // Connecting was started from the profile: go back there whatever happens.
  if (connecting) navigate("/clinic", { replace: true });
  if (back.error || !back.code || !back.pending?.verifier) {
    if (auth.signedIn()) return "Google was not connected. Try again.";
    auth.say(back.error ? "Google sign-in was cancelled or refused. Try again." : "The Google sign-in did not finish. Start again.");
    navigate("/login", { replace: true });
    return "";
  }
  const { verifier, invite_token, clinic_name } = back.pending;
  try {
    if (connecting) {
      await api.googleConnect({ code: back.code, code_verifier: verifier });
      return "Google is connected. You can now sign in with Google.";
    }
    const result = await api.googleSignIn({ code: back.code, code_verifier: verifier, invite_token });
    if (result?.newPerson) {
      // No account for this Google address yet: they choose to start a clinic or join one that invited them.
      auth.holdStart({ ...result.newPerson, clinic_name: clinic_name || "" });
      navigate("/start", { replace: true });
    } else if (result?.needsCode) {
      auth.holdCode(result.pending);
      navigate("/login", { replace: true });
    } else navigate("/", { replace: true });
    return "";
  } catch (err) {
    const message = err?.message || "The Google sign-in did not finish. Start again.";
    if (auth.signedIn()) return message;
    auth.say(message);
    navigate("/login", { replace: true });
    return "";
  }
}

function Start() {
  const [back] = useState(() => takeGoogleReturn());
  const [ready, setReady] = useState(!back);
  useEffect(() => {
    if (!back) return;
    finishGoogle(back).then((say) => {
      setReady(true);
      // The place that shows messages exists only once the app is drawn.
      if (say) setTimeout(() => toast(say), 100);
    });
  }, []);
  if (!ready) return html`<p class="page muted" role="status">Finishing the Google sign-in</p>`;
  return html`<${App} />`;
}

function App() {
  const { path, query } = useRoute();
  const [, bump] = useState(0);
  useEffect(() => auth.onChange(() => bump((n) => n + 1)), []);

  const found = match(path);
  const signedIn = auth.signedIn();
  useIdleSignOut(signedIn);

  // A clinic can require two-step sign-in: until it is set up, only the screen where that is done opens.
  const who = auth.practitioner;
  const mustSetUp = Boolean(signedIn && who?.clinic?.settings?.require_two_step && !who?.two_step);

  useEffect(() => {
    if (!found) navigate("/", { replace: true });
    else if (!found.route.open && !signedIn) navigate("/login", { replace: true });
    else if (found.route.open && signedIn) navigate("/", { replace: true });
    else if (mustSetUp && found.route.nav !== "clinic") navigate("/clinic", { replace: true });
  }, [path, signedIn, mustSetUp]);

  if (!found || (!found.route.open && !signedIn) || (found.route.open && signedIn)) return html`<${ToastHost} />`;
  if (mustSetUp && found.route.nav !== "clinic") return html`<${ToastHost} />`;

  const body = html`<${Lazy} key=${path} route=${found.route} params=${found.params} query=${query} />`;
  return html`${found.route.open ? html`<main>${body}</main>` : html`<${Frame} nav=${found.route.nav}>${body}<//>`}<${ToastHost} />`;
}

const root = document.getElementById("app");
root.textContent = "";
render(html`<${Start} />`, root);
