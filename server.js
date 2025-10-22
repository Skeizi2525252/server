require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// HTTP + WebSocket servers
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: '*',
  },
});

// Supabase configuration (loaded from environment)
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);

// In-memory stores for MVP auth and chat
const usersByUsername = new Map(); // username -> { id, username, password, displayName }
const tokensToUserId = new Map(); // token -> userId
const userIdToSocketIds = new Map(); // userId -> Set(socketId)
const messages = []; // { id, fromUserId, toUserId, text, timestamp }

function generateId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return crypto.randomBytes(16).toString('hex');
}

function getUserById(userId) {
  for (const user of usersByUsername.values()) {
    if (user.id === userId) return user;
  }
  return null;
}

function getUserFromToken(token) {
  if (!token) return null;
  const userId = tokensToUserId.get(token);
  if (!userId) return null;
  return getUserById(userId);
}

// Create invoice endpoint
app.post('/api/create-invoice', async (req, res) => {
    try {
        const { amount, currency, user_id } = req.body;

        // Validate input
        if (!amount || !currency || !user_id) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // Create transaction record
        const { data: transaction, error } = await supabase
            .from('transactions')
            .insert([
                {
                    user_id: user_id,
                    amount: amount,
                    type: 'deposit',
                    status: 'pending',
                    currency: currency
                }
            ])
            .select()
            .single();

        if (error) throw error;

        // Generate payment URL
        const paymentUrl = `https://t.me/RolseNotbot?start=pay_${transaction.id}`;

        res.json({
            success: true,
            payment_url: paymentUrl,
            transaction_id: transaction.id
        });

    } catch (error) {
        console.error('Error creating invoice:', error);
        res.status(500).json({ error: 'Failed to create invoice' });
    }
});

// Update balance endpoint
app.post('/api/user/deposit', async (req, res) => {
    try {
        const { amount, user_id } = req.body;

        // Validate input
        if (!amount || !user_id) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // Update user balance
        const { data: user, error } = await supabase
            .from('users')
            .update({ 
                balance: supabase.raw(`balance + ${amount}`),
                deposit: supabase.raw(`deposit + ${amount}`)
            })
            .eq('telegram_id', user_id)
            .select()
            .single();

        if (error) throw error;

        res.json({
            success: true,
            balance: user.balance
        });

    } catch (error) {
        console.error('Error updating balance:', error);
        res.status(500).json({ error: 'Failed to update balance' });
    }
});

// ---- Basic in-memory auth (MVP) ----
app.post('/api/register', (req, res) => {
  const { username, password, displayName } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }
  if (usersByUsername.has(username)) {
    return res.status(409).json({ error: 'username already exists' });
  }
  const user = {
    id: generateId(),
    username,
    password, // NOTE: Plaintext for MVP only. Do not use in production.
    displayName: displayName || username,
  };
  usersByUsername.set(username, user);
  const token = generateId();
  tokensToUserId.set(token, user.id);
  res.json({
    user: { id: user.id, username: user.username, displayName: user.displayName },
    token,
  });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }
  const existing = usersByUsername.get(username);
  if (!existing || existing.password !== password) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  const token = generateId();
  tokensToUserId.set(token, existing.id);
  res.json({
    user: { id: existing.id, username: existing.username, displayName: existing.displayName },
    token,
  });
});

app.get('/api/users', (_req, res) => {
  const list = Array.from(usersByUsername.values()).map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.displayName,
  }));
  res.json({ users: list });
});

// ---- Socket.io for 1:1 messaging (MVP) ----
io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  const user = getUserFromToken(typeof token === 'string' ? token : undefined);
  if (!user) {
    return next(new Error('unauthorized'));
  }
  socket.data.userId = user.id;
  next();
});

io.on('connection', (socket) => {
  const userId = socket.data.userId;
  if (!userId) {
    socket.disconnect(true);
    return;
  }

  // Track online sockets
  if (!userIdToSocketIds.has(userId)) userIdToSocketIds.set(userId, new Set());
  userIdToSocketIds.get(userId).add(socket.id);

  socket.emit('session', { userId });

  // Send message event
  socket.on('message:send', (payload, cb) => {
    try {
      const { toUserId, text, clientMessageId } = payload || {};
      if (!toUserId || !text) {
        cb && cb({ ok: false, error: 'toUserId and text are required' });
        return;
      }
      const toUser = getUserById(toUserId);
      if (!toUser) {
        cb && cb({ ok: false, error: 'recipient not found' });
        return;
      }
      const message = {
        id: generateId(),
        fromUserId: userId,
        toUserId,
        text: String(text),
        timestamp: Date.now(),
      };
      messages.push(message);

      // Ack back to sender
      cb && cb({ ok: true, message, clientMessageId });

      // Deliver to recipient if online
      const recipientSockets = userIdToSocketIds.get(toUserId);
      if (recipientSockets && recipientSockets.size > 0) {
        for (const sid of recipientSockets) {
          io.to(sid).emit('message:new', message);
        }
      }
    } catch (err) {
      cb && cb({ ok: false, error: 'internal error' });
    }
  });

  // Fetch conversation history between two users
  socket.on('messages:list', (payload, cb) => {
    const { withUserId, limit = 50, before } = payload || {};
    if (!withUserId) {
      cb && cb({ ok: false, error: 'withUserId is required' });
      return;
    }
    let conv = messages.filter((m) => {
      const between =
        (m.fromUserId === userId && m.toUserId === withUserId) ||
        (m.fromUserId === withUserId && m.toUserId === userId);
      if (!between) return false;
      if (before && m.timestamp >= Number(before)) return false;
      return true;
    });
    conv = conv.sort((a, b) => a.timestamp - b.timestamp).slice(-Number(limit));
    cb && cb({ ok: true, messages: conv });
  });

  socket.on('disconnect', () => {
    const set = userIdToSocketIds.get(userId);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) userIdToSocketIds.delete(userId);
    }
  });
});

// Start server
httpServer.listen(port, () => {
  console.log(`HTTP and WebSocket server listening on :${port}`);
});
