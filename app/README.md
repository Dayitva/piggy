# Piggy bank

A Baochip Dabao board behind a coin slot. Each coin makes the chip sign its running coin
total; a relay submits the signature and the `PiggyBank` contract buys tokenized stock with the
owner's USDC. The key is generated on the chip and never leaves it.

| Part | Where |
| --- | --- |
| Contract + tests | `contracts` (`forge test`) |
| Host tool / relay | `app` |
| Firmware (Rust, Xous) | `firmware/piggybank`, built by `firmware/build.sh` |

## Run locally

```sh
cd app
npm run chain            # local chain on port 8550 (leave running)
npm run deploy:local     # test dollars, test stocks, stand-in exchange, PiggyBank
npm run setup            # point the board at the contract and adopt it (add -- --sim for no board)
npm run live             # relay + live page at http://localhost:3005 (add -- --sim for no board)
npm run e2e              # full check with the software stand-in (24 checks)
npm run test:ui          # browser checks for the page (see scripts/ui-test.mjs)
npx tsx scripts/board-test.ts   # full check with the real board
```

A pig belongs to one contract at a time: `setup` points the chip at whichever network you
run it for. Commands are local unless you use the `:sepolia` variants.

## Base Sepolia

Settings come from `app/.env` (never committed): `CHAIN_ID=84532`, `RPC_URL`,
`OWNER_KEY`, `RELAYER_KEY`. Anything else refuses to run; there is no mainnet path.

```sh
npm run balance:sepolia  # addresses and gas balance (never prints keys)
npm run deploy:sepolia   # test tokens + PiggyBank; writes deployments/84532.json
npm run setup:sepolia
npm run live:sepolia
```

The tokens there are stand-ins anyone can mint, and the exchange is a fixed-price mock.

## The live page

- Friends pay from a browser wallet (on the local chain: from two stand-in wallets, or add
  `?wallet` to the address to use a browser wallet there too).
- Owner settings (stock, amount per coin, daily limit, pause, turning pledges away) appear
  when this computer's `OWNER_KEY` owns the pig.
- The server listens on this computer only and refuses posts from other sites.

## Friends

- `feed(device, amount, note)`: anyone pays USDC to buy stock for the pig's owner. With
  `feedStock(device, stock, amount, note)` the giver picks the stock. The live
  server then sends `piggy oink 3` so the physical pig reacts.
- `pledge(device, perCoin, coins)`: a sponsor adds their own USDC to each of the next N coins.
  A sponsor who can't pay is skipped; they never block the owner's purchase.
- On the local chain the page offers two stand-in friends (Asha, Kabir) backed by test wallets.
  Real-wallet feeding is built and checked with a simulated wallet, not yet with a real one.

## How the chip is used

| Part of the Baochip | What it does here |
| --- | --- |
| BIO core A | Latches the coin pulse in hardware. `piggy selftest` proves it catches a ~93 microsecond pulse. |
| BIO core B | Generates the 2.7 kHz tone, and fires the self-test pulse. |
| TRNG | Generates the device key on first boot. |
| RRAM data slots | Hold the key, the contract domain, the coin count and pin settings. |
| One-way counters | Bootloader autostart flag. Optionally the coin count (`piggy counter`), off by default. |
| Main CPU (Xous, Rust) | secp256k1 signing and Keccak in software, USB serial protocol. |

`piggy hw` reports which of these are active. If the BIO can't be claimed the firmware falls
back to polling the pin.

The optional hardware coin count (`piggy counter hardware PERMANENT`) moves the count into
one-way counters that can only go up, even if the firmware is replaced. It is permanent: each
counter lasts about 10,000 increments and can never be reset. It has not been run on a board.

## Wiring (Dabao header)

| What | Pins |
| --- | --- |
| Coin sensor | PB4 (pin 34) to GND (pin 33). Any contact, however brief, counts one coin. |
| LED, active buzzer or passive piezo | PB3 (pin 32) to GND (pin 33). An LED needs a resistor (about 330 ohm). |

Change either with `piggy pin PB 5` / `piggy out PB 2`, then restart the board. Both pins must
be ones the BIO can reach (port B or C).

## Firmware

```sh
cd firmware
./build.sh               # needs firmware/xous-core (full clone of betrusted-io/xous-core)
./flash.sh               # board must be in bootloader mode: RESET, replug, or `piggy reboot`
```

`piggy autostart on` makes the board start the piggy bank as soon as it has power (hold PROG
while plugging in to reach the bootloader instead). `flash.sh` handles this automatically.

## Not done yet

- Local chain and Base Sepolia only, both with a mock swap venue. Not on mainnet.
- The firmware is a developer-signed image; the board is in developer mode, so the key is
  protected by the chip's storage but not by a locked boot chain.
- The coin sensor has been exercised by `piggy drop` and the built-in self-test pulse, not yet
  by a real coin. The tone output has not been heard.
- `AerodromeStockSwap.sol` (real stock tokens on Base mainnet) passes its fork tests
  (`BASE_RPC_URL=... forge test --hardfork base:Denim`, Foundry 1.9+) but is not deployed.
