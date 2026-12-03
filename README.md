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
3. Open the `.onrender.com` URL. Share that URL with your team.

## Names and the all-time leaderboard

Players host or join simply by entering a name (no accounts, PINs, or recovery
codes). If a name is already taken in the current game, the player is asked to
use another name.

Points, wins and games played are saved per name when a game ends, and the
top 10 shows on the home screen and the end-of-game screen. Games where nobody
scored aren't counted.

**The leaderboard can't be reset from the app.** Storage is append-only: the app
only ever inserts rows, there is no reset endpoint or button, a corrupt data
file stops the server from starting instead of being replaced by an empty board,
and in Postgres the `players` and `results` tables have triggers that reject
UPDATE, DELETE and TRUNCATE. Totals are calculated from the saved game results.

What this can't stop: anyone with access to your Render account or database can
still drop the triggers, delete the database or edit it directly.

Storage options on Render (free web services lose local files on every restart):

- **Postgres (recommended):** set up by the blueprint. Free Render Postgres
  expires 30 days after creation and is then inaccessible, which would end the
  leaderboard. Upgrade the database to a paid plan in the Render dashboard
  to keep it.
- **Paid web service with a disk:** attach a disk, set `DATA_DIR` to its mount
  path, and remove `DATABASE_URL`.
- Running locally saves to `./data/` (`players.jsonl`, `results.jsonl`).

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
