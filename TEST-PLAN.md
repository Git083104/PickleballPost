# ReplayPost — 10-step court test

For **2 phones + 1 laptop**. Budget 30 minutes the first time.

Ten steps, plus **step 9**, which only applies if you set up Cloud Storage and want to compare
the two transports. Skip it on the Direct route and the plan is the ten that matter. Do it on the actual venue Wi-Fi,
on the actual court, before the tournament starts — not in your kitchen the night before.

Bring: 2 phones with power banks, 2 phone mounts (fence clamps or tripods), the laptop, and a
phone that can act as a **hotspot** if step 3 fails.

Write the result of each step down. Steps 3, 6 and 10 are the ones that actually decide whether
this works on the day.

---

### 0. The day before: is the project awake? (1 min)

**Free Supabase projects pause after a week of inactivity**, and a paused project looks exactly
like a broken one. Open the Supabase dashboard; if it says paused, click **Restore** and wait a
few minutes.

Do this the day before, not at the venue.

### 0b. Run the live backend check (2 min)

With `npm run dev` running, open <http://localhost:5173/livetest.html>. It exercises your actual
Supabase project: RLS writes, Presence, the Broadcast signalling handshake, `postgres_changes`
delivery, and a Storage upload/download/delete round trip. It cleans up after itself.

**Pass:** `LIVETEST_RESULT: ALL PASS`.

> This is the fastest way to tell a backend problem from a court problem. If it fails here, no
> amount of fiddling with phones at the venue will help.

### 1. Deployed URL loads on every device (3 min)

Open the Vercel HTTPS URL on the laptop and both phones. All three should show the ReplayPost
home screen with **no** orange "Supabase is not configured" banner.

> **If the banner shows:** the environment variables are missing in Vercel. Settings →
> Environment Variables, add both, redeploy. Nothing else will work until this is clean.
>
> **Do not use your laptop's `http://192.168.x.x:5173`** for this test. Phones refuse camera
> access, Wake Lock and WebRTC over plain http.

---

### 2. Session starts and both phones join (3 min)

On the laptop: set the court number, **Start as Referee**. Note the 4-character code.

On phone 1: **Join as Camera** → code → **Near baseline**. Allow the camera.
On phone 2: same code → **Far baseline**. Allow the camera.

**Pass:** both phones show a green **Recording** light. The laptop's Cameras panel reads
**Cameras (2)**, each with a resolution, a codec, and the words **direct link open**.

> **If the roster stays empty** but the phones look fine, Realtime is not delivering. The usual
> cause is the SQL migration not having been run, or only partly. Re-run
> `supabase/migrations/0001_replaypost.sql` in the SQL Editor — it is safe to run twice.

> **"Direct link not open"** on either phone is the failure that matters. Go to step 3 now.

---

### 3. Connection self-test on the venue Wi-Fi (3 min) — THE IMPORTANT ONE

On each phone, scroll to **Connection self-test** and tap **Run self-test**.

**Pass:** both report a time and a throughput figure. Anything above ~5 Mbit/s is plenty; a
256 KB probe should clear in well under a second.

**Fail (it hangs, errors, or the link never opens):** the venue's access point is almost
certainly blocking device-to-device traffic. Do not try to debug it.

> **The fix:** turn on the hotspot phone. Put the laptop and both camera phones on it. Reload
> everything and redo steps 2 and 3. This works, and it takes two minutes.

Do not go further until this step passes.

---

### 4. Mount the phones and frame the shot (4 min)

Mount phone 1 behind the near baseline, phone 2 behind the far baseline, both roughly chest to
head height, landscape, looking down the length of the court.

Check the small preview on each phone: the baseline you care about should be clearly in frame and
not at the very edge. A camera that cannot see the line is worth nothing later.

Plug both phones into power banks. Turn screen brightness down to about 25%.

---

### 5. Let the buffer fill (1 min)

Wait at least 20 seconds with both phones recording. Each should show **Buffered: 8s** or more.

**Pass:** both read 8 s or higher.

> Challenging before the buffer fills returns a short clip or none at all. The phones need about
> 10 seconds after joining before they are useful.

---

### 6. First live challenge, timed (4 min) — THE OTHER IMPORTANT ONE

Have someone hit a few balls near the near baseline. Then tap **CHALLENGE** on the laptop and
**start a stopwatch at the same moment.**

Watch the three counters under the button: **Since tap**, **First clip**, **All angles**.

**Pass:** both angles are playable and **All angles** reads under 15.0 s. The app's own numbers
should agree with your stopwatch.

Record the actual numbers. This is the headline result of the pilot.

> **One angle never arrives:** check that phone's screen. If it shows **failed**, tap **Send
> again**. If it still fails, the link dropped — note it and continue; step 8 covers recovery.
>
> **Over 15 s:** note the Wi-Fi conditions and the clip size. Transfer is usually the slow part.

---

### 7. Review and rule (3 min)

With both angles loaded:

- **Play** — both angles should move together.
- **0.25×** — both slow together.
- **←** / **→** — both step one frame, staying aligned.
- **Scroll or pinch** on the near-baseline angle to zoom into the line, drag to pan, double-click
  to reset.
- If one angle looks a frame or two ahead of the other at the moment of the bounce, use the
  **sync −/+** buttons under it until the bounce matches.

Then tap **IN**, **OUT** or **UNCLEAR**, type a note, **Save ruling**.

**Pass:** the challenge appears in the log at the bottom with the ruling and a
**seconds to decide** figure.

---

### 8. Break it on purpose (3 min)

This is the step people skip. Do it.

- **Lock phone 1's screen.** Within a few seconds it should **disappear from the laptop's
  roster entirely**. There is no heartbeat timer: the phone leaves the Realtime channel and
  Presence reports it immediately.
- **Unlock it.** It should reappear in the roster at **Recording** and **direct link open** on
  its own, without anyone touching the laptop. The referee re-requests an offer when it sees the
  camera rejoin, so the peer link rebuilds without manual intervention.
- **Walk phone 2 out of Wi-Fi range** (or toggle its Wi-Fi off and on). Same thing: it should go
  red, then recover by itself.
- While phone 1 is locked, tap **CHALLENGE** on the laptop. **Pass:** you get the one angle that
  is live, plus a clear message about the other — not a hang and not a blank screen.

---

### 9. Compare the two transports (5 min) — only if you set up Cloud Storage

On the laptop, in **Transfer analysis**, switch the transport to **Both**. Both phones pick it up
within a second or two; their headers change to read "direct + upload".

Run three challenges. Each clip now goes out by both routes at once and each is timed separately.

Watch the analysis table. **Pass:** every row has a figure in both the Direct and the Upload
column, and a winner.

Read the verdict line above the table. On a healthy LAN, Direct usually wins by a wide margin —
it is one hop, and the upload route pays a round trip to Google and back. If Upload wins, your
local Wi-Fi is the bottleneck and is worth looking at.

Then set the transport to whichever you will actually use:

- **Direct** if step 3 passed. It is free and it is faster.
- **Upload** if step 3 only worked on a hotspot and you would rather not run one.

> Nothing is left in the bucket: clips are deleted as they arrive. Tap **Clear bucket** if you
> want to confirm it is empty, and check the lifecycle rule is set (README) so it stays that way.

### 10. Three challenges back to back (4 min)

Run three challenges in a row, about a minute apart, ruling on each.

**Pass:** all three complete, each under 15 s, with no phone needing to be touched between them,
and no clip from challenge 2 appearing in challenge 3.

This is what the real day looks like, and it is where the rolling buffer's restart behaviour
either holds up or does not.

---

### 11. Export, and check the battery cost (2 min)

Tap **Export CSV** on the laptop. Open it in a spreadsheet.

**Pass:** one row per challenge, with time, court, ruling, seconds to decide, which angles were
available, and both latency columns (`first_clip_seconds`, `all_clips_seconds`).

If you ran step 9, the per-route columns are populated too: `direct_ms_median`,
`upload_ms_median`, `download_ms_median`, `harvest_ms_median`, `won_by`, `route_failures`. Those
six columns are your transport decision, written down.

Then note each phone's battery percentage and how long it has been recording.

> Roughly 90 minutes from a full battery is normal for two 1080p encoders. If a phone is below
> 40% after half an hour, or hot to the touch, it will not survive a tournament on its own
> battery — power banks are not optional.

---

## Decision

Go ahead with the pilot if: **step 3 passed on the venue's own Wi-Fi**, step 6 came in under 15
seconds, step 8 recovered on its own, and step 10 ran three in a row cleanly.

If step 3 failed and you have Cloud Storage set up, switch the transport to **Upload** and rerun
steps 6, 8 and 10. That path does not care about client isolation, so it should pass where
Direct did not — just slower.

If step 3 only passed on a hotspot, that is still a go — just bring the hotspot and set it up
first.

If step 6 is consistently over 15 seconds, drop `VIDEO_BITS_PER_SECOND` in `src/config.ts` to
`2_000_000` and redeploy. Smaller clips transfer faster, and 2 Mbit/s is still plenty to see a
ball against a line.

## Quick reference

| Symptom | Where to look |
| --- | --- |
| "Supabase is not configured" | Vercel environment variables, then redeploy |
| Camera is in the roster, link not open | Venue Wi-Fi blocks device-to-device. Use the hotspot |
| Permission denied on iPhone | Settings → Safari → Camera → Allow, then reload |
| "The camera is busy" | Close the camera app and other browser tabs on that phone |
| Screen keeps sleeping | iOS before 16.4: Settings → Display & Brightness → Auto-Lock → Never |
| Clip arrived but will not play | Codec mismatch. Note the phone and browser version |
| Angles out of step | Use the per-angle **sync** nudge; it is saved |
| Upload / Both greyed out | `VITE_SUPABASE_STORAGE=false` is set in the environment |
| Upload fails with a permissions error | the SQL migration was not run, or only partly |
| Roster stays empty, no errors | tables missing from the Realtime publication: re-run the migration |
| Everything times out, unhelpful errors | the Supabase project is paused — see step 0 |
