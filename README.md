# play-osu-lazer-mm-engine

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933.svg)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6.svg)](tsconfig.base.json)

This repository contains the open-source **osu!lazer referee bot package** (`@lazer-mm/lazer-referee`) and its supporting osu! domain contracts (`@lazer-mm/domain`). It runs in production inside the automated 1v1 matchmaking engine for **[play-osu.PRO](https://lazer.play-osu.pro)**.

---

## What This Package Does

- **Official osu!lazer Referee Transport:** Creates multiplayer rooms, manages seat reservations and spectator slots, sets playlist items and lazer mods, tracks live `Ready` state, reads server-authoritative scores, and closes finished rooms.
- **All Four osu! Game Modes:** Supports **osu!**, **osu!taiko**, **osu!catch**, and **osu!mania** (**4K** and **7K** ladders) with strict mod and settings validation.
- **Official osu! API v2 and OAuth2 Client:** Handles OAuth2 token refresh, atomic token caching, paced beatmap metadata lookups, and rank reads.
- **Per-Sender Outbound Rate Limiter:** Enforces a sliding window of `10 messages / 5 seconds` per sender with priority queuing, `429 Too Many Requests` backoff, and stale-message cancellation.
- **Standalone Test Suite and Local Dry-Run:** Runs 14 test suites (304 unit tests) and an in-memory room lifecycle dry-run with no database, no `.env`, and no external tokens.

---

## Match Lifecycle

```mermaid
flowchart LR
    Q[Queue & Pair] --> C[Accept · 60s]
    C --> R[Create lazer Room & Invite]
    R --> BP[Roll · Ban / Pick]
    BP --> P[Ready & Live Scores]
    P --> BP
    P --> E[Settle Result & Close Room]
```

---

## When the Bot Contacts You

The referee account sends messages only after a player acts on [play-osu.PRO](https://lazer.play-osu.pro). Read the public [Rules and How to Play](https://lazer.play-osu.pro/en/rules) for the full match flow.

- **Private Messages (PMs):**
  - **Match found notification:** When a player signs in with osu! and clicks **Join queue** on the website, the site warns that the bot sends an in-game notification when a match is found. The engine sends one PM to each paired player when their match enters confirmation.
  - **Command replies:** During an active match, the bot replies directly to player commands (such as `!invite` to resend a room invitation).
- **Multiplayer Room Chat:** The bot sends roll prompts, ban and pick prompts, `Ready` reminders, map results, and room-closure notices. It sends these messages only inside multiplayer rooms that the referee account owns for that match.
- **Nowhere else:** The bot never sends unsolicited PMs. It never posts in public osu! channels (`#osu`, `#lobby`, and others). It never contacts players outside an active queue or match.

---

## osu!lazer API and Rate-Limit Compliance

This package follows osu! Terms of Service and API limits:

- **Official API and SignalR only:** The bot communicates only with official `osu.ppy.sh` API v2 endpoints ([`osu/api.ts`](packages/lazer-referee/src/osu/api.ts), [`osu/auth.ts`](packages/lazer-referee/src/osu/auth.ts)) and official `osu!lazer` multiplayer SignalR hubs ([`lazer/hub-session.ts`](packages/lazer-referee/src/lazer/hub-session.ts), [`lazer/chat-session.ts`](packages/lazer-referee/src/lazer/chat-session.ts), [`lazer/rest.ts`](packages/lazer-referee/src/lazer/rest.ts)).
- **Per-sender message rate limiter:** [`outbound-message-limiter.ts`](packages/lazer-referee/src/lazer/outbound-message-limiter.ts) enforces a sliding window of `10 messages / 5 seconds` for each sender. It schedules messages by priority (`prompt > status > reminder > pm`) and applies `429 Too Many Requests` backoff. Before it sends a deferred message, the limiter runs `isFresh` and skips expired reminders.
- **No third-party beatmap mirrors or scraping:** The client reads beatmap metadata from official osu! APIs and paces batch requests through [`pacer/index.ts`](packages/lazer-referee/src/pacer/index.ts).
- **No automated gameplay:** The bot acts only as a multiplayer room referee. It creates rooms, invites players, sets playlist items and mods, reads live scores, and closes rooms.
- **Safe failure handling:**
  - If a `Match found!` PM fails to deliver, the engine logs the error and does not pause the match. Players can still accept the match on the web arena.
  - If an active multiplayer room encounters broken chat, failed invitations, outsiders, or stale hub state, the engine pauses the match without unfair penalties and runs recovery.

---

## Repository Layout

| Path | Description |
| --- | --- |
| [`packages/lazer-referee`](packages/lazer-referee) | Production osu!lazer referee package: OAuth2, osu! API v2, SignalR `RefereeHub`, WebSocket chat, `outbound-message-limiter`, room/seat/playlist logic, and unit tests |
| [`packages/domain`](packages/domain) | Minimal shared TypeScript types, Zod schemas, mode/pool validation, and the osu!lazer mod catalog used by `lazer-referee` |
| [`examples/dry-run.ts`](examples/dry-run.ts) | Zero-config local dry-run that executes room creation, playlist planning, rate-limited messaging, and room closure in memory |

---

## Quick Start

Install **Node.js 24+** and **pnpm 10** (`corepack enable`). Then install dependencies:

```bash
pnpm install
```

### Run unit tests (no database or `.env` required)

```bash
pnpm test
```

### Run the local `dry-run` demo

```bash
pnpm dry-run
```

### Lint and typecheck

```bash
pnpm lint:ci
```

---

## License

This project uses the **GNU Affero General Public License v3.0 (AGPL-3.0)**. Read [LICENSE](LICENSE) for the full text.

## Third-Party Notices

- **`packages/domain/src/mods/catalog.json`** is generated from `apl-ref-tournament-runner` (Copyright © 2026 applearon, **MIT License**). The repository keeps the upstream MIT license in [`packages/domain/src/mods/LICENSE-apl-ref.txt`](packages/domain/src/mods/LICENSE-apl-ref.txt) and the attribution notice in [`packages/domain/src/mods/NOTICE.md`](packages/domain/src/mods/NOTICE.md).
