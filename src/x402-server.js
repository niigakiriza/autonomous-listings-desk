// x402-server.js
// Accountable Listings Desk, Phase 8: x402 paid memo endpoint.
// DRAFT, UNTESTED. Written 1 Dec 2026, without repo access (execution-risk
// notice on the repo clone). DO NOT copy into the repo until the Gas turn
// below runs: install the pinned deps, run the repo test suite, and verify
// the installed @x402 shapes against this file. Nothing in this file has
// been executed anywhere.
//
// What it does
//   GET /health                          config + escrow spendable (USD)
//   GET /memo?token=&handle=[&chain=]   paid by 0.01 test CCD via x402 v2
//                                         (native CCD, FIZZL facilitator)
//   GET /.well-known/agent-card.json    the published agent card, byte exact
//   GET /buy                            buyer page (human-driven /prepare flow)
//   POST /api/prepare                   same-origin proxy to facilitator /prepare
//   GET /payments                       last 50 issued memos (receipts)
//
// Money rules, in code, not just in prose
//   1. /memo validates token, handle and chain BEFORE the payment middleware
//      runs, so nobody can pay for a memo the desk cannot produce.
//   2. The validator also checks the Telegraph escrow balance before payment
//      (cached 60 s). If escrow is below $1.56 (the 6-call worst case) the
//      request gets 503, not a 402. Never take payment for a memo the desk
//      cannot fund.
//   3. If TELEGRAPH_PRIVATE_KEY is missing, /memo returns 503 for every
//      request. /health, /buy and the 402 shape still work, so the Render
//      URL can be verified before the key is set.
//   4. After payment, if runDesk throws, the handler answers 500 WITH the
//      settlement transaction hash, so the buyer keeps a receipt for a
//      payment that produced no memo.
//
// Buyer flow (the paid path)
//   The buyer page calls /prepare, the wallet sends the sponsor-signed
//   transaction, and the buyer pays with a submittedTransaction payload:
//   X-PAYMENT = base64url({ x402Version: 2, accepted, payload:
//   { submittedTransaction: { hash, ticket } } }).
//   The x402 v2 spec's PaymentPayload is { signedTransaction } only, so
//   submittedTransaction is a FIZZL extension. If the installed
//   paymentMiddleware rejects it, the Gas turn falls back to the manual
//   verify/settle handler sketched at the bottom of BUILD-RUNBOOK.md.
//
// Verified against, before writing
//   - FIZZL SPEC.md (facilitator /health, /supported, /prepare, /verify,
//     /settle, ticket, memo "x402:" + sha256(ticket), settle rules)
//   - x402 v2 advanced server README (paymentMiddleware, x402ResourceServer,
//     HTTPFacilitatorClient, ExactConcordiumScheme, onBeforeVerify,
//     onAfterSettle with ctx.result.transaction)
//   - repo src/desk.js + src/telegraph.js (plain reads): runDesk, loadEnv,
//     TelegraphClient, the 6-call cost model and its balance guard
//   - live facilitator /supported (1 Dec 2026): exact, ccd:4221332d..., 2
//
// NOT verified yet (Gas turn must check against the installed packages)
//   - ExactConcordiumScheme constructor takes no arguments
//   - register(network, scheme) and the onBeforeVerify / onAfterSettle /
//     onSettleFailure hook names and ctx shapes in @x402/concordium 2.32.0
//   - paymentMiddleware(routeTable, resourceServer) in @x402/express 2.32.0
//   - price "0.01 CCD" as a Money string is REJECTED by the installed
//     @x402/concordium 2.32.0 (no CCD default asset; USDR only). The server
//     uses an explicit AssetAmount { amount: "10000", asset: "CCD" } instead
//     (verified against the installed parsePrice + getDefaultAsset, 2 Dec 2026).
//   - the settlement result is reachable as ctx.result.transaction
//   - X-PAYMENT header name the middleware reads ("X-PAYMENT" per the spec)

import express from "express";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { runDesk } from "./desk.js";
import { loadEnv, TelegraphClient } from "./telegraph.js";

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- config ---
const NETWORK = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const FACILITATOR_URL =
  process.env.FACILITATOR_URL || "https://ccd-facilitator.fizzl.eu";
const PAY_TO =
  process.env.PAY_TO ||
  "3vnoVgNk65yhpMM811gwXf7AMzY8xF3CQqENK9j7k74doKALYJ";
// Human-readable price, shown by /health. The wire price is PRICE_AMOUNT
// below. The installed @x402/concordium 2.32.0 has NO CCD default asset
// (its table holds USDR only), so a Money string like "0.01 CCD" makes
// parsePrice throw "No CCD default asset configured for network ...".
// An explicit AssetAmount passes through unchanged: 10000 microCCD
// (CCD has 6 decimals) = 0.01 CCD, the facilitator docs example amount.
// Fixed 2 Dec 2026 against the installed parsePrice + getDefaultAsset.
const PRICE = "0.01 CCD";
const PRICE_AMOUNT = { amount: "10000", asset: "CCD" };
const PORT = Number(process.env.PORT || 3000);

// The desk needs its Sepolia key for Telegraph escrow and memo signing.
// On Render it comes from the dashboard env var, never from the repo.
// loadEnv() reads a local .env file; it is absent on Render, so process.env
// wins. A missing key does not crash the server: it only disables /memo.
const fileEnv = loadEnv();
const deskEnv = {
  ...fileEnv,
  ...(process.env.TELEGRAPH_PRIVATE_KEY
    ? { TELEGRAPH_PRIVATE_KEY: process.env.TELEGRAPH_PRIVATE_KEY }
    : {}),
};
const deskReady = Boolean(deskEnv.TELEGRAPH_PRIVATE_KEY);
if (!deskReady) {
  console.warn(
    "WARNING: TELEGRAPH_PRIVATE_KEY is not set. /memo answers 503 until it is set. /health, /buy and the 402 shape still work."
  );
}

// ------------------------------------------------------------ agent card ---
let cardBytes = null;
let cardHash = null;
const CARD_PATH = join(HERE, "..", ".well-known", "agent-card.json");
if (existsSync(CARD_PATH)) {
  cardBytes = readFileSync(CARD_PATH);
  cardHash = createHash("sha256").update(cardBytes).digest("hex");
  console.log(`agent card loaded: ${CARD_PATH} (${cardBytes.length} bytes, sha256 ${cardHash})`);
} else {
  console.warn(`WARNING: agent card not found at ${CARD_PATH}. The card route will 404 until the file is present.`);
}

// ------------------------------------------------- escrow balance (cached) ---
// runDesk refuses to run when escrow spendable is below $1.56. Checking the
// balance before payment means the desk never takes money for a memo it
// cannot fund. The check is cached for 60 s so /memo stays fast.
let escrowCache = { at: 0, usd: null, error: null };
async function escrowSpendableUsd() {
  const now = Date.now();
  if (now - escrowCache.at < 60_000 && escrowCache.usd !== null) return escrowCache.usd;
  try {
    const client = new TelegraphClient(deskEnv);
    const balances = await client.balances();
    escrowCache = { at: now, usd: balances.escrowSpendableUsd, error: null };
    return balances.escrowSpendableUsd;
  } catch (e) {
    escrowCache = { at: now, usd: null, error: String(e?.message ?? e) };
    return null;
  }
}

// ------------------------------------------------------- payment plumbing ---
let lastSettlement = null;
const recentPayments = [];

const facilitatorClient = new HTTPFacilitatorClient({ url: FACILITATOR_URL });
const resourceServer = new x402ResourceServer(facilitatorClient)
  .register(NETWORK, new ExactConcordiumScheme())
  .onBeforeVerify(async (ctx) => {
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "x402-before-verify" }));
  })
  .onAfterSettle(async (ctx) => {
    lastSettlement = {
      at: new Date().toISOString(),
      transaction: ctx?.result?.transaction ?? null,
      payer: ctx?.result?.payer ?? null,
    };
    console.log(JSON.stringify({ at: lastSettlement.at, event: "x402-settled", ...lastSettlement }));
  })
  .onSettleFailure(async (ctx) => {
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        event: "x402-settle-failure",
        error: String(ctx?.error ?? ctx?.result ?? ""),
      })
    );
  });

const app = express();
app.set("trust proxy", true);

// Buyer page assets (buy-memo.html, vendor.js, ethers.umd.min.js) live in
// buyer/. They are public static files; the paid route is /memo only.
app.use(express.static(join(HERE, "..", "buyer")));

// ------------------------------------------------------------ validation ---
// Runs BEFORE the payment middleware for /memo. Express runs app.get layers
// in registration order, so this validator runs first, then the payment
// middleware, then the handler. A request that cannot be fulfilled never
// reaches the 402, and no money is ever taken for it.
app.get("/memo", async (req, res, next) => {
  if (!deskReady) {
    return res.status(503).json({
      error: "desk_not_configured",
      message: "TELEGRAPH_PRIVATE_KEY is not set on the server. No payment is taken.",
    });
  }
  const token = req.query.token;
  const handle = req.query.handle;
  const chain = req.query.chain || "ethereum";
  if (!token || typeof token !== "string") {
    return res.status(400).json({
      error: "missing_token",
      message: "Pass ?token=<address>&handle=<xHandle>[&chain=ethereum].",
    });
  }
  try {
    ethers.getAddress(token);
  } catch {
    return res.status(400).json({ error: "bad_token", message: "token is not a valid address." });
  }
  if (!handle || typeof handle !== "string") {
    return res.status(400).json({
      error: "missing_handle",
      message: "A social handle is required for the social-bot check.",
    });
  }
  if (chain !== "ethereum" && chain !== "bsc") {
    return res.status(400).json({ error: "bad_chain", message: "chain must be ethereum or bsc." });
  }
  const escrow = await escrowSpendableUsd();
  if (escrow === null) {
    return res.status(503).json({
      error: "escrow_unavailable",
      message: "Could not verify the Telegraph escrow balance. No payment is taken.",
    });
  }
  if (escrow < 1.56) {
    return res.status(503).json({
      error: "escrow_low",
      message: `Telegraph escrow spendable is $${escrow.toFixed(2)}, below the $1.56 worst case. Fund the escrow first (node src/fund.js). No payment is taken.`,
    });
  }
  return next();
});

// ------------------------------------------------------------- 402 layer ---
app.use(
  paymentMiddleware(
    {
      "GET /memo": {
        accepts: { scheme: "exact", price: PRICE_AMOUNT, network: NETWORK, payTo: PAY_TO },
        description: "Signed listing risk memo for a token address.",
        mimeType: "application/json",
      },
    },
    resourceServer
  )
);

// ----------------------------------------------------------------- routes ---
app.get("/health", async (req, res) => {
  let escrow = null;
  if (deskReady) escrow = await escrowSpendableUsd();
  res.json({
    ok: true,
    service: "accountable-listings-desk/x402",
    network: NETWORK,
    payTo: PAY_TO,
    price: PRICE,
    facilitator: FACILITATOR_URL,
    desk_ready: deskReady,
    escrow_spendable_usd: escrow,
    card: cardBytes ? { bytes: cardBytes.length, sha256: cardHash } : null,
  });
});

app.get("/.well-known/agent-card.json", (req, res) => {
  if (!cardBytes) return res.status(404).json({ error: "card_not_found" });
  res.set("Content-Type", "application/json").send(cardBytes);
});

// Same-origin proxy to the facilitator /prepare endpoint. The buyer page
// calls this instead of the facilitator directly, so no CORS is involved.
// The server forwards the body unchanged and returns the answer unchanged.
// Nothing here is secret: the ticket is the buyer's own payment proof.
app.post("/api/prepare", express.json(), async (req, res) => {
  const { paymentRequirements, sender, resource } = req.body ?? {};
  if (!paymentRequirements || !sender) {
    return res.status(400).json({
      error: "bad_request",
      message: "Send { paymentRequirements, sender, resource? }.",
    });
  }
  try {
    const r = await fetch(`${FACILITATOR_URL}/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentRequirements, sender, resource }),
      signal: AbortSignal.timeout(30_000),
    });
    const d = await r.json().catch(() => ({}));
    return res.status(r.status).json(d);
  } catch (e) {
    return res.status(502).json({
      error: "facilitator_unreachable",
      message: String(e?.message ?? e),
    });
  }
});

app.get("/memo", async (req, res) => {
  const startedAt = Date.now();
  const token = req.query.token;
  const handle = req.query.handle;
  const chain = req.query.chain || "ethereum";

  // Settlement proof. Primary: the X-PAYMENT the buyer sent. For a
  // submittedTransaction payload it carries the on-chain transaction hash.
  // Fallback: the last settlement the middleware hook recorded.
  let settlement = null;
  const xPayment = req.get("X-PAYMENT") || req.get("x-payment");
  if (xPayment) {
    try {
      const decoded = JSON.parse(Buffer.from(xPayment, "base64url").toString("utf8"));
      const st = decoded?.payload?.submittedTransaction;
      if (st?.hash) {
        settlement = { transaction: st.hash, ticket: st.ticket ?? null };
      }
    } catch {
      // Fall through to the hook record.
    }
  }
  if (!settlement && lastSettlement?.transaction) settlement = lastSettlement;

  try {
    const { memo } = await runDesk({
      tokenAddress: token,
      handle,
      chain,
      outDir: join(tmpdir(), "x402-desk-out"),
      env: deskEnv,
    });
    const runMs = Date.now() - startedAt;
    const record = {
      at: new Date().toISOString(),
      token,
      chain,
      handle,
      memo_id: memo.memo_id,
      verdict: memo.verdict,
      mean_score: memo.mean_score,
      settlement,
      run_ms: runMs,
    };
    recentPayments.unshift(record);
    if (recentPayments.length > 50) recentPayments.pop();
    console.log(JSON.stringify({ event: "memo-issued", ...record }));
    return res.json({ memo, payment: settlement, verified: true, run_ms: runMs });
  } catch (e) {
    console.error(
      JSON.stringify({ event: "memo-failed", token, chain, error: String(e?.message ?? e) })
    );
    return res.status(500).json({
      error: "desk_failed",
      message: String(e?.message ?? e),
      payment: settlement,
    });
  }
});

app.get("/payments", (req, res) => {
  res.json({ payments: recentPayments });
});

app.get("/buy", (req, res) => {
  res.sendFile(join(HERE, "..", "buyer", "buy-memo.html"));
});

app.get("/", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Accountable Listings Desk</title></head>
<body>
<h1>Accountable Listings Desk</h1>
<p>Paid listing risk memos. 0.01 test CCD per memo, paid with x402 v2 (native CCD, Concordium testnet).</p>
<ul>
<li><a href="/health">/health</a> - service status and escrow balance</li>
<li><a href="/buy">/buy</a> - buyer page (connect a testnet wallet and pay)</li>
<li><a href="/.well-known/agent-card.json">agent card</a></li>
<li><a href="/payments">/payments</a> - recent issued memos</li>
</ul>
<p>Example: GET /memo?token=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48&amp;handle=circle - first call answers 402 with the payment terms.</p>
</body></html>`);
});

const server = app.listen(PORT, () => {
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      event: "x402-server-started",
      port: PORT,
      network: NETWORK,
      payTo: PAY_TO,
      price: PRICE,
      facilitator: FACILITATOR_URL,
      desk_ready: deskReady,
    })
  );
});
// The audit takes 40-55 s after settlement. Render Free has no function
// timeout; the Node defaults are raised so the request is not cut short.
server.requestTimeout = 180_000;
server.headersTimeout = 200_000;
