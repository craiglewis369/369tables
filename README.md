# 369 Tables

Public clients and tools for [369 Tables](https://369tables.app), a
play-money poker and games site.

## Clients

- [`clients/tty/`](clients/tty/) — a zero-dependency terminal (TTY)
  client: full-screen TUI plus line mode, with lobby, bank,
  Backgammon, Chess, Chess-Multi, Aggravation, Rolling Jokers,
  Dominoes, Solitaire, Blackjack, Stratego, players list, and
  direct messages. Requires Node.js 20+.

```bash
git clone https://github.com/craiglewis369/369tables.git
cd 369tables/clients/tty
node tty.cjs
```

Log in with your 369 Tables account. Nothing is contacted until you
submit the login form; a saved session cookie is restored on later
runs if present.

## License

MIT — see [LICENSE](LICENSE).
