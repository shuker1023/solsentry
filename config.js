/* SolSentry configuration.
 * No secrets here. The optional CoinGecko API key is entered in the app's
 * settings panel and stored only in the visitor's browser localStorage.
 * If you run a self-hosted copy, you may change the endpoints below.
 *
 * Two CoinGecko bases exist:
 * - Demo keys use the public base with the x-cg-demo-api-key header.
 * - Pro / Analyst keys (including the free hackathon Analyst key) use
 *   https://pro-api.coingecko.com/api/v3 with the x-cg-pro-api-key header.
 *   A Pro key sent to the public base is rejected (error 10010).
 * The app picks the base + header from the key type chosen in settings. */
window.SOLSENTRY_CONFIG = {
  // Public CoinGecko API base (no key, or Demo key).
  coingeckoBase: "https://api.coingecko.com/api/v3",
  // Pro API base (Pro / Analyst keys, including the hackathon Analyst key).
  coingeckoProBase: "https://pro-api.coingecko.com/api/v3",
  // Public Solana RPC (no key required).
  solanaRpc: "https://api.mainnet-beta.solana.com",
  // Default scan interval (ms). The UI can change this at runtime.
  scanIntervalMs: 90000,
  // Deep-checks (full market + on-chain verification) per scan cycle.
  deepPerCycle: 2,
  // How long a published score stays "fresh" before it is marked stale.
  staleAfterMs: 600000
};
