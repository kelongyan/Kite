import fs from "node:fs";
const buf = fs.readFileSync("D:/Tern/tern.exe");
const ok = (b) => (b >= 0x20 && b <= 0x7e) || b === 9 || b === 10 || b === 13;
const out = [];
let start = -1;
const MIN = 400;
for (let i = 0; i < buf.length; i++) {
  if (ok(buf[i])) { if (start < 0) start = i; }
  else {
    if (start >= 0 && i - start >= MIN) out.push([start, buf.subarray(start, i).toString("latin1")]);
    start = -1;
  }
}
if (start >= 0 && buf.length - start >= MIN) out.push([start, buf.subarray(start).toString("latin1")]);
let total = 0;
const chunks = [];
for (const [off, text] of out) {
  total += text.length;
  chunks.push(`\n@@OFFSET ${off} LEN ${text.length}@@\n${text}`);
}
fs.writeFileSync("blocks.txt", chunks.join(""));
console.log(JSON.stringify({ blocks: out.length, bytes: total, mb: +(total / 1048576).toFixed(1) }));
