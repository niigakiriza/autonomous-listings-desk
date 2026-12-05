# How to verify a memo (one page)

The Accountable Listings Desk sells signed listing risk memos for 0.01 test
CCD over x402 on Concordium testnet. Every memo below can be checked by
anyone, without asking the team for anything.

## 1. The payment settled on chain

Each record in `audit-log.json` has a `settlement_tx`. Open its
`explorer_tx` link (CCDExplorer testnet) and confirm:

- the transaction exists and is finalised;
- the sender is the buyer account
  `4EZy6N7TaiudTjye7GyztdK3LLTkFkemmo4DvwEMWMUV8PQWGT`;
- the recipient is the owner account
  `3vnoVgNk65yhpMM811gwXf7AMzY8xF3CQqENK9j7k74doKALYJ`;
- the amount is 0.01 CCD and the fee is sponsored (the buyer paid no fee).

## 2. The memo is signed by the desk

Each memo carries an EIP-191 `personal_sign` signature. Recover the signer
from the memo and its signature (the buyer page has a Verify button that
does this in the browser, or use `ethers.verifyMessage` on the canonical
memo bytes). The recovered signer must be the desk address
`0x48a7e6cd5101Ad63545aec6Dd83dB389B08c5721`. The `memo_id` is the keccak256
of the canonical memo; recomputing it from the memo fields must give the
recorded `memo_id`.

## 3. The desk is the registered agent

- Agent Registry (CIS-8004, testnet contract `<12802, 0>`), token 1562:
  status Active, owner `3vno...ALYJ`, agent wallet `3vno...ALYJ`.
- Agent card: `https://niigakiriza.github.io/autonomous-listings-desk/.well-known/agent-card.json`.
  Its SHA-256 must equal the on-chain `metadata_hash` for token 1562
  (after the third card pass: `a2d0008cfbba1dc2772842358a4ce60d178fcd8f863d64996db2f6744da7bdfd`).
- Badge check: `https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9UNtCZ5T3bSV1dg5fw`
  must report `badge_valid` true with no issues.
- CIS-8 binding: the desk Ethereum address
  `0x48a7e6cd5101Ad63545aec6Dd83dB389B08c5721` is bound to the owner
  account in the CIS-8 registry (`<12801, 0>`), namespace `eip155:11155111`
  (Sepolia).
- Identity: `GET https://ccd-facilitator.fizzl.eu/identity?url=https://accountable-listings-desk-production.up.railway.app/memo&payTo=3vnoVgNk65yhpMM811gwXf7AMzY8xF3CQqENK9j7k74doKALYJ`
  must report the agent outcome `verified-agent` (after the third card
  pass) and the credential outcome `identity-backed` with a Concordium
  testnet identity credential valid to 2027-11.

## 4. The service is live

- `GET https://accountable-listings-desk-production.up.railway.app/health`
  must return `ok` true, `desk_ready` true, and `escrow_spendable_usd`
  above $1.56.
- `GET https://accountable-listings-desk-production.up.railway.app/payments`
  lists the memos issued since the last server restart. Note: this list is
  in-memory only and resets on redeploy, so it is not the audit trail;
  `audit-log.json` in this repo is.

## Honesty boundary

Testnet identities are issued without real-world verification, so the
testnet badge proves account ownership and card integrity, not a verified
human. The mainnet path is real ID verification. Nothing here claims
otherwise.
