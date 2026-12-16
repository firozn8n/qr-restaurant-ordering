require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ---------- Database ----------
const db = new Database(process.env.DB_PATH || path.join(__dirname, "restaurant.db"));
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
`);

// Upgrade older databases: add payment columns if they are missing
const orderCols = db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name);
if (!orderCols.includes("pay_method")) {
  db.exec("ALTER TABLE orders ADD COLUMN pay_method TEXT NOT NULL DEFAULT 'cash'");
}
if (!orderCols.includes("payment_status")) {
  db.exec("ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid'");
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
  };
}

// Save an order and its items together (all or nothing).
// UPI orders count as paid: the shop's soundbox is the confirmation.
const saveOrder = db.transaction((table, total, payMethod, lines) => {
  const payStatus = payMethod === "upi" ? "paid" : "unpaid";
  const result = db
    .prepare(
      "INSERT INTO orders (table_no, total, pay_method, payment_status) VALUES (?, ?, ?, ?)"
    )
    .run(table, total, payMethod, payStatus);
  const orderId = Number(result.lastInsertRowid);
  const insertItem = db.prepare(
    "INSERT INTO order_items (order_id, name, qty, price) VALUES (?, ?, ?, ?)"
  );
  for (const l of lines) insertItem.run(orderId, l.name, l.qty, l.price);
  return orderId;
});

// ---------- Menu ----------
const menu = [
  { id: 1, name: "Kerala Meals", price: 120, emoji: "🍛" },
  { id: 2, name: "Parotta", price: 15, emoji: "🫓" },
  { id: 3, name: "Beef Fry", price: 150, emoji: "🥩" },
  { id: 4, name: "Chaya", price: 10, emoji: "☕" },
];

const STATUSES = ["new", "preparing", "ready", "served"];
const PAY_METHODS = ["cash", "upi"];
const PAY_STATUSES = ["unpaid", "paid"];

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

// ---------- Routes ----------
app.get("/api/menu", (req, res) => res.json(menu));

// Public payment details the guest page needs (a UPI ID is meant to be shared)
app.get("/api/config", (req, res) => {
  res.json({
    upiId: process.env.UPI_ID || "",
    upiName: process.env.UPI_NAME || "Restaurant",
  });
});

// QR code URL: /t/5 opens the menu for table 5
app.get("/t/:table", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/kitchen", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "kitchen.html"));
});

// Kitchen/cashier loads everything still open
app.get("/api/orders", (req, res) => {
  const rows = db
    .prepare(
      "SELECT * FROM orders WHERE NOT (status = 'served' AND payment_status = 'paid') ORDER BY id"
    )
    .all();
  res.json(rows.map(formatOrder));
});

app.get("/api/orders/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(formatOrder(row));
});

app.post("/api/orders", (req, res) => {
  const { table, items, payMethod } = req.body;
  if (!table || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Invalid order" });
  }
  if (!PAY_METHODS.includes(payMethod)) {
    return res.status(400).json({ error: "Invalid payment method" });
  }

  // The server calculates the price itself and never trusts the phone
  let total = 0;
  const lines = [];
  for (const item of items) {
    const dish = menu.find((m) => m.id === item.id);
    const qty = Number(item.qty);
    if (!dish || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      return res.status(400).json({ error: "Invalid item" });
    }
    total += dish.price * qty;
    lines.push({ name: dish.name, qty, price: dish.price });
  }

  const orderId = saveOrder(String(table), total, payMethod, lines);
  const order = formatOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId));
  console.log("New order:", JSON.stringify(order));

  io.emit("new-order", order);
  notifyN8n(order);
  res.json(order);
});

// Kitchen changes the food status
app.patch("/api/orders/:id/status", (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body;
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid status" });
  }

  db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(status, id);
  const order = formatOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(id));
  console.log("Order", id, "is now", status);

  io.emit("order-updated", order);
  res.json(order);
});

// Cashier confirms a cash payment
app.patch("/api/orders/:id/payment", (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body;
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (!PAY_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid payment status" });
  }

  db.prepare("UPDATE orders SET payment_status = ? WHERE id = ?").run(status, id);
  const order = formatOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(id));
  console.log("Order", id, "payment is now", status);

  io.emit("order-updated", order);
  res.json(order);
});

io.on("connection", () => console.log("A screen connected"));

server.listen(3000, () => console.log("Server running on http://localhost:3000"));