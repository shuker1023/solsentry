# SolSentry — Autonomous Solana New-Token Risk Agent

**SolSentry** is an autonomous agent that watches Solana's long tail and scores
new-token risk — live, on-chain, in public. It was built 2–14 December 2026 for
the **CoinGecko × Superteam Long Tail hackathon, AI Agents track**.

The problem: every day, new tokens appear on Solana and most people only find
out about them after the price has already moved — or rugged. SolSentry scans
the long tail continuously, verifies each token on-chain, and publishes a
transparent 0–100 risk score with a full reasoning trace, so anyone can see
*why* a token scored the way it did.

The agent never trades, never holds funds and never asks for a wallet. Its
actions are: **discover → fetch → verify on-chain → score → publish**. Every
action is written to a live action log on the page.

## Live demo

Deploy this repo to GitHub Pages (see below) and open the site. The agent
starts scanning immediately — no setup, no key, no account.

## How CoinGecko API is used

CoinGecko API is the required data layer and the only source of market data.
Without a key, all calls go to the public `api.coingecko.com/api/v3` base.
With a key, the app picks the base and header from the key type chosen in
settings: Demo keys use the public base with the `x-cg-demo-api-key` header;
Pro / Analyst keys (including the free hackathon Analyst key) use
`pro-api.coingecko.com/api/v3` with the `x-cg-pro-api-key` header. A Pro key
sent to the public base is rejected (error 10010). No key is required to run
the app.

| Endpoint | Used for |
|---|---|
| `GET /search/trending` | Trending coins — one discovery source per cycle |
| `GET /coins/markets?category=solana-ecosystem&order=market_cap_asc` | Small-cap long-tail candidates |
| `GET /coins/markets?category=solana-ecosystem&order=volume_desc` | Most active Solana-ecosystem tokens |
| `GET /coins/{id}` | Full market data + the token's Solana contract address (`platforms.solana`) |

Rate discipline: without a key the agent spaces CoinGecko calls at least 6 s
apart and does at most ~4 market calls per 90 s cycle; with a key the gap is
1.2 s. On HTTP 429 it reads `Retry-After`, backs off, and says so in the log
instead of retrying blindly. Nothing is cached as "data" — only the agent's
own published scores are kept in the browser's local storage, with timestamps.

## How Solana is used

Once CoinGecko gives a token's Solana mint address, the agent verifies it
directly against public Solana RPC (`https://api.mainnet-beta.solana.com`):

| RPC method | Used for |
|---|---|
| `getAccountInfo` (mint) | Mint authority live/revoked, freeze authority live/revoked (parsed from the SPL Token / Token-2022 mint layout) |
| `getTokenLargestAccounts` | Top-10 holder concentration (share of total supply) |
| `getTokenSupply` | Total supply, used as the denominator for concentration |

If an on-chain check fails, the score is published as **PARTIAL DATA** and the
missing factor contributes 0 points — a failed check is never presented as
"safe".

## How the agent acts

1. **Discover** — each cycle (default 90 s) it pulls trending + small-cap +
   high-volume Solana candidates from CoinGecko and ranks them by volatility,
   volume and market cap.
2. **Fetch** — it takes the top candidates and fetches full market data.
3. **Verify** — it checks mint/freeze authority, holder concentration and
   supply on-chain.
4. **Score** — it computes a 0–100 risk score from the live numbers. The
   rubric is in the page (and below); every factor, observed value and point
   contribution is shown on the card.
5. **Publish** — the score goes to the live feed and the action is written to
   the public action log. Scores are kept for the session in local storage so
   a visitor sees recent history immediately.

### Scoring rubric (risk points, higher = riskier)

| Factor | Condition | Points |
|---|---|---|
| Mint authority | Still live (supply can be inflated) | +25 |
| Freeze authority | Still live (accounts can be frozen) | +10 |
| Holder concentration | Top-10 > 70% / 50–70% / 30–50% | +20 / +14 / +8 |
| Market cap | < $100k / $100k–$1M / $1M–$10M | +12 / +8 / +3 |
| 24h move | |change| ≥ 100% / 50–100% / 25–50% | +12 / +8 / +4 |
| Liquidity | 24h volume / market cap < 0.02 | +8 |
| ATH drawdown | More than 95% below all-time high | +5 |
| Supply overhang | Circulating < 10% of total supply | +5 |

Verdicts: 0–24 Low · 25–49 Moderate · 50–74 High · 75–100 Extreme.

## Run it locally

```bash
# any static server works, e.g.
python3 -m http.server 8000
# open http://localhost:8000
```

No build step, no dependencies. `index.html` + `app.js` + `styles.css` +
`config.js` is the whole app. Open with `?autostart=0` to load the UI paused
(useful for inspecting it or recording the demo video) — press "Run scan now"
to start the agent.

## Deploy (GitHub Pages)

1. Push this repo to GitHub (public).
2. Repo → **Settings → Pages** → Source: **Deploy from a branch** → branch
   `main`, folder `/ (root)`.
3. Open `https://<your-username>.github.io/<repo>/`. The agent starts
   scanning on first load.

## Optional: CoinGecko API key

The app works without a key. A key raises the rate limit and is entered in
the app's **CoinGecko API key…** panel — it is stored only in your browser's
local storage and sent only to CoinGecko. **Never commit a key.**
`.env.example` documents the settings for a self-hosted copy.

Two key types exist, and they use different bases — pick the right one in the
panel:

| Key type | Base URL | Header |
|---|---|---|
| Demo key | `https://api.coingecko.com/api/v3` | `x-cg-demo-api-key` |
| Pro / Analyst key (incl. the free hackathon Analyst key) | `https://pro-api.coingecko.com/api/v3` | `x-cg-pro-api-key` |

A Pro key sent to the public base is rejected (error 10010). The hackathon
Analyst key is a Pro key: 500 requests/min and 500,000 calls/month. At the
default 90 s cycle the agent makes ~5 CoinGecko calls per cycle (~4,800/day
if left running around the clock), comfortably inside the Analyst quota.
A Demo key (10,000 calls/month) would last only ~2 days at that pace — with
a Demo key, set the scan interval to 5 minutes and keep the public demo
keyless if you want it to run all day.

## Screenshots

![Live risk feed](docs/screenshots/feed.png)
![Agent console and action log](docs/screenshots/console.png)

## Attribution

Market data by [CoinGecko API](https://www.coingecko.com/en/api).
On-chain data via public Solana RPC. Token pages link out to CoinGecko and
Solscan.

## Disclaimer

SolSentry never holds or moves funds. Risk scores are automated estimates
computed from public data — not investment advice. A low score does not mean
a token is safe. Do your own research.
