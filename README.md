# Ransom Notes — Online Party Game

A static, mobile-friendly multiplayer word-magnet party game designed for **2–6 players**. The website is hosted on GitHub Pages; Firebase Authentication and Realtime Database provide anonymous player identities, room codes, live updates, private word hands, and phase changes.

## What is included

- Create a room or join with a five-letter room code / invite link.
- 2–6 players per room; each player joins from their own device.
- Every player receives an individual 75-tile hand.
- Hands and in-progress drafts are private to their owner.
- Notes stay hidden until everyone has sent one or the 90-second timer runs out. Unsent drafts are sent automatically when time's up.
- All players vote on the funniest note. There is no separate judge; players judge the round together.
- Votes stay hidden until everyone has voted or the 45-second voting timer runs out. The game moves on by itself; the host only presses Start and Next round.
- A tied top vote shares the point. First to five points wins. With 3+ notes you can't vote for your own.
- Refreshing the page drops you straight back into your room with your draft intact.
- The host can transfer host controls, and another player can take over if the host disconnects.
- Original, adult-leaning awkward-social-situation prompts and a large mixed word bank.

## Important: one-time Firebase setup

GitHub Pages only hosts static files. It does not provide the live database needed for multiplayer rooms. This project uses Firebase's browser SDK and Realtime Database. **The site will not create or sync rooms until you connect your own Firebase project.**

### 1. Create a Firebase project

1. Open [Firebase Console](https://console.firebase.google.com/) and create a project.
2. In Project settings, add a **Web app**.
3. Copy the web app configuration values into `firebase-config.js`.
4. Replace every `PASTE_...` and `YOUR_...` placeholder. Use the exact `databaseURL` shown by your Realtime Database page; the hostname depends on the database region.

The Firebase web config is client-side configuration, not a server secret. Do not put service-account credentials or private keys in this repository.

### 2. Enable anonymous sign-in

1. In Firebase Console, open **Authentication**.
2. Open **Sign-in method**.
3. Enable **Anonymous** and save.

The game uses anonymous Firebase accounts so players do not need to register. The anonymous identity is stored by the browser; clearing site data or using another browser creates a different identity.

### 3. Create Realtime Database and publish the rules

1. In Firebase Console, open **Realtime Database** and create a database.
2. Copy its exact URL into `firebase-config.js` as `databaseURL`.
3. Open the **Rules** tab.
4. Replace the rules with the contents of `firebase.rules.json` and click **Publish**.

These rules make room metadata and the player list readable to authenticated players, restrict each player's private hand to that player, keep submissions unreadable until voting begins, and keep votes unreadable until results. The room code is a join code, not a password. This starter is suitable for private groups and small casual rooms; before opening it to the public, add Firebase App Check, configure API-key HTTP referrer restrictions, review the rules for your threat model, and set billing/usage alerts.

### 4. Deploy to GitHub Pages

1. Create a GitHub repository, for example `ransom-notes-online`.
2. Upload the contents of this folder to the repository root. `index.html` must be at the root.
3. Commit and push to the `main` branch.
4. In the repository, open **Settings → Pages**.
5. Under **Build and deployment**, choose **Deploy from a branch**.
6. Select branch `main` and folder `/ (root)`, then save.
7. Wait for the first deployment and open the Pages URL shown in Settings → Pages.

GitHub Pages publishes static files from the repository. See [GitHub's Pages guide](https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site).

### 5. Test a complete game before sharing widely

Use two separate browsers or a phone and a computer:

1. Create a room in one browser.
2. Copy the invite link and open it in the other browser.
3. Join with a different display name.
4. Start the game, send notes from both, vote, and check that both scoreboards update.
5. Test refresh/rejoin and host disconnect/host takeover.

## Hosting and costs

GitHub Pages is static hosting. Firebase Realtime Database and Authentication have their own quotas and billing terms. Check the current Firebase pricing for your region and expected traffic. Configure budget alerts and App Check before promoting the game publicly.

## Project files

- `index.html` — the page shell. You rarely need to touch it.
- `style.css` — the look: colours per game phase, the cut-out word styles, buttons.
- `game.js` — the game, in numbered sections: settings, state, helpers, screens, live updates, player actions, the clock, start-up. Timers, win score and player limit are at the top.
- `words.js` — every prompt and word. Add your own here.
- `firebase-config.js` — your Firebase web app configuration placeholders.
- `firebase.rules.json` — Realtime Database security rules.
- `.nojekyll` — tells GitHub Pages not to run Jekyll processing.

## Testing locally (optional)

You can play against the Firebase emulator instead of a real project:

1. `npm i -g firebase-tools`, then in this folder create a `firebase.json` with `{"database":{"rules":"firebase.rules.json"}}` and run `firebase emulators:start --only auth,database --project demo-rn`.
2. Put any non-placeholder values in `firebase-config.js`, with `databaseURL: 'https://demo-rn-default-rtdb.firebaseio.com'`.
3. Serve the folder (for example `npx serve .`) and open `http://127.0.0.1:3000/?emulator` in two different browsers.

## Notes

- This is an original digital party-game implementation using word-magnet prompts and player voting. It is not affiliated with or an exact reproduction of any commercial game's proprietary cards, branding, or artwork.
- The host's browser moves the game along and adds up points, so the host should keep the tab open. If the host disconnects, another player can take over from the player list.
- Room data is stored in your Firebase project. You are responsible for the project's privacy notice, retention policy, moderation, and compliance obligations if you publish it to a broad audience.
