# Piggy

A physical coin slot that earns tokenized stock. A [Baochip-1x](https://www.baochip.com/) on a
Dabao board sits behind the slot, holds a key that never leaves the chip, and signs a message
every time a coin drops. A contract on Base checks the signature and buys stock for the owner.

![The live page: a pig, a coin counter, the four steps each coin goes through, and a receipt tape](docs/piggy-page.png)

## How it works

1. **A coin drops.** It briefly connects the coin pin to ground.
2. **The chip signs.** The chip keeps one number, the count of coins ever dropped, and signs
   the new total with its secp256k1 key.
3. **Anyone relays it.** A small program on a nearby computer reads the signature over USB and
   submits it. The relay only pays gas; it cannot change what is bought or who receives it.
4. **The contract buys.** `PiggyBank` checks the signature, pulls the owner's USDC and buys
   stock straight into the owner's wallet. The owner sets the price per coin and a budget (the
   USDC allowance): the pig can never spend more than that. A daily coin limit is optional.

Signing a running total, rather than one message per coin, means one signature settles every
coin dropped while the pig was offline, lost messages do not matter, and replay is impossible.

**Who pays is up to the owner.** They can pay a price per coin themselves. Or they can set that
to zero and let sponsors pay: a grandparent abroad pledges to buy stock for each of the next 25
coins, and pays only when a real coin goes in. The saver spends nothing and keeps the coins. The
chip's signature is the sponsor's proof that it happened, which is the one thing an app with a
"save" button cannot give them.

Friends can join in: anyone can **feed** a pig (pay for stock for its owner; the physical pig
beeps), or **pledge** to match the next N coins with their own money. A giver can pick which
stock their gift buys; coins always buy the stock the owner chose.

A pig has a public page, for example https://piggy-relay.vercel.app. On the test network a
visitor can feed it with play money from any phone, with no wallet, and the pig on the desk
oinks a few seconds later.

## How it uses the chip

| Part of the Baochip-1x | What it does here |
| --- | --- |
| BIO core A | Latches the coin pulse in hardware, so a contact of any length is caught. `piggy selftest` proves it catches a ~93 microsecond pulse. |
| BIO core B | A serial transmitter: repeats every signed message on one pin for a radio board (an ESP32), and fires the self-test pulse at the coin pin. |
| TRNG | Generates the device key on first boot. |
| RRAM data slots | Hold the key, the contract the pig is bound to, the coin count and pin settings. |
| One-way counters | The bootloader autostart flag. Optionally the coin count, so it can never be rolled back (off by default). |
| Key store (AES key wrap) | Optionally keeps the signing key wrapped under a key that never leaves the chip (off by default). |
| Main CPU, Xous, Rust | secp256k1 signing and Keccak in software, the USB serial protocol. |

Signing is done in software; the chip's public-key accelerator is not used.

## What has been run, and what has not

- The firmware runs on a real Dabao board: key generation, signing, the BIO coin latch and its
  self-test, the BIO serial link, persistence across restarts, autostart.
- Physical coins work: a coin touched across two bare wire tips is counted and bought.
- It runs with no computer in the loop. With both boards on a phone charger, a coin goes
  Dabao, ESP32 over Wi-Fi, hosted relay, Base Sepolia, and the green light comes on.
- When the relay was down, the pig kept the coins and bought them all once it came back.
- Sponsor-only running works on the real boards: a coin with no sponsor is counted and nothing
  is bought (red light); after a pledge made from the public page, the next coin is bought with
  the sponsor's money alone (green light).
- A gift sent from the public page makes the pig on the desk beep within about six seconds.
- The radio board checks the relay's HTTPS certificate against pinned roots.
- The contract has 32 tests, the relay and page have 27 end-to-end checks and 24 browser checks.
- Wiring is solderless (pins pushed through the board's holes), which has come loose more than
  once. The link carries checksums and repeats so a bad connection loses no coins, but a loose
  wire still stops the pig until it is reseated.
- Paying from a browser wallet is checked with a simulated wallet, not a real one.
- Base Sepolia uses stand-in dollars and stocks that anyone can mint, and a fixed-price
  stand-in exchange.
- A swap adapter for the real stock tokens on Base mainnet (`AerodromeStockSwap.sol`) passes
  its tests against a mainnet fork. It is not deployed.
- Nothing here is audited. Do not use it with real money.

## Try it without a board

Needs Node 22+ and [Foundry](https://getfoundry.sh).

```sh
cd app
npm install
npm run chain                 # shell 1: a local chain
npm run deploy:local          # shell 2
npm run setup -- --sim        # adopt a software stand-in for the chip
npm run live -- --sim         # then open http://localhost:3005
```

Press space on the page to drop a coin.

## Tests

```sh
cd contracts && forge test                 # 32 contract tests
cd app && npm run e2e                      # 27 end-to-end checks (needs `npm run chain`)
cd app && npm run test:ui                  # 24 browser checks (see app/scripts/ui-test.mjs)
# the swap adapter against real Base mainnet state (Foundry 1.9 or later):
cd contracts && BASE_RPC_URL=https://mainnet.base.org forge test --hardfork base:Denim
```

## With a board

**[docs/BUILD.md](docs/BUILD.md) is the full build guide**: parts, a wiring diagram, the coin
ramp, and how to check each piece. In short:

1. Build and load the firmware: see [firmware/README.md](firmware/README.md).
2. Wire it up (see [firmware/README.md](firmware/README.md)): coin contacts between PB4 and
   the GND next to it, a green LED on PB1 and a red LED on PB12, each through a 1k resistor.
3. `npm run setup` then `npm run live` in `app` (leave out `--sim`).

For Base Sepolia, copy `app/.env.example` to `app/.env`, fill it in, and use the
`:sepolia` commands described in [app/README.md](app/README.md).

## Where things are

| Path | What |
| --- | --- |
| `firmware/piggybank` | The firmware (Rust, Xous) |
| `contracts` | `PiggyBank.sol`, its tests, the mainnet swap adapter, test stand-ins |
| `app` | Relay, live page, software stand-in for the chip, tests |
| `esp32` | Firmware for the ESP32 radio board that listens to the Dabao |
| `relay` | The hosted function the ESP32 posts signed coins to |

## Notes

- Tokenized stocks give price exposure only. They carry no voting or other shareholder rights.
- Coinbase's tokenized stocks are only available to people in eligible countries outside the
  United States.
- The private keys that appear in this repository are the well-known public test keys of local
  development chains. They hold nothing.

## Licence

MIT, see [LICENSE](LICENSE). Vendored libraries under `contracts/lib` (OpenZeppelin Contracts 5.7.0, forge-std 1.17.0) keep their own
licences. The firmware builds against [Xous](https://github.com/betrusted-io/xous-core).
