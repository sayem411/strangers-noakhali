# StrangersNoakhali

Anonymous one-to-one chat for people from Noakhali. Random chat, gender match, open lobby, emoji bar, report button, a practice bot, personal chat themes, and three mini games (Would You Rather, Two Truths and a Lie, Guess My Upazila).

Node.js + Express + Socket.IO. No database. Everything lives in memory except reports.

## Run on your computer

```
npm install
npm start
```

Open http://localhost:3000 in two browser tabs and press "Random chat" in both.

Run the automatic checks with `npm test` (it starts its own server on port 4567).

## Deploy on Render

1. Create a new GitHub repository and push this folder to it.
2. In Render, choose **New > Blueprint** and pick the repository. Render reads `render.yaml`.
   (Or **New > Web Service**: Build command `npm install --omit=dev`, Start command `npm start`.)
3. After the first deploy, open **Environment** and read the `ADMIN_KEY` value Render generated.
4. Your site is at `https://<your-service>.onrender.com`.
5. Moderators open `https://<your-service>.onrender.com/admin?key=<ADMIN_KEY>` to read reports.

## Things to know

- **Free plan sleeps.** A free Render web service stops after about 15 minutes with no visits and takes up to a minute to wake. Chats in progress are lost when it restarts. A paid instance stays awake.
- **Reports are saved to a file** (`data/reports.jsonl`). On the free plan the disk is erased on every restart or deploy. Every report is also printed to the Render logs, so you can copy it from there. For permanent storage, add a Render persistent disk (paid) mounted at `/opt/render/project/src/data`, or set `DATA_DIR` to another path.
- **One server only.** Waiting users and chat pairs are held in memory, so run a single instance. To scale beyond one, add the Socket.IO Redis adapter and move matchmaking to Redis.
- **"Noakhali only" is self-declared.** The site cannot check where a person really is.
- **Moderation is manual.** Read `/admin` regularly. Consider adding a filter for bad words and a ban list before you share the link widely.

## Mini games

Games run only in random and gender chats. One person taps **Games** and picks a game, and the other person must accept. The server holds all game state and sends each player only what they may see, so the lie in Two Truths and a Lie is never sent before the guess. The statements are also saved in the chat log, so they appear in a report if someone reports the chat. In Guess My Upazila the app hides the partner's upazila label while the game runs (it is a fun game, not a security feature).

## Settings

| Variable | Meaning |
| --- | --- |
| `PORT` | Set by Render. Default 3000. |
| `ADMIN_KEY` | Secret for `/admin`. If empty, `/admin` is turned off. |
| `DATA_DIR` | Folder for `reports.jsonl`. Default `./data`. |
