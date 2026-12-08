const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function formatMessageRow(row) {
  return {
    id: row.id,
    from: { id: row.sender_id, name: row.sender_name },
    to: { id: row.recipient_id, name: row.recipient_name },
    text: row.text,
    time: row.created_at,
    status: row.status,
    deliveredAt: row.delivered_at,
    seenAt: row.seen_at,
  };
}

function createDatabase(dbPath = path.join(__dirname, 'chat.db')) {
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_id         TEXT NOT NULL REFERENCES users(id),
      recipient_id      TEXT NOT NULL REFERENCES users(id),
      client_message_id TEXT,
      text              TEXT NOT NULL,
      status            TEXT NOT NULL DEFAULT 'sent'
                          CHECK (status IN ('sent', 'delivered', 'seen')),
      created_at        INTEGER NOT NULL,
      delivered_at      INTEGER,
      seen_at           INTEGER
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedup
      ON messages (sender_id, client_message_id)
      WHERE client_message_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_messages_pair_id
      ON messages (sender_id, recipient_id, id DESC);

    CREATE INDEX IF NOT EXISTS idx_messages_recipient_status
      ON messages (recipient_id, status, id);
  `);

  const upsertUserStmt = db.prepare(`
    INSERT INTO users (id, name, created_at)
    VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name
  `);

  const insertMessageStmt = db.prepare(`
    INSERT INTO messages (sender_id, recipient_id, client_message_id, text, status, created_at)
    VALUES (?, ?, ?, ?, 'sent', ?)
    ON CONFLICT (sender_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING
  `);

  const findByClientIdStmt = db.prepare(`
    SELECT m.id, m.sender_id, su.name AS sender_name,
           m.recipient_id, ru.name AS recipient_name,
           m.text, m.status, m.created_at, m.delivered_at, m.seen_at
    FROM messages m
    JOIN users su ON su.id = m.sender_id
    JOIN users ru ON ru.id = m.recipient_id
    WHERE m.sender_id = ? AND m.client_message_id = ?
  `);

  const historyStmt = db.prepare(`
    SELECT m.id, m.sender_id, su.name AS sender_name,
           m.recipient_id, ru.name AS recipient_name,
           m.text, m.status, m.created_at, m.delivered_at, m.seen_at
    FROM messages m
    JOIN users su ON su.id = m.sender_id
    JOIN users ru ON ru.id = m.recipient_id
    WHERE ((m.sender_id = ? AND m.recipient_id = ?)
        OR (m.sender_id = ? AND m.recipient_id = ?))
      AND (? IS NULL OR m.id < ?)
    ORDER BY m.id DESC
    LIMIT ?
  `);

  const pendingForRecipientStmt = db.prepare(`
    SELECT m.id, m.sender_id, su.name AS sender_name,
           m.recipient_id, ru.name AS recipient_name,
           m.text, m.status, m.created_at, m.delivered_at, m.seen_at
    FROM messages m
    JOIN users su ON su.id = m.sender_id
    JOIN users ru ON ru.id = m.recipient_id
    WHERE m.recipient_id = ? AND m.status = 'sent'
    ORDER BY m.id ASC
  `);

  const unreadCountsStmt = db.prepare(`
    SELECT sender_id, COUNT(*) AS count
    FROM messages
    WHERE recipient_id = ? AND status IN ('sent', 'delivered')
    GROUP BY sender_id
  `);

  const getUserByIdStmt = db.prepare(`
    SELECT id, name
    FROM users
    WHERE id = ?
  `);

  const knownPeersStmt = db.prepare(`
    SELECT u.id, u.name
    FROM users u
    JOIN (
      SELECT CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END AS peer_id,
             MAX(id) AS last_msg_id
      FROM messages
      WHERE sender_id = ? OR recipient_id = ?
      GROUP BY peer_id
    ) p ON p.peer_id = u.id
    ORDER BY p.last_msg_id DESC
  `);

  const markDeliveredStmt = db.prepare(`
    UPDATE messages
    SET status = 'delivered', delivered_at = ?
    WHERE id = ? AND recipient_id = ? AND status = 'sent'
    RETURNING id, sender_id
  `);

  const markSeenStmt = db.prepare(`
    UPDATE messages
    SET status = 'seen',
        delivered_at = COALESCE(delivered_at, ?),
        seen_at = ?
    WHERE id = ? AND recipient_id = ? AND status IN ('sent', 'delivered')
    RETURNING id, sender_id
  `);

  function upsertUser(user, now = Date.now()) {
    upsertUserStmt.run(user.id, user.name, now);
  }

  function getUserById(userId) {
    return getUserByIdStmt.get(userId) || null;
  }

  function getKnownPeers(userId) {
    return knownPeersStmt.all(userId, userId, userId);
  }

  function saveMessage({ sender, recipient, text, clientMessageId = null, now = Date.now() }) {
    if (clientMessageId !== null) {
      const existing = findByClientIdStmt.get(sender.id, clientMessageId);
      if (existing) {
        return { inserted: false, message: formatMessageRow(existing) };
      }
    }

    const res = insertMessageStmt.run(sender.id, recipient.id, clientMessageId, text, now);

    if (res.changes === 0 && clientMessageId !== null) {
      const existing = findByClientIdStmt.get(sender.id, clientMessageId);
      if (existing) {
        return { inserted: false, message: formatMessageRow(existing) };
      }
    }

    return {
      inserted: true,
      message: {
        id: Number(res.lastInsertRowid),
        from: sender,
        to: recipient,
        text,
        time: now,
        status: 'sent',
        deliveredAt: null,
        seenAt: null,
      },
    };
  }

  function getConversationHistory(userId, peerId, { beforeId = null, limit = 20 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const rows = historyStmt.all(
      userId, peerId,
      peerId, userId,
      beforeId, beforeId,
      safeLimit + 1
    );

    const hasMore = rows.length > safeLimit;
    const page = hasMore ? rows.slice(0, safeLimit) : rows;
    page.reverse(); // return oldest -> newest for chronological rendering

    return {
      messages: page.map(formatMessageRow),
      hasMore,
    };
  }

  function getPendingMessagesForRecipient(recipientId) {
    return pendingForRecipientStmt.all(recipientId).map(formatMessageRow);
  }

  function getUnreadCountsForRecipient(recipientId) {
    const counts = {};
    for (const row of unreadCountsStmt.all(recipientId)) {
      counts[row.sender_id] = Number(row.count);
    }
    return counts;
  }

  function advanceMessageStatuses(recipientId, messageIds, nextStatus, now = Date.now()) {
    const bySender = new Map();
    db.exec('BEGIN');
    try {
      for (const id of messageIds) {
        if (!Number.isInteger(id)) continue;
        const row = nextStatus === 'delivered'
          ? markDeliveredStmt.get(now, id, recipientId)
          : markSeenStmt.get(now, now, id, recipientId);

        if (!row) continue;
        if (!bySender.has(row.sender_id)) bySender.set(row.sender_id, []);
        bySender.get(row.sender_id).push(row.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return bySender;
  }

  return {
    upsertUser,
    getUserById,
    getKnownPeers,
    saveMessage,
    getConversationHistory,
    getPendingMessagesForRecipient,
    getUnreadCountsForRecipient,
    advanceMessageStatuses,
    close: () => db.close(),
  };
}

module.exports = { createDatabase };
