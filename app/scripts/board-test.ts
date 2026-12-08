// Hardware-in-the-loop check: the real Baochip board signs, the local chain verifies.
//   npm run chain (other shell), npm run deploy:local, then: npx tsx scripts/board-test.ts
import { ANVIL_KEYS } from "../src/config";
import { ask, relay, setup, status, type Settlement } from "../src/piggy";
import { findBoardPort, serialTransport } from "../src/transport";

const port = await findBoardPort();
if (!port) throw new Error("no board found");
const t = await serialTransport(port);
const t0 = Date.now();
const id = await ask(t, "piggy id", "id");
console.log(`board ${id.addr} on ${port}, coins counted so far: ${id.total} (answered in ${Date.now() - t0} ms)`);

const s = await setup(t, { ownerKey: ANVIL_KEYS.owner, ticker: "NVDA", usdPerCoin: "1", maxCoinsPerDay: 20, mintTestUsdc: "100" });
console.log(`adopted by ${s.owner}`);

const settled: Settlement[] = [];
const skipped: string[] = [];
await relay(t, ANVIL_KEYS.relayer, { onSettled: (x) => settled.push(x), onSkip: (w) => skipped.push(w), onCoin: (n) => console.log(`coin #${n} signed by the chip`) });
await new Promise((r) => setTimeout(r, 1500));

for (let i = 0; i < 3; i++) {
  const before = settled.length;
  const start = Date.now();
  t.send("piggy drop");
  while (settled.length === before) {
    if (Date.now() - start > 15000) throw new Error(`coin ${i + 1} was not settled; skips: ${skipped.join(" | ")}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  console.log(`  settled on chain in ${Date.now() - start} ms: ${settled[settled.length - 1].coins} coin, tx ${settled[settled.length - 1].hash.slice(0, 18)}…`);
}
console.log(await status(id.addr));
await t.close();
process.exit(0);
