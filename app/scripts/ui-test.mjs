// Browser checks for the live page: stand-in friends, owner controls, a simulated browser
// wallet, and cross-site protection. Needs Google Chrome, the local chain, and the page running
// against the software stand-in on port 3006:
//   npm run chain            (shell 1)
//   npm run deploy:local && npm run setup -- --sim && PORT=3006 npm run live -- --sim   (shell 2)
//   npm run test:ui          (shell 3)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const out = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), "piggy-ui-"));
const base = "http://localhost:3006";
const run = "run" + Date.now().toString(36);
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ["--headless=new", "--remote-debugging-port=9333", "--window-size=1440,1700", "--hide-scrollbars", `--user-data-dir=${out}/profile`, "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let tabs;
for (let i = 0; i < 40; i++) { try { tabs = await (await fetch("http://127.0.0.1:9333/json")).json(); break; } catch { await sleep(250); } }
const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const waits = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); waits.get(d.id)?.(d); };
const cmd = (method, params = {}) => new Promise((r) => { waits.set(++id, (d) => r(d.result ?? d)); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expression) => { const r = await cmd("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "js error"); return r.result?.value; };
const shot = async (name) => { const r = await cmd("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(`${out}/${name}.png`, Buffer.from(r.data, "base64")); };
const state = async () => (await (await fetch(base + "/api/state")).json());
let pass = 0; const check = (name, ok, detail = "") => { if (!ok) { console.log("FAIL", name, detail); process.exitCode = 1; } else { pass++; console.log("ok  ", name); } };
const until = async (f, ms = 12000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) return false; await sleep(200); } return true; };

await cmd("Runtime.enable"); await cmd("Page.enable");
await cmd("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1700, deviceScaleFactor: 1, mobile: false });

// ---- 1. stand-in friend through the page
await cmd("Page.navigate", { url: base }); await sleep(2000);
check("page shows stand-in friend picker", await js(`!document.getElementById("asbox").hidden && document.getElementById("walletbox").hidden`));
await js(`document.getElementById("note").value = "page ${run}"; document.getElementById("feedbtn").click()`);
check("stand-in feed shows on the receipt", await until(() => js(`document.getElementById("rows").textContent.includes("page ${run}")`)));
check("feed status says thanks", await until(() => js(`document.getElementById("feedmsg").textContent === "Fed. Thank you!"`)));

// ---- 1b. the giver picks a different stock; sound lives in the header and starts on
const ownStock = (await state()).state.ticker;
check("gift stock picker starts on the pig's own stock", (await js(`document.getElementById("giftstock").value`)) === ownStock);
await js(`document.getElementById("giftstock").value = "TSLA"; document.getElementById("note").value = "tesla ${run}"; document.getElementById("feedbtn").click()`);
check("a gift in a chosen stock shows that stock on the receipt", await until(() => js(`[...document.querySelectorAll("#rows .row")].some((r) => r.textContent.includes("tesla ${run}") && r.textContent.includes("TSLAc"))`)));
check("each stock held has its own line with an amount and a value", await until(() => js(`(() => { const rows = [...document.querySelectorAll("#holds .hold")]; const t = rows.find((r) => r.textContent.includes("TSLAc")); return rows.length >= 2 && !!t && /\\$\\d/.test(t.querySelector(".hv").textContent) && Number(t.querySelector(".ha").textContent) > 0; })()`)));
check("the holdings bar has one segment per stock with value", await js(`document.querySelectorAll("#mix i").length === [...document.querySelectorAll("#holds .hold")].filter((r) => Number(r.querySelector(".ha").textContent) > 0).length`));
check("sound button is in the header and on", await js(`!!document.querySelector("header #sound") && document.getElementById("sound").getAttribute("aria-pressed") === "true"`));
await until(() => js(`!document.getElementById("feedbtn").disabled`));
await js(`document.getElementById("giftstock").value = "${ownStock}"`);

// ---- 2. owner controls
check("owner panel is offered", await js(`!document.getElementById("ownerform").hidden`));
await js(`document.getElementById("ostock").value = "AAPL"; document.getElementById("oper").value = "2"; document.getElementById("omax").value = "15"; document.getElementById("osave").click()`);
check("owner can change stock, amount and limit", await until(async () => { const s = (await state()).state; return s.ticker === "AAPL" && s.usdPerCoin === 2 && s.maxCoinsPerDay === 15; }));
check("page follows the new stock", await until(() => js(`document.getElementById("tag-text").textContent === "AAPLc"`)));
await js(`document.getElementById("opause").click()`);
check("owner can pause", await until(async () => (await state()).state.paused));
check("page says paused", await until(() => js(`document.getElementById("banner").textContent.includes("paused")`)));
await js(`document.getElementById("drop").click()`);
check("a coin while paused is counted but not bought", await until(() => js(`document.getElementById("d4").textContent.includes("paused")`)), await js(`document.getElementById("d4").textContent`));
await js(`document.getElementById("opause").click()`);
check("owner can resume", await until(async () => !(await state()).state.paused));
check("the waiting coin is bought after resume", await until(async () => { const s = (await state()).state; return s.coinsPaid === s.coinsCounted; }));

// ---- 3. a browser wallet (simulated: forwards to the local chain's unlocked test account)
await cmd("Page.addScriptToEvaluateOnNewDocument", { source: `
  window.__sent = [];
  window.ethereum = { request: async ({ method, params }) => {
    if (method === "eth_requestAccounts") return ["0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"];
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    if (method === "eth_sendTransaction") window.__sent.push(params[0].to);
    const r = await fetch("http://127.0.0.1:8550", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code }); return j.result;
  } };` });
await cmd("Page.navigate", { url: base + "/?wallet" }); await sleep(2000);
check("wallet mode shows a connect button", await js(`!document.getElementById("walletbox").hidden && getComputedStyle(document.getElementById("asbox")).display === "none"`));
await js(`document.getElementById("note").value = "wallet ${run}"; document.getElementById("feedbtn").click()`);
check("wallet feed lands on the receipt", await until(() => js(`document.getElementById("rows").textContent.includes("wallet ${run}")`), 20000), await js(`document.getElementById("feedmsg").textContent`));
await until(() => js(`document.getElementById("feedmsg").textContent === "Fed. Thank you!"`));
const sent = await js(`window.__sent.length`);
check("wallet was asked to sign the feed (plus test dollars / allowance when needed)", sent >= 1 && sent <= 3, String(sent));
check("wallet address is shown", (await js(`document.getElementById("walletaddr").textContent`)).includes("0x9965"));
await js(`document.querySelector("#pledges .x")?.click()`); await until(async () => (await state()).state.pledges.length === 0);
await js(`document.getElementById("pledgebtn").click()`);
check("wallet pledge appears", await until(() => js(`document.getElementById("pledges").textContent.includes("0x9965")`), 20000), await js(`document.getElementById("pledgemsg").textContent`));
const before = (await state()).state.coinsCounted;
await js(`document.getElementById("drop").click()`);
check("the pledged coin is matched", await until(() => js(`document.querySelector("#rows .row")?.textContent.includes("#${before + 1}") && document.querySelector("#rows .row").textContent.includes("includes $1.00 from 0x9965")`)), await js(`document.querySelector("#rows .row")?.textContent`));
await sleep(1500); await shot("ui-wallet");
await js(`document.querySelector("#pledges .x")?.click()`);
check("owner can turn a pledge away", await until(async () => (await state()).state.pledges.length === 0));

// ---- 4. write endpoints refuse other origins
const evil = await fetch(base + "/api/drop", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" });
check("a post from another site is refused", evil.status === 400);
const plain = await fetch(base + "/api/owner/pause", { method: "POST", headers: { "content-type": "text/plain" }, body: '{"paused":true}' });
check("a non-JSON post is refused", plain.status === 400 && !(await state()).state.paused);

console.log(`\n${pass} checks passed`);
ws.close(); chrome.kill();
