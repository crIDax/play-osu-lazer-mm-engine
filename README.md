# play-osu-lazer-mm-engine

[![CI](https://github.com/crIDax/play-osu-lazer-mm-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/crIDax/play-osu-lazer-mm-engine/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6.svg)](tsconfig.base.json)

This repository contains the open-source **osu!lazer referee bot transport package** (`@lazer-mm/lazer-referee`) and its supporting osu! domain contracts (`@lazer-mm/domain`). Every osu! API v2 request, WebSocket chat message, and `RefereeHub` SignalR command for **[play-osu.PRO](https://lazer.play-osu.pro)** runs through this package.

> **Reviewing for osu! Tournament Committee or ppy?** Read the 1-page [**Audit Guide (`AUDIT.md`)**](AUDIT.md) for the compliance matrix, exact file/test links, and 1-minute local + optional live verification steps.

---

## What This Package Does

- **Official osu!lazer Referee Transport (1v1 & 4-Player FFA):** Creates locked `head_to_head` multiplayer rooms (`4` slots for 1v1, `7` slots for 4-player FFA: 4 players + referee + 2 spectator/guest slots for 2-player tiebreakers), manages seat reservations, sets playlist items and lazer mods (including FreeMod tiebreakers with subset `activePlayerOsuIds`), tracks live `Ready` state, reads server-authoritative scores, and closes finished rooms.
- **Transport-Enforced Rate Limits & Room Cap:**
  - [`outbound-message-limiter.ts`](packages/lazer-referee/src/lazer/outbound-message-limiter.ts) enforces a per-sender sliding window of `10 messages / 5 seconds` with priority queuing (`prompt > status > reminder > pm`), `429 Retry-After` backoff, and stale-message cancellation (`isFresh`).
  - [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts) enforces a hard transport cap of **at most `4` concurrent owned multiplayer rooms** (`DEFAULT_MAX_CONCURRENT_ROOMS = 4`).
- **Tournament Safety Primitives (`!panic` & Guarded `AbortMatch`):**
  - [`lazer/chat-commands.ts`](packages/lazer-referee/src/lazer/chat-commands.ts) provides the pure lobby chat command parser (`!invite`, `!ban`/`!pick`/`!map`/bare map codes, and `!panic [reason]`) plus a 30-second per-lobby anti-spam cooldown (`createPanicCooldownGuard`).
  - Inside the production tournament orchestrator, `!panic` freezes timers and hands control to a live human referee without calling `AbortMatch`; controlled 4-player FFA lobbies use `readyTimeoutPolicy: 'pause_for_referee'` ([`roc-ffa-schema.ts`](packages/domain/src/tournament/roc-ffa-schema.ts)).
  - In [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts), `AbortMatch` is only ever reachable through explicit referee remake (`abortForRemake`) or proven one-sided start cancellation (`cancelStart`).
- **Read-Only Qualifier Playlist Reader:** [`osu/multiplayer-reader.ts`](packages/lazer-referee/src/osu/multiplayer-reader.ts) reads scores from official osu!lazer multiplayer qualifier playlist rooms via official `GET`-only REST endpoints (never creates, modifies, or writes to qualifier rooms).
- **All Four osu! Game Modes:** Supports **osu!**, **osu!taiko**, **osu!catch**, and **osu!mania** (**4K** and **7K** ladders) with strict mod and settings validation.
- **Reproducible Offline & Optional Live Verification:** Runs 480+ unit tests and a 5-scenario local dry-run with zero tokens, plus an optional [`examples/live-verify.ts`](examples/live-verify.ts) CLI for auditors testing with their own OAuth token.

---

## Match & Tournament Lifecycles

### 1v1 Matchmaking & Tournament Bracket Matches

```mermaid
flowchart LR
    Q[Queue / Schedule] --> C[Accept / Check-In]
    C --> R[Create 4-Slot Room & Invite]
    R --> BP[Roll · Ban / Pick]
    BP --> P[Ready & Live Scores]
    P --> BP
    P --> E[Settle Result & Close Room]
    BP -. "!panic" .-> H[Pause & Human Referee Handover]
    P -. "!panic" .-> H
```

### 4-Player FFA Tournament Lobbies (Under Human Referee Supervision)

```mermaid
flowchart LR
    S[Referee Starts FFA Lobby] --> R[Create 7-Slot Room & Invite 4 Players]
    R --> PK[Snake Draft Pick · Chat or Console]
    PK --> RD[Apply Map & Wait Ready]
    RD --> PL[Start & Read Authoritative Scores]
    PL --> PK
    PL --> TB[Optional FreeMod Tiebreaker]
    PL --> CL[Record Top-2 Qualifiers & Close Room]
    RD -. "Ready timeout / !panic" .-> H[Pause & Alert Human Referee]
    PL -. "!panic / TB tie" .-> H
```

---

## When the Bot Contacts You

The referee account sends messages only after a player acts on [play-osu.PRO](https://lazer.play-osu.pro) or joins a tournament lobby scheduled by tournament staff. Read the public [Rules](https://lazer.play-osu.pro/en/rules) and [Privacy Policy](https://lazer.play-osu.pro/en/privacy) for details.

- **Private Messages (PMs):**
  - **Match found notification:** When a player signs in with osu! and clicks **Join queue** on the website, the site warns that the bot sends an in-game notification when a match is found. The engine sends one PM to each paired player when their match enters confirmation.
  - **Command replies:** During an active match or FFA lobby, the bot replies directly to player commands (such as `!invite` to resend a room invitation).
- **Multiplayer Room Chat:** The bot sends roll prompts, ban and pick prompts, `Ready` reminders, `!panic` handover confirmations, map results, standings, and room-closure notices only inside multiplayer rooms owned for that match or tournament lobby.
- **Nowhere else:** The bot never sends unsolicited PMs, never posts in public osu! channels (`#osu`, `#lobby`, and others), and never contacts players outside an active queue, match, or scheduled tournament lobby.

---

## osu!lazer API and Rate-Limit Compliance

This package follows osu! Terms of Service and API limits:

- **Official API and SignalR only:** Communicates exclusively with official `osu.ppy.sh` API v2 endpoints ([`osu/api.ts`](packages/lazer-referee/src/osu/api.ts), [`osu/auth.ts`](packages/lazer-referee/src/osu/auth.ts), [`osu/multiplayer-reader.ts`](packages/lazer-referee/src/osu/multiplayer-reader.ts)) and official `osu!lazer` multiplayer SignalR/WebSocket endpoints ([`lazer/hub-session.ts`](packages/lazer-referee/src/lazer/hub-session.ts), [`lazer/chat-session.ts`](packages/lazer-referee/src/lazer/chat-session.ts), [`lazer/rest.ts`](packages/lazer-referee/src/lazer/rest.ts)).
- **Per-sender message rate limiter:** [`outbound-message-limiter.ts`](packages/lazer-referee/src/lazer/outbound-message-limiter.ts) enforces `10 messages / 5 seconds` per sender with `429 Too Many Requests` backoff and `isFresh` expiry checks.
- **Concurrent room cap:** [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts) enforces `DEFAULT_MAX_CONCURRENT_ROOMS = 4` active owned multiplayer rooms across all 1v1 and FFA lobbies combined.
- **No third-party beatmap mirrors or scraping:** Beatmap metadata comes solely from official osu! APIs paced through [`pacer/index.ts`](packages/lazer-referee/src/pacer/index.ts).
- **No automated gameplay:** The bot acts strictly as a multiplayer room referee.

---

## Repository Layout

| Path | Description |
| --- | --- |
| [`AUDIT.md`](AUDIT.md) | 1-page audit guide mapping compliance claims to exact source files and tests |
| [`packages/lazer-referee`](packages/lazer-referee) | Production osu!lazer referee package: OAuth2, osu! API v2, read-only qualifier playlist reader, SignalR `RefereeHub`, WebSocket chat, `!panic` parser & cooldown guard, `outbound-message-limiter`, 2–4 player room/seat/playlist logic, and unit tests |
| [`packages/domain`](packages/domain) | Minimal shared TypeScript types, Zod schemas, mode/pool validation, osu!lazer mod catalog, and pure 4-player ROC FFA state reducer (`roc-ffa.ts`) |
| [`examples/dry-run.ts`](examples/dry-run.ts) | Zero-config local verification running 1v1, `!panic` cooldown, 4-player FFA, read-only qualifier reader, rate-limiter burst, and 4-room cap scenarios in memory |
| [`examples/live-verify.ts`](examples/live-verify.ts) | Optional manual CLI for auditors with their own OAuth token (read-only `--room <id>` check by default; opt-in `--create-room --confirm` room smoke test) |

---

## Quick Start

Install **Node.js 22+** and **pnpm 10** (`corepack enable`). Then install dependencies:

```bash
pnpm install --frozen-lockfile
```

### Run lint, typecheck, unit tests, and local dry-run (no tokens or `.env` required)

```bash
pnpm lint:ci
pnpm test
pnpm dry-run
```

### Optional: manual live verification with your own OAuth credentials

Copy `.env.example` to `.env` (loaded automatically on Linux, macOS, and Windows PowerShell):

```bash
# 1. Read-only qualifier playlist check (GET-only, zero mutations;
#    works with standard OSU_CLIENT_ID + OSU_CLIENT_SECRET or OSU_ACCESS_TOKEN):
pnpm live-verify -- --room <roomId>

# 2. Opt-in live osu!lazer test room (creates and immediately closes 1 room;
#    requires a referee/bot OSU_ACCESS_TOKEN with `multiplayer.write_manage`):
pnpm live-verify -- --create-room --confirm
```

---

## License

This project uses the **GNU Affero General Public License v3.0 (AGPL-3.0)**. Read [LICENSE](LICENSE) for the full text.

## Third-Party Notices

- **`packages/domain/src/mods/catalog.json`** is generated from `apl-ref-tournament-runner` (Copyright © 2026 applearon, **MIT License**). The repository keeps the upstream MIT license in [`packages/domain/src/mods/LICENSE-apl-ref.txt`](packages/domain/src/mods/LICENSE-apl-ref.txt) and the attribution notice in [`packages/domain/src/mods/NOTICE.md`](packages/domain/src/mods/NOTICE.md).
