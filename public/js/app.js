// AI Scribe: entry point. Signs the doctor in, then routes between the screens:
//   #/            recent consultations
//   #/new         patient details
//   #/consent     consent statement for the patient
//   #/record/:id  recording with live transcript
//   #/visit/:id   doctor's note, patient summary, transcript

import { html, render, useEffect, useState } from "../vendor/preact-htm.js";
import { api, session } from "./api.js";
import { Frame, navigate, ToastHost, useRoute } from "./ui.js";
import { Login } from "./screens/login.js";
import { Home } from "./screens/home.js";
import { Setup } from "./screens/setup.js";
import { Consent } from "./screens/consent.js";
import { Record } from "./screens/record.js";
import { Visit } from "./screens/visit.js";

function App() {
  const route = useRoute();
  const [signedIn, setSignedIn] = useState(Boolean(session.accessCode));

  // If the stored access code has stopped working (it was changed), go back to sign-in.
  useEffect(() => {
    if (!signedIn) return;
    api.login(session.accessCode).catch((err) => {
      if (err.status === 401) {
        session.clear();
        setSignedIn(false);
      }
    });
  }, [signedIn]);

  if (!signedIn) {
    return html`<${Login} onDone=${() => { setSignedIn(true); navigate(""); }} /><${ToastHost} />`;
  }

  const signOut = () => {
    session.clear();
    setSignedIn(false);
    navigate("");
  };

  const [screen, id] = route.parts;
  let view;
  if (screen === "new") view = html`<${Setup} />`;
  else if (screen === "consent") view = html`<${Consent} />`;
  else if (screen === "record" && id) view = html`<${Record} key=${id} id=${id} />`;
  else if (screen === "visit" && id) view = html`<${Visit} key=${id} id=${id} autoWrite=${route.query.get("write") === "1"} />`;
  else view = html`<${Home} />`;

  return html`<${Frame} clinician=${session.clinician} onSignOut=${signOut}>${view}</${Frame}><${ToastHost} />`;
}

const root = document.getElementById("app");
root.textContent = ""; // remove the "Opening…" placeholder
render(html`<${App} />`, root);
