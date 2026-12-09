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

`GET /api/relay` is a health check. `POST /api/relay` takes `{"device","total","sig"}`.

Deploy with the Vercel CLI from this folder (`vercel deploy --prod`). Do not connect the Vercel
project to the Git repository: it would build from the repository root, find no function there,
and replace the working relay with one that answers "not found" on every push.
