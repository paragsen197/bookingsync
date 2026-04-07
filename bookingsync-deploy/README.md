# BookingSync — Airbnb Calendar Sync Server

Free, self-hosted booking management with automatic Airbnb calendar sync using iCal + Polling.

## How It Works

```
Your App ──(iCal feed)──→ Airbnb imports & blocks dates (2-6 hrs)
Airbnb ──(iCal export)──→ Your server polls every 10 min → Detects changes → Alerts you
```

## Features

- **iCal Feed Server** — Serves `.ics` calendar at `/ical/:propertyId.ics`
- **Cron Polling** — Fetches Airbnb's iCal every 10 min, detects new/cancelled bookings
- **Change Detection** — Diffs old vs new calendar, finds additions and removals
- **Notifications** — Email (Gmail SMTP) + Webhook alerts on booking changes
- **REST API** — Full booking CRUD, property management, sync status

## Quick Deploy to Render.com (Free)

### Step 1: Push to GitHub

```bash
# Create a new GitHub repo, then:
git init
git add .
git commit -m "BookingSync server"
git remote add origin https://github.com/YOUR_USERNAME/bookingsync.git
git branch -M main
git push -u origin main
```

### Step 2: Deploy on Render

1. Go to [render.com](https://render.com) and sign up (free)
2. Click **"New +"** → **"Web Service"**
3. Connect your GitHub account
4. Select the `bookingsync` repo
5. Settings:
   - **Name:** `bookingsync`
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Plan:** Free
6. Click **"Deploy Web Service"**

### Step 3: Set Environment Variables

In Render dashboard → your service → **Environment**:

| Variable | Value |
|----------|-------|
| `PORT` | `3001` |
| `POLL_INTERVAL_MINUTES` | `10` |
| `AIRBNB_ICAL_URL_P1` | _(from Airbnb, see below)_ |
| `NOTIFY_EMAIL` | `your@email.com` |
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_USER` | `your@gmail.com` |
| `SMTP_PASS` | `your-app-password` |

### Step 4: Connect to Airbnb

Your server is now live at: `https://bookingsync.onrender.com`

**Export (Your App → Airbnb):**
1. Open Airbnb → Host → Listings → Select property
2. Click **Pricing and Availability**
3. Scroll to **Calendar sync** → **Import calendar**
4. Paste: `https://bookingsync.onrender.com/ical/p1.ics`
5. Name it "BookingSync" → Save

**Import (Airbnb → Your App):**
1. On the same Airbnb page → **Export calendar**
2. Copy the URL (looks like `https://www.airbnb.com/calendar/ical/XXXXX.ics?s=...`)
3. Go to Render → Environment Variables
4. Set `AIRBNB_ICAL_URL_P1` = the URL you copied
5. Click Save → Render restarts automatically

**Done!** Your server now:
- Serves blocked dates to Airbnb via iCal
- Polls Airbnb every 10 minutes for new bookings
- Sends you email alerts when bookings are detected

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/ical/:propertyId.ics` | GET | iCal feed (paste into Airbnb) |
| `/api/bookings` | GET | List all bookings |
| `/api/bookings` | POST | Create a booking |
| `/api/bookings/:id/cancel` | PATCH | Cancel a booking |
| `/api/properties` | GET | List properties |
| `/api/properties/:id/airbnb-ical` | PUT | Set Airbnb iCal URL |
| `/api/poll/:propertyId` | POST | Manual poll trigger |
| `/api/poll-all` | POST | Poll all properties |
| `/api/poll-logs` | GET | View polling history |
| `/api/sync-status` | GET | Current sync status |

## Gmail App Password Setup

To receive email notifications:

1. Go to [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords)
2. You need 2FA enabled on your Google account
3. Generate an App Password for "Mail"
4. Use this 16-character password as `SMTP_PASS`

## Alternative Deployment Options

### Railway.app ($5/month)
```bash
npm install -g @railway/cli
railway login
railway init
railway up
railway variables set AIRBNB_ICAL_URL_P1="your-url"
```

### DigitalOcean ($4/month)
```bash
# SSH into your droplet
git clone https://github.com/YOUR_USERNAME/bookingsync.git
cd bookingsync
npm install
cp .env.example .env
# Edit .env with your values
npm install pm2 -g
pm2 start server.js --name bookingsync
pm2 save
pm2 startup
```

## Adding More Properties

Edit `server.js` → `store.properties` array to add more properties:

```javascript
{ id: 'p3', name: 'Your New Property', airbnbIcalUrl: process.env.AIRBNB_ICAL_URL_P3 || '' }
```

Then set `AIRBNB_ICAL_URL_P3` in your environment variables.

## License

MIT — use freely for your booking business.
