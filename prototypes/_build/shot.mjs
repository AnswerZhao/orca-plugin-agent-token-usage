// Screenshots via Chrome DevTools Protocol (no deps; Node >= 22).
// node shot.mjs <out.png> <url> <width> [hoverSelector] [clickSelector...]
// Prints page errors and horizontal overflow so layout breakage is visible.
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [out, url, width = "380", hover, ...clicks] = process.argv.slice(2);
const CH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(CH, ["--headless=new", `--remote-debugging-port=${port}`, "--no-first-run", "--disable-extensions", "--hide-scrollbars",
  `--user-data-dir=${mkdtempSync(join(tmpdir(), "shot-"))}`, "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws;
for (let i = 0; i < 50 && !ws; i++) {
  await sleep(150);
  try { const t = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const p = t.find(x => x.type === "page"); if (p) ws = new WebSocket(p.webSocketDebuggerUrl); } catch {}
}
await new Promise(r => ws.addEventListener("open", r));
let id = 0; const pend = new Map(); const errors = [];
ws.addEventListener("message", e => { const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map(a => a.value).join(" "));
  if (m.method === "Network.requestWillBeSent" && !/^(file|data|about):/.test(m.params.request.url)) errors.push("NETWORK " + m.params.request.url);
});
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.result?.value;
const W = +width;
await send("Runtime.enable"); await send("Page.enable"); await send("Network.enable");
await send("Emulation.setDeviceMetricsOverride", { width: W, height: 800, deviceScaleFactor: 2, mobile: false });
await send("Page.navigate", { url });
await sleep(900);
for (const c of clicks) { await ev(`document.querySelector(${JSON.stringify(c)})?.click()`); await sleep(350); }
const H = Math.ceil(await ev("Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)"));
await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: false });
await sleep(400);
if (hover) {
  const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(hover)});if(!e)return null;const b=e.getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()`);
  if (r) { await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r[0] - 2, y: r[1] - 2 }); await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r[0], y: r[1] }); await sleep(250); }
  else errors.push("hover target not found: " + hover);
}
const ov = await ev(`[document.documentElement.scrollWidth, innerWidth, [...document.querySelectorAll('body *')].filter(e=>{const b=e.getBoundingClientRect();return b.width&&b.right>innerWidth+0.5&&getComputedStyle(e).position!=='fixed'}).slice(0,5).map(e=>e.tagName+'.'+e.className+'#'+e.id)]`);
const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
writeFileSync(out, Buffer.from(shot.result.data, "base64"));
console.log(`${out} ${W}x${H}` + (ov[0] > ov[1] || ov[2].length ? ` OVERFLOW scrollWidth=${ov[0]} ${JSON.stringify(ov[2])}` : "") + (errors.length ? " ERRORS " + JSON.stringify(errors) : ""));
ws.close(); proc.kill();
process.exit(0);
