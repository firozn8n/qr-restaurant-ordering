require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const express = require("express");
const cors = require("cors");
const path = require("path");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server);

// ---------- Storage locations ----------
const DB_FILE = process.env.DB_PATH || path.join(__dirname, "restaurant.db");
const PHOTO_DIR = process.env.PHOTO_DIR || path.join(path.dirname(DB_FILE), "photos");
fs.mkdirSync(PHOTO_DIR, { recursive: true });

// ---------- Staff PIN ----------
const STAFF_PIN = process.env.STAFF_PIN || "";
const SESSION_KEY = process.env.SESSION_SECRET || STAFF_PIN;
const COOKIE_NAME = "staff_session";
const SESSION_DAYS = 7;
const MAX_TRIES = 5;
const LOCK_MS = 5 * 60 * 1000;
const attempts = new Map();

function sessionToken() {
  return crypto
    .createHmac("sha256", SESSION_KEY)
    .update("staff-session-v1")
    .digest("hex");
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function readCookieFrom(header, name) {
  for (const part of String(header || "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return "";
}

function isStaffHeader(header) {
  if (!STAFF_PIN) return false;
  const got = readCookieFrom(header, COOKIE_NAME);
  return got !== "" && safeEqual(got, sessionToken());
}

function isStaff(req) {
  return isStaffHeader(req.headers.cookie || "");
}

function requireStaff(req, res, next) {
  if (isStaff(req)) return next();
  res.status(401).json({ error: "Staff login required" });
}

function isLocked(ip) {
  const a = attempts.get(ip);
  return a && a.lockedUntil > Date.now();
}

function recordFailure(ip) {
  const a = attempts.get(ip) || { count: 0, lockedUntil: 0 };
  a.count += 1;
  if (a.count >= MAX_TRIES) {
    a.lockedUntil = Date.now() + LOCK_MS;
    a.count = 0;
  }
  attempts.set(ip, a);
}

function loginPage(message, next) {
  const action = next === "/admin" ? "/login?next=/admin" : "/login";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Staff login</title>
<style>
  body { font-family: system-ui, sans-serif; background: #faf6f0; margin: 0;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  form { background: #fff; padding: 28px; border-radius: 14px; width: 280px;
         box-shadow: 0 2px 12px rgba(0,0,0,0.12); }
  h1 { margin: 0 0 16px; font-size: 20px; }
  input { width: 100%; box-sizing: border-box; padding: 12px; font-size: 18px;
          border: 1px solid #ccc; border-radius: 8px; }
  button { width: 100%; margin-top: 12px; padding: 12px; font-size: 16px; border: 0;
           border-radius: 8px; background: #c2410c; color: #fff; cursor: pointer; }
  .msg { color: #b91c1c; margin: 0 0 12px; font-size: 14px; }
</style>
</head>
<body>
<form method="POST" action="${action}">
  <h1>Staff login</h1>
  ${message ? `<p class="msg">${message}</p>` : ""}
  <input type="password" name="pin" placeholder="Enter PIN" autocomplete="current-password" autofocus>
  <button type="submit">${next === "/admin" ? "Open menu editor" : "Open kitchen"}</button>
</form>
</body>
</html>`;
}

app.use(cors());
app.use(express.json());

// Staff pages must only be reached through their PIN-checked routes
app.use((req, res, next) => {
  if (req.path === "/kitchen.html") return res.redirect("/kitchen");
  if (req.path === "/admin.html") return res.redirect("/admin");
  next();
});

app.use(
  "/photos",
  express.static(PHOTO_DIR, { maxAge: "7d", immutable: true })
);
app.use(express.static(path.join(__dirname, "public")));

// ---------- Database ----------
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    table_no   TEXT    NOT NULL,
    total      INTEGER NOT NULL,
    status     TEXT    NOT NULL DEFAULT 'new',
    created_at TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    name     TEXT    NOT NULL,
    qty      INTEGER NOT NULL,
    price    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS menu_items (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    name      TEXT    NOT NULL,
    price     INTEGER NOT NULL,
    category  TEXT    NOT NULL DEFAULT 'Other',
    veg       INTEGER NOT NULL DEFAULT 1,
    photo     TEXT,
    available INTEGER NOT NULL DEFAULT 1,
    active    INTEGER NOT NULL DEFAULT 1
  );
`);

// Upgrade older databases: add payment columns if they are missing
const orderCols = db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name);
if (!orderCols.includes("pay_method")) {
  db.exec("ALTER TABLE orders ADD COLUMN pay_method TEXT NOT NULL DEFAULT 'cash'");
}
if (!orderCols.includes("payment_status")) {
  db.exec("ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid'");
}
// Delivery and pickup details
const NEW_ORDER_COLUMNS = [
  ["order_type", "TEXT NOT NULL DEFAULT 'dine_in'"],
  ["customer_name", "TEXT NOT NULL DEFAULT ''"],
  ["customer_phone", "TEXT NOT NULL DEFAULT ''"],
  ["address", "TEXT NOT NULL DEFAULT ''"],
  ["notes", "TEXT NOT NULL DEFAULT ''"],
  ["scheduled_for", "TEXT"],
  ["delivery_fee", "INTEGER NOT NULL DEFAULT 0"],
];
for (const [col, def] of NEW_ORDER_COLUMNS) {
  if (!orderCols.includes(col)) db.exec(`ALTER TABLE orders ADD COLUMN ${col} ${def}`);
}

// Starter menu, added only when the menu is empty. Prices are placeholders.
// [name, price, category, veg (1 = veg, 0 = non-veg)]
const STARTER_MENU = [
  ["Chicken Biryani", 180, "Biryani", 0],
  ["Mutton Biryani", 260, "Biryani", 0],
  ["Veg Biryani", 140, "Biryani", 1],
  ["Chicken Mandi", 220, "Mandi", 0],
  ["Mutton Mandi", 320, "Mandi", 0],
  ["Ghee Rice", 90, "Rice", 1],
  ["Jeera Rice", 100, "Rice", 1],
  ["Chicken 65", 160, "Starters", 0],
  ["Paneer Tikka", 170, "Starters", 1],
  ["Shawarma Roll", 110, "Starters", 0],
  ["Hummus and Pita", 120, "Starters", 1],
  ["Parotta", 15, "Breads", 1],
  ["Butter Naan", 40, "Breads", 1],
  ["Chaya", 10, "Drinks", 1],
  ["Fresh Lime Soda", 50, "Drinks", 1],
  ["Mint Lemonade", 70, "Drinks", 1],
];
if (db.prepare("SELECT COUNT(*) AS n FROM menu_items").get().n === 0) {
  const ins = db.prepare(
    "INSERT INTO menu_items (name, price, category, veg) VALUES (?, ?, ?, ?)"
  );
  db.transaction(() => {
    for (const row of STARTER_MENU) ins.run(...row);
  })();
  console.log("Added the starter menu (" + STARTER_MENU.length + " dishes)");
}

function formatOrder(row) {
  const items = db
    .prepare("SELECT name, qty, price FROM order_items WHERE order_id = ?")
    .all(row.id);
  return {
    id: row.id,
    table: row.table_no,
    items,
    total: row.total,
    status: row.status,
    payMethod: row.pay_method,
    paymentStatus: row.payment_status,
    createdAt: row.created_at,
    type: row.order_type,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    address: row.address,
    notes: row.notes,
    scheduledFor: row.scheduled_for,
    deliveryFee: row.delivery_fee,
  };
}

// Save an order and its items together (all or nothing).
const saveOrder = db.transaction((table, total, payMethod, payStatus, lines, x) => {
  const result = db
    .prepare(
      `INSERT INTO orders (table_no, total, pay_method, payment_status, order_type,
        customer_name, customer_phone, address, notes, scheduled_for, delivery_fee)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(table, total, payMethod, payStatus, x.type, x.name, x.phone, x.address, x.notes, x.scheduledFor, x.fee);
  const orderId = Number(result.lastInsertRowid);
  const insertItem = db.prepare(
    "INSERT INTO order_items (order_id, name, qty, price) VALUES (?, ?, ?, ?)"
  );
  for (const l of lines) insertItem.run(orderId, l.name, l.qty, l.price);
  return orderId;
});

// ---------- Menu helpers ----------
function formatDish(row) {
  return {
    id: row.id,
    name: row.name,
    price: row.price,
    category: row.category,
    veg: !!row.veg,
    available: !!row.available,
    active: !!row.active,
    photo: row.photo ? "/photos/" + row.photo : null,
  };
}

function removePhotoFile(fileName) {
  if (!fileName) return;
  try {
    fs.unlinkSync(path.join(PHOTO_DIR, path.basename(fileName)));
  } catch (e) {
    // already gone, nothing to do
  }
}

// Checks the fields sent from the admin page. Returns { fields } or { error }.
function cleanDishFields(body) {
  const out = {};
  if (body.name !== undefined) {
    const n = String(body.name).trim();
    if (!n || n.length > 60) return { error: "Name must be 1 to 60 characters" };
    out.name = n;
  }
  if (body.price !== undefined) {
    const p = Number(body.price);
    if (!Number.isInteger(p) || p < 1 || p > 100000) {
      return { error: "Price must be a whole number from 1 to 100000" };
    }
    out.price = p;
  }
  if (body.category !== undefined) {
    const c = String(body.category).trim();
    if (!c || c.length > 30) return { error: "Category must be 1 to 30 characters" };
    out.category = c;
  }
  if (body.veg !== undefined) out.veg = body.veg ? 1 : 0;
  if (body.available !== undefined) out.available = body.available ? 1 : 0;
  if (body.active !== undefined) out.active = body.active ? 1 : 0;
  return { fields: out };
}

const STATUSES = ["new", "preparing", "ready", "out", "served"];
const ORDER_TYPES = ["dine_in", "delivery", "pickup"];
const PAY_METHODS = ["cash", "upi"];
const PAY_STATUSES = ["unpaid", "paid"];

// ---------- Delivery and pickup settings (all optional, set in .env) ----------
function envNumber(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "" || isNaN(Number(v))) return fallback;
  return Number(v);
}
function toMinutes(hhmm, fallback) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}
const ORDER_OPEN = process.env.ORDER_OPEN || "10:00";
const ORDER_CLOSE = process.env.ORDER_CLOSE || "23:00";
const OPEN_MIN = toMinutes(ORDER_OPEN, 600);
const CLOSE_MIN = toMinutes(ORDER_CLOSE, 1380);
const PREP_MINUTES = envNumber("PREP_MINUTES", 30);
const DELIVERY_FEE = envNumber("DELIVERY_FEE", 40);
const FREE_DELIVERY_MIN = envNumber("FREE_DELIVERY_MIN", 500);
const SLOT_MINUTES = 15;

// The restaurant's own clock (India time by default)
function localNow() {
  return new Date(Date.now() + envNumber("REPORT_TZ_MINUTES", 330) * 60000);
}
function localStamp(d) {
  return d.toISOString().slice(0, 16).replace("T", " ");
}
function isOpenNow() {
  const n = localNow();
  const m = n.getUTCHours() * 60 + n.getUTCMinutes();
  return m >= OPEN_MIN && m <= CLOSE_MIN;
}
// Pickup times offered today and tomorrow, as "YYYY-MM-DD HH:MM" in local time
function pickupSlots() {
  const now = localNow();
  const earliest = new Date(now.getTime() + PREP_MINUTES * 60000);
  const out = [];
  for (let day = 0; day < 2; day++) {
    const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + day));
    for (let m = OPEN_MIN; m <= CLOSE_MIN; m += SLOT_MINUTES) {
      const slot = new Date(base.getTime() + m * 60000);
      if (slot >= earliest) out.push(localStamp(slot));
    }
  }
  return out;
}
function deliveryFeeFor(subtotal) {
  if (DELIVERY_FEE <= 0) return 0;
  if (FREE_DELIVERY_MIN > 0 && subtotal >= FREE_DELIVERY_MIN) return 0;
  return DELIVERY_FEE;
}

// Stops one phone from flooding the kitchen with fake remote orders
const remoteOrders = new Map();
function tooManyRemoteOrders(ip) {
  const now = Date.now();
  const list = (remoteOrders.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= 6) {
    remoteOrders.set(ip, list);
    return true;
  }
  list.push(now);
  remoteOrders.set(ip, list);
  return false;
}

// Live updates: staff screens get everything, a guest only gets their own order's status
function publicOrder(o) {
  return {
    id: o.id,
    table: o.table,
    type: o.type,
    total: o.total,
    status: o.status,
    payMethod: o.payMethod,
    paymentStatus: o.paymentStatus,
  };
}
function emitUpdate(order) {
  io.to("staff").emit("order-updated", order);
  io.to("order:" + order.id).emit("order-updated", publicOrder(order));
}

// Checks the customer's details for delivery and pickup orders
function cleanCustomer(body, type) {
  const name = String(body.name || "").trim();
  if (!name || name.length > 60) return { error: "Please enter your name" };
  const digits = String(body.phone || "").replace(/[\s-]/g, "");
  const pm = /^(?:\+?91)?([6-9]\d{9})$/.exec(digits);
  if (!pm) return { error: "Please enter a valid 10-digit mobile number" };
  let address = "";
  if (type === "delivery") {
    address = String(body.address || "").trim();
    if (address.length < 8 || address.length > 300) {
      return { error: "Please enter your full delivery address" };
    }
  }
  const notes = String(body.notes || "").trim();
  if (notes.length > 200) return { error: "Notes are too long (200 characters at most)" };

  let scheduledFor = null;
  const when = body.when === undefined ? "asap" : String(body.when);
  if (type === "pickup" && when !== "asap") {
    if (!pickupSlots().includes(when)) {
      return { error: "That pickup time is not available. Please choose another." };
    }
    scheduledFor = when;
  } else if (!isOpenNow()) {
    return {
      error:
        type === "pickup"
          ? "We are closed right now. Please choose a pickup time."
          : "We are closed right now. Delivery is open " + ORDER_OPEN + " to " + ORDER_CLOSE + ".",
    };
  }
  return { fields: { name, phone: pm[1], address, notes, scheduledFor } };
}

// Tell n8n about a new order. Never blocks or breaks the order itself.
async function notifyN8n(order) {
  const url = process.env.N8N_WEBHOOK_URL;
  if (!url) return;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(order),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.log("n8n replied with status", res.status);
  } catch (err) {
    console.log("Could not reach n8n:", err.message);
  }
}

// ---------- Public routes ----------
// The guest menu: only dishes that are switched on, in the order they were added
app.get("/api/menu", (req, res) => {
  const rows = db.prepare("SELECT * FROM menu_items WHERE active = 1 ORDER BY id").all();
  res.json(rows.map(formatDish));
});

// Public details the guest page needs (a UPI ID is meant to be shared)
app.get("/api/config", (req, res) => {
  res.json({
    upiId: process.env.UPI_ID || "",
    upiName: process.env.UPI_NAME || "Restaurant",
    name: process.env.RESTAURANT_NAME || "Our Menu",
    deliveryFee: DELIVERY_FEE,
    freeDeliveryMin: FREE_DELIVERY_MIN,
    orderOpen: ORDER_OPEN,
    orderClose: ORDER_CLOSE,
    prepMinutes: PREP_MINUTES,
    openNow: isOpenNow(),
    today: localStamp(localNow()).slice(0, 10),
    tzMinutes: envNumber("REPORT_TZ_MINUTES", 330),
    pickupSlots: pickupSlots(),
  });
});

// QR code URL: /t/5 opens the menu for table 5
app.get("/t/:table", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Links for home delivery and pickup orders (share these online)
app.get(["/delivery", "/pickup"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ---------- Staff login ----------
app.get("/login", (req, res) => {
  const next = req.query.next === "/admin" ? "/admin" : "/kitchen";
  if (isStaff(req)) return res.redirect(next);
  res.send(loginPage("", next));
});

app.post("/login", express.urlencoded({ extended: false }), (req, res) => {
  const next = req.query.next === "/admin" ? "/admin" : "/kitchen";
  if (!STAFF_PIN) {
    return res.status(503).send(loginPage("Staff PIN is not set on the server.", next));
  }
  const ip = req.ip;
  if (isLocked(ip)) {
    return res.status(429).send(loginPage("Too many tries. Please wait 5 minutes.", next));
  }
  const pin = (req.body && req.body.pin) || "";
  if (safeEqual(pin, STAFF_PIN)) {
    attempts.delete(ip);
    const secure = req.secure ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${sessionToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`
    );
    return res.redirect(next);
  }
  recordFailure(ip);
  res.status(401).send(loginPage("Wrong PIN.", next));
});

app.get("/logout", (req, res) => {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.redirect("/login");
});

app.get("/kitchen", (req, res) => {
  if (!isStaff(req)) return res.redirect("/login");
  res.sendFile(path.join(__dirname, "public", "kitchen.html"));
});

app.get("/admin", (req, res) => {
  if (!isStaff(req)) return res.redirect("/login?next=/admin");
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// ---------- Menu editor API (staff only) ----------
app.get("/api/admin/menu", requireStaff, (req, res) => {
  const rows = db.prepare("SELECT * FROM menu_items ORDER BY id").all();
  res.json(rows.map(formatDish));
});

app.post("/api/admin/menu", requireStaff, (req, res) => {
  const body = req.body || {};
  if (body.name === undefined || body.price === undefined) {
    return res.status(400).json({ error: "Name and price are required" });
  }
  const { fields, error } = cleanDishFields({
    name: body.name,
    price: body.price,
    category: body.category || "Other",
    veg: body.veg === undefined ? true : body.veg,
  });
  if (error) return res.status(400).json({ error });
  const result = db
    .prepare("INSERT INTO menu_items (name, price, category, veg) VALUES (?, ?, ?, ?)")
    .run(fields.name, fields.price, fields.category, fields.veg);
  const row = db.prepare("SELECT * FROM menu_items WHERE id = ?").get(Number(result.lastInsertRowid));
  io.emit("menu-updated");
  res.json(formatDish(row));
});

app.patch("/api/admin/menu/:id", requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Dish not found" });
  const { fields, error } = cleanDishFields(req.body || {});
  if (error) return res.status(400).json({ error });
  const keys = Object.keys(fields);
  if (keys.length === 0) return res.status(400).json({ error: "Nothing to change" });
  db.prepare(`UPDATE menu_items SET ${keys.map((k) => k + " = ?").join(", ")} WHERE id = ?`).run(
    ...keys.map((k) => fields[k]),
    id
  );
  io.emit("menu-updated");
  res.json(formatDish(db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id)));
});

app.delete("/api/admin/menu/:id", requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Dish not found" });
  db.prepare("DELETE FROM menu_items WHERE id = ?").run(id);
  removePhotoFile(row.photo);
  io.emit("menu-updated");
  res.json({ ok: true });
});

// The admin page shrinks the photo to a JPEG before sending it
app.put(
  "/api/admin/menu/:id/photo",
  requireStaff,
  express.raw({ type: "image/jpeg", limit: "2mb" }),
  (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id);
    if (!row) return res.status(404).json({ error: "Dish not found" });
    const buf = req.body;
    const looksLikeJpeg =
      Buffer.isBuffer(buf) && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    if (!looksLikeJpeg) return res.status(400).json({ error: "Please send a JPEG photo" });
    const fileName = `${id}-${Date.now()}.jpg`;
    fs.writeFileSync(path.join(PHOTO_DIR, fileName), buf);
    db.prepare("UPDATE menu_items SET photo = ? WHERE id = ?").run(fileName, id);
    removePhotoFile(row.photo);
    io.emit("menu-updated");
    res.json(formatDish(db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id)));
  }
);

app.delete("/api/admin/menu/:id/photo", requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Dish not found" });
  db.prepare("UPDATE menu_items SET photo = NULL WHERE id = ?").run(id);
  removePhotoFile(row.photo);
  io.emit("menu-updated");
  res.json(formatDish(db.prepare("SELECT * FROM menu_items WHERE id = ?").get(id)));
});

// ---------- Sales reports (read by n8n) ----------
const REPORT_TOKEN = process.env.REPORT_TOKEN || "";
const TZ_MINUTES = Number(process.env.REPORT_TZ_MINUTES || 330); // India is UTC+5:30
const TZ_MODIFIER = (TZ_MINUTES >= 0 ? "+" : "") + TZ_MINUTES + " minutes";

// The caller must send:  Authorization: Bearer <REPORT_TOKEN>
function requireReportToken(req, res, next) {
  if (!REPORT_TOKEN) {
    return res.status(503).json({ error: "Reports are not set up on this server" });
  }
  const key = "report:" + req.ip;
  if (isLocked(key)) return res.status(429).json({ error: "Too many tries" });
  const header = req.headers.authorization || "";
  const got = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (got && safeEqual(got, REPORT_TOKEN)) {
    attempts.delete(key);
    return next();
  }
  recordFailure(key);
  res.status(401).json({ error: "Invalid report token" });
}

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(d, n) {
  const x = new Date(d.getTime());
  x.setUTCDate(x.getUTCDate() + n);
  return x;
}

// Ready-made periods, worked out on the restaurant's own calendar (India time)
function periodRange(period) {
  const now = new Date(Date.now() + TZ_MINUTES * 60000);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  if (period === "today") return { from: ymd(today), to: ymd(today), label: "Today" };
  if (period === "yesterday") {
    const d = addDays(today, -1);
    return { from: ymd(d), to: ymd(d), label: "Yesterday" };
  }
  if (period === "last_week") {
    const sinceMonday = (today.getUTCDay() + 6) % 7;
    const thisMonday = addDays(today, -sinceMonday);
    return { from: ymd(addDays(thisMonday, -7)), to: ymd(addDays(thisMonday, -1)), label: "Last week" };
  }
  if (period === "this_month") {
    return { from: ymd(new Date(Date.UTC(y, m, 1))), to: ymd(today), label: "This month so far" };
  }
  if (period === "last_month") {
    return {
      from: ymd(new Date(Date.UTC(y, m - 1, 1))),
      to: ymd(new Date(Date.UTC(y, m, 0))),
      label: "Last month",
    };
  }
  return null;
}

function validDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && ymd(d) === s;
}

function rupees(n) {
  return "₹" + Number(n).toLocaleString("en-IN");
}

function orderCount(n) {
  return n + (n === 1 ? " order" : " orders");
}

function hourLabel(h) {
  const n = Number(h);
  const suffix = n >= 12 ? "PM" : "AM";
  return (n % 12 === 0 ? 12 : n % 12) + " " + suffix;
}

function buildReport(range) {
  const IN_RANGE = "date(created_at, ?) BETWEEN ? AND ?";
  const args = [TZ_MODIFIER, range.from, range.to];

  const totals = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS sales FROM orders WHERE ${IN_RANGE}`)
    .get(...args);

  const byMethod = { cash: { orders: 0, total: 0 }, upi: { orders: 0, total: 0 } };
  db.prepare(
    `SELECT pay_method, COUNT(*) AS n, COALESCE(SUM(total), 0) AS t FROM orders WHERE ${IN_RANGE} GROUP BY pay_method`
  )
    .all(...args)
    .forEach((r) => {
      byMethod[r.pay_method] = { orders: r.n, total: r.t };
    });

  const unpaid = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS t FROM orders WHERE payment_status = 'unpaid' AND ${IN_RANGE}`
    )
    .get(...args);

  const topDishes = db
    .prepare(
      `SELECT oi.name AS name, SUM(oi.qty) AS qty, SUM(oi.qty * oi.price) AS revenue
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE date(o.created_at, ?) BETWEEN ? AND ?
       GROUP BY oi.name ORDER BY qty DESC, revenue DESC LIMIT 5`
    )
    .all(...args);

  const byDay = db
    .prepare(
      `SELECT date(created_at, ?) AS day, COUNT(*) AS orders, SUM(total) AS sales
       FROM orders WHERE date(created_at, ?) BETWEEN ? AND ? GROUP BY day ORDER BY day`
    )
    .all(TZ_MODIFIER, ...args);

  const busy = db
    .prepare(
      `SELECT strftime('%H', created_at, ?) AS h, COUNT(*) AS n
       FROM orders WHERE ${IN_RANGE} GROUP BY h ORDER BY n DESC, h LIMIT 1`
    )
    .get(TZ_MODIFIER, ...args);

  const byType = { dine_in: { orders: 0, total: 0 }, delivery: { orders: 0, total: 0 }, pickup: { orders: 0, total: 0 } };
  db.prepare(
    `SELECT order_type, COUNT(*) AS n, COALESCE(SUM(total), 0) AS t FROM orders WHERE ${IN_RANGE} GROUP BY order_type`
  )
    .all(...args)
    .forEach((r) => {
      if (byType[r.order_type]) byType[r.order_type] = { orders: r.n, total: r.t };
    });
  const feeRow = db
    .prepare(`SELECT COALESCE(SUM(delivery_fee), 0) AS t FROM orders WHERE ${IN_RANGE}`)
    .get(...args);

  const report = {
    label: range.label,
    from: range.from,
    to: range.to,
    orders: totals.n,
    sales: totals.sales,
    averageOrder: totals.n ? Math.round(totals.sales / totals.n) : 0,
    cash: byMethod.cash,
    upi: byMethod.upi,
    unpaidCash: { orders: unpaid.n, total: unpaid.t },
    busiestHour: busy ? hourLabel(busy.h) : null,
    byType,
    deliveryFees: feeRow.t,
    topDishes,
    byDay,
  };

  // A plain-text summary that can be sent straight to Telegram
  const name = process.env.RESTAURANT_NAME || "Restaurant";
  const dates = range.from === range.to ? range.from : range.from + " to " + range.to;
  const lines = [name + " - Sales report", report.label + " (" + dates + ")", ""];
  if (report.orders === 0) {
    lines.push("No orders in this period.");
  } else {
    lines.push("Orders: " + report.orders);
    lines.push("Sales: " + rupees(report.sales));
    lines.push("Average order: " + rupees(report.averageOrder));
    lines.push("Cash: " + orderCount(report.cash.orders) + ", " + rupees(report.cash.total));
    lines.push("UPI: " + orderCount(report.upi.orders) + ", " + rupees(report.upi.total));
    lines.push("Awaiting payment: " + orderCount(report.unpaidCash.orders) + ", " + rupees(report.unpaidCash.total));
    const typeNames = { dine_in: "Dine-in", delivery: "Delivery", pickup: "Pickup" };
    const activeTypes = Object.keys(byType).filter((k) => byType[k].orders > 0);
    if (activeTypes.length > 1) {
      lines.push("");
      activeTypes.forEach((k) => {
        lines.push(typeNames[k] + ": " + orderCount(byType[k].orders) + ", " + rupees(byType[k].total));
      });
      if (report.deliveryFees > 0) lines.push("Delivery charges included: " + rupees(report.deliveryFees));
      lines.push("");
    }
    if (report.busiestHour) lines.push("Busiest hour: " + report.busiestHour);
    if (topDishes.length) {
      lines.push("", "Top dishes:");
      topDishes.forEach((d, i) => {
        lines.push(i + 1 + ". " + d.name + " x " + d.qty + " (" + rupees(d.revenue) + ")");
      });
    }
  }
  report.message = lines.join("\n");
  return report;
}

// Use ?period=today|yesterday|last_week|this_month|last_month
// or ?from=YYYY-MM-DD&to=YYYY-MM-DD (India dates, both days included)
app.get("/api/report", requireReportToken, (req, res) => {
  let range;
  if (req.query.period) {
    range = periodRange(String(req.query.period));
    if (!range) return res.status(400).json({ error: "Unknown period" });
  } else {
    const { from, to } = req.query;
    if (!validDay(from) || !validDay(to) || from > to) {
      return res.status(400).json({ error: "Use period=... or from=YYYY-MM-DD&to=YYYY-MM-DD" });
    }
    const days = (new Date(to) - new Date(from)) / 86400000;
    if (days > 366) return res.status(400).json({ error: "Range is too long" });
    range = { from, to, label: "Custom range" };
  }
  res.json(buildReport(range));
});

// ---------- Orders ----------
// Kitchen/cashier loads everything still open (staff only)
app.get("/api/orders", requireStaff, (req, res) => {
  const rows = db
    .prepare(
      "SELECT * FROM orders WHERE NOT (status = 'served' AND payment_status = 'paid') ORDER BY id"
    )
    .all();
  res.json(rows.map(formatOrder));
});

app.get("/api/orders/:id", requireStaff, (req, res) => {
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(formatOrder(row));
});

app.post("/api/orders", (req, res) => {
  const body = req.body || {};
  const type = body.type === undefined ? "dine_in" : String(body.type);
  if (!ORDER_TYPES.includes(type)) return res.status(400).json({ error: "Invalid order type" });
  const { items, payMethod } = body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Invalid order" });
  }
  if (!PAY_METHODS.includes(payMethod)) {
    return res.status(400).json({ error: "Invalid payment method" });
  }

  const extra = { type, name: "", phone: "", address: "", notes: "", scheduledFor: null, fee: 0 };
  let tableLabel;
  if (type === "dine_in") {
    if (!body.table) return res.status(400).json({ error: "Invalid order" });
    tableLabel = String(body.table);
  } else {
    const { fields, error } = cleanCustomer(body, type);
    if (error) return res.status(400).json({ error });
    Object.assign(extra, fields);
    tableLabel = type === "delivery" ? "Delivery" : "Pickup";
  }

  // The server looks up every price itself and never trusts the phone
  let subtotal = 0;
  const lines = [];
  for (const item of items) {
    const dish = db
      .prepare("SELECT * FROM menu_items WHERE id = ? AND active = 1")
      .get(Number(item.id));
    const qty = Number(item.qty);
    if (!dish || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      return res.status(400).json({ error: "Invalid item" });
    }
    if (!dish.available) {
      return res.status(400).json({ error: dish.name + " is sold out" });
    }
    subtotal += dish.price * qty;
    lines.push({ name: dish.name, qty, price: dish.price });
  }

  if (type !== "dine_in" && tooManyRemoteOrders(req.ip)) {
    return res.status(429).json({ error: "Too many orders from this phone. Please call the restaurant." });
  }
  if (type === "delivery") extra.fee = deliveryFeeFor(subtotal);
  const total = subtotal + extra.fee;

  // Dine-in UPI counts as paid (the soundbox confirms). Remote UPI waits for staff to confirm.
  const payStatus = type === "dine_in" && payMethod === "upi" ? "paid" : "unpaid";

  const orderId = saveOrder(tableLabel, total, payMethod, payStatus, lines, extra);
  const order = formatOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId));
  console.log("New order:", JSON.stringify(order));

  io.to("staff").emit("new-order", order);
  notifyN8n(order);
  res.json(order);
});

// Kitchen changes the food status (staff only)
app.patch("/api/orders/:id/status", requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid status" });
  }
  if (status === "out" && row.order_type !== "delivery") {
    return res.status(400).json({ error: "Only delivery orders can go out for delivery" });
  }

  db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(status, id);
  const order = formatOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(id));
  console.log("Order", id, "is now", status);

  emitUpdate(order);
  res.json(order);
});

// Cashier confirms a cash payment (staff only)
app.patch("/api/orders/:id/payment", requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (!PAY_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid payment status" });
  }

  db.prepare("UPDATE orders SET payment_status = ? WHERE id = ?").run(status, id);
  const order = formatOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(id));
  console.log("Order", id, "payment is now", status);

  emitUpdate(order);
  res.json(order);
});

// Staff screens (logged in with the PIN) join the staff room. Guests can only watch their own order.
io.use((socket, next) => {
  socket.data.staff = isStaffHeader(socket.handshake.headers.cookie || "");
  next();
});
io.on("connection", (socket) => {
  if (socket.data.staff) socket.join("staff");
  socket.on("watch-order", (id) => {
    const n = Number(id);
    if (Number.isInteger(n) && n > 0) socket.join("order:" + n);
  });
  console.log("A screen connected" + (socket.data.staff ? " (staff)" : ""));
});

server.listen(3000, () => console.log("Server running on http://localhost:3000"));
