// ═══════════════════════════════════════════════════════════════════
// BookingSync Server — iCal + Webhook Polling Backend
// ═══════════════════════════════════════════════════════════════════
// 
// This Express server does three things:
//   1. Serves your iCal feed at /ical/:propertyId.ics
//      → Paste this URL into Airbnb's "Import Calendar" setting
//   2. Polls Airbnb's iCal export URL every 10 minutes
//      → Detects new/cancelled bookings automatically
//   3. Sends notifications when changes are detected
//      → Email, SMS, or webhook to your frontend
//
// SETUP:
//   npm init -y
//   npm install express node-cron node-fetch ical.js nodemailer cors dotenv
//   node server.js
//
// ENV VARS (.env file):
//   PORT=3001
//   AIRBNB_ICAL_URL_P1=https://www.airbnb.com/calendar/ical/XXXXX.ics?s=...
//   AIRBNB_ICAL_URL_P2=https://www.airbnb.com/calendar/ical/YYYYY.ics?s=...
//   NOTIFY_EMAIL=your@email.com
//   SMTP_HOST=smtp.gmail.com
//   SMTP_USER=your@gmail.com
//   SMTP_PASS=your-app-password
//   WEBHOOK_URL=http://localhost:3000/api/booking-update  (your frontend)
//   POLL_INTERVAL_MINUTES=10
// ═══════════════════════════════════════════════════════════════════

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const nodemailer = require('nodemailer');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3001;
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL_MINUTES || '10');

// ─── In-Memory Store (replace with MongoDB/PostgreSQL in production) ──
const store = {
  properties: [
    { id: 'p1', name: 'Sea View Villa, Goa', airbnbIcalUrl: process.env.AIRBNB_ICAL_URL_P1 || '' },
    { id: 'p2', name: 'Mountain Retreat, Manali', airbnbIcalUrl: process.env.AIRBNB_ICAL_URL_P2 || '' },
  ],
  bookings: [],
  pollLogs: [],
  lastIcalSnapshots: {},  // propertyId -> last fetched iCal text
};

// ─── iCal Generator ──────────────────────────────────────────────────
function generateICal(propertyId) {
  const prop = store.properties.find(p => p.id === propertyId);
  if (!prop) return null;

  const bookings = store.bookings.filter(b => b.propertyId === propertyId && b.status === 'confirmed');
  
  const events = bookings.map(b => {
    const dtStart = b.checkIn.replace(/-/g, '');
    const dtEnd = b.checkOut.replace(/-/g, '');
    return [
      'BEGIN:VEVENT',
      `DTSTART;VALUE=DATE:${dtStart}`,
      `DTEND;VALUE=DATE:${dtEnd}`,
      `SUMMARY:Booked - ${b.guestName}`,
      `DESCRIPTION:Source: ${b.source}\\nPhone: ${b.phone || 'N/A'}`,
      `UID:${b.id}@bookingsync.app`,
      'STATUS:CONFIRMED',
      'END:VEVENT',
    ].join('\r\n');
  });

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//BookingSync//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${prop.name}`,
    ...events,
    'END:VCALENDAR',
  ].join('\r\n');
}

// ─── iCal Parser (parses Airbnb's exported iCal) ────────────────────
function parseICal(icalText) {
  const events = [];
  const eventBlocks = icalText.split('BEGIN:VEVENT');
  
  for (let i = 1; i < eventBlocks.length; i++) {
    const block = eventBlocks[i].split('END:VEVENT')[0];
    const event = {};
    
    const lines = block.split(/\r?\n/);
    for (const line of lines) {
      if (line.startsWith('DTSTART')) {
        const val = line.split(':').pop().replace(/[^0-9]/g, '');
        if (val.length >= 8) {
          event.checkIn = `${val.slice(0,4)}-${val.slice(4,6)}-${val.slice(6,8)}`;
        }
      }
      if (line.startsWith('DTEND')) {
        const val = line.split(':').pop().replace(/[^0-9]/g, '');
        if (val.length >= 8) {
          event.checkOut = `${val.slice(0,4)}-${val.slice(4,6)}-${val.slice(6,8)}`;
        }
      }
      if (line.startsWith('SUMMARY')) {
        event.summary = line.split(':').slice(1).join(':').trim();
      }
      if (line.startsWith('UID')) {
        event.uid = line.split(':').slice(1).join(':').trim();
      }
      if (line.startsWith('DESCRIPTION')) {
        event.description = line.split(':').slice(1).join(':').trim();
      }
    }
    
    if (event.checkIn && event.checkOut) {
      events.push(event);
    }
  }
  
  return events;
}

// ─── Change Detection Engine ─────────────────────────────────────────
function detectChanges(propertyId, newEvents) {
  const existingAirbnb = store.bookings.filter(
    b => b.propertyId === propertyId && b.source === 'airbnb'
  );
  
  const changes = { added: [], removed: [], unchanged: 0 };
  
  // Find new bookings (in Airbnb feed but not in our store)
  for (const event of newEvents) {
    const exists = existingAirbnb.find(
      b => b.checkIn === event.checkIn && b.checkOut === event.checkOut
    );
    if (!exists) {
      changes.added.push({
        id: `airbnb_${Date.now()}_${Math.random().toString(36).substr(2,5)}`,
        propertyId,
        guestName: event.summary || 'Airbnb Guest',
        checkIn: event.checkIn,
        checkOut: event.checkOut,
        status: 'confirmed',
        source: 'airbnb',
        uid: event.uid,
        syncedAt: new Date().toISOString(),
      });
    } else {
      changes.unchanged++;
    }
  }
  
  // Find cancelled bookings (in our store but not in Airbnb feed)
  for (const booking of existingAirbnb) {
    const stillExists = newEvents.find(
      e => e.checkIn === booking.checkIn && e.checkOut === booking.checkOut
    );
    if (!stillExists) {
      changes.removed.push(booking);
    }
  }
  
  return changes;
}

// ─── Notification System ─────────────────────────────────────────────
async function sendNotification(changes, propertyName) {
  const messages = [];
  
  for (const added of changes.added) {
    messages.push(`NEW BOOKING: ${added.guestName} at ${propertyName} (${added.checkIn} → ${added.checkOut})`);
  }
  for (const removed of changes.removed) {
    messages.push(`CANCELLED: ${removed.guestName} at ${propertyName} (${removed.checkIn} → ${removed.checkOut})`);
  }
  
  if (messages.length === 0) return;
  
  console.log('\n🔔 BOOKING CHANGES DETECTED:');
  messages.forEach(m => console.log(`   ${m}`));
  
  // Email notification (if SMTP configured)
  if (process.env.SMTP_HOST && process.env.NOTIFY_EMAIL) {
    try {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: 587,
        secure: false,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      });
      
      await transporter.sendMail({
        from: process.env.SMTP_USER,
        to: process.env.NOTIFY_EMAIL,
        subject: `BookingSync: ${messages.length} change(s) at ${propertyName}`,
        text: messages.join('\n\n'),
        html: `<h2>Booking Changes Detected</h2>${messages.map(m => `<p>${m}</p>`).join('')}`,
      });
      console.log('   ✉️ Email notification sent');
    } catch (err) {
      console.error('   ❌ Email failed:', err.message);
    }
  }
  
  // Webhook notification (push to your frontend)
  if (process.env.WEBHOOK_URL) {
    try {
      const fetch = (await import('node-fetch')).default;
      await fetch(process.env.WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ changes, propertyName, timestamp: new Date().toISOString() }),
      });
      console.log('   🔗 Webhook notification sent');
    } catch (err) {
      console.error('   ❌ Webhook failed:', err.message);
    }
  }
}

// ─── Polling Engine ──────────────────────────────────────────────────
async function pollAirbnbCalendar(propertyId) {
  const prop = store.properties.find(p => p.id === propertyId);
  if (!prop || !prop.airbnbIcalUrl) {
    return { success: false, reason: 'No Airbnb iCal URL configured' };
  }
  
  const logEntry = {
    timestamp: new Date().toISOString(),
    propertyId,
    propertyName: prop.name,
    status: 'pending',
    changes: null,
  };
  
  try {
    const fetch = (await import('node-fetch')).default;
    const response = await fetch(prop.airbnbIcalUrl, {
      headers: { 'User-Agent': 'BookingSync/1.0' },
      timeout: 15000,
    });
    
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    
    const icalText = await response.text();
    const events = parseICal(icalText);
    const changes = detectChanges(propertyId, events);
    
    // Apply changes
    if (changes.added.length > 0) {
      store.bookings.push(...changes.added);
      await sendNotification(changes, prop.name);
    }
    
    if (changes.removed.length > 0) {
      for (const removed of changes.removed) {
        const idx = store.bookings.findIndex(b => b.id === removed.id);
        if (idx !== -1) {
          store.bookings[idx].status = 'cancelled';
        }
      }
      await sendNotification(changes, prop.name);
    }
    
    // Save snapshot for next diff
    store.lastIcalSnapshots[propertyId] = icalText;
    
    logEntry.status = 'success';
    logEntry.changes = {
      added: changes.added.length,
      removed: changes.removed.length,
      unchanged: changes.unchanged,
      totalEvents: events.length,
    };
    
    console.log(`✅ Polled ${prop.name}: ${events.length} events, ${changes.added.length} new, ${changes.removed.length} cancelled`);
    
  } catch (err) {
    logEntry.status = 'error';
    logEntry.error = err.message;
    console.error(`❌ Poll failed for ${prop.name}:`, err.message);
  }
  
  store.pollLogs.unshift(logEntry);
  if (store.pollLogs.length > 100) store.pollLogs.length = 100;  // Keep last 100
  
  return logEntry;
}

// ─── API Routes ──────────────────────────────────────────────────────

// Serve iCal feed (Airbnb imports this URL)
app.get('/ical/:propertyId.ics', (req, res) => {
  const ical = generateICal(req.params.propertyId);
  if (!ical) {
    return res.status(404).send('Property not found');
  }
  res.set({
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': `attachment; filename="${req.params.propertyId}.ics"`,
    'Cache-Control': 'no-cache, no-store, must-revalidate',
  });
  res.send(ical);
});

// Get all bookings
app.get('/api/bookings', (req, res) => {
  const { propertyId } = req.query;
  let bookings = store.bookings;
  if (propertyId) bookings = bookings.filter(b => b.propertyId === propertyId);
  res.json(bookings);
});

// Create a new booking (auto-updates iCal feed)
app.post('/api/bookings', (req, res) => {
  const booking = {
    id: `direct_${Date.now()}`,
    propertyId: req.body.propertyId,
    guestName: req.body.guestName,
    checkIn: req.body.checkIn,
    checkOut: req.body.checkOut,
    phone: req.body.phone || '',
    email: req.body.email || '',
    status: 'confirmed',
    source: 'direct',
    createdAt: new Date().toISOString(),
  };
  store.bookings.push(booking);
  console.log(`📝 New booking: ${booking.guestName} (${booking.checkIn} → ${booking.checkOut})`);
  res.json({ success: true, booking, message: 'iCal feed updated automatically. Airbnb will sync within 2-6 hours.' });
});

// Cancel a booking
app.patch('/api/bookings/:id/cancel', (req, res) => {
  const booking = store.bookings.find(b => b.id === req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  booking.status = 'cancelled';
  res.json({ success: true, booking });
});

// Get properties
app.get('/api/properties', (req, res) => {
  res.json(store.properties);
});

// Set Airbnb iCal URL for a property
app.put('/api/properties/:id/airbnb-ical', (req, res) => {
  const prop = store.properties.find(p => p.id === req.params.id);
  if (!prop) return res.status(404).json({ error: 'Property not found' });
  prop.airbnbIcalUrl = req.body.url;
  console.log(`🔗 Set Airbnb iCal URL for ${prop.name}`);
  res.json({ success: true, message: 'Airbnb iCal URL saved. Polling will start on next cycle.' });
});

// Manual poll trigger
app.post('/api/poll/:propertyId', async (req, res) => {
  const result = await pollAirbnbCalendar(req.params.propertyId);
  res.json(result);
});

// Poll all properties
app.post('/api/poll-all', async (req, res) => {
  const results = [];
  for (const prop of store.properties) {
    if (prop.airbnbIcalUrl) {
      results.push(await pollAirbnbCalendar(prop.id));
    }
  }
  res.json(results);
});

// Get polling logs
app.get('/api/poll-logs', (req, res) => {
  res.json(store.pollLogs);
});

// Get sync status
app.get('/api/sync-status', (req, res) => {
  const lastPoll = store.pollLogs[0] || null;
  const nextPoll = lastPoll 
    ? new Date(new Date(lastPoll.timestamp).getTime() + POLL_INTERVAL * 60000).toISOString()
    : 'Not started';
  
  res.json({
    method: 'ical-polling',
    pollInterval: `${POLL_INTERVAL} minutes`,
    lastPoll: lastPoll?.timestamp || 'Never',
    lastPollStatus: lastPoll?.status || 'N/A',
    nextPoll,
    propertiesConfigured: store.properties.filter(p => p.airbnbIcalUrl).length,
    totalBookings: store.bookings.length,
    airbnbBookings: store.bookings.filter(b => b.source === 'airbnb').length,
    directBookings: store.bookings.filter(b => b.source === 'direct').length,
  });
});

// Webhook endpoint (receives notifications from polling engine)
app.post('/api/booking-update', (req, res) => {
  console.log('📨 Webhook received:', JSON.stringify(req.body, null, 2));
  // In production: update your frontend via WebSocket/SSE
  res.json({ received: true });
});

// ─── Cron Scheduler ──────────────────────────────────────────────────
// Runs every N minutes based on POLL_INTERVAL
const cronExpression = `*/${POLL_INTERVAL} * * * *`;

cron.schedule(cronExpression, async () => {
  console.log(`\n⏰ [${new Date().toISOString()}] Running scheduled poll...`);
  for (const prop of store.properties) {
    if (prop.airbnbIcalUrl) {
      await pollAirbnbCalendar(prop.id);
    }
  }
});

// ─── Start Server ────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║  BookingSync Server Running                                  ║
║                                                              ║
║  📡 iCal Feed:  http://localhost:${PORT}/ical/p1.ics          ║
║  📊 Dashboard:  http://localhost:${PORT}/api/sync-status      ║
║  📋 Bookings:   http://localhost:${PORT}/api/bookings         ║
║  🔄 Poll Logs:  http://localhost:${PORT}/api/poll-logs        ║
║                                                              ║
║  ⏰ Polling every ${POLL_INTERVAL} minutes for Airbnb changes       ║
║                                                              ║
║  SETUP STEPS:                                                ║
║  1. Set AIRBNB_ICAL_URL_P1 in .env (from Airbnb calendar)   ║
║  2. Paste http://YOUR_DOMAIN/ical/p1.ics into Airbnb        ║
║  3. Bookings will auto-sync within ${POLL_INTERVAL} minutes          ║
╚══════════════════════════════════════════════════════════════╝
  `);
});
