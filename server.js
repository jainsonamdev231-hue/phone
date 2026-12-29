'use strict';

require('dotenv').config();

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_this_immediately';
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const PHONE_REGEX = /^\d{8}$/;

if (!process.env.JWT_SECRET) {
  console.warn('[WARN] JWT_SECRET is not set. Using an insecure fallback secret.');
}

// ---------------------------------------------------------------------------
// Database Adapter (PostgreSQL via DATABASE_URL, fallback to local SQLite)
// ---------------------------------------------------------------------------
let dbMode = 'sqlite';
let sqliteDb = null;
let pgPool = null;

async function initDatabase() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    const isLocalDb =
      DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');

    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: isLocalDb ? false : { rejectUnauthorized: false },
    });

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        phone_number VARCHAR(8) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    dbMode = 'postgres';
    console.log('[DB] Connected to PostgreSQL via DATABASE_URL');
  } else {
    const Database = require('better-sqlite3');
    sqliteDb = new Database(path.join(__dirname, 'phoneapp.db'));
    sqliteDb.pragma('journal_mode = WAL');
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone_number TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    dbMode = 'sqlite';
    console.log('[DB] Using local SQLite database (phoneapp.db)');
  }
}

async function findUserByPhone(phoneNumber) {
  if (dbMode === 'postgres') {
    const result = await pgPool.query(
      'SELECT id, phone_number, password_hash, created_at FROM users WHERE phone_number = $1',
      [phoneNumber]
    );
    return result.rows[0] || null;
  }
  return (
    sqliteDb
      .prepare(
        'SELECT id, phone_number, password_hash, created_at FROM users WHERE phone_number = ?'
      )
      .get(phoneNumber) || null
  );
}

async function createUser(phoneNumber, passwordHash) {
  if (dbMode === 'postgres') {
    const result = await pgPool.query(
      'INSERT INTO users (phone_number, password_hash) VALUES ($1, $2) RETURNING id, phone_number, created_at',
      [phoneNumber, passwordHash]
    );
    return result.rows[0];
  }
  const info = sqliteDb
    .prepare('INSERT INTO users (phone_number, password_hash) VALUES (?, ?)')
    .run(phoneNumber, passwordHash);
  return {
    id: info.lastInsertRowid,
    phone_number: phoneNumber,
  };
}

// ---------------------------------------------------------------------------
// Express App & Middleware
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        mediaSrc: ["'self'", 'blob:', 'mediastream:'],
        imgSrc: ["'self'", 'data:'],
      },
    },
  })
);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
});

function signToken(phoneNumber) {
  return jwt.sign({ phoneNumber }, JWT_SECRET, { expiresIn: '7d' });
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid authorization token.' });
  }
  const token = header.slice(7).trim();
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !PHONE_REGEX.test(String(decoded.phoneNumber || ''))) {
      return res.status(401).json({ error: 'Invalid token payload.' });
    }
    req.user = { phoneNumber: String(decoded.phoneNumber) };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Token expired or invalid. Please log in again.' });
  }
}

// ---------------------------------------------------------------------------
// Online Presence Tracking
// Map<phoneNumber: string, Set<socketId: string>>
// ---------------------------------------------------------------------------
const onlineUsers = new Map();
// Track active call / ringing links so sudden disconnects notify the peer
// Map<socketId: string, { peerPhone: string, peerSocketId: string | null }>
const activeLinks = new Map();

function addOnlineSocket(phoneNumber, socketId) {
  if (!onlineUsers.has(phoneNumber)) {
    onlineUsers.set(phoneNumber, new Set());
  }
  onlineUsers.get(phoneNumber).add(socketId);
}

function removeOnlineSocket(phoneNumber, socketId) {
  const sockets = onlineUsers.get(phoneNumber);
  if (!sockets) return;
  sockets.delete(socketId);
  if (sockets.size === 0) {
    onlineUsers.delete(phoneNumber);
  }
}

function isUserOnline(phoneNumber) {
  const sockets = onlineUsers.get(phoneNumber);
  return Boolean(sockets && sockets.size > 0);
}

function emitToUser(ioInstance, phoneNumber, eventName, payload, excludeSocketId = null) {
  const sockets = onlineUsers.get(phoneNumber);
  if (!sockets) return 0;
  let sent = 0;
  for (const sid of sockets) {
    if (excludeSocketId && sid === excludeSocketId) continue;
    ioInstance.to(sid).emit(eventName, payload);
    sent += 1;
  }
  return sent;
}

// ---------------------------------------------------------------------------
// REST API Routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true });
});

app.post('/api/signup', authLimiter, async (req, res) => {
  try {
    const phoneNumber = String((req.body && req.body.phoneNumber) || '').trim();
    const password = String((req.body && req.body.password) || '');

    if (!PHONE_REGEX.test(phoneNumber)) {
      return res.status(400).json({ error: 'Phone number must be exactly 8 digits (0-9).' });
    }
    if (password.length < 6 || password.length > 128) {
      return res
        .status(400)
        .json({ error: 'Password must be between 6 and 128 characters.' });
    }

    const existing = await findUserByPhone(phoneNumber);
    if (existing) {
      return res
        .status(409)
        .json({ error: 'This 8-digit number is already registered. Please log in.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await createUser(phoneNumber, passwordHash);

    const token = signToken(phoneNumber);
    return res.status(201).json({ token, phoneNumber });
  } catch (err) {
    if (err && (err.code === '23505' || err.code === 'SQLITE_CONSTRAINT_UNIQUE')) {
      return res
        .status(409)
        .json({ error: 'This 8-digit number is already registered. Please log in.' });
    }
    console.error('[SIGNUP ERROR]', err);
    return res.status(500).json({ error: 'Server error while creating account.' });
  }
});

app.post('/api/login', authLimiter, async (req, res) => {
  try {
    const phoneNumber = String((req.body && req.body.phoneNumber) || '').trim();
    const password = String((req.body && req.body.password) || '');

    if (!PHONE_REGEX.test(phoneNumber) || !password) {
      return res.status(400).json({ error: 'Enter a valid 8-digit number and password.' });
    }

    const user = await findUserByPhone(phoneNumber);
    if (!user) {
      return res.status(401).json({ error: 'Invalid phone number or password.' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid phone number or password.' });
    }

    const token = signToken(user.phone_number);
    return res.status(200).json({ token, phoneNumber: user.phone_number });
  } catch (err) {
    console.error('[LOGIN ERROR]', err);
    return res.status(500).json({ error: 'Server error while logging in.' });
  }
});

app.get('/api/me', authMiddleware, async (req, res) => {
  try {
    const user = await findUserByPhone(req.user.phoneNumber);
    if (!user) {
      return res.status(401).json({ error: 'Account no longer exists. Please sign up again.' });
    }
    return res.status(200).json({
      phoneNumber: user.phone_number,
      online: isUserOnline(user.phone_number),
    });
  } catch (err) {
    console.error('[ME ERROR]', err);
    return res.status(500).json({ error: 'Server error verifying session.' });
  }
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API route not found.' });
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------------------------------------------------------------------------
// HTTP & Socket.io Signaling Server
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: true,
    credentials: true,
  },
  pingInterval: 20000,
  pingTimeout: 20000,
});

io.use(async (socket, next) => {
  try {
    const rawToken =
      (socket.handshake.auth && socket.handshake.auth.token) ||
      (socket.handshake.query && socket.handshake.query.token) ||
      '';
    const token = String(rawToken).replace(/^Bearer\s+/i, '').trim();

    if (!token) {
      return next(new Error('Authentication required.'));
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const phoneNumber = String((decoded && decoded.phoneNumber) || '');
    if (!PHONE_REGEX.test(phoneNumber)) {
      return next(new Error('Invalid authentication token.'));
    }

    const user = await findUserByPhone(phoneNumber);
    if (!user) {
      return next(new Error('Account not found.'));
    }

    socket.phoneNumber = phoneNumber;
    return next();
  } catch (err) {
    return next(new Error('Invalid or expired authentication token.'));
  }
});

io.on('connection', (socket) => {
  const myPhone = socket.phoneNumber;
  addOnlineSocket(myPhone, socket.id);

  socket.on('call-user', ({ to } = {}) => {
    const targetPhone = String(to || '').trim();
    if (!PHONE_REGEX.test(targetPhone)) {
      socket.emit('user-offline', {
        to: targetPhone,
        message: 'Enter a valid 8-digit phone number.',
      });
      return;
    }

    if (targetPhone === myPhone) {
      socket.emit('user-offline', {
        to: targetPhone,
        message: 'You cannot call your own number.',
      });
      return;
    }

    if (!isUserOnline(targetPhone)) {
      socket.emit('user-offline', {
        to: targetPhone,
        message: `Number ${targetPhone} is currently offline or unreachable.`,
      });
      return;
    }

    activeLinks.set(socket.id, { peerPhone: targetPhone, peerSocketId: null });

    emitToUser(io, targetPhone, 'incoming-call', {
      from: myPhone,
      callerSocketId: socket.id,
    });
  });

  socket.on('call-accepted', ({ to, callerSocketId } = {}) => {
    const targetPhone = String(to || '').trim();
    if (!PHONE_REGEX.test(targetPhone)) return;

    activeLinks.set(socket.id, {
      peerPhone: targetPhone,
      peerSocketId: callerSocketId || null,
    });

    if (callerSocketId && io.sockets.sockets.has(callerSocketId)) {
      activeLinks.set(callerSocketId, {
        peerPhone: myPhone,
        peerSocketId: socket.id,
      });
      io.to(callerSocketId).emit('call-accepted', {
        from: myPhone,
        calleeSocketId: socket.id,
      });
    } else {
      emitToUser(io, targetPhone, 'call-accepted', {
        from: myPhone,
        calleeSocketId: socket.id,
      });
    }

    // Dismiss ringing on any other open tabs of this same user
    emitToUser(
      io,
      myPhone,
      'hang-up',
      { from: targetPhone, reason: 'answered-elsewhere' },
      socket.id
    );
  });

  socket.on('call-declined', ({ to, callerSocketId, reason } = {}) => {
    const targetPhone = String(to || '').trim();
    if (!PHONE_REGEX.test(targetPhone)) return;

    const declineReason = reason || 'declined';
    activeLinks.delete(socket.id);

    if (callerSocketId && io.sockets.sockets.has(callerSocketId)) {
      activeLinks.delete(callerSocketId);
      io.to(callerSocketId).emit('call-declined', {
        from: myPhone,
        reason: declineReason,
      });
    } else {
      emitToUser(io, targetPhone, 'call-declined', {
        from: myPhone,
        reason: declineReason,
      });
    }

    // Dismiss ringing on other open tabs of the declining user
    emitToUser(
      io,
      myPhone,
      'hang-up',
      { from: targetPhone, reason: 'declined-elsewhere' },
      socket.id
    );
  });

  socket.on('webrtc-offer', ({ to, targetSocketId, offer } = {}) => {
    const targetPhone = String(to || '').trim();
    if (!offer || !PHONE_REGEX.test(targetPhone)) return;

    const payload = { from: myPhone, fromSocketId: socket.id, offer };
    if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
      io.to(targetSocketId).emit('webrtc-offer', payload);
    } else {
      emitToUser(io, targetPhone, 'webrtc-offer', payload);
    }
  });

  socket.on('webrtc-answer', ({ to, targetSocketId, answer } = {}) => {
    const targetPhone = String(to || '').trim();
    if (!answer || !PHONE_REGEX.test(targetPhone)) return;

    const payload = { from: myPhone, fromSocketId: socket.id, answer };
    if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
      io.to(targetSocketId).emit('webrtc-answer', payload);
    } else {
      emitToUser(io, targetPhone, 'webrtc-answer', payload);
    }
  });

  socket.on('ice-candidate', ({ to, targetSocketId, candidate } = {}) => {
    const targetPhone = String(to || '').trim();
    if (!candidate || !PHONE_REGEX.test(targetPhone)) return;

    const payload = { from: myPhone, fromSocketId: socket.id, candidate };
    if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
      io.to(targetSocketId).emit('ice-candidate', payload);
    } else {
      emitToUser(io, targetPhone, 'ice-candidate', payload);
    }
  });

  socket.on('hang-up', ({ to, targetSocketId, reason } = {}) => {
    const targetPhone = String(to || '').trim();
    const endReason = reason || 'ended';

    activeLinks.delete(socket.id);
    if (targetSocketId) {
      activeLinks.delete(targetSocketId);
    }

    if (!PHONE_REGEX.test(targetPhone)) return;

    const payload = { from: myPhone, reason: endReason };
    if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
      io.to(targetSocketId).emit('hang-up', payload);
    } else {
      emitToUser(io, targetPhone, 'hang-up', payload);
    }
  });

  socket.on('disconnect', () => {
    removeOnlineSocket(myPhone, socket.id);

    const link = activeLinks.get(socket.id);
    if (link) {
      activeLinks.delete(socket.id);
      const payload = { from: myPhone, reason: 'disconnected' };
      if (link.peerSocketId && io.sockets.sockets.has(link.peerSocketId)) {
        activeLinks.delete(link.peerSocketId);
        io.to(link.peerSocketId).emit('hang-up', payload);
      } else if (link.peerPhone) {
        emitToUser(io, link.peerPhone, 'hang-up', payload);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Start Server
// ---------------------------------------------------------------------------
initDatabase()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`[SERVER] Phone Web App running on port ${PORT} (${dbMode})`);
    });
  })
  .catch((err) => {
    console.error('[FATAL] Failed to initialize database:', err);
    process.exit(1);
  });
