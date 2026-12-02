# Emoji Decoder Live

A multiplayer emoji guessing game for team calls. One person hosts (and plays
too) while sharing their screen; everyone else joins from any browser with a
4-letter code. Each game plays up to 12 Movie and Saying puzzles.

## Deploy on Render

1. Push this folder to a GitHub repo.
2. In Render: New > Blueprint (it reads `render.yaml`), or New > Web Service with
   - Build command: `npm install`
   - Start command: `node server.js`
   The blueprint also creates a Postgres database and sets `DATABASE_URL`,
   which the all-time leaderboard uses.
3. Add environment variables in Render for PIN recovery delivery:
   - **Email (Resend):** set `RESEND_API_KEY` (and `RESEND_FROM` once your domain is verified in Resend; defaults to `Emoji Decoder <onboarding@resend.dev>`).
   - **Text / SMS (Twilio, optional):** set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM`.
4. Open the `.onrender.com` URL. Share that URL with your team.

## Names and the all-time leaderboard

The first time a player hosts or joins with a name, they choose a 4–12 digit PIN
and add an email address or phone number for PIN recovery. After that, they can
play under their name from any browser or device using their name and PIN. Only
a salted `scrypt` hash of the PIN is stored.

If a player forgets their PIN, they choose **Forgot PIN?** on the home screen.
Only then does the server generate a one-time recovery code (`XXXX-XXXX`, valid
for 15 minutes) and send it to their saved email (via Resend) or phone number
(via Twilio). Names claimed with an older version without a recovery contact
can't be used with this version.

Points, wins and games played are saved per name when a game ends, and the
top 10 shows on the home screen and the end-of-game screen. Games where nobody
scored aren't counted.

**The leaderboard can't be reset from the app.** Storage is append-only: the app
only ever inserts rows (including PIN resets in `pin_resets` / `resets.jsonl`),
there is no reset endpoint or button, a corrupt data file stops the server from
starting instead of being replaced by an empty board, and in Postgres the
`players`, `pin_resets` and `results` tables have triggers that reject UPDATE,
DELETE and TRUNCATE. Totals are calculated from the saved game results.

What this can't stop: anyone with access to your Render account or database can
still drop the triggers, delete the database or edit it directly.

Storage options on Render (free web services lose local files on every restart):

- **Postgres (recommended):** set up by the blueprint. Free Render Postgres
  expires 30 days after creation and is then inaccessible, which would end the
  leaderboard. Upgrade the database to a paid plan in the Render dashboard
  to keep it.
- **Paid web service with a disk:** attach a disk, set `DATA_DIR` to its mount
  path, and remove `DATABASE_URL`.
- Running locally saves to `./data/` (`players.jsonl`, `resets.jsonl`, `results.jsonl`).

## Run locally

    npm install
    npm start        # http://localhost:3000

## Customize

Edit `puzzles.json`. Each entry is `["emoji", "answer", "category"]`.

## Notes

- Live game state (not names or scores) lives in server memory, so run a single instance. A restart or
  redeploy ends active games.
- The server holds the answers and only sends one to players at reveal.
- If the host's connection drops, the game waits 90 seconds for them to return.
