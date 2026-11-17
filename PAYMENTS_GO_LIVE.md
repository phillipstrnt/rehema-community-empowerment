# REHEMA online donations: go-live checks

The website uses Flutterwave hosted checkout. The server creates each checkout with a unique reference, keeps the secret key server-side, and confirms payment by querying Flutterwave before marking a donation confirmed. The website does not collect or store card details.

## Settlement destination must be set in Flutterwave

Checkout code cannot choose or guarantee the merchant's settlement bank account. Flutterwave sends collected funds to the settlement destination configured on the REHEMA Flutterwave merchant account, after its settlement schedule and fees. Before enabling live payments, an authorized REHEMA account owner must verify the merchant dashboard's approved settlement bank account matches the official details displayed on the site's Donate page (currently dfcu Bank, Rural Empowerment on Health Management (REHEMA), account 01113658533160). If the verified account differs, stop and update it in Flutterwave before accepting live payments.

## Server configuration

Set these only in the Render API service's secret environment variables; never put them in the client build, source control, or chat:

- `FLW_SECRET_KEY`: Flutterwave secret key for the intended environment.
- `FLW_SECRET_HASH`: random webhook secret hash, matching the value configured in Flutterwave.
- `FLW_CURRENCY`: `UGX`.
- `CLIENT_URL`: `https://rehema-website-preview-2026-1028-pe5b.onrender.com` (or the approved production domain).

Configure the Flutterwave webhook URL as `https://rehema-community-empowerment-api-frb8.onrender.com/api/payments/flutterwave/webhook` and enable the completed-charge event. The endpoint validates the configured `verif-hash` and re-verifies transactions with Flutterwave.

## Safe release sequence

1. Use Flutterwave test credentials first and complete a sandbox checkout. Confirm the redirect, webhook, correct UGX amount, transaction reference, and admin donation status.
2. Verify the REHEMA merchant account has completed Flutterwave's live/KYC approval and that its settlement destination matches the published account.
3. Replace test credentials with production credentials in Render, preserve the webhook hash, deploy, and check `/api/payments/providers` returns `flutterwave: true`.
4. If REHEMA wants a live smoke payment, obtain approval for the exact amount and payer before initiating it. Never use a real card or send a payout as an unapproved test.

The current checkout uses Flutterwave only. Do not enable another provider until REHEMA has an approved merchant account and settlement details for it.
