# Hosted relay

One small function that lets the piggy bank work without a computer next to it. The ESP32 radio
board posts the chip's signed coin total here; the function submits it to the `PiggyBank`
contract and replies with how it went.

It holds a single key that only pays gas. It cannot change what is bought or who receives it,
because the contract accepts nothing the pig's chip did not sign. Requests that would not buy
anything are answered from a simulation and cost nothing.

Deploy the `relay/` folder to Vercel as its own project, with these environment variables:

| Name | Value |
| --- | --- |
| `RELAYER_KEY` | A key holding a little ETH for gas, and nothing else (sensitive) |
| `RPC_URL` | e.g. `https://sepolia.base.org` |
| `CHAIN_ID` | e.g. `84532` |
| `PIGGY_BANK` | The contract address from `app/deployments/<chain>.json` |

The same project also serves the public pig page and what it needs:

| Address | What it does |
| --- | --- |
| `/` | The public page for a pig (`/?pig=0x…` for a particular one). It asks for fresh data every few seconds. |
| `GET /api/pig` | A pig's settings, holdings and the last ~45 minutes of purchases. Cached for a few seconds. |
| `POST /api/relay` | Takes `{"device","total","sig"}` from the radio board and submits it. |
| `GET /api/relay?device=0x…` | Gifts in the last few minutes, so the pig can oink when a friend feeds it. |
| `POST /api/guest` | Test networks only: feed a pig with play money, no wallet needed. The relay pays. |
| `POST /api/tx` | Prepares feed or pledge transactions for a visitor's own wallet to sign. |
| `GET /api/relay` | Health check. |

`./deploy.sh` exports the deployment details and the page from `../app`, then publishes.

It deploys with the Vercel CLI from this folder. Do not connect the Vercel
project to the Git repository: it would build from the repository root, find no function there,
and replace the working relay with one that answers "not found" on every push.
