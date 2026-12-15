const QRCode = require("qrcode");
const fs = require("fs");
const path = require("path");

// Usage: node make-qr.js <number of tables> <website address> "<restaurant name>"
const tables = Number(process.argv[2] || 10);
const baseUrl = (process.argv[3] || "http://localhost:3000").replace(/\/+$/, "");
const restaurant = process.argv[4] || "Our Restaurant";

async function main() {
  const outDir = path.join(__dirname, "qr-codes");
  fs.mkdirSync(outDir, { recursive: true });

  let cards = "";
  for (let n = 1; n <= tables; n++) {
    const url = baseUrl + "/t/" + n;
    await QRCode.toFile(path.join(outDir, "table-" + n + ".png"), url, {
      width: 600,
      margin: 2,
    });
    const dataUrl = await QRCode.toDataURL(url, { width: 600, margin: 2 });
    cards +=
      '<div class="card"><div class="rest">' + restaurant + "</div>" +
      "<h2>Table " + n + "</h2>" +
      '<img src="' + dataUrl + '" />' +
      "<p>Scan to see the menu and order</p></div>\n";
  }

  const html =
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Table QR codes</title>' +
    "<style>" +
    "body{font-family:system-ui,sans-serif;margin:0;padding:16px}" +
    ".grid{display:grid;grid-template-columns:repeat(2,1fr);gap:16px}" +
    ".card{border:2px dashed #999;border-radius:12px;text-align:center;padding:16px;page-break-inside:avoid}" +
    ".rest{font-size:18px;font-weight:700;color:#c2410c}" +
    "h2{margin:6px 0;font-size:28px}" +
    "img{width:240px;height:240px}" +
    "p{margin:4px 0 0;color:#555}" +
    "</style></head><body><div class=\"grid\">\n" + cards + "</div></body></html>";

  fs.writeFileSync(path.join(outDir, "print-all.html"), html);
  console.log("Done! Made " + tables + " QR codes pointing to " + baseUrl + "/t/<number>");
  console.log("Open this file to print them: " + path.join(outDir, "print-all.html"));
}

main();