# Audit Guide (osu! Tournament Committee & ppy)

This document maps every operational and safety guarantee of the **play-osu.PRO** osu!lazer referee bot to the exact source files, architecture diagrams, failure-handling rules, and unit tests in this repository, and shows how to verify them locally in under a minute.

---

## 1. Architecture & Exact Official Endpoints

Every outbound request to osu! infrastructure passes through `@lazer-mm/lazer-referee` and targets **only** four official `ppy.sh` endpoints:

```mermaid
flowchart TB
    subgraph Orchestrator["play-osu.PRO Engine (Match / Tournament Orchestrator)"]
        M[1v1 Match & Tournament Lifecycle]
        F[4-Player FFA Supervised Runner]
        Q[Qualifier Score Sync]
    end

    subgraph OpenSource["@lazer-mm/lazer-referee (This Repository)"]
        AUTH["osu/auth.ts<br/>Atomic OAuth2 cache (0600)<br/>Shared refresh lock"]
        LIM["outbound-message-limiter.ts<br/>&lt;= 10 msg / 5s per sender<br/>Priority queue + 429 backoff + isFresh"]
        CAP["live-lazer.ts<br/>maxConcurrentRooms &lt;= 4<br/>Guarded AbortMatch + Seat Lock"]
        PACER["pacer/index.ts and multiplayer-reader.ts<br/>1 request / 1.05s pagination<br/>Strictly GET-only"]
        CMD["chat-commands.ts<br/>!invite / !ban / !pick / !map / !panic<br/>30s per-lobby anti-spam cooldown"]
    end

    subgraph Official["Official osu! Infrastructure (ppy.sh)"]
        O1["POST osu.ppy.sh/oauth/token"]
        O2["osu.ppy.sh/api/v2"]
        O3["wss://notify.ppy.sh"]
        O4["spectator.ppy.sh/referee (SignalR)"]
    end

    M --> CAP
    F --> CAP
    M --> CMD
    F --> CMD
    Q --> PACER
    CAP --> LIM
    AUTH --> O1
    LIM --> O2
    PACER --> O2
    CAP --> O3
    CAP --> O4
```

- **Zero third-party beatmap mirrors or scrapers.**
- **Zero automated gameplay.**
- **Zero public chat channels (`#osu`, `#lobby`, etc.) and zero unsolicited PMs.**

---

## 2. `!panic` & Human Referee Handover Flow

Tournament lobbies (both 1v1 and 4-player FFA) operate under **live human referee supervision**:

```mermaid
sequenceDiagram
    participant P as Seated Player
    participant WS as osu! Chat WebSocket
    participant CMD as chat-commands.ts
    participant ENG as Tournament Orchestrator
    participant REF as Human Referee (Admin Console)

    P->>WS: "!panic opponent disconnected"
    WS->>CMD: parseLobbyChatCommand(text)
    CMD-->>ENG: { type: "panic", reason: "opponent disconnected" }
    Note over ENG: Rejects outsiders/spectators;<br/>accepts seated players only.
    ENG->>ENG: Freeze timers & mark lobby "attention"<br/>(NEVER calls AbortMatch automatically)
    ENG->>CMD: panicCooldownGuard.allow(lobbyId, now)
    alt First !panic in 30s window
        ENG->>WS: "[Referee] Lobby paused (!panic). Human referee notified."
    else Repeat within 30s
        Note over ENG: Suppressed by 30s anti-spam cooldown
    end
    ENG->>REF: Alert supervising referee + log incident
    REF->>ENG: Inspect lobby -> Resume / Explicit Remake (abortForRemake) / Void map / Close
```

---

## 3. Room Seat Layout (1v1 vs. 4-Player FFA)

[`seats.ts`](packages/lazer-referee/src/lazer/seats.ts) locks room slots (`SetLockState`) and enforces deterministic seating before `StartMatch` ([`validateStartRoster`](packages/lazer-referee/src/lazer/live-lazer.ts)):

```mermaid
flowchart LR
    subgraph L1["1v1 Lobby (4 base slots)"]
        direction TB
        S0["Slot 0: Player 1"]
        S1["Slot 1: Player 2"]
        S2["Slot 2: Bot Referee"]
        S3["Slot 3: Streamer / Guest (optional)"]
    end

    subgraph L2["4-Player FFA Lobby (7 slots: 4 players + ref + 2 spectators)"]
        direction TB
        F0["Slots 0..3: Players 1..4"]
        F4["Slot 4: Bot Referee"]
        F5["Slots 5..6: Spectators / Non-TB Players"]
    end
```

- Additional allow-listed streamers expand room slots dynamically up to `MAX_ROOM_SEATS = 16` without displacing player slots; for 4-player FFA, production configures `streamerSeats: 2` (`7` slots total) so two non-playing players can spectate a 2-player tiebreaker without blocking `StartMatch`.
- For FreeMod tiebreakers involving a subset of players in 4-player FFA, `TransportMatch.activePlayerOsuIds` restricts `StartMatch` readiness validation strictly to the tied players while seating non-active players in spectator slots (`spectatingPlayerIds`).
- When a player or external room owner leaves a locked room, `seats.ts` and `hasAbsentLockedSlot` preserve authorized absent seats or safely unlock/clear stale spectator slots before re-locking.

---

## 4. Fast Reproducible Verification (No Tokens Required)

Requirements: **Node.js 22+** (tested on Node 22 & 24 in GitHub Actions CI) and **pnpm 10**.

```bash
pnpm install --frozen-lockfile
pnpm lint:ci
pnpm test
pnpm dry-run
```

`pnpm dry-run` executes five self-contained verification scenarios in memory:

1. **1v1 lobby lifecycle & `!panic` guard:** 4-slot room creation, invites, `!panic [reason]` parsing, and 30-second per-lobby anti-spam cooldown.
2. **4-player FFA lobby lifecycle:** 7-slot room (`4 players + referee + 2 spectator/guest slots`), snake-draft map pick, score recording with DNF handling, and room closure.
3. **Read-only qualifier playlist reader:** verifies strictly `GET`-only calls against `/rooms/:id` and `/rooms/:id/playlist/:itemId/scores`.
4. **Per-sender outbound message rate limiter:** enqueues a 12-message burst + 1 stale reminder and verifies `10 messages / 5 seconds` sliding-window throttling and stale reminder cancellation (`isFresh`).
5. **Concurrent owned room cap:** opens 4 rooms and verifies that a 5th concurrent room is rejected until an existing room closes.

---

## 5. Optional Live Verification Against Official `osu.ppy.sh`

Copy `.env.example` to `.env` (automatically loaded by `pnpm live-verify` on Linux, macOS, and Windows PowerShell).

### A. Read-only qualifier playlist check (zero mutations — works with ANY osu! OAuth app)

Create a standard OAuth app in your osu! account settings, put `OSU_CLIENT_ID` and `OSU_CLIENT_SECRET` in `.env` (or set `OSU_ACCESS_TOKEN`), and run:

```bash
pnpm live-verify -- --room <roomId>
```

Exchanges a `client_credentials` (`scope: public`) token if no user token is set, then reads `/api/v2/rooms/:id` and `/api/v2/rooms/:id/playlist/:itemId/scores` via [`createOsuMultiplayerReader`](packages/lazer-referee/src/osu/multiplayer-reader.ts). Performs **0 mutations**.

### B. Opt-in live room smoke test (requires a referee/bot OAuth token)

> **Note on osu!lazer scopes:** Standard user-created OAuth apps cannot request `multiplayer.write_manage`. This optional step is intended for ppy / TComm reviewers holding an approved referee/bot token (`OSU_ACCESS_TOKEN` in `.env`).

```bash
pnpm live-verify -- --create-room --confirm
```

Connects to `https://spectator.ppy.sh/referee` via [`createLiveLazer`](packages/lazer-referee/src/lazer/live-lazer.ts), creates one 4-slot test room (`play-osu.PRO: Audit Smoke Test`), sends one rate-limited message inside that room, and closes the room in a `finally` block.

---

## 6. Failure Modes & Recovery Matrix

| Failure / Edge Case | Exact Behavior | Source & Test |
| --- | --- | --- |
| **Player selects wrong mods / settings (incl. FreeMod)** | `validateStart` checks every active player via `readPlayerReadiness` + `settingsMismatch`. Refuses to send `StartMatch` (`StartNotSentError`). | [`player-readiness.ts`](packages/lazer-referee/src/lazer/player-readiness.ts), [`settings-mismatch.ts`](packages/domain/src/mods/settings-mismatch.ts) |
| **One-sided / partial start (player drops Ready at countdown)** | `live-lazer` emits `start-ready-lost` when an active player drops `Ready` during countdown. `cancelStart` verifies server evidence + connection generation and invokes `AbortMatch` **only** when a strict subset of active players entered play while another active player failed to load (`activeStartPlayers(evidence).one`). Never aborts a full live map (2/2 in 1v1 or all active players in FFA). | [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts) |
| **Outsider enters room or wrong slot** | `validateStartRoster` blocks `StartMatch`; `moveSeats` keeps slots locked and checks allow-listed streamers only. | [`seats.ts`](packages/lazer-referee/src/lazer/seats.ts), [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts) |
| **Ready timeout in controlled 4-player FFA** | Policy `readyTimeoutPolicy: 'pause_for_referee'` pauses lobby and alerts the human referee rather than auto-assigning a DNF. | [`roc-ffa-schema.ts`](packages/domain/src/tournament/roc-ffa-schema.ts) |
| **Player sends `!panic` (or spams `!panic`)** | Freezes timers, transitions to `attention`, notifies human referee without `AbortMatch`. 30-second per-lobby cooldown suppresses duplicate chat replies. | [`chat-commands.ts`](packages/lazer-referee/src/lazer/chat-commands.ts), [`chat-commands.test.ts`](packages/lazer-referee/src/lazer/test/chat-commands.test.ts) |
| **HTTP `429 Too Many Requests`** | `outbound-message-limiter` honors `Retry-After`, suspends the sender bucket, re-prioritizes queued messages (`prompt > status > reminder > pm`), and drops expired messages via `isFresh`. | [`outbound-message-limiter.ts`](packages/lazer-referee/src/lazer/outbound-message-limiter.ts), [`outbound-message-limiter.test.ts`](packages/lazer-referee/src/lazer/test/outbound-message-limiter.test.ts) |
| **SignalR / WebSocket disconnect** | Exponential backoff reconnect (`0s, 2s, 10s, 30s`), room inventory invalidation, `reattach` via `JoinRoom`, and connection generation guards prevent stale commands from acting on a new session. | [`hub-session.ts`](packages/lazer-referee/src/lazer/hub-session.ts), [`chat-session.ts`](packages/lazer-referee/src/lazer/chat-session.ts), [`hub-session.test.ts`](packages/lazer-referee/src/lazer/test/hub-session.test.ts) |
| **OAuth token expiry / concurrent refresh** | Refreshes 120s before JWT `exp`, coalesces concurrent callers into a single refresh request, writes cached token atomically (`0o600` temp file + `fsync` + `rename`), and scrubs tokens/secrets from error messages. | [`osu/auth.ts`](packages/lazer-referee/src/osu/auth.ts), [`osu/test/auth.test.ts`](packages/lazer-referee/src/osu/test/auth.test.ts) |
| **Qualifier API pagination & rate pacing** | `createOsuMultiplayerReader` paces cursor pages (`1050ms` delay), rejects duplicate users / mismatched room IDs / cursor loops, and executes `GET` requests only. | [`osu/multiplayer-reader.ts`](packages/lazer-referee/src/osu/multiplayer-reader.ts), [`osu/test/multiplayer-reader.test.ts`](packages/lazer-referee/src/osu/test/multiplayer-reader.test.ts) |

---

## 7. Compliance Matrix (Claim -> Code -> Test)

| Requirement | Enforced Behavior | Source File | Automated Test |
| --- | --- | --- | --- |
| **Official API & SignalR only** | `osu.ppy.sh`, `notify.ppy.sh`, `spectator.ppy.sh` only | [`osu/api.ts`](packages/lazer-referee/src/osu/api.ts), [`osu/auth.ts`](packages/lazer-referee/src/osu/auth.ts), [`lazer/hub-session.ts`](packages/lazer-referee/src/lazer/hub-session.ts) | [`api.test.ts`](packages/lazer-referee/src/osu/test/api.test.ts), [`auth.test.ts`](packages/lazer-referee/src/osu/test/auth.test.ts), [`hub-session.test.ts`](packages/lazer-referee/src/lazer/test/hub-session.test.ts) |
| **Per-sender chat rate limit (`<= 10 / 5s`)** | `OSU_MESSAGE_LIMIT = 10`, `OSU_MESSAGE_WINDOW_MS = 5000` | [`outbound-message-limiter.ts`](packages/lazer-referee/src/lazer/outbound-message-limiter.ts) | [`outbound-message-limiter.test.ts`](packages/lazer-referee/src/lazer/test/outbound-message-limiter.test.ts) |
| **Concurrent owned room cap (`<= 4`)** | `DEFAULT_MAX_CONCURRENT_ROOMS = 4` in `LiveLazerSession.create()` | [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts) | [`live-lazer-room-cap.test.ts`](packages/lazer-referee/src/lazer/test/live-lazer-room-cap.test.ts), [`fake-lazer.test.ts`](packages/lazer-referee/src/lazer/test/fake-lazer.test.ts) |
| **No blind `AbortMatch`** | Only explicit referee remake (`abortForRemake`) or proven one-sided start (`cancelStart`) | [`live-lazer.ts`](packages/lazer-referee/src/lazer/live-lazer.ts) | [`hub-session.test.ts`](packages/lazer-referee/src/lazer/test/hub-session.test.ts) |
| **`!panic [reason]` & 30s cooldown** | Pure parser + `createPanicCooldownGuard(30_000)` | [`chat-commands.ts`](packages/lazer-referee/src/lazer/chat-commands.ts) | [`chat-commands.test.ts`](packages/lazer-referee/src/lazer/test/chat-commands.test.ts) |
| **4-player FFA seat layout & rules** | 2–4 players, 7-slot FFA (`streamerSeats: 2`), `activePlayerOsuIds` FreeMod TB, `spectatingPlayerIds`, pure ROC FFA reducer | [`seats.ts`](packages/lazer-referee/src/lazer/seats.ts), [`roc-ffa.ts`](packages/domain/src/tournament/roc-ffa.ts) | [`seats.test.ts`](packages/lazer-referee/src/lazer/test/seats.test.ts), [`roc-ffa.test.ts`](packages/domain/src/tournament/test/roc-ffa.test.ts) |
| **Read-only qualifier reader** | `GET`-only paginated reader with strict integrity checks | [`multiplayer-reader.ts`](packages/lazer-referee/src/osu/multiplayer-reader.ts) | [`multiplayer-reader.test.ts`](packages/lazer-referee/src/osu/test/multiplayer-reader.test.ts) |
| **Server-authoritative score/mod validation** | Validates required/allowed mods & settings against osu!lazer catalog | [`rest.ts`](packages/lazer-referee/src/lazer/rest.ts), [`settings-mismatch.ts`](packages/domain/src/mods/settings-mismatch.ts) | [`rest.test.ts`](packages/lazer-referee/src/lazer/test/rest.test.ts), [`settings-mismatch.test.ts`](packages/domain/src/mods/test/settings-mismatch.test.ts) |

---

## 8. Boundary Between This Open-Source Package and the Private Application

This repository contains the **complete osu! API v2, WebSocket chat, and `RefereeHub` SignalR transport layer** (`@lazer-mm/lazer-referee`) plus its shared osu! domain contracts (`@lazer-mm/domain`).

The private [play-osu.PRO](https://lazer.play-osu.pro) web application sits above this package and handles matchmaking queues, ELO ratings, tournament brackets, admin dashboards, and database persistence:

- **Authorization of lobby chat commands:** Only seated players of that match/lobby may trigger `!invite`, `!panic`, or their own turn's `!ban`/`!pick`; outsiders and spectators are ignored.
- **Website notices and privacy:** Public rules ([`lazer.play-osu.pro/en/rules`](https://lazer.play-osu.pro/en/rules)), privacy policy ([`lazer.play-osu.pro/en/privacy`](https://lazer.play-osu.pro/en/privacy)), non-affiliation disclaimer (`Not affiliated with or endorsed by osu! or ppy Pty Ltd`), and explicit queue PM warning are served by the website.

---

## 9. Complete Official API & SignalR Surface

Every network call made by `@lazer-mm/lazer-referee` is listed below:

| Protocol & Host | Endpoints / Methods | Purpose |
| --- | --- | --- |
| **OAuth2 (`https://osu.ppy.sh`)** | `POST /oauth/token` | Token refresh (and optional `client_credentials` in `live-verify --room`) |
| **REST Read (`https://osu.ppy.sh/api/v2`)** | `GET /me`, `GET /rooms/:id`, `GET /rooms/:id/events`, `GET /rooms/:id/playlist/:itemId/scores`, `GET /chat/channels/:id`, `GET /beatmaps`, `GET /beatmaps/:id`, `GET /users/:id/:mode`, `POST /beatmaps/:id/attributes` | Identity, room/history/qualifier reads, paced beatmap metadata & difficulty attributes |
| **REST Chat Write (`https://osu.ppy.sh/api/v2`)** | `POST /chat/channels/:id/messages`, `POST /chat/new` | Owned room chat & opt-in match/command PMs (always routed through `outbound-message-limiter`) |
| **WebSocket (`wss://notify.ppy.sh`)** | `chat.start` -> listens to `chat.message.new` & `logout` | Receives commands inside owned rooms and `!invite` PMs |
| **SignalR (`https://spectator.ppy.sh/referee`)** | `ListRooms`, `MakeRoom`, `JoinRoom`, `CloseRoom`, `ChangeRoomSettings`, `SetLockState`, `MoveUser`, `InvitePlayer`, `KickPlayer` *(only revoked/uninvited spectators while room is `Open`)*, `AddPlaylistItem`, `EditPlaylistItem`, `EditCurrentPlaylistItem`, `RemovePlaylistItem`, `StartMatch`, `StopMatchCountdown`, `AbortMatch` *(only guarded remake or proven one-sided start)* | Official osu!lazer multiplayer room refereeing |
