const express = require("express");
const cors = require("cors");
const path = require("path");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const menu = [
  { id: 1, name: "Kerala Meals", price: 120, emoji: "🍛" },
  { id: 2, name: "Parotta", price: 15, emoji: "🫓" },
  { id: 3, name: "Beef Fry", price: 150, emoji: "🥩" },
  { id: 4, name: "Chaya", price: 10, emoji: "☕" },
];

const orders = [];
const STATUSES = ["new", "preparing", "ready", "served"];

app.get("/api/menu", (req, res) => res.json(menu));

// QR code URL: /t/5 opens the menu for table 5
app.get("/t/:table", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Kitchen screen
app.get("/kitchen", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "kitchen.html"));
});

// Kitchen loads all active orders when the page opens
app.get("/api/orders", (req, res) => {
  res.json(orders.filter((o) => o.status !== "served"));
});

app.get("/api/orders/:id", (req, res) => {
  const order = orders.find((o) => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: "Not found" });
  res.json(order);
});

app.post("/api/orders", (req, res) => {
  const { table, items } = req.body;
  if (!table || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Invalid order" });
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

  const order = {
    id: orders.length + 1,
    table,
    items: lines,
    total,
    status: "new",
    createdAt: new Date(),
  };
  orders.push(order);
  console.log("New order:", JSON.stringify(order));

  io.emit("new-order", order); // shout to the kitchen screen
  res.json(order);
});

// Kitchen changes the status
app.patch("/api/orders/:id/status", (req, res) => {
  const order = orders.find((o) => o.id === Number(req.params.id));
  const { status } = req.body;
  if (!order) return res.status(404).json({ error: "Not found" });
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid status" });
  }
  order.status = status;
  console.log("Order", order.id, "is now", status);

  io.emit("order-updated", order); // tell kitchen and guest phones
  res.json(order);
});

io.on("connection", () => console.log("A screen connected"));

server.listen(3000, () => console.log("Server running on http://localhost:3000"));