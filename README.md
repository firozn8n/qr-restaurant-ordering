# QR Restaurant Ordering

A QR-code ordering system for restaurants. Guests scan the code on their table, browse a photo menu, order and pay by cash or UPI. The kitchen sees every order live, with a beep and a voice that reads out the dishes. The same app also takes **home delivery** and **pickup** orders, including pickups booked for later.

It is a full-stack project with real-time updates, an admin panel, n8n automations and a Docker deployment behind Traefik.

> **Status:** deployed on my own VPS and demoed to a local restaurant. It is a working demo, not yet in use by a restaurant. See [Known limitations](#known-limitations).

## Screenshots

| Guest menu | Menu editor |
|---|---|
| <img src="docs/screenshots/guest-menu.png" alt="Guest menu with categories and dish photos" width="420"> | <img src="docs/screenshots/admin.png" alt="Admin menu editor with photo upload" width="420"> |

**Kitchen screen:** dine-in, delivery and pickup orders, with pickups booked for later waiting in their own section.

<img src="docs/screenshots/kitchen.png" alt="Kitchen screen with dine-in, delivery and pickup orders and a Scheduled for later section" width="860">

**Telegram:** the alert for a new delivery order, and a daily sales report, both sent by n8n.

<img src="docs/screenshots/telegram-alert.png" alt="Telegram alert for a delivery order with customer details, and a daily sales report" width="460">

## Features

**For guests**
- Scan the table QR code and see the menu: categories, dish photos, veg and non-veg marks, sold-out dishes greyed out
- Order and pay by cash, or by UPI through a deep link that opens their UPI app
- Live status on their own phone: preparing, ready, served
- `/delivery` and `/pickup` links for orders from outside: name, phone, address, a delivery charge that is free above a minimum order, and pickup either as soon as possible or at a chosen time today or tomorrow

**For the kitchen and cashier** (`/kitchen`, PIN protected)
- Live order cards with a beep and a voice announcement of the dishes
- Different cards and next steps for dine-in, delivery (with "out for delivery") and pickup
- Customer name, tap-to-call phone and address on remote orders
- Pickups booked for later wait in a **Scheduled for later** section and move up an hour before their time, with a spoken reminder
- Cashier taps **Mark paid** for cash, and for UPI on remote orders

**For the owner** (`/admin`, PIN protected)
- Add, edit and delete dishes, change prices, hide dishes or mark them sold out
- Upload photos from a phone: the browser shrinks them before upload, and the server checks the file type

**Automation (n8n)**
- Every new order triggers a webhook, and an n8n workflow sends a Telegram alert
- Scheduled sales reports (daily, weekly, monthly) fetched from `/api/report` and sent to Telegram

## How it fits together

```mermaid
flowchart LR
    G["Guest phone<br/>scans QR"] -->|HTTPS| T["Traefik<br/>reverse proxy"]
    T --> A["Order app<br/>Node.js + Express"]
    A <-->|WebSocket| K["Kitchen screen"]
    A <-->|WebSocket| G
    A --- D[("SQLite + photos<br/>Docker volume")]
    A -->|"webhook on new order"| N["n8n"]
    N -->|Telegram Bot API| TG["Kitchen / owner chat"]
    N -->|"scheduled: GET /api/report"| A
    C["cron: nightly backup"] --> D
```

## Tech stack

| Part | Technology |
|---|---|
| Backend | Node.js 22, Express 5, REST API |
| Real time | Socket.IO |
| Database | SQLite (better-sqlite3, WAL mode) |
| Frontend | Plain HTML, CSS and JavaScript, no build step |
| Automation | n8n, Telegram Bot API |
| Deployment | Docker Compose, Traefik (HTTPS), Ubuntu VPS |

## Pages

| Address | Who | What |
|---|---|---|
| `/t/<table>` | Guest | Menu for a table, linked from the QR code |
| `/delivery` | Customer | Home delivery order |
| `/pickup` | Customer | Pickup order, now or at a chosen time |
| `/kitchen` | Staff | Live orders and cashier |
| `/admin` | Staff | Menu editor |
| `/login` | Staff | PIN login |

## API overview

| Endpoint | Access | Purpose |
|---|---|---|
| `GET /api/menu` | Public | Dishes that are switched on |
| `GET /api/config` | Public | Restaurant name, UPI details, delivery settings, pickup slots |
| `POST /api/orders` | Public | Place a dine-in, delivery or pickup order |
| `GET /api/orders` | Staff | Open orders |
| `PATCH /api/orders/:id/status` | Staff | Move an order along: preparing, ready, out, served |
| `PATCH /api/orders/:id/payment` | Staff | Mark an order paid |
| `/api/admin/menu` (GET, POST, PATCH, DELETE) | Staff | Manage dishes; `PUT` and `DELETE` on `/:id/photo` for photos |
| `GET /api/report` | Bearer token | Sales summary for a period or date range, in the restaurant's time zone |

## Design decisions and security notes

- **Prices are never trusted from the phone.** The server looks up every dish price itself and rejects sold-out or hidden dishes.
- **Staff pages need a PIN.** It is compared in constant time, the login cookie is HttpOnly and signed with HMAC, and five wrong tries lock that address out for five minutes.
- **Customer data stays private.** Names, phones and addresses are sent only to logged-in staff screens. A guest's phone is subscribed only to its own order and receives only status updates.
- **Output is escaped.** Table names come from the QR link and customer fields are typed by users, so the kitchen screen escapes them before showing them.
- **Remote orders are rate limited** to stop one phone flooding the kitchen.
- **Reports use a separate secret token**, sent as a Bearer header, with its own lockout. It is not the staff PIN.
- **Remote UPI orders are not marked paid automatically.** For dine-in, the guest is standing there. For delivery and pickup, staff confirm the payment first.
- **Times use the restaurant's own clock.** Reports and pickup slots are worked out in India time by default, so a late-night order lands on the right day.
- **Secrets stay out of the repo.** They live in `backend/.env`, which is git-ignored. See `backend/.env.example` for the names.

## Run it locally

You need Node.js 22 (the version the Docker image uses).

```bash
git clone https://github.com/firozn8n/qr-restaurant-ordering.git
cd qr-restaurant-ordering/backend
npm install
```

Create `backend/.env` from `backend/.env.example` (on Windows: `copy .env.example .env`) and set at least `STAFF_PIN`. Then:

```bash
node server.js
```

Open `http://localhost:3000/t/1` for the guest menu, `http://localhost:3000/admin` to edit the menu, and `http://localhost:3000/kitchen` for the kitchen screen. A starter menu of 16 dishes is added the first time the app runs.

To make printable QR codes for 12 tables:

```bash
node make-qr.js 12 https://your-domain.example "Your Restaurant"
```

## Deploy with Docker and Traefik

This assumes a server where Traefik is already running with a certificate resolver.

1. Clone the repo on the server.
2. Create `backend/.env` from `backend/.env.example`.
3. Copy `docker-compose.example.yml` to `docker-compose.yml` and change your domain, Traefik network name and certificate resolver.
4. Start it:

```bash
docker compose up -d --build
```

The database and dish photos live in the `qr_data` Docker volume, so updates do not touch them. To update later: `git pull`, then `docker compose up -d --build`.

To run several restaurants, give each its own folder with its own compose file, volume, `.env`, container name and domain.

## Automations and backups

- `n8n/qr-reports-schedule.json` is the reports workflow. Import it in n8n, choose your credentials, and set your Telegram chat ID. It runs daily, weekly and monthly in India time.
- `n8n/kitchen-alert-message.txt` is the Telegram message for the new-order alert, written as an n8n expression. It escapes customer text so Telegram's HTML mode never rejects a message.
- `scripts/qr-backup.sh` makes a safe copy of the database with SQLite's online backup, copies it and the photos to the host, and keeps 14 days. Schedule it with cron.

## Project structure

```
backend/
  server.js          API, live updates, PIN login, reports
  make-qr.js         printable QR codes for tables
  public/
    index.html       guest menu, delivery and pickup checkout
    kitchen.html     kitchen and cashier screen
    admin.html       menu editor
  Dockerfile
  .env.example
docker-compose.example.yml
n8n/                 workflow and alert message
scripts/             nightly backup
```

## Known limitations

- It takes orders; it does not replace billing software. There are no GST invoices.
- One shared staff PIN, no individual staff accounts.
- UPI is a deep link, so payment on remote orders is confirmed by staff by hand. A payment gateway such as Razorpay is the planned next step.
- SQLite on one server keeps things simple, but it is not built for many restaurants in one database. Each restaurant runs as its own copy.
- Opening hours must fall within one day, so a closing time after midnight is not supported yet.

## Roadmap

- Razorpay payments
- Malayalam and English toggle
- Charge-to-room for resorts
- Individual staff accounts
