# Ransom Notes — Online Party Game

A mobile-friendly multiplayer word-magnet party game for **2–6 players**, each on their own phone. The site is plain static files hosted on GitHub Pages; [Supabase](https://supabase.com) (free tier) provides anonymous player sign-in, the database, and live updates.

## How it plays

- Create a room or join with a five-letter room code / invite link.
- Everyone gets the same awkward prompt and their own private pile of 75 word magnets.
- Tap words to glue together a note. You have 90 seconds; an unsent draft is sent automatically when time's up.
- Notes go up anonymously. Everyone votes (45 seconds). With 3+ notes you can't vote for your own.
- The note with the most votes earns its writer a point (ties share it). First to five wins.
- The game moves itself along once everyone's done or the timer ends. The host only presses Start and Next round.
- Refreshing the page drops you straight back into your room with your draft intact.
- If the host disappears, anyone can take over from the player list.
- **Family friendly** switch on the home screen (and for the host in the lobby): its own set of prompts, no swearing or rude words, plus some extra kid-friendly ones. Edit the lists at the bottom of `words.js`.
- No one about? **Play on your own** from the home screen: a prompt, a pile of words, no timer and no judging. It runs entirely on your phone and doesn't need Supabase.

## Setting it up (about 10 minutes, once)

### 1. Create a Supabase project

1. Sign up at [supabase.com](https://supabase.com) and click **New project**.
2. Give it a name (e.g. `ransom-notes`), set a database password (you won't need it again for this game), and pick the region nearest your players (London is `eu-west-2`).
3. Wait a minute or two for it to finish setting up.

### 2. Create the game's database

1. In the project, open **SQL Editor** → **New query**.
2. Paste the whole of `supabase-setup.sql` and click **Run**. You should see "Success. No rows returned".

This creates the tables and the game functions. It's safe to run again if you change it later.

### 3. Turn on anonymous sign-in

1. Open **Authentication** → **Sign In / Providers** (on older dashboards: **Authentication → Providers**).
2. Switch on **Allow anonymous sign-ins** and save.

Players never make an account: each browser gets its own anonymous identity. Clearing site data or switching browser makes a new one.

### 4. Paste your project details into the game

1. Open **Project Settings** → **API Keys** (or click **Connect** at the top of the dashboard).
2. Copy the **Project URL** (`https://something.supabase.co`) and the **publishable key** (starts `sb_publishable_`; the older "anon" key also works).
3. Put them in `supabase-config.js`.

These two values are meant to be public: they end up in the web page anyway, and the database rules are what protect the game. **Never** put the secret / service_role key in this repo.

### 5. Publish on GitHub Pages

1. Push these files to the root of a GitHub repository.
2. In the repository, open **Settings → Pages**, choose **Deploy from a branch**, pick `main` and `/ (root)`, and save.
3. After a minute the game is live at `https://<your-username>.github.io/<repo-name>/`.

### 6. Test it

Open the site on two devices (or two different browsers), create a room on one, open the invite link on the other, and play a round.

## How it works

- **The rules live in the database.** `supabase-setup.sql` locks every table so nobody can read or change them directly. Players act only through database functions that check the rules: your word pile is private, notes stay hidden until voting starts, who wrote what stays hidden until results, and only the host can move the game on. The database adds up the points itself.
- **Live updates.** Every change bumps the room's row; Supabase Realtime tells the players in that room, and their page fetches the new state. Realtime "presence" shows whose page is open, so players who close the tab show as "gone quiet".
- **Tidying up.** Rooms older than two days are deleted automatically, and a room is removed when its last player leaves.

## Project files

- `index.html` — the page shell. You rarely need to touch it.
- `style.css` — the look: colours per game phase, the cut-out word styles, buttons.
- `game.js` — the game screens and the calls to the database, in numbered sections. Timers and room-code length are at the top.
- `words.js` — every prompt and word. Add your own here.
- `supabase-config.js` — your project URL and publishable key.
- `supabase-setup.sql` — tables, security and game rules. Paste into the Supabase SQL Editor.
- `.nojekyll` — tells GitHub Pages not to run Jekyll processing.

To change the player limit or winning score, change it in both `game.js` (settings at the top) and `supabase-setup.sql` (`join_room` and `advance`), then re-run the SQL.

## Hosting and costs

GitHub Pages is free for public repositories. Supabase's free tier comfortably covers casual games with friends; check their current pricing and limits if you share it widely. Free projects are paused after a week with no activity; restore them from the dashboard. Before promoting it publicly, consider enabling CAPTCHA protection for anonymous sign-ins (Authentication → Attack Protection).

## Notes

- This is an original digital party-game implementation using word-magnet prompts and player voting. It is not affiliated with or an exact reproduction of any commercial game's proprietary cards, branding, or artwork.
- The host's browser moves the game along when time runs out, so the host should keep the tab open. If the host disappears, another player can take over.
- Room data is stored in your Supabase project. You are responsible for the project's privacy notice, retention, moderation, and compliance obligations if you publish it to a broad audience.
