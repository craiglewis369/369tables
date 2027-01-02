# 369 Tables TTY client

A zero-dependency terminal client for
[369 Tables](https://369tables.app). Full-screen TUI plus a line
mode, with lobby, players list, direct messages, bank, and games:
Backgammon (including the doubling cube), Chess, Chess-Multi,
Aggravation, Rolling Jokers, Dominoes, Solitaire, Blackjack, and
Stratego.

This is a functioning prototype (v0.1.0) for public testing.

## Requirements

- Node.js 20 or newer. No packages to install, no build step.

## Run

```bash
git clone https://github.com/craiglewis369/369tables.git
cd 369tables/clients/tty
node tty.cjs
```

The client defaults to `https://369tables.app`. On boot it only
restores a saved session cookie if one exists; nothing is contacted
until you submit the login form. Log in with your existing
369 Tables account.

Options:

```bash
node tty.cjs --help        # all options, no network
node tty.cjs --line        # line mode instead of full-screen TUI
node tty.cjs --ascii       # ASCII-only rendering
node tty.cjs --server https://369tables.app
node tty.cjs --config-dir ~/.config/369tables-tty
```

Non-loopback servers must be HTTPS. A local development server can
be used over loopback HTTP, e.g. `--server http://127.0.0.1:3701`.
Some newer games may only be enabled against a local development
server while they are being finished; the client refuses those
actions cleanly instead of sending them.

## Keys

- `?` or `F1` — help
- `p` — players
- `d` or `m` — direct messages
- `b` — Backgammon practice (cube off); `B` — bank
- `f`/`F` — fixed-cube Backgammon create / buy-in tables
- In Backgammon: full-screen panels around the colored board,
  with player headers and chat strip; `v` cycles board views
  CHECKERS -> VALUES -> COUNTS. VALUES shows real denominations
  when the game provides them, and neutral X-/O- labels in
  free/practice games.
- `node preview-backgammon.cjs` — offline Backgammon board
  preview; no account, cookies, or network
- On cube tables: `d` opens the double preview, `y`/Enter sends
  the exact quote, `n`/Esc cancels; `a`/`x` accept/decline when
  a cube decision is yours to answer
- `c` — Chess; `M` — Chess-Multi
- `g` — Aggravation; `j` — Rolling Jokers; `D` — Dominoes
- `o` — Solitaire; `x` — Blackjack; `s` — Stratego
- `t` — theme
- `F2` — log out (revokes the session)
- `F3` or `Ctrl+C` — quit, keeping the session for next run
- `q` — quit on non-input screens (types `q` in login fields)

In DM compose, `Esc` cancels composing and keeps your draft; a
second `Esc` navigates back. Messages are limited to 4000
characters, and drafts are kept if a send is refused.

Note: quitting keeps your server session alive for the next run.
Accounts are capped at 8 sessions; use `F2` to revoke one.

## Known limitations

- Multi-line direct messages currently display flattened to one
  truncated line in the DM thread view. Delivery works; rendering
  of line breaks in received DMs does not yet.
- Bowling, Pool, Craps, Poker, and Puzzles are not in the TTY
  client yet.

## Tests

```bash
npm test
```

Unit tests only; they run offline.

## License

MIT — see the repository [LICENSE](../../LICENSE).
