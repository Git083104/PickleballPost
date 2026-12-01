# ReplayPost

Line-call appeals for pickleball. Phones mounted around the court keep a rolling buffer of the
last few seconds. When a player disputes a call, the referee taps **CHALLENGE** on a laptop and
each phone hands over its clip; the referee scrubs every angle in sync, frame by frame, and
records a ruling.

Target: **tap to playable replay in under 15 seconds.** The app measures that itself and puts the
number in the CSV, so the pilot produces evidence rather than impressions.

Built on Vite + React + TypeScript and Supabase (Postgres, Realtime, Storage), deployable to
Vercel. No paid plan required.

---

## What you have to provide

Two values, from one screen in the Supabase dashboard. That is the entire list.

| | |
| --- | --- |
| `VITE_SUPABASE_URL` | Project Settings → API Keys |
| `VITE_SUPABASE_ANON_KEY` | same screen |

Plus running one SQL file. Step 2 below.

**There is no API key for the transfer analysis.** It is not an AI feature and it does not call
any service. The camera times its own upload with `performance.now()`, the laptop times its own
download, and the two numbers go into a row in your own database. Nothing else is involved.

**There are no other accounts.** No auth provider, no analytics, no AI service, no TURN server,
no media API, and no paid plan — Storage is on the Supabase free tier, so both clip transports
work without a credit card. Supabase and Vercel are the whole dependency list.

A note on those two values: they are **public by design**. The anon key is built to be shipped
to browsers; access is controlled by the RLS policies in
`supabase/migrations/0001_replaypost.sql`, not by hiding it. It ships inside the JavaScript
bundle and anyone can read it off the deployed site. That is normal and is not a leak.

The one key that must **never** go in `.env.local` or this repo is the **service role** key,
which bypasses RLS completely. ReplayPost never uses it.

## Two ways clips travel

ReplayPost can move clips by either route, and can run **both at once and time them**, which is
how you find out which one actually wins on a given court instead of guessing.

| | **Direct** (WebRTC) | **Upload** (Cloud Storage) |
| --- | --- | --- |
| Path | Phone → laptop, one LAN hop | Phone → Google → laptop |
| Speed | Usually much faster | Pays an upload *and* a download |
| Cost | Free | Free (Supabase Storage free tier) |
| Killed by | Wi-Fi that isolates clients | Nothing, if the network reaches the internet |

Pick the transport when you start a session, or change it any time from **Transfer analysis** on
the referee screen. Every camera in the session follows it automatically.

**Nothing in the bucket persists.** A clip is deleted the moment the referee has it, closing the
session purges whatever is left, and there is a **Clear bucket** button. Add the lifecycle rule
below and the bucket cannot accumulate anything even if a device dies mid-challenge.

### Which to use

- **Direct** for the real pilot, if step 3 of the test plan passes on the venue Wi-Fi. It is
  free and it is faster.
- **Upload** if the venue blocks device-to-device traffic and you have no hotspot. It costs
  nothing to keep as the fallback, so there is no reason not to have it configured.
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

Demo mode works immediately at <http://localhost:5173/#/demo> with no backend at all.

### 2. Create the Supabase project and run the schema

1. Go to <https://supabase.com/dashboard> and create a project. Any name. Pick a region near the
   venue — every signalling message crosses it. Save the database password somewhere; you will
   not need it for ReplayPost, but losing it is annoying later.
2. Wait for it to finish provisioning (a minute or two).
3. Open **SQL Editor** → **New query**. Paste the entire contents of
   `supabase/migrations/0001_replaypost.sql` and press **Run**.

That one file creates the tables, the RLS policies, the `clips` storage bucket, and adds the
tables to the Realtime publication. It is idempotent, so running it twice is safe.

> **If you skip the Realtime part**, the app loads and then silently never updates — no cameras
> appear, challenges do not show up. That is why it is in the migration rather than a checkbox
> you have to remember.

### 3. The exact values to paste

**Project Settings → API Keys.** Copy `.env.example` to `.env.local` and paste in two values:

```bash
cp .env.example .env.local
```

| Paste into | From the dashboard | Looks like |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | Project URL | `https://abcdefgh.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | the `anon` / `public` key | a long `eyJhbGciOi...` string |

No quotes, no spaces around the `=`.

**Do not copy the `service_role` key.** It bypasses RLS entirely and has no business in a
browser. ReplayPost never uses it.

That is the whole setup. Storage already works — the migration created the bucket, and the
Supabase free tier includes it — so the Upload and Both transports are available immediately,
with no billing step.

### 4. Deploy to Vercel

The repo is on GitHub, so let Vercel build from it — every push then redeploys.

1. Go to <https://vercel.com/new> and sign in with GitHub.
2. **Import** `Git083104/PickleballPost`.
3. Vercel reads `vercel.json` and detects Vite, so leave the build settings alone:
   framework **Vite**, build `npm run build`, output `dist`.
4. **Before clicking Deploy**, expand **Environment Variables** and add both values from your
   `.env.local`, leaving all three environments ticked:

   | Name |
   | --- |
   | `VITE_SUPABASE_URL` |
   | `VITE_SUPABASE_ANON_KEY` |

5. **Deploy.** You get an HTTPS URL. That is the URL the phones use.

**This deployment is live at <https://pickleball-post.vercel.app>.**

The repo is connected, so **every push to `main` deploys automatically.** No command needed.

The exception is environment variables: Vite bakes them into the bundle at build time, so adding
or changing one does **not** trigger a rebuild on its own. Go to **Deployments → the latest one
→ ⋯ → Redeploy**, or push any commit.

> **Checking it worked:** open the deployed URL. If the orange "Supabase is not configured"
> banner is showing, the variables did not reach the build. The usual cause is adding them after
> the first deploy and not redeploying.

Prefer the CLI? `npx vercel` then `npx vercel --prod`, with
`npx vercel env add VITE_SUPABASE_URL` for each variable.

**HTTPS is not optional.** `getUserMedia`, Wake Lock and WebRTC all refuse to run on plain
`http://` from a phone. That is why the phones must use the Vercel URL rather than your laptop's
IP during a real match.

### 5. The day before the tournament: wake the project up

**Free Supabase projects pause after a week of inactivity.** A paused project looks exactly like
a broken one: nothing connects and the error is unhelpful.

Open the dashboard the day before and, if it is paused, click **Restore**. Restoring takes a few
minutes, which is fine the day before and ruinous at the venue. Then load the deployed URL once
to confirm.

If this is going to be used regularly rather than once, the Pro plan removes the pause.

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

### The camera roster and signalling

Neither is a table.

The roster is **Realtime Presence**: each phone publishes its position, codec, battery and
status into a shared channel. A phone that locks its screen, sleeps or leaves Wi-Fi drops off the
channel and disappears from the referee's list on its own. That replaces a heartbeat write every
three seconds per camera plus a staleness timer, and makes disconnect detection the transport's
job rather than ours.

WebRTC signalling is **Realtime Broadcast**: SDP offers, answers and ICE candidates are
worthless three seconds after they are produced and have no business being rows. Nothing is
stored, so there is nothing to clean up.

Broadcast has one catch worth knowing, because it bit this app during the port: **it does not
replay.** A message sent before you joined the channel is gone, where Firestore would have handed
a late-joining referee the camera's existing offer. So the handshake is request/response — when
the referee starts watching for a camera it broadcasts `request-offer` and the camera replies
with a fresh one. That covers every ordering, including either side reloading, because the side
that arrives late is always the one that asks.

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

On the Upload transport a clip also passes through Supabase Storage, but only in transit: the
referee deletes the object as soon as the download completes, closing the session purges the
rest, and there is a **Clear bucket** button for anything a dead device left behind.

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
copy. The RLS policies in `supabase/migrations/0001_replaypost.sql` still prevent the obvious
abuse:

- **sessions stop working 12 hours after creation**, enforced in the policies themselves, so a
  leaked code does not stay live and an expired one dies immediately whether or not anything has
  swept it up;
- challenge and clip access is gated on the session being live, via `session_is_live()`;
- looking a session up goes through the `get_session(code)` function, so finding one requires
  knowing its code;
- column constraints bound every field, and the storage bucket is capped at 40 MB per object and
  `video/*` only, so neither can be used as free storage;
- the bucket is **private**: objects are only reachable through the API, not by guessing a URL;
- nothing the client can do deletes a session — there is no delete policy.

**One thing is genuinely weaker than the Firebase version this replaced.** Realtime needs a
`SELECT` policy on a table to deliver change events, so `sessions` is readable, which means
someone with your project URL and anon key can **list active session codes**. The Firestore
rules prevented that. For a 90-minute pilot carrying no personal data — court numbers, in/out
rulings and transient clips — that is an acceptable trade, but it is a real difference and you
should know about it.

Before using this for anything beyond a pilot, put Supabase Auth in front of it and scope the
policies to `auth.uid()`.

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

That harness runs the real `CameraLink` and `RefereeHub` against an in-memory `SignalingPort`,
so it covers the peer layer without a project at all.

The other half — Realtime, RLS and Storage against your actual project — is
<http://localhost:5173/livetest.html>. It creates a throwaway session, checks that anon can
write under the RLS policies, that Presence propagates, that the full Broadcast signalling
handshake completes, that `postgres_changes` delivers, and that a clip can be uploaded, signed,
downloaded intact and deleted. It cleans up after itself, and prints the measured latency of
each leg.

Run it once after setup. If `postgres_changes` fails there, the tables are not in the
`supabase_realtime` publication and nothing in a live session will update.

Both harnesses are dev-only and excluded from the production build.

---

## Known limits

- **No TURN server.** The Direct transport needs a network that permits device-to-device
  traffic. The Upload transport is the answer when it does not.
- **The Upload transport pays both an upload and a download**, so it is usually slower than
  Direct on a healthy LAN. It is the fallback and the measurement baseline, not the default. It
  costs nothing, though — Storage is on the free tier.
- **Free Supabase projects pause after a week of inactivity.** Wake it the day before a match;
  see setup step 5.
- **Session codes are enumerable** by anyone holding your project URL and anon key. See the
  security section.
- **The Upload transport is bandwidth-bound.** Measured from one home connection, 256 KB took
  about 0.7s up and 0.8s down — extrapolating, a full 7 MB clip is well over the 15-second
  target on that link. Direct over a LAN is far faster. If you must use Upload, drop
  `VIDEO_BITS_PER_SECOND` in `src/config.ts`; run `both` mode for a few challenges and let the
  analysis panel tell you rather than guessing.
- **Sync is good, not forensic.** Clock sync lands within a few milliseconds, but `MediaRecorder`
  timestamps are approximate. Expect to use the nudge. This is not a line-calling system; it is a
  replay system for a human to decide with.
- **Two 1080p encoders is hard work for a phone.** Expect roughly 90 minutes on a full battery
  and real heat. Use power banks.
- **iOS Safari does not expose battery level**, so that readout is blank on iPhones.
- **Clips are per-device.** Reopening an old challenge only finds clips on the machine that
  received them.
- **No ball tracking, no AI, no automatic calls.** By design.
