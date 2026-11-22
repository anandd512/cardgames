# CardArena

Real-time multiplayer for the Indian card games we grew up on, **Judgement** and **Dehla Pakad**. Start a table, drop the link in the group chat, and play within a minute.

**Play now:** [CardArena on Azure](https://cardgames-app-2026-cefpbchdg8c3hrdr.centralindia-01.azurewebsites.net/) · **The story:** [ananddeshpande.in/projects/taash-table](https://ananddeshpande.in/projects/taash-table/)

![A game of Judgement in progress: four players around the table, three cards in the current trick, and the live scoreboard](docs/screenshots/table.jpg)

![The lobby: choose Judgement or Dehla Pakad, pick an avatar, play](docs/screenshots/lobby.jpg)

## Features

- **Room codes and shareable links.** Create a table and invite friends. No sign-up needed.
- **Optional sign-in, no passwords.** Use an emailed one-time code, Google or Microsoft to keep your name, avatar and match record across devices.
- **Judgement and Dehla Pakad**, with rule guides and a live round board.
- **Bots when you're short a player.** Fill empty seats with AI, or watch an all-bot simulation.
- **Graceful rejoins.** If someone drops mid-hand, a bot takes their seat so the table keeps playing, and hands it back when they reconnect.
- **Turn timers, quick reactions, and a mobile layout** for playing from your phone.

## How it works

- **The server is the referee.** All game state lives on the Node server, and each player receives only their own view of it (`getPublicStateForGame`), so hands can't be peeked at from the browser.
- Game rules live in engines under `server/` (`judgement.js`, `dehla.js`), with bot logic in `server/bot.js`. Adding a game means adding an engine, not rebuilding the platform.
- Rooms are held in memory, which keeps things fast and simple; a restart ends games in progress.
- Accounts are stored in Azure Cosmos DB, and sign-in codes are sent with Azure Communication Services Email (`server/auth/`). Setup steps are in [docs/sign-in-setup.md](docs/sign-in-setup.md). Locally it needs no setup: accounts stay in memory and codes print to the console.

## Run it locally

Requires Node.js 18+.

```bash
npm install
npm start          # http://localhost:3000 (set PORT to change)
npm test           # engine and sign-in tests
```

## Project structure

| Path | What it is |
| --- | --- |
| `index.js` | Express + Socket.IO server: rooms, seats, turn timers, bots, reconnects |
| `server/` | Game engines (`judgement.js`, `dehla.js`, `spades.js`), deck, and bot logic |
| `server/auth/` | Optional sign-in: email codes, Google, Microsoft, sessions, Cosmos DB storage |
| `infra/` | Bicep for the sign-in resources (Cosmos DB, Communication Services Email) |
| `public/` | The client: `index.html`, `js/client.js`, `js/account.js`, `css/main.css`, avatars and music |
| `tests/` | Engine and sign-in tests (`node --test`) |

Deployed to Azure App Service by the workflow in `.github/workflows/`.
