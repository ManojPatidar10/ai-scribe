// The patient's own page: their plan in plain words, today's exercises, their visits.
// Opened from the link /physio/portal/#<token>. No sign-in: the token in the link is the key.
// Shape: docs/physio/SPEC.md (Portal).
import { html, render, useEffect, useRef, useState } from "/vendor/preact-htm.js";
import { api, ApiError, MAX_VIDEO_BYTES, VIDEO_TYPES } from "/physio/js/api.js";
import { Arc, fmtDate, today } from "/physio/js/ui.js";

// ---------------------------------------------------------------- small helpers

const str = (v) => (v == null ? "" : String(v));
const arr = (v) => (Array.isArray(v) ? v : []);
const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
const upperFirst = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
const readToken = () => location.hash.replace(/^#\/?/, "").trim();

/** The dose in words: "3 sets of 10, twice a day". */
function dosage(ex) {
  const sets = Number(ex.sets) || 0;
  const reps = str(ex.reps).trim();
  const hold = Number(ex.hold_seconds) || 0;
  const parts = [];
  if (hold && !reps) {
    parts.push("hold for " + plural(hold, "second", "seconds"));
    if (sets) parts.push(plural(sets, "time", "times"));
  } else {
    if (sets && reps) parts.push(plural(sets, "set", "sets") + " of " + reps);
    else if (sets) parts.push(plural(sets, "set", "sets"));
    else if (reps) parts.push(/^\d+$/.test(reps) ? plural(Number(reps), "repetition", "repetitions") : reps);
    if (hold) parts.push("hold each for " + plural(hold, "second", "seconds"));
  }
  if (str(ex.frequency).trim()) parts.push(lowerFirst(str(ex.frequency).trim()));
  return upperFirst(parts.join(", "));
}

function weeksWords(weeks) {
  const s = str(weeks).trim();
  let m;
  if ((m = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(s))) return "Weeks " + m[1] + " to " + m[2];
  if ((m = /^(\d+)\s*\+$/.exec(s))) return "Week " + m[1] + " onwards";
  if (/^\d+$/.test(s)) return "Week " + s;
  if (!s) return "";
  return /week/i.test(s) ? s : "Weeks " + s;
}

/** The last `n` days as YYYY-MM-DD, oldest first, ending today. */
function lastDays(n) {
  const out = [];
  const now = new Date();
  for (let back = n - 1; back >= 0; back--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12);
    out.push(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"));
  }
  return out;
}

const dayName = (day) => new Date(day + "T12:00:00").toLocaleDateString("en-AU", { weekday: "short" });

function fileType(file) {
  if (file.type) return file.type;
  const ext = (/\.([a-z0-9]+)$/i.exec(file.name || "") || [])[1]?.toLowerCase();
  return { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" }[ext] || "";
}

function videoProblem(file) {
  if (!VIDEO_TYPES.includes(fileType(file))) return "That file is not a video we can use. Film it with your phone's camera and try again.";
  if (file.size > MAX_VIDEO_BYTES) return "That video is too long to send. Film a shorter one, about 30 seconds is plenty, and try again.";
  return "";
}

const Tick = () =>
  html`<svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 10.5l4 4 8-9" fill="none" stroke="currentColor" stroke-width="2.6" /></svg>`;

// ---------------------------------------------------------------- today's progress

/**
 * What the patient has ticked off today, saved as they go. The screen changes at once;
 * saves for one exercise go out one after another, so the last thing tapped is what is kept.
 */
function useProgress(token, data) {
  const [entries, setEntries] = useState(() => {
    const day = today();
    const start = {};
    for (const ex of arr(data.exercises)) {
      const row = arr(data.progress).find((p) => p.exercise_id === ex.id && p.day === day);
      start[ex.id] = { done: Boolean(row?.done), pain: row?.pain ?? null, comment: "", typed: false, state: "idle", error: "" };
    }
    return start;
  });
  const latest = useRef(entries);
  const turn = useRef({});
  const tail = useRef({});

  const patch = (id, change) => {
    latest.current = { ...latest.current, [id]: { ...latest.current[id], ...change } };
    setEntries(latest.current);
  };

  const save = (id) => {
    const mine = (turn.current[id] = (turn.current[id] || 0) + 1);
    patch(id, { state: "saving", error: "" });
    const send = async () => {
      if (mine !== turn.current[id]) return; // a newer change is waiting; it carries everything
      const entry = latest.current[id];
      const body = { exercise_id: id, day: today(), done: entry.done };
      if (entry.pain != null) body.pain = entry.pain;
      if (entry.typed) body.comment = entry.comment.trim();
      try {
        await api.portal.progress(token, body);
        if (mine === turn.current[id]) patch(id, { state: "saved" });
      } catch (err) {
        if (mine === turn.current[id]) patch(id, { state: "failed", error: err instanceof ApiError && err.status ? err.message : "" });
      }
    };
    tail.current[id] = (tail.current[id] || Promise.resolve()).then(send);
  };

  return {
    entries,
    change(id, values) {
      patch(id, values);
      save(id);
    },
    type(id, comment) {
      patch(id, { comment, typed: true });
    },
    save,
  };
}

// ---------------------------------------------------------------- how the activities are going

/** The patient scores the activities their physiotherapist listed with them, at most once a day. */
function Activities({ token, activities }) {
  const labels = arr(activities?.labels);
  const history = arr(activities?.history);
  const [scores, setScores] = useState(() => labels.map(() => null));
  const [state, setState] = useState("idle"); // idle | saving | saved
  const [problem, setProblem] = useState("");
  if (!labels.length) return null;
  const mine = history.filter((h) => h.source === "patient");
  const last = mine[mine.length - 1];

  async function send(e) {
    e.preventDefault();
    if (state === "saving") return;
    if (scores.some((s) => s === null)) return setProblem("Choose a number for each activity.");
    setState("saving");
    setProblem("");
    try {
      await api.portal.scoreActivities(token, scores);
      setState("saved");
    } catch (err) {
      setState("idle");
      setProblem(err instanceof ApiError ? err.message : "That did not send. Check your connection and try again.");
    }
    return undefined;
  }

  return html`<section class="po-sheet po-activities" aria-label="How your activities are going">
    <h2>How are these going?</h2>
    <p>You told us these are hard at the moment. Score each one today: 0 means you cannot do it, 10 means you can do it as you did before.</p>
    ${state === "saved"
      ? html`<p class="po-sent" role="status"><${Tick} /> Thank you. Your scores were sent.</p>`
      : html`<form onSubmit=${send} novalidate>
          ${labels.map(
            (label, i) => html`<fieldset key=${i} class="po-pain">
              <legend>${label}</legend>
              <span class="po-pain-end" aria-hidden="true">Cannot do it</span>
              <div class="po-pain-grid">
                ${Array.from({ length: 11 }, (_, n) => {
                  const words = n === 0 ? "0, cannot do it" : n === 10 ? "10, as before" : String(n);
                  return html`<label key=${n}>
                    <input type="radio" class="sr-only" name=${"po-act-" + i} checked=${scores[i] === n} aria-label=${words} onChange=${() => setScores((all) => all.map((s, j) => (j === i ? n : s)))} />
                    <span aria-hidden="true">${n}</span>
                  </label>`;
                })}
              </div>
              <span class="po-pain-end is-worst" aria-hidden="true">As before</span>
            </fieldset>`,
          )}
          ${problem ? html`<p class="po-problem" role="alert">${problem}</p>` : null}
          <div><button type="submit" class="btn" disabled=${state === "saving"}>${state === "saving" ? "Sending" : "Send my scores"}</button></div>
          ${last ? html`<p class="po-quiet">You last scored these on ${fmtDate(last.recorded_on)}.</p>` : null}
        </form>`}
  </section>`;
}

// ---------------------------------------------------------------- one exercise

function PainScale({ id, value, onPick }) {
  return html`<fieldset class="po-pain">
    <legend>How much did it hurt while you did it?</legend>
    <span class="po-pain-end" aria-hidden="true">No pain</span>
    <div class="po-pain-grid">
      ${Array.from({ length: 11 }, (_, n) => {
        const words = n === 0 ? "0, no pain" : n === 10 ? "10, worst pain" : String(n);
        return html`<label key=${n}>
          <input type="radio" class="sr-only" name=${"po-pain-" + id} checked=${value === n} aria-label=${words} onChange=${() => onPick(n)} />
          <span aria-hidden="true">${n}</span>
        </label>`;
      })}
    </div>
    <span class="po-pain-end is-worst" aria-hidden="true">Worst pain</span>
  </fieldset>`;
}

function Week({ exerciseId, progress, doneToday }) {
  const days = lastDays(7);
  const now = days[days.length - 1];
  const done = days.map((day) => (day === now ? doneToday : arr(progress).some((p) => p.exercise_id === exerciseId && p.day === day && p.done)));
  const total = done.filter(Boolean).length;
  return html`<div class="po-week-wrap">
    <p class="po-week-words">${total === 0 ? "Not done yet in the last 7 days" : "Done on " + total + " of the last 7 days"}</p>
    <div class="po-week" aria-hidden="true">
      ${days.map((day, i) => html`<span key=${day} class=${"po-day" + (done[i] ? " is-done" : "") + (day === now ? " is-today" : "")}><i></i>${day === now ? "Today" : dayName(day)}</span>`)}
    </div>
  </div>`;
}

function Film({ token, exercise, who, onSent }) {
  const [state, setState] = useState({ busy: false, error: "", sent: false });
  const pick = async (e) => {
    const picked = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!picked) return;
    const problem = videoProblem(picked);
    if (problem) return setState({ busy: false, error: problem, sent: false });
    const file = picked.type ? picked : new File([picked], picked.name, { type: fileType(picked) });
    setState({ busy: true, error: "", sent: false });
    try {
      await api.portal.addVideo(token, { exercise_id: exercise.id, title: exercise.name, file });
      onSent(file);
      setState({ busy: false, error: "", sent: true });
    } catch (err) {
      setState({ busy: false, error: err instanceof ApiError ? err.message : "The video did not send. Try again.", sent: false });
    }
  };
  return html`<div class="po-film-wrap">
    ${state.busy
      ? html`<p class="po-quiet" role="status"><span class="po-spin" aria-hidden="true"></span>Sending your video. Keep this page open.</p>`
      : html`<label class="btn quiet po-film">
          Film myself doing this
          <input type="file" class="sr-only" accept="video/*" capture="user" aria-label=${"Film myself doing " + exercise.name} onChange=${pick} />
        </label>`}
    ${state.sent ? html`<p class="po-quiet" role="status"><${Tick} />Video sent to ${who}.</p>` : null}
    ${state.error ? html`<p class="po-problem" role="alert">${state.error}</p>` : null}
    <p class="po-note">So ${who} can check how you are doing it. Only your physiotherapy clinic can see your video.</p>
  </div>`;
}

function Exercise({ token, exercise, index, entry, progress, who, onChange, onType, onSave }) {
  const [opened, setOpened] = useState(false);
  const [mine, setMine] = useState([]);
  const timer = useRef(0);
  const more = entry.done || opened || entry.pain != null;
  const dose = dosage(exercise);
  const videos = [...arr(exercise.videos)].sort((a, b) => (a.uploaded_by === "practitioner" ? 0 : 1) - (b.uploaded_by === "practitioner" ? 0 : 1));
  const steps = arr(exercise.instructions).filter((s) => str(s).trim());
  const commentId = "po-comment-" + exercise.id;

  const typed = (value) => {
    onType(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = 0;
      onSave();
    }, 1500);
  };
  const leftComment = () => {
    if (!entry.typed || !timer.current) return;
    clearTimeout(timer.current);
    timer.current = 0;
    onSave();
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  return html`<li class=${"po-ex" + (entry.done ? " is-done" : "")}>
    <div class="po-ex-head">
      <span class="po-ex-n numeral" aria-hidden="true">${index + 1}</span>
      <div>
        <h3>${exercise.name}</h3>
        ${dose ? html`<p class="po-dose">${dose}</p>` : null}
      </div>
    </div>

    ${videos.map(
      (v) => html`<figure class="po-video" key=${v.id}>
        <video controls preload="metadata" playsinline src=${v.url} aria-label=${"Video of " + exercise.name}></video>
        <figcaption>${v.uploaded_by === "patient" ? "Your video" : "From " + who}</figcaption>
      </figure>`,
    )}
    ${mine.map(
      (url) => html`<figure class="po-video" key=${url}>
        <video controls preload="metadata" playsinline src=${url} aria-label=${"Your video of " + exercise.name}></video>
        <figcaption>Your video, sent just now</figcaption>
      </figure>`,
    )}

    ${steps.length ? html`<ol class="po-steps">${steps.map((step, i) => html`<li key=${i}>${step}</li>`)}</ol>` : null}
    ${exercise.cautions ? html`<p class="po-care"><strong>Take care.</strong> ${exercise.cautions}</p>` : null}

    <div class="po-today">
      <${Week} exerciseId=${exercise.id} progress=${progress} doneToday=${entry.done} />
      <label class="po-done">
        <input type="checkbox" class="sr-only" checked=${entry.done} onChange=${(e) => onChange({ done: e.target.checked })} />
        <span class="po-done-box" aria-hidden="true"><${Tick} /></span>
        <span>Done today<span class="sr-only">: ${exercise.name}</span></span>
      </label>
      ${more
        ? html`<${PainScale} id=${exercise.id} value=${entry.pain} onPick=${(pain) => onChange({ pain })} />
            <div class="field">
              <label for=${commentId}>Anything to tell ${who}? You can leave this empty.</label>
              <textarea id=${commentId} class="textarea" rows="2" value=${entry.comment} onInput=${(e) => typed(e.target.value)} onBlur=${leftComment}></textarea>
            </div>`
        : html`<button type="button" class="btn plain po-tried" onClick=${() => setOpened(true)}>I tried but had to stop</button>`}
      ${entry.state === "saving" ? html`<p class="po-quiet" role="status"><span class="po-spin" aria-hidden="true"></span>Saving</p>` : null}
      ${entry.state === "saved" ? html`<p class="po-quiet" role="status"><${Tick} />Saved. ${who} can see this.</p>` : null}
      ${entry.state === "failed"
        ? html`<div class="po-failed" role="alert">
            <p><strong>That did not save.</strong> ${entry.error || "Check your internet connection."} What you entered is still here.</p>
            <button type="button" class="btn" onClick=${onSave}>Try again</button>
          </div>`
        : null}
    </div>

    <${Film} token=${token} exercise=${exercise} who=${who} onSent=${(file) => setMine((all) => [...all, URL.createObjectURL(file)])} />
  </li>`;
}

// ---------------------------------------------------------------- the plan in plain words

function Ladder({ phases, current }) {
  const at = phases.findIndex((p) => p.id === current);
  return html`<ol class="po-ladder">
    ${phases.map((p, i) => {
      const state = at < 0 || i > at ? "ahead" : i === at ? "now" : "done";
      return html`<li key=${p.id || i} class=${"po-step is-" + state} data-level=${Math.min(5, i + 1)}>
        <span class="po-step-name">${p.name || "Stage " + (i + 1)}</span>
        <span class="po-step-sub">${upperFirst([state === "now" ? "you are here" : state === "done" ? "done" : "", lowerFirst(weeksWords(p.weeks))].filter(Boolean).join(", "))}</span>
      </li>`;
    })}
  </ol>`;
}

const GOAL_WORDS = { active: "Working on it", met: "Reached", dropped: "Set aside" };

function PlanWords({ plan }) {
  const doing = arr(plan.what_we_are_doing).filter(Boolean);
  const yours = arr(plan.what_you_do).filter(Boolean);
  const dos = arr(plan.dos).filter(Boolean);
  const donts = arr(plan.donts).filter(Boolean);
  const goals = arr(plan.goals).filter((g) => str(g.text).trim());
  const phases = arr(plan.phases);
  return html`<section class="po-sheet po-plan">
      <h2>Your plan</h2>
      ${plan.what_is_going_on ? html`<div><h3>What is going on</h3><p>${plan.what_is_going_on}</p></div>` : null}
      ${doing.length ? html`<div><h3>What we are doing</h3><ul class="po-list">${doing.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul></div>` : null}
      ${yours.length ? html`<div><h3>What you do</h3><ul class="po-list">${yours.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul></div>` : null}
      ${dos.length ? html`<div><h3>Do</h3><ul class="po-list">${dos.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul></div>` : null}
      ${donts.length ? html`<div><h3>Don't</h3><ul class="po-list">${donts.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul></div>` : null}
    </section>
    ${goals.length
      ? html`<section class="po-sheet">
          <h2>Your goals</h2>
          <ul class="po-goals">
            ${goals.map(
              (g, i) => html`<li key=${i} class=${"is-" + (GOAL_WORDS[g.status] ? g.status : "active")}>
                <span class="po-goal-box" aria-hidden="true">${g.status === "met" ? html`<${Tick} />` : null}</span>
                <span><span class="po-goal-text">${g.text}</span><span class="po-goal-status">${GOAL_WORDS[g.status] || GOAL_WORDS.active}</span></span>
              </li>`,
            )}
          </ul>
        </section>`
      : null}
    ${phases.length
      ? html`<section class="po-sheet">
          <h2>Where you are</h2>
          <p class="po-lead-in">Your plan moves in stages, like stepping up from a light exercise band to a heavier one.</p>
          <${Ladder} phases=${phases} current=${plan.current_phase} />
        </section>`
      : null}`;
}

function Contact({ reasons, clinic }) {
  const list = arr(reasons).filter(Boolean);
  return html`<section class="po-sheet po-contact">
    <h2>When to contact us</h2>
    ${list.length
      ? html`<p>Get in touch with ${clinic || "the clinic"} if:</p>
          <ul class="po-list">${list.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul>`
      : html`<p>Get in touch with ${clinic || "the clinic"} if anything worries you or gets worse.</p>`}
    <p class="po-000">In an emergency, call <a href="tel:000">000</a></p>
  </section>`;
}

function Visits({ timeline }) {
  const visits = [...arr(timeline)].sort((a, b) => str(b.date).localeCompare(str(a.date)));
  if (!visits.length) return null;
  return html`<section class="po-sheet">
    <h2>Your visits</h2>
    <ol class="po-visits">
      ${visits.map((v, i) => html`<li key=${i}><span class="po-visit-date">${fmtDate(v.date)}</span><span>${v.summary}</span></li>`)}
    </ol>
  </section>`;
}

const Foot = () =>
  html`<footer class="po-foot">
    <p>This page was prepared by your physiotherapist with help from AI and checked by them. It is not a substitute for contacting the clinic.</p>
    <p><a href="/physio/privacy" target="_blank" rel="noopener">How your information is handled</a></p>
  </footer>`;

// ---------------------------------------------------------------- the page

function TodayArc({ exercises, entries, progress }) {
  const total = exercises.length;
  const done = exercises.filter((ex) => entries[ex.id]?.done).length;
  const left = total - done;
  const days = lastDays(7);
  const now = days[days.length - 1];
  const active = days.filter((day) => (day === now ? done > 0 : arr(progress).some((p) => p.day === day && p.done))).length;
  const [line, more] =
    done === 0
      ? ["Nothing ticked off yet.", "Start with whichever feels easiest."]
      : left === 0
        ? ["All done for today.", "Well done. Rest is part of the plan too."]
        : [done + " done, " + left + " to go.", "Take them at your own pace."];
  return html`<section class="po-sheet po-arc">
    <div class="po-arc-top">
      <${Arc} value=${done} max=${total} read=${String(done)} label=${"of " + total + " done today"} size=${136} />
      <div>
        <p class="po-arc-line">${line}</p>
        <p>${more}</p>
      </div>
    </div>
    <p class="po-arc-week">${active === 0 ? "No exercises ticked off in the last 7 days yet." : "You did exercises on " + active + " of the last 7 days."}</p>
  </section>`;
}

function Hello({ data }) {
  const name = str(data.patient_first_name).trim();
  const who = str(data.practitioner_name).trim();
  const clinic = str(data.clinic_name).trim();
  const from = who && clinic ? who + " at " + clinic : who || clinic;
  return html`<header class="po-top">
    <h1>Hello${name ? " " + name : ""}</h1>
    ${from ? html`<p class="po-from">${data.plan ? "Your plan from " + from + "." : "Your physiotherapist is " + from + "."}</p>` : null}
    ${data.plan?.headline ? html`<p class="po-headline">${data.plan.headline}</p>` : null}
  </header>`;
}

function Page({ token, data, onReload }) {
  const exercises = arr(data.exercises);
  const who = str(data.practitioner_name).trim() || "your physiotherapist";
  const clinic = str(data.clinic_name).trim();
  const progress = useProgress(token, data);

  if (!data.plan) {
    return html`<div class="po-page is-single">
      <${Hello} data=${data} />
      <section class="po-sheet po-state">
        <h2>Your plan has not been shared yet</h2>
        <p>${upperFirst(who)} is still getting it ready. It will appear on this page once it is, so keep this link.</p>
        <p>You do not need to do anything until then.</p>
        <div><button type="button" class="btn quiet" onClick=${onReload}>Check again</button></div>
      </section>
      <${Visits} timeline=${data.timeline} />
      <${Contact} reasons=${[]} clinic=${clinic} />
      <${Foot} />
    </div>`;
  }

  return html`<div class="po-page">
    <${Hello} data=${data} />
    <main class="po-main">
      ${exercises.length
        ? html`<${TodayArc} exercises=${exercises} entries=${progress.entries} progress=${data.progress} />
            <h2 class="po-over">Your exercises</h2>
            <ol class="po-exercises">
              ${exercises.map(
                (ex, i) => html`<${Exercise}
                  key=${ex.id}
                  token=${token}
                  exercise=${ex}
                  index=${i}
                  entry=${progress.entries[ex.id]}
                  progress=${data.progress}
                  who=${who}
                  onChange=${(values) => progress.change(ex.id, values)}
                  onType=${(comment) => progress.type(ex.id, comment)}
                  onSave=${() => progress.save(ex.id)}
                />`,
              )}
            </ol>`
        : html`<section class="po-sheet po-state">
            <h2>No exercises to do at home yet</h2>
            <p>${upperFirst(who)} has not set any. When they do, they will appear here.</p>
          </section>`}
    </main>
    <div class="po-aside">
      <${Activities} token=${token} activities=${data.activities} />
      <${PlanWords} plan=${data.plan} />
      <${Contact} reasons=${data.plan.contact_us_if} clinic=${clinic} />
      <${Visits} timeline=${data.timeline} />
    </div>
    <${Foot} />
  </div>`;
}

function App() {
  const [token, setToken] = useState(readToken);
  const [state, setState] = useState({ status: "loading", data: null });
  const run = useRef(0);

  const load = () => {
    const mine = ++run.current;
    if (!token) return setState({ status: "nolink", data: null });
    setState({ status: "loading", data: null });
    api.portal.get(token).then(
      (data) => mine === run.current && setState({ status: "ready", data }),
      (err) => {
        if (mine !== run.current) return;
        const status = err instanceof ApiError ? err.status : -1;
        setState({ status: status === 404 ? "nolink" : status === 0 ? "offline" : "error", data: null, message: err instanceof ApiError ? err.message : "" });
      },
    );
  };

  useEffect(load, [token]);
  useEffect(() => {
    const onHash = () => setToken(readToken());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  if (state.status === "ready") return html`<${Page} key=${token} token=${token} data=${state.data} onReload=${load} />`;

  if (state.status === "loading") {
    return html`<div class="po-page is-single"><p class="po-quiet" role="status"><span class="po-spin" aria-hidden="true"></span>Opening your plan</p></div>`;
  }

  if (state.status === "nolink") {
    return html`<div class="po-page is-single">
      <main class="po-sheet po-state">
        <h1>This link is no longer working</h1>
        <p>The link to your plan may have been replaced with a new one, or part of it may be missing.</p>
        <p>Ask your physiotherapy clinic to send you the link again. Nothing has been lost.</p>
        <p class="po-000">In an emergency, call <a href="tel:000">000</a></p>
      </main>
    </div>`;
  }

  return html`<div class="po-page is-single">
    <main class="po-sheet po-state">
      <h1>Your plan did not open</h1>
      <p>${state.status === "offline" ? "Your phone could not reach us. Check that it is connected to the internet, then try again." : (state.message || "Something went wrong on our side.") + " Try again in a moment."}</p>
      <div><button type="button" class="btn" onClick=${load}>Try again</button></div>
      <p class="po-000">In an emergency, call <a href="tel:000">000</a></p>
    </main>
  </div>`;
}

const root = document.getElementById("app");
root.textContent = "";
render(html`<${App} />`, root);
