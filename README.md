# CardArena

Taash night, online. Real-time multiplayer for the Indian card games we grew up on, **Judgement** and **Dehla Pakad**. Start a table, drop the link in the group chat, and you're playing within a minute.

**Play now:** [CardArena on Azure](https://cardgames-app-2026-cefpbchdg8c3hrdr.centralindia-01.azurewebsites.net/) · **The story:** [ananddeshpande.in/projects/taash-table](https://ananddeshpande.in/projects/taash-table/)

![A game of Judgement in progress: four players around the table, three cards in the current trick, and the live scoreboard](docs/screenshots/table.jpg)

![The lobby: choose Judgement or Dehla Pakad, pick an avatar, play](docs/screenshots/lobby.jpg)

## Features

- **Invite links.** Start a table and share `/t/<code>` on WhatsApp, by QR code or by copying it. Friends land straight on "Join Priya's table", with no menus to click through.
- **A real table lobby.** Pick your seat (and so your partner), add AI players seat by seat, and the host starts when everyone's ready.
- **Rematch** with the same seats, or with partners swapped, without rebuilding the table.
- **Judgement and Dehla Pakad**, with a 60-second "How to play" for each and a practice mode against AI that suggests bids.
- **AI players worth playing against.** They count cards, read bids, feed their partner tens and simulate the rest of the hand before every move, but never see your cards (see below).
- **Clear turns.** The active player glows, your turn shows right above your hand ("Your turn: follow ♥ Hearts"), and a chime and vibration warn you at 5 seconds.
- **Graceful rejoins.** If someone drops mid-hand, an AI plays their seat and hands it back when they reconnect. Leaving is permanent.
- **Optional sign-in, no passwords.** An emailed one-time code, Google or Microsoft keeps your name, avatar, record and recent matches across devices.
- **Friends and a friends-only leaderboard.** Add people by friend code, a shared friend link, or from "Played with recently". Friendships are mutual (a request must be accepted), and only friends see each other's records: there are no public rankings.
- **Invite friends straight to your table.** The table lobby shows which friends are online and what they're doing; an invite pops up on their screen and one tap seats them. Friends setting up a table can be joined from the Friends screen.
- **Made for phones too.** Two-row hand sorted by suit, tap to lift and tap again to play, and it installs to your home screen.
- Reactions you can aim at a player, quick-chat phrases, table colours and card backs.

## How it works

- **The server is the referee.** All game state lives on the Node server, and each player receives only their own view of it (`publicState` in `index.js`), so hands can't be peeked at from the browser.
- Game rules live in engines under `server/` (`judgement.js`, `dehla.js`). Adding a game means adding an engine, not rebuilding the platform.
- **The AI (`server/ai.js`) plays fair.** It only knows what a player at the table would: its own hand, the cards played, the bids, the trump, and which suits each player has run out of. Before each move it deals the unseen cards many ways that fit those facts, plays each deal to the end of the round, and picks the move that wins most often. Bids and trump calls work the same way. Against the previous rule-of-thumb bots it wins about 88% of Judgement rounds and 82% of decided Dehla Pakad rounds, taking 8 ms per decision (median).
- Rooms are held in memory, which keeps things fast and simple; a restart ends games in progress.
- Accounts are stored in Azure Cosmos DB, and sign-in codes are sent with Azure Communication Services Email (`server/auth/`). Setup steps are in [docs/sign-in-setup.md](docs/sign-in-setup.md). Locally it needs no setup: accounts stay in memory and codes print to the console.

## Run it locally

Requires Node.js 18+.

```bash
npm install
npm start          # http://localhost:3000 (set PORT to change)
npm test           # engine, AI and sign-in tests
```

## Project structure

| Path | What it is |
| --- | --- |
| `index.js` | Express + Socket.IO server: tables, seats, hosts, invite links, turn timers, bots, rematches, reconnects |
| `server/` | Game engines (`judgement.js`, `dehla.js`), deck, and the AI (`ai.js`, used through `bot.js`) |
| `server/auth/` | Optional sign-in: email codes, Google, Microsoft, sessions, Cosmos DB storage |
| `infra/` | Bicep for the sign-in resources (Cosmos DB, Communication Services Email) |
| `public/` | The client: `index.html`, `js/client.js`, `js/account.js`, `css/main.css`, plus the app icon, manifest and service worker |
| `tests/` | Engine, AI and sign-in tests (`node --test`) |

Deployed to Azure App Service by the workflow in `.github/workflows/`.
