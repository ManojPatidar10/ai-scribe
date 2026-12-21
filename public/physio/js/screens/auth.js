// Sign in and create account. One screen, two modes: #/login and #/signup.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { errorMessage, Field, navigate, Notice } from "/physio/js/ui.js";
import { startGoogle } from "/physio/js/google.js";

const MIN_PASSWORD = 10;
const READING = 125;

/** A goniometer face: the product's arc, drawn large with its degree scale. */
function Goniometer() {
  const cx = 200;
  const cy = 196;
  const r = 150;
  const point = (deg, radius) => {
    const a = (Math.PI * (180 - deg)) / 180;
    return [cx + Math.cos(a) * radius, cy - Math.sin(a) * radius];
  };
  const ticks = [];
  const numerals = [];
  for (let deg = 0; deg <= 180; deg += 5) {
    const long = deg % 30 === 0;
    const mid = deg % 10 === 0;
    const [x1, y1] = point(deg, r + 12);
    const [x2, y2] = point(deg, r + (long ? 26 : mid ? 20 : 16));
    ticks.push(html`<line class=${"cl-gonio-tick" + (long ? " long" : "")} x1=${x1} y1=${y1} x2=${x2} y2=${y2} />`);
    if (long) {
      const [tx, ty] = point(deg, r + 40);
      numerals.push(html`<text class="cl-gonio-num" x=${tx} y=${ty + 4} text-anchor="middle">${deg}</text>`);
    }
  }
  const length = Math.PI * r;
  const [ax, ay] = point(READING, r - 14);
  const arc = "M " + (cx - r) + " " + cy + " A " + r + " " + r + " 0 0 1 " + (cx + r) + " " + cy;
  return html`<svg class="cl-gonio" viewBox="-12 0 424 214" aria-hidden="true">
    ${ticks}${numerals}
    <path class="cl-gonio-track" d=${arc} />
    <path class="cl-gonio-fill" d=${arc} stroke-dasharray=${length} stroke-dashoffset=${length * (1 - READING / 180)} style=${"--cl-gonio-length:" + length} />
    <line class="cl-gonio-base" x1=${cx - r + 14} y1=${cy} x2=${cx + r - 14} y2=${cy} />
    <line class="cl-gonio-arm" x1=${cx} y1=${cy} x2=${ax} y2=${ay} />
    <circle class="cl-gonio-pivot" cx=${cx} cy=${cy} r="7" />
    <text class="cl-gonio-read" x=${cx - 26} y=${cy - 24} text-anchor="end">${READING}°</text>
  </svg>`;
}

function BrandMark() {
  return html`<svg viewBox="0 0 60 36" aria-hidden="true">
    <path d="M6 32 A24 24 0 0 1 54 32" fill="none" stroke="#cbd7da" stroke-width="6" />
    <path d="M6 32 A24 24 0 0 1 42 11.2" fill="none" stroke="#0e2b33" stroke-width="6" />
  </svg>`;
}

function Password({ id, value, onInput, autocomplete }) {
  const [shown, setShown] = useState(false);
  return html`<div class="cl-pass">
    <input
      id=${id}
      class="input"
      type=${shown ? "text" : "password"}
      name="password"
      autocomplete=${autocomplete}
      autocapitalize="none"
      spellcheck="false"
      value=${value}
      onInput=${(e) => onInput(e.target.value)}
    />
    <button type="button" class="btn quiet" aria-pressed=${shown ? "true" : "false"} onClick=${() => setShown((s) => !s)}>
      ${shown ? "Hide" : "Show"}<span class="sr-only"> password</span>
    </button>
  </div>`;
}

export default function Screen({ mode = "login", query }) {
  const signup = mode === "signup";
  // A personal invite link from a clinic owner: #/signup?invite=<token>&email=<address>
  const invite = signup && typeof query?.invite === "string" ? query.invite : "";
  const [name, setName] = useState("");
  const [email, setEmail] = useState(invite && typeof query?.email === "string" ? query.email : "");
  const [password, setPassword] = useState("");
  const [path, setPath] = useState("new");
  const [clinicName, setClinicName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  // Why the person was signed out, when they did not choose to be (access turned off by the owner).
  const [why] = useState(() => auth.takeWhy());
  // Two-step sign-in: the password was right and the code is still to come.
  const [pending, setPending] = useState(null);
  const [code, setCode] = useState("");

  // Whether Google sign-in is switched on, and where the browser goes to start it.
  const [google, setGoogle] = useState(null);
  useEffect(() => {
    let alive = true;
    api.providers().then((found) => alive && setGoogle(found), () => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setErrors({});
    setFailure("");
    // A Google sign-in that still needs the authenticator code arrives here with its session held.
    setPending(auth.takeCode());
  }, [mode]);

  // Starting a new clinic: Google comes first, because it needs no invite code.
  const googleFirst = Boolean(google?.google && signup && !invite);

  async function continueWithGoogle() {
    if (busy || !google?.authorize_url) return;
    const context = { mode: "signin" };
    // Google has checked the address, so no invite code is needed. An invite link still says which clinic to join.
    if (signup && invite) context.invite_token = invite;
    else if (signup && clinicName.trim()) context.clinic_name = clinicName.trim();
    setBusy(true);
    setFailure("");
    try {
      await startGoogle(google.authorize_url, context);
    } catch (_) {
      setBusy(false);
      setFailure("Google sign-in could not start. Try again.");
    }
  }

  async function giveCode(e) {
    e.preventDefault();
    if (busy) return;
    if (!/^\d{6}$/.test(code.replace(/\s+/g, ""))) return setFailure("Enter the 6-digit code from your authenticator app.");
    setBusy(true);
    setFailure("");
    try {
      await api.finishLogin(pending, code.replace(/\s+/g, ""));
      navigate("/", { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
    return undefined;
  }

  function check() {
    const found = {};
    if (signup && !name.trim()) found.name = "Enter your name. It goes on the notes you sign.";
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) found.email = "Enter your email address, like name@clinic.com.au.";
    if (!password) found.password = "Enter your password.";
    else if (signup && password.length < MIN_PASSWORD) {
      found.password = "Use at least " + MIN_PASSWORD + " characters. This one has " + password.length + ".";
    }
    if (signup && !invite && path === "new") {
      if (!clinicName.trim()) found.clinicName = "Enter the name of your clinic.";
      if (!inviteCode.trim()) found.inviteCode = "Enter the invite code you were given.";
    }
    if (signup && !invite && path === "join" && !joinCode.trim()) found.joinCode = "Enter the join code from your clinic owner.";
    return found;
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const form = e.target;
    const found = check();
    setErrors(found);
    setFailure("");
    if (Object.keys(found).length) {
      // Take the user to the first field that needs fixing.
      requestAnimationFrame(() => form.querySelector(".field .error")?.closest(".field")?.querySelector("input")?.focus());
      return;
    }
    setBusy(true);
    try {
      if (signup) {
        const details = { name: name.trim(), email: email.trim(), password };
        if (invite) {
          details.invite_token = invite;
        } else if (path === "new") {
          details.clinic_name = clinicName.trim();
          details.invite_code = inviteCode.trim();
        } else {
          details.join_code = joinCode.trim();
        }
        await api.signup(details);
      } else {
        const result = await api.login(email.trim(), password);
        if (result?.needsCode) {
          setPending(result.pending);
          setCode("");
          setBusy(false);
          return;
        }
      }
      navigate("/", { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<div class="cl-auth">
    <div class="cl-auth-pitch">
      <span class="brand"><${BrandMark} />AI Scribe Physio</span>
      <p class="cl-claim"><span>You treat.</span><span>It writes the note.</span><span>You sign.</span></p>
      <p class="cl-auth-lede muted">
        Record a session with the patient's consent, or dictate afterwards. The note, the treatment plan and the home exercise programme are
        drafted for you to check.
      </p>
    </div>

    ${pending
      ? html`<form class="sheet cl-auth-form stack" onSubmit=${giveCode} novalidate>
          <h1>Enter your code</h1>
          <p class="muted">Open your authenticator app and enter the 6-digit code for AI Scribe Physio.</p>
          <${Field} label="Code">
            ${(id) =>
              html`<input id=${id} class="input" inputmode="numeric" autocomplete="one-time-code" maxlength="7" value=${code} onInput=${(e) => setCode(e.target.value)} />`}
          <//>
          ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
          <button class="btn large wide" type="submit" disabled=${busy}>${busy ? "Checking" : "Finish signing in"}</button>
          <p class="small">Lost your phone? Your clinic owner can turn two-step sign-in off for you. <a href="#/login" onClick=${() => setPending(null)}>Start again</a></p>
        </form>`
      : null}
    <form class="sheet cl-auth-form stack" onSubmit=${submit} novalidate hidden=${Boolean(pending)}>
      <h1>${signup ? "Create your account" : "Sign in"}</h1>
      ${why && !signup ? html`<${Notice} kind="warn">${why}<//>` : null}
      ${googleFirst
        ? html`<button class="btn large wide" type="button" disabled=${busy} onClick=${continueWithGoogle}>Continue with Google</button>
            <p class="small muted">The quickest way to start: no invite code and no password.</p>
            <div class="og-or" aria-hidden="true"><span>or with a password</span></div>`
        : null}

      ${signup
        ? html`<${Field} label="Your name" hint="As it should appear on notes and letters." error=${errors.name}>
            ${(id) => html`<input id=${id} class="input" name="name" autocomplete="name" value=${name} onInput=${(e) => setName(e.target.value)} />`}
          <//>`
        : null}

      <${Field} label="Email" error=${errors.email}>
        ${(id) =>
          html`<input
            id=${id}
            class="input"
            type="email"
            name="email"
            autocomplete="email"
            autocapitalize="none"
            spellcheck="false"
            inputmode="email"
            value=${email}
            onInput=${(e) => setEmail(e.target.value)}
          />`}
      <//>

      <${Field} label="Password" hint=${signup ? "At least " + MIN_PASSWORD + " characters." : null} error=${errors.password}>
        ${(id) => html`<${Password} id=${id} value=${password} onInput=${setPassword} autocomplete=${signup ? "new-password" : "current-password"} />`}
      <//>

      ${invite ? html`<${Notice}>You were invited to join a clinic. Use the email address the invite was sent to.<//>` : null}
      ${signup && !invite
        ? html`<fieldset class="cl-fieldset">
              <legend>Your clinic</legend>
              <div class="stack tight">
                <label class="choice">
                  <input type="radio" name="path" value="new" checked=${path === "new"} onChange=${() => setPath("new")} />
                  <span><strong>Start a new clinic</strong><br /><span class="small muted">You become its owner and invite your colleagues.</span></span>
                </label>
                <label class="choice">
                  <input type="radio" name="path" value="join" checked=${path === "join"} onChange=${() => setPath("join")} />
                  <span><strong>Join my clinic</strong><br /><span class="small muted">Your clinic already uses AI Scribe Physio.</span></span>
                </label>
              </div>
            </fieldset>
            ${path === "new"
              ? html`<${Field} key="clinic" label="Clinic name" error=${errors.clinicName}>
                    ${(id) =>
                      html`<input
                        id=${id}
                        class="input"
                        name="clinic_name"
                        autocomplete="organization"
                        value=${clinicName}
                        onInput=${(e) => setClinicName(e.target.value)}
                      />`}
                  <//>
                  <${Field} key="invite" label="Invite code" hint="From the AI Scribe team. You need one to start a new clinic." error=${errors.inviteCode}>
                    ${(id) =>
                      html`<input
                        id=${id}
                        class="input"
                        name="invite_code"
                        autocomplete="off"
                        autocapitalize="none"
                        spellcheck="false"
                        value=${inviteCode}
                        onInput=${(e) => setInviteCode(e.target.value)}
                      />`}
                  <//>`
              : html`<${Field} key="join" label="Join code" hint="Only if your clinic uses one. Most clinics send an invite link instead." error=${errors.joinCode}>
                  ${(id) =>
                    html`<input
                      id=${id}
                      class="input"
                      name="join_code"
                      autocomplete="off"
                      autocapitalize="none"
                      spellcheck="false"
                      value=${joinCode}
                      onInput=${(e) => setJoinCode(e.target.value)}
                    />`}
                <//>`}`
        : null}

      ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}

      <button class="btn large wide" type="submit" disabled=${busy}>
        ${busy ? (signup ? "Creating your account" : "Signing in") : signup ? "Create account" : "Sign in"}
      </button>

      ${google?.google && !googleFirst
        ? html`<div class="og-or" aria-hidden="true"><span>or</span></div>
            <button class="btn quiet large wide" type="button" disabled=${busy} onClick=${continueWithGoogle}>Continue with Google</button>
            ${signup
              ? html`<p class="small muted">
                  ${invite ? "Use the Google account for the address this invite was sent to." : "With Google you need no invite code and no password."}
                </p>`
              : null}`
        : null}

      <p class="small cl-auth-switch">
        ${signup
          ? html`Already have an account? <a href="#/login">Sign in</a>`
          : html`New to AI Scribe Physio? <a href="#/signup">Create an account</a><br />Forgotten your password? Ask your clinic owner for a link to set a new one.`}
      </p>
      <p class="small muted cl-policies">
        <a href="/physio/data" target="_blank" rel="noopener">Where your data goes</a>
        <a href="/physio/privacy" target="_blank" rel="noopener">Privacy</a>
        <a href="/physio/terms" target="_blank" rel="noopener">Terms</a>
      </p>
    </form>

    <div class="cl-auth-figure"><${Goniometer} /></div>
  </div>`;
}
