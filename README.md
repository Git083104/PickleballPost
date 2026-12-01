# ReplayPost

Line-call appeals for pickleball. Phones mounted around the court keep a rolling buffer of the
last few seconds. When a player disputes a call, the referee taps **CHALLENGE** on a laptop and
each phone hands over its clip; the referee scrubs every angle in sync, frame by frame, and
records a ruling.

Target: **tap to playable replay in under 15 seconds.** The app measures that itself and puts the
number in the CSV, so the pilot produces evidence rather than impressions.

---

## Two ways clips travel

ReplayPost can move clips by either route, and can run **both at once and time them**, which is
how you find out which one actually wins on a given court instead of guessing.

| | **Direct** (WebRTC) | **Upload** (Cloud Storage) |
| --- | --- | --- |
| Path | Phone → laptop, one LAN hop | Phone → Google → laptop |
| Speed | Usually much faster | Pays an upload *and* a download |
| Firebase plan | **Free (Spark)** | **Blaze required** |
| Killed by | Wi-Fi that isolates clients | Nothing, if the network reaches the internet |
| Cost | None | Pennies, and only while clips exist |

Pick the transport when you start a session, or change it any time from **Transfer analysis** on
the referee screen. Every camera in the session follows it automatically.

**Nothing in the bucket persists.** A clip is deleted the moment the referee has it, closing the
session purges whatever is left, and there is a **Clear bucket** button. Add the lifecycle rule
below and the bucket cannot accumulate anything even if a device dies mid-challenge.

### Which to use

- **Direct** for the real pilot, if step 3 of the test plan passes on the venue Wi-Fi. It is
  free and it is faster.
- **Upload** if the venue blocks device-to-device traffic and you have no hotspot.
- **Both** for a few challenges early on, to get the numbers. The analysis panel shows the median
  for each route and which one delivered first; the CSV carries the same per-route columns.

### The risk that made this worth having

**Guest and venue Wi-Fi often enables "AP client isolation", which blocks device-to-device
traffic.** The direct route has no TURN relay to fall back on, so if the venue blocks it, clips
will not transfer that way at all. The Upload route is immune to this, which is the main reason
to have it.

Three things still protect the direct route:

1. **Run the connection self-test on the venue's Wi-Fi before the first match.** It is on every
   camera screen. It pushes 256 KB to the laptop and times it. If it fails there, it will fail
   during a challenge.
2. **Bring a phone hotspot or a small travel router.** Put the laptop and all phones on it. A
   hotspot reliably permits device-to-device traffic. This is the documented fix, and it takes
   two minutes.
3. **Every clip is also saved on the phone.** If a transfer fails, the camera screen offers
   **Send again** and **Save to device**, and the referee's *Add clips by hand* panel takes those
   files. Nothing is lost, only slowed.

---

## Setup

### 1. Install and run

```bash
npm install
```

```bash
npm run dev
```

Demo mode works immediately at <http://localhost:5173/#/demo> with no Firebase at all.

### 2. Create the Firebase project

1. Go to <https://console.firebase.google.com> and click **Add project**. Any name.
   Google Analytics is not needed — turn it off.
2. In the left sidebar choose **Build → Firestore Database → Create database**.
   Pick **Production mode** and any region near you. (The rules in this repo replace the
   defaults in step 4.)
3. **Spark (free) is enough for the Direct transport.** Only enable Storage if you want the
   Upload transport or the Both comparison — see "Optional: Cloud Storage" below.
4. Back on the project overview, click the **`</>`** (Web) icon to register a web app. Give it
   any nickname and **skip** "Also set up Firebase Hosting".

### 3. The exact values to paste

After registering the web app, Firebase shows a config snippet. You can find it again at
**Project settings (gear icon) → General → Your apps → SDK setup and configuration → Config**.

Copy `.env.example` to `.env.local` and paste these **four** values:

| Paste into                  | From the Firebase snippet | Looks like                             |
| --------------------------- | ------------------------- | -------------------------------------- |
| `VITE_FIREBASE_API_KEY`     | `apiKey`                  | `AIzaSyB...`                            |
| `VITE_FIREBASE_AUTH_DOMAIN` | `authDomain`              | `your-project.firebaseapp.com`          |
| `VITE_FIREBASE_PROJECT_ID`  | `projectId`               | `your-project`                          |
| `VITE_FIREBASE_APP_ID`      | `appId`                   | `1:123456789012:web:abc123def456`       |

Those four are all the Direct transport needs. `messagingSenderId` and `measurementId` are
ignored. `storageBucket` is only needed for the Upload transport — see below.

```bash
cp .env.example .env.local
```

These values are public by design: they identify the project, they do not grant access. Access is
controlled by `firestore.rules`.

### 4. Deploy the security rules

```bash
npx firebase login
```

```bash
cp .firebaserc.example .firebaserc
```

Edit `.firebaserc` and replace `your-firebase-project-id` with your actual project id, then:

```bash
npx firebase deploy --only firestore:rules
```

Without this step Firestore stays in production lockdown and nothing will connect.

### 5. Optional: Cloud Storage, for the Upload transport

Skip this if you only want the Direct route.

1. **Upgrade to Blaze.** Firebase console → the gear → **Usage and billing** → **Modify plan** →
   Blaze. You will need a card.
2. **Set a budget alert immediately**, before you forget: in the same billing screen, set a
   budget of a dollar or two with an email alert. At this volume the real cost is effectively
   zero — a few hundred 10 s clips that are deleted on arrival sit well inside the free
   allowances — but an alert means a mistake cannot quietly run up a bill.
3. Console → **Build → Storage → Get started**. Production mode, same region as Firestore.
4. Add the bucket to `.env.local`. It is the `storageBucket` line of the same config snippet:

   ```
   VITE_FIREBASE_STORAGE_BUCKET=your-project-id.firebasestorage.app
   ```

   Older projects show `your-project-id.appspot.com` instead. Use whatever the console shows.

5. Deploy the Storage rules:

   ```bash
   npx firebase deploy --only storage
   ```

6. **Add a lifecycle rule as a backstop.** The app deletes clips as soon as they arrive, but a
   phone that dies mid-upload cannot clean up after itself. In the
   [Google Cloud console](https://console.cloud.google.com/storage/browser) → your bucket →
   **Lifecycle** → **Add a rule** → delete objects older than **1 day**. This guarantees nothing
   accumulates, ever.

The Upload and Both buttons stay greyed out until `VITE_FIREBASE_STORAGE_BUCKET` is set, with the
reason shown on screen.

### 6. Deploy to Vercel

```bash
npx vercel
```

Then add the same variables in **Vercel → your project → Settings → Environment Variables**
(Production, Preview and Development) — including `VITE_FIREBASE_STORAGE_BUCKET` if you set up
Storage — and redeploy:

```bash
npx vercel --prod
```

**HTTPS is not optional.** `getUserMedia`, Wake Lock and WebRTC all refuse to run on plain
`http://` from a phone. The Vercel URL is HTTPS, which is why the phones must use it rather than
your laptop's IP during a real match.

---

## Using it

### Referee (laptop, Chrome)

1. Open the deployed URL, set the court number, tap **Start as Referee**.
2. A four-character session code appears, large. That is what the phones need.
3. Watch the **Cameras** panel. Each phone should show its position, battery, and
   **direct link open**. If a camera is in the roster but the link is not open, clips will not
   transfer — fix that before the match starts, not during a challenge.
4. On an appeal, tap **CHALLENGE**. The timer starts. Clips land in the grid as they arrive.
5. Play, slow to 0.25×, step frame by frame, zoom into the line on any angle. If one angle looks
   out of step, nudge it with the **sync** buttons under it.
6. Tap **IN**, **OUT** or **UNCLEAR**, add a note, **Save ruling**.
7. **Export CSV** at the bottom whenever you want the log.

Keyboard: `space` play/pause, `←` `→` frame step, `1` `2` `3` for 0.25× / 0.5× / 1×.

### Camera (phone)

1. Open the same URL, enter the code, tap **Join as Camera**.
2. Pick the position matching where the phone is mounted. Positions already taken are greyed out.
3. Allow camera access. The status light turns green and reads **Recording**.
4. Leave the browser in the foreground and the screen on. Plug into a power bank.
5. Run the **connection self-test** once on the venue Wi-Fi before the first match.

### No hardware

**Open demo & manual mode** → **Build demo clips** renders four synthetic angles of the same
rally (a ball landing ~8 cm outside the baseline) directly in the browser, with deliberately
different start times so the alignment and the sync nudge visibly do real work. Takes about 40
seconds once, then it is cached.

**Add clips by hand** accepts your own files — iPhone slo-mo, anything the browser plays — and
feeds the identical viewer.

On the camera screen, **Simulate &lt;position&gt;** joins with a generated test pattern instead of a
real camera, so you can rehearse the whole live flow on laptops with no phones.

---

## How it works

### The rolling buffer

`MediaRecorder` chunks after the first are **not** independently playable — only the first chunk
carries the container header. So a ring buffer of timeslice chunks cannot produce a playable "last
10 seconds".

ReplayPost runs **two recorders on one camera stream, half a period out of phase**
(`src/lib/recorder.ts`). Each is stopped and restarted every 16 s, offset by 8 s. Every stop
yields a complete, self-contained file, and because they are half a period apart the older one has
*always* been running for at least 8 s. On a challenge both are stopped, the longer clip wins, and
the pair restarts with the phase preserved.

A 10 s period with a 5 s stagger would only guarantee 5 s, which is why the numbers are 16 and 8.
Both live in `src/config.ts`.

### Keeping angles in sync

Each camera's clock is measured against the referee's with an NTP-style exchange over the already
open data channel, so clip timestamps from different phones are directly comparable. The viewer
runs a single `requestAnimationFrame` master clock and seeks each video to
`masterTime − clipStart + nudge`; residual drift is handled by the per-angle nudge, which is saved
so a reload keeps your alignment.

### Where clips live

IndexedDB on the phone that recorded it, and IndexedDB on the laptop that received it — which is
why reloading the referee's browser mid-match recovers the replay, and why reopening a challenge
from the log only works on the device that received it.

On the Upload transport a clip also passes through Cloud Storage, but only in transit: the
referee deletes the object as soon as the download completes, and the lifecycle rule sweeps up
anything a dead device left behind.

### Measuring the two routes

In `both` mode the camera starts the direct send and the upload **concurrently** and times each
independently. Whichever arrives first is what the referee watches; the loser's timing is still
recorded, so a route that failed shows up as a failure rather than disappearing.

The storage figure in the analysis panel is **upload + download**, the whole journey, so it is
compared fairly against the direct route's end-to-end time. The CSV carries
`direct_ms_median`, `upload_ms_median`, `download_ms_median`, `harvest_ms_median`, `won_by` and
`route_failures`.

---

## Security posture

There is no authentication. **Knowing the four-character session code is the whole entry
condition.** That is a deliberate trade for a 90-minute tournament pilot, not a pattern to
copy. The rules in `firestore.rules` still prevent the obvious abuse:

- sessions cannot be **listed**, so codes cannot be enumerated;
- writes are shape- and size-checked, so the project cannot be used as free storage;
- everything is scoped under `sessions/{code}`;
- **sessions stop working 12 hours after creation**, so a leaked code does not stay live.

Before using this for anything beyond a pilot, put real auth in front of it.

---

## Testing

```bash
npm run build
```

An end-to-end harness for the risky parts — peer connection, clock sync, the staggered buffer,
chunked transfer, decode, and CSV escaping — runs in the browser at
<http://localhost:5173/devtest.html> while `npm run dev` is running. It is dev-only and is not
included in the production build.

`TEST-PLAN.md` has the 10-step on-court check for 2 phones and 1 laptop.

---

## Known limits

- **No TURN server.** The Direct transport needs a network that permits device-to-device
  traffic. The Upload transport is the answer when it does not.
- **The Upload transport needs the Blaze plan**, and pays both an upload and a download. It is
  the fallback and the measurement baseline, not the default.
- **Sync is good, not forensic.** Clock sync lands within a few milliseconds, but `MediaRecorder`
  timestamps are approximate. Expect to use the nudge. This is not a line-calling system; it is a
  replay system for a human to decide with.
- **Two 1080p encoders is hard work for a phone.** Expect roughly 90 minutes on a full battery
  and real heat. Use power banks.
- **iOS Safari does not expose battery level**, so that readout is blank on iPhones.
- **Clips are per-device.** Reopening an old challenge only finds clips on the machine that
  received them.
- **No ball tracking, no AI, no automatic calls.** By design.
