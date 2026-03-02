const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_EMAILS = new Set(
  String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => String(email || '').trim().toLowerCase())
    .filter(Boolean)
);
const FIRST_USER_IS_ADMIN = process.env.FIRST_USER_IS_ADMIN !== '0';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const JWT_EXPIRES_IN = '7d';
const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_PRIORITIES = ['low', 'medium', 'high'];
const ALLOWED_RECURRENCE_RULES = ['none', 'daily', 'weekly', 'monthly'];
const MAX_TAG_COUNT = 8;
const MAX_TAG_LENGTH = 24;
const MAX_BACKUP_ITEMS = 2000;

const dataDir = path.join(__dirname, 'data');
const publicDir = path.join(__dirname, 'public');
const uploadsDir = path.join(publicDir, 'uploads');

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

ensureDir(dataDir);
ensureDir(uploadsDir);

const dbPath = path.join(dataDir, 'todos.db');
const db = new sqlite3.Database(dbPath);

const imageMimeToExt = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif'
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, uploadsDir);
    },
    filename: (_req, file, cb) => {
      const ext = imageMimeToExt[file.mimetype] || '.bin';
      const fileName = `${Date.now()}-${crypto.randomUUID()}${ext}`;
      cb(null, fileName);
    }
  }),
  fileFilter: (_req, file, cb) => {
    if (!imageMimeToExt[file.mimetype]) {
      cb(new Error('INVALID_IMAGE_TYPE'));
      return;
    }
    cb(null, true);
  },
  limits: {
    fileSize: MAX_PHOTO_SIZE_BYTES
  }
});

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onResult(err) {
      if (err) {
        reject(err);
        return;
      }
      resolve(this);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(rows);
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(row);
    });
  });
}

async function initDb() {
  await run('PRAGMA foreign_keys = ON');

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      profile_image_url TEXT,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      text TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      image_url TEXT,
      due_date TEXT,
      priority TEXT NOT NULL DEFAULT 'medium',
      tags_json TEXT NOT NULL DEFAULT '[]',
      recurrence_rule TEXT NOT NULL DEFAULT 'none',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  const todoColumns = await all('PRAGMA table_info(todos)');
  const userColumns = await all('PRAGMA table_info(users)');
  if (!userColumns.some((column) => column.name === 'profile_image_url')) {
    await run('ALTER TABLE users ADD COLUMN profile_image_url TEXT');
  }
  if (!userColumns.some((column) => column.name === 'nickname')) {
    await run('ALTER TABLE users ADD COLUMN nickname TEXT');
  }
  if (!userColumns.some((column) => column.name === 'is_admin')) {
    await run('ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0');
  }

  if (!todoColumns.some((column) => column.name === 'user_id')) {
    await run('ALTER TABLE todos ADD COLUMN user_id INTEGER');
  }
  if (!todoColumns.some((column) => column.name === 'completed_at')) {
    await run('ALTER TABLE todos ADD COLUMN completed_at TEXT');
  }
  if (!todoColumns.some((column) => column.name === 'image_url')) {
    await run('ALTER TABLE todos ADD COLUMN image_url TEXT');
  }
  if (!todoColumns.some((column) => column.name === 'due_date')) {
    await run('ALTER TABLE todos ADD COLUMN due_date TEXT');
  }
  if (!todoColumns.some((column) => column.name === 'priority')) {
    await run("ALTER TABLE todos ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'");
  }
  if (!todoColumns.some((column) => column.name === 'tags_json')) {
    await run("ALTER TABLE todos ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!todoColumns.some((column) => column.name === 'recurrence_rule')) {
    await run("ALTER TABLE todos ADD COLUMN recurrence_rule TEXT NOT NULL DEFAULT 'none'");
  }
  if (!todoColumns.some((column) => column.name === 'sort_order')) {
    await run('ALTER TABLE todos ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }

  await run("UPDATE todos SET priority = 'medium' WHERE priority IS NULL OR TRIM(priority) = ''");
  await run("UPDATE todos SET tags_json = '[]' WHERE tags_json IS NULL OR TRIM(tags_json) = ''");
  await run("UPDATE todos SET recurrence_rule = 'none' WHERE recurrence_rule IS NULL OR TRIM(recurrence_rule) = ''");
  await run('UPDATE todos SET sort_order = 0 WHERE sort_order IS NULL');

  await run('CREATE INDEX IF NOT EXISTS idx_todos_user_id ON todos(user_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_todos_user_sort_order ON todos(user_id, sort_order DESC)');

  await run(`
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id INTEGER,
      action_type TEXT NOT NULL,
      details_json TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `);
}

function normalizeEmail(email = '') {
  return String(email).trim().toLowerCase();
}

function isAdminUser(user) {
  if (!user) {
    return false;
  }

  if (user.is_admin === 1 || user.is_admin === true) {
    return true;
  }

  const normalizedEmail = normalizeEmail(user.email);
  if (ADMIN_EMAILS.has(normalizedEmail)) {
    return true;
  }

  if (FIRST_USER_IS_ADMIN && Number(user.id) === 1) {
    return true;
  }

  return false;
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function sanitizeUser(user) {
  if (!user) {
    return null;
  }

  return {
    id: user.id,
    name: user.name,
    nickname: user.nickname || null,
    email: user.email,
    profile_image_url: user.profile_image_url || null,
    is_admin: isAdminUser(user),
    created_at: user.created_at
  };
}

function transformTodo(row) {
  return {
    id: row.id,
    text: row.text,
    completed: Boolean(row.completed),
    completed_at: row.completed_at || null,
    image_url: row.image_url || null,
    due_date: row.due_date || null,
    priority: ALLOWED_PRIORITIES.includes(row.priority) ? row.priority : 'medium',
    tags: parseStoredTags(row.tags_json),
    recurrence: ALLOWED_RECURRENCE_RULES.includes(row.recurrence_rule) ? row.recurrence_rule : 'none',
    sort_order: Number.isInteger(row.sort_order) ? row.sort_order : 0,
    created_at: row.created_at
  };
}

function signToken(user) {
  return jwt.sign({ sub: user.id, email: user.email }, JWT_SECRET, {
    expiresIn: JWT_EXPIRES_IN
  });
}

function getAuthToken(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice(7).trim();
}

function parseBooleanInput(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === 'true' || lowered === '1') {
      return true;
    }
    if (lowered === 'false' || lowered === '0') {
      return false;
    }
  }
  return undefined;
}

function parseDueDateInput(value) {
  if (value === undefined) {
    return { provided: false, value: null };
  }
  if (value === null) {
    return { provided: true, value: null };
  }

  const dateText = String(value).trim();
  if (!dateText) {
    return { provided: true, value: null };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) {
    return { provided: true, error: 'due_date alani YYYY-AA-GG formatinda olmali.' };
  }

  const parsed = new Date(`${dateText}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateText) {
    return { provided: true, error: 'Gecersiz due_date degeri gonderildi.' };
  }

  return { provided: true, value: dateText };
}

function parsePriorityInput(value) {
  if (value === undefined) {
    return { provided: false, value: null };
  }
  if (value === null) {
    return { provided: true, error: 'priority alani bos olamaz.' };
  }

  const normalized = String(value).trim().toLowerCase();
  if (!ALLOWED_PRIORITIES.includes(normalized)) {
    return { provided: true, error: 'priority alani low, medium veya high olmali.' };
  }

  return { provided: true, value: normalized };
}

function parseRecurrenceInput(value) {
  if (value === undefined) {
    return { provided: false, value: null };
  }
  if (value === null) {
    return { provided: true, error: 'recurrence alani bos olamaz.' };
  }

  const normalized = String(value).trim().toLowerCase();
  if (!ALLOWED_RECURRENCE_RULES.includes(normalized)) {
    return { provided: true, error: 'recurrence alani none, daily, weekly veya monthly olmali.' };
  }

  return { provided: true, value: normalized };
}

function addDaysToDateText(dateText, days) {
  const baseDate = new Date(`${dateText}T00:00:00.000Z`);
  if (Number.isNaN(baseDate.getTime())) {
    return null;
  }

  baseDate.setUTCDate(baseDate.getUTCDate() + days);
  return baseDate.toISOString().slice(0, 10);
}

function addMonthsToDateText(dateText, months) {
  const parts = String(dateText || '').split('-').map((part) => Number(part));
  const [year, month, day] = parts;
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }

  const baseMonthIndex = month - 1;
  const targetMonthIndex = baseMonthIndex + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedTargetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, normalizedTargetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInTargetMonth);
  const result = new Date(Date.UTC(targetYear, normalizedTargetMonth, clampedDay));
  return result.toISOString().slice(0, 10);
}

function computeNextDueDate(currentDueDate, recurrenceRule) {
  if (!currentDueDate || recurrenceRule === 'none') {
    return null;
  }

  if (recurrenceRule === 'daily') {
    return addDaysToDateText(currentDueDate, 1);
  }
  if (recurrenceRule === 'weekly') {
    return addDaysToDateText(currentDueDate, 7);
  }
  if (recurrenceRule === 'monthly') {
    return addMonthsToDateText(currentDueDate, 1);
  }
  return null;
}

function normalizeTagList(list) {
  const normalized = [];
  const seen = new Set();

  for (const entry of list) {
    const tag = String(entry || '')
      .trim()
      .replace(/\s+/g, ' ');

    if (!tag) {
      continue;
    }
    if (tag.length > MAX_TAG_LENGTH) {
      return {
        ok: false,
        error: `Her etiket en fazla ${MAX_TAG_LENGTH} karakter olabilir.`
      };
    }

    const key = tag.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(tag);

    if (normalized.length > MAX_TAG_COUNT) {
      return {
        ok: false,
        error: `En fazla ${MAX_TAG_COUNT} etiket ekleyebilirsin.`
      };
    }
  }

  return { ok: true, value: normalized };
}

function parseTagsInput(value) {
  if (value === undefined) {
    return { provided: false, value: [] };
  }

  let source = value;
  if (source === null) {
    source = [];
  }

  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed) {
      source = [];
    } else if (trimmed.startsWith('[')) {
      try {
        source = JSON.parse(trimmed);
      } catch (_error) {
        return { provided: true, error: 'tags alani gecerli bir dizi olmali.' };
      }
    } else {
      source = trimmed.split(',');
    }
  }

  if (!Array.isArray(source)) {
    return { provided: true, error: 'tags alani dizi formatinda olmali.' };
  }

  const normalized = normalizeTagList(source);
  if (!normalized.ok) {
    return { provided: true, error: normalized.error };
  }

  return { provided: true, value: normalized.value };
}

function parseStoredTags(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const normalized = normalizeTagList(parsed);
    return normalized.ok ? normalized.value : [];
  } catch (_error) {
    return [];
  }
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getLocalIpv4Addresses() {
  const interfaces = os.networkInterfaces();
  const ips = [];

  Object.values(interfaces).forEach((items) => {
    (items || []).forEach((item) => {
      if (!item || item.family !== 'IPv4' || item.internal) {
        return;
      }
      ips.push(item.address);
    });
  });

  return Array.from(new Set(ips));
}

async function deleteUploadedImage(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.startsWith('/uploads/')) {
    return;
  }
  const fileName = path.basename(imageUrl);
  const absPath = path.join(uploadsDir, fileName);
  try {
    await fs.promises.unlink(absPath);
  } catch (_error) {
    // Dosya zaten silinmis veya yok olabilir.
  }
}

async function requireAuth(req, res, next) {
  const token = getAuthToken(req);
  if (!token) {
    res.status(401).json({ error: 'Oturum gerekli.' });
    return;
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const userId = Number(payload.sub);

    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(401).json({ error: 'Gecersiz oturum.' });
      return;
    }

    const user = await get(
      'SELECT id, name, nickname, email, profile_image_url, is_admin, created_at FROM users WHERE id = ?',
      [userId]
    );

    if (!user) {
      res.status(401).json({ error: 'Kullanici bulunamadi.' });
      return;
    }

    req.user = user;
    next();
  } catch (_error) {
    res.status(401).json({ error: 'Oturum suresi dolmus veya gecersiz.' });
  }
}

function requireAdmin(req, res, next) {
  if (!isAdminUser(req.user)) {
    res.status(403).json({ error: 'Bu islem icin yonetici yetkisi gerekli.' });
    return;
  }
  next();
}

app.use(express.json());
app.use(express.static(publicDir));

app.get('/health', (_req, res) => {
  res.json({ ok: true, date: new Date().toISOString() });
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const email = normalizeEmail(req.body?.email);
    const nickname = String(req.body?.nickname || '').trim();
    const password = String(req.body?.password || '');

    if (name.length < 2 || name.length > 60) {
      res.status(400).json({ error: 'Ad 2-60 karakter olmali.' });
      return;
    }

    if (nickname.length > 30) {
      res.status(400).json({ error: 'Takma ad en fazla 30 karakter olabilir.' });
      return;
    }

    if (!isValidEmail(email)) {
      res.status(400).json({ error: 'Gecerli bir e-posta girin.' });
      return;
    }

    if (password.length < 6) {
      res.status(400).json({ error: 'Sifre en az 6 karakter olmali.' });
      return;
    }

    const existing = await get('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      res.status(409).json({ error: 'Bu e-posta zaten kayitli.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const result = await run(
      'INSERT INTO users (name, nickname, email, password_hash) VALUES (?, ?, ?, ?)',
      [name, nickname || null, email, passwordHash]
    );

    const user = await get(
      'SELECT id, name, nickname, email, profile_image_url, is_admin, created_at FROM users WHERE id = ?',
      [result.lastID]
    );

    const token = signToken(user);
    res.status(201).json({ token, user: sanitizeUser(user) });
  } catch (_error) {
    res.status(500).json({ error: 'Kayit islemi basarisiz.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');

    if (!isValidEmail(email) || !password) {
      res.status(400).json({ error: 'E-posta ve sifre gerekli.' });
      return;
    }

    const userWithHash = await get(
      'SELECT id, name, nickname, email, profile_image_url, is_admin, password_hash, created_at FROM users WHERE email = ?',
      [email]
    );

    if (!userWithHash) {
      res.status(401).json({ error: 'E-posta veya sifre hatali.' });
      return;
    }

    const valid = await bcrypt.compare(password, userWithHash.password_hash);
    if (!valid) {
      res.status(401).json({ error: 'E-posta veya sifre hatali.' });
      return;
    }

    const token = signToken(userWithHash);
    res.json({ token, user: sanitizeUser(userWithHash) });
  } catch (_error) {
    res.status(500).json({ error: 'Giris islemi basarisiz.' });
  }
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

app.patch('/api/auth/profile', requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const nickname = String(req.body?.nickname || '').trim();

    if (name.length < 2 || name.length > 60) {
      res.status(400).json({ error: 'Ad 2-60 karakter olmali.' });
      return;
    }

    if (nickname.length > 30) {
      res.status(400).json({ error: 'Takma ad en fazla 30 karakter olabilir.' });
      return;
    }

    await run('UPDATE users SET name = ?, nickname = ? WHERE id = ?', [
      name,
      nickname || null,
      req.user.id
    ]);

    const updatedUser = await get(
      'SELECT id, name, nickname, email, profile_image_url, is_admin, created_at FROM users WHERE id = ?',
      [req.user.id]
    );

    res.json({ user: sanitizeUser(updatedUser) });
  } catch (_error) {
    res.status(500).json({ error: 'Profil guncellenemedi.' });
  }
});

app.patch('/api/auth/profile-photo', requireAuth, upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'Profil fotografi secilmedi.' });
      return;
    }

    const newImageUrl = `/uploads/${req.file.filename}`;
    await run('UPDATE users SET profile_image_url = ? WHERE id = ?', [newImageUrl, req.user.id]);

    const updatedUser = await get(
      'SELECT id, name, nickname, email, profile_image_url, is_admin, created_at FROM users WHERE id = ?',
      [req.user.id]
    );

    if (req.user.profile_image_url && req.user.profile_image_url !== newImageUrl) {
      await deleteUploadedImage(req.user.profile_image_url);
    }

    res.json({ user: sanitizeUser(updatedUser) });
  } catch (_error) {
    if (req.file) {
      await deleteUploadedImage(`/uploads/${req.file.filename}`);
    }
    res.status(500).json({ error: 'Profil fotografi guncellenemedi.' });
  }
});

app.delete('/api/auth/profile-photo', requireAuth, async (req, res) => {
  try {
    const existingUser = await get('SELECT profile_image_url FROM users WHERE id = ?', [req.user.id]);

    if (existingUser?.profile_image_url) {
      await run('UPDATE users SET profile_image_url = NULL WHERE id = ?', [req.user.id]);
      await deleteUploadedImage(existingUser.profile_image_url);
    }

    const updatedUser = await get(
      'SELECT id, name, nickname, email, profile_image_url, is_admin, created_at FROM users WHERE id = ?',
      [req.user.id]
    );

    res.json({ user: sanitizeUser(updatedUser) });
  } catch (_error) {
    res.status(500).json({ error: 'Profil fotografi silinemedi.' });
  }
});

app.get('/api/admin/summary', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const usersRow = await get('SELECT COUNT(*) AS count FROM users');
    const todosRow = await get('SELECT COUNT(*) AS count FROM todos');
    const doneRow = await get('SELECT COUNT(*) AS count FROM todos WHERE completed = 1');
    const withPhotoRow = await get('SELECT COUNT(*) AS count FROM todos WHERE image_url IS NOT NULL');

    const totalTodos = Number(todosRow?.count || 0);
    const completedTodos = Number(doneRow?.count || 0);

    res.json({
      users: Number(usersRow?.count || 0),
      todos: totalTodos,
      completed_todos: completedTodos,
      active_todos: Math.max(totalTodos - completedTodos, 0),
      todos_with_photo: Number(withPhotoRow?.count || 0)
    });
  } catch (_error) {
    res.status(500).json({ error: 'Yonetim ozeti alinamadi.' });
  }
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rawLimit = Number(req.query?.limit || 100);
    const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;

    const rows = await all(
      `
        SELECT
          u.id,
          u.name,
          u.nickname,
          u.email,
          u.profile_image_url,
          u.is_admin,
          u.created_at,
          (
            SELECT COUNT(*) FROM todos t WHERE t.user_id = u.id
          ) AS todo_count,
          (
            SELECT COUNT(*) FROM todos t WHERE t.user_id = u.id AND t.completed = 1
          ) AS completed_count
        FROM users u
        ORDER BY u.id DESC
        LIMIT ?
      `,
      [limit]
    );

    res.json(
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        nickname: row.nickname || null,
        email: row.email,
        profile_image_url: row.profile_image_url || null,
        is_admin: isAdminUser(row),
        todo_count: Number(row.todo_count || 0),
        completed_count: Number(row.completed_count || 0),
        created_at: row.created_at
      }))
    );
  } catch (_error) {
    res.status(500).json({ error: 'Kullanici listesi alinamadi.' });
  }
});

app.patch('/api/admin/users/:id/role', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Gecersiz kullanici id.' });
      return;
    }

    if (id === Number(req.user.id)) {
      res.status(400).json({ error: 'Kendi rolunu degistiremezsin.' });
      return;
    }

    const isAdmin = parseBooleanInput(req.body.is_admin);
    if (isAdmin === undefined) {
      res.status(400).json({ error: 'is_admin degeri gerekli.' });
      return;
    }

    const existing = await get('SELECT id FROM users WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Kullanici bulunamadi.' });
      return;
    }

    await run('UPDATE users SET is_admin = ? WHERE id = ?', [isAdmin ? 1 : 0, id]);
    res.json({ id, is_admin: isAdmin });
  } catch (_error) {
    res.status(500).json({ error: 'Kullanici rolu guncellenemedi.' });
  }
});

app.patch('/api/admin/users/:id/password', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Gecersiz kullanici id.' });
      return;
    }

    const password = String(req.body?.password || '');
    if (password.length < 6) {
      res.status(400).json({ error: 'Yeni sifre en az 6 karakter olmali.' });
      return;
    }

    const existing = await get('SELECT id FROM users WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Kullanici bulunamadi.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, id]);
    res.json({ success: true, message: 'Sifre guncellendi.' });
  } catch (_error) {
    res.status(500).json({ error: 'Sifre sifirlanamadi.' });
  }
});

app.get('/api/admin/logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rawLimit = Number(req.query?.limit || 100);
    const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;

    const rows = await all(
      `
        SELECT
          l.id,
          l.actor_id,
          l.action_type,
          l.details_json,
          l.created_at,
          u.name AS actor_name,
          u.nickname AS actor_nickname,
          u.email AS actor_email
        FROM logs l
        LEFT JOIN users u ON u.id = l.actor_id
        ORDER BY l.id DESC
        LIMIT ?
      `,
      [limit]
    );

    res.json(
      rows.map((row) => ({
        id: row.id,
        action_type: row.action_type,
        details: row.details_json ? JSON.parse(row.details_json) : null,
        created_at: row.created_at,
        actor: {
          id: row.actor_id,
          name: row.actor_name || 'Bilinmeyen',
          nickname: row.actor_nickname || null,
          email: row.actor_email || '-'
        }
      }))
    );
  } catch (_error) {
    res.status(500).json({ error: 'Loglar alinamadi.' });
  }
});

app.delete('/api/admin/users/:id/todos', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Gecersiz kullanici id.' });
      return;
    }

    const existingUser = await get('SELECT id, name FROM users WHERE id = ?', [id]);
    if (!existingUser) {
      res.status(404).json({ error: 'Kullanici bulunamadi.' });
      return;
    }

    const todoImages = await all(
      'SELECT image_url FROM todos WHERE user_id = ? AND image_url IS NOT NULL AND TRIM(image_url) <> \'\'',
      [id]
    );

    const deleted = await run('DELETE FROM todos WHERE user_id = ?', [id]);

    for (const row of todoImages) {
      if (row.image_url) {
        await deleteUploadedImage(row.image_url);
      }
    }

    res.json({
      user_id: id,
      deleted_todos: Number(deleted.changes || 0)
    });
  } catch (_error) {
    res.status(500).json({ error: 'Kullanici gorevleri temizlenemedi.' });
  }
});

app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Gecersiz kullanici id.' });
      return;
    }

    if (id === Number(req.user.id)) {
      res.status(400).json({ error: 'Kendi hesabini admin panelinden silemezsin.' });
      return;
    }

    const existingUser = await get('SELECT id, name, profile_image_url FROM users WHERE id = ?', [id]);
    if (!existingUser) {
      res.status(404).json({ error: 'Kullanici bulunamadi.' });
      return;
    }

    const todoImages = await all(
      'SELECT image_url FROM todos WHERE user_id = ? AND image_url IS NOT NULL AND TRIM(image_url) <> \'\'',
      [id]
    );

    await run('DELETE FROM users WHERE id = ?', [id]);

    if (existingUser.profile_image_url) {
      await deleteUploadedImage(existingUser.profile_image_url);
    }

    for (const row of todoImages) {
      if (row.image_url) {
        await deleteUploadedImage(row.image_url);
      }
    }

    res.json({
      deleted_user_id: id,
      deleted_user_name: existingUser.name
    });
  } catch (_error) {
    res.status(500).json({ error: 'Kullanici silinemedi.' });
  }
});

app.get('/api/admin/todos', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rawLimit = Number(req.query?.limit || 200);
    const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 1000) : 200;

    const rows = await all(
      `
        SELECT
          t.id,
          t.user_id,
          t.text,
          t.completed,
          t.completed_at,
          t.image_url,
          t.due_date,
          t.priority,
          t.tags_json,
          t.recurrence_rule,
          t.sort_order,
          t.created_at,
          u.name AS user_name,
          u.email AS user_email
        FROM todos t
        LEFT JOIN users u ON u.id = t.user_id
        ORDER BY t.id DESC
        LIMIT ?
      `,
      [limit]
    );

    res.json(
      rows.map((row) => ({
        ...transformTodo(row),
        user: {
          id: row.user_id || null,
          name: row.user_name || 'Silinmis kullanici',
          email: row.user_email || '-'
        }
      }))
    );
  } catch (_error) {
    res.status(500).json({ error: 'Gorev listesi alinamadi.' });
  }
});

app.delete('/api/admin/todos/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Gecersiz gorev id.' });
      return;
    }

    const existing = await get('SELECT id, image_url FROM todos WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Gorev bulunamadi.' });
      return;
    }

    await run('DELETE FROM todos WHERE id = ?', [id]);
    if (existing.image_url) {
      await deleteUploadedImage(existing.image_url);
    }

    res.status(204).send();
  } catch (_error) {
    res.status(500).json({ error: 'Gorev silinemedi.' });
  }
});

app.get('/api/share/status', requireAuth, async (_req, res) => {
  res.json({ members: [], share_code: null, group_id: null, owner_user_id: null });
});

app.post('/api/share/join', requireAuth, async (_req, res) => {
  res.status(501).json({ error: 'Paylasim ozelligi henuz sunucuda aktif degil.' });
});

app.get('/api/todos', requireAuth, async (req, res) => {
  try {
    const rows = await all(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order, created_at
        FROM todos
        WHERE user_id = ?
        ORDER BY sort_order DESC, id DESC
      `,
      [req.user.id]
    );
    res.json(rows.map(transformTodo));
  } catch (_error) {
    res.status(500).json({ error: 'Todo listesi alinamadi.' });
  }
});

app.post('/api/todos', requireAuth, upload.single('photo'), async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();

    if (!text) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: 'Bos gorev eklenemez.' });
      return;
    }

    if (text.length > 200) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: 'Gorev en fazla 200 karakter olabilir.' });
      return;
    }

    const dueDateResult = parseDueDateInput(req.body?.due_date);
    if (dueDateResult.error) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: dueDateResult.error });
      return;
    }

    const priorityResult = parsePriorityInput(req.body?.priority);
    if (priorityResult.error) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: priorityResult.error });
      return;
    }

    const recurrenceResult = parseRecurrenceInput(req.body?.recurrence);
    if (recurrenceResult.error) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: recurrenceResult.error });
      return;
    }

    const tagsResult = parseTagsInput(req.body?.tags);
    if (tagsResult.error) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: tagsResult.error });
      return;
    }

    const imageUrl = req.file ? `/uploads/${req.file.filename}` : null;
    const orderRow = await get(
      'SELECT COALESCE(MAX(sort_order), 0) AS max_sort_order FROM todos WHERE user_id = ?',
      [req.user.id]
    );
    const nextSortOrder = Number(orderRow?.max_sort_order || 0) + 1;

    const result = await run(
      `
        INSERT INTO todos (user_id, text, image_url, due_date, priority, tags_json, recurrence_rule, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        req.user.id,
        text,
        imageUrl,
        dueDateResult.value,
        priorityResult.provided ? priorityResult.value : 'medium',
        JSON.stringify(tagsResult.provided ? tagsResult.value : []),
        recurrenceResult.provided ? recurrenceResult.value : 'none',
        nextSortOrder
      ]
    );

    const todo = await get(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order, created_at
        FROM todos
        WHERE id = ? AND user_id = ?
      `,
      [result.lastID, req.user.id]
    );

    res.status(201).json(transformTodo(todo));
  } catch (_error) {
    if (req.file) {
      await deleteUploadedImage(`/uploads/${req.file.filename}`);
    }
    res.status(500).json({ error: 'Gorev eklenemedi.' });
  }
});

app.patch('/api/todos/reorder', requireAuth, async (req, res) => {
  try {
    const rawIds = req.body?.ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      res.status(400).json({ error: 'ids alani bos olmayan dizi olmali.' });
      return;
    }

    const ids = rawIds.map((value) => Number(value));
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
      res.status(400).json({ error: 'ids dizisindeki tum degerler gecerli id olmali.' });
      return;
    }

    if (new Set(ids).size !== ids.length) {
      res.status(400).json({ error: 'ids dizisinde tekrar eden deger olmamali.' });
      return;
    }

    const existingRows = await all('SELECT id FROM todos WHERE user_id = ?', [req.user.id]);
    if (existingRows.length !== ids.length) {
      res.status(400).json({ error: 'ids dizisi kullanicinin tum gorevlerini icermeli.' });
      return;
    }

    const existingSet = new Set(existingRows.map((row) => row.id));
    if (ids.some((id) => !existingSet.has(id))) {
      res.status(400).json({ error: 'ids dizisinde kullaniciya ait olmayan gorev var.' });
      return;
    }

    await run('BEGIN');
    try {
      for (let index = 0; index < ids.length; index += 1) {
        const sortOrder = ids.length - index;
        await run('UPDATE todos SET sort_order = ? WHERE id = ? AND user_id = ?', [
          sortOrder,
          ids[index],
          req.user.id
        ]);
      }
      await run('COMMIT');
    } catch (error) {
      await run('ROLLBACK');
      throw error;
    }

    const rows = await all(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order, created_at
        FROM todos
        WHERE user_id = ?
        ORDER BY sort_order DESC, id DESC
      `,
      [req.user.id]
    );

    res.json(rows.map(transformTodo));
  } catch (_error) {
    res.status(500).json({ error: 'Gorev sirasi guncellenemedi.' });
  }
});

app.get('/api/todos/backup/export', requireAuth, async (req, res) => {
  try {
    const rows = await all(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order, created_at
        FROM todos
        WHERE user_id = ?
        ORDER BY sort_order DESC, id DESC
      `,
      [req.user.id]
    );

    const items = rows.map((row) => ({
      text: row.text,
      completed: Boolean(row.completed),
      completed_at: row.completed_at || null,
      due_date: row.due_date || null,
      priority: ALLOWED_PRIORITIES.includes(row.priority) ? row.priority : 'medium',
      tags: parseStoredTags(row.tags_json),
      recurrence: ALLOWED_RECURRENCE_RULES.includes(row.recurrence_rule) ? row.recurrence_rule : 'none',
      created_at: row.created_at
    }));

    res.json({
      version: 1,
      exported_at: new Date().toISOString(),
      item_count: items.length,
      items
    });
  } catch (_error) {
    res.status(500).json({ error: 'Yedek disa aktarma basarisiz.' });
  }
});

app.post('/api/todos/backup/import', requireAuth, async (req, res) => {
  try {
    const mode = String(req.body?.mode || 'replace')
      .trim()
      .toLowerCase();
    if (mode !== 'replace' && mode !== 'append') {
      res.status(400).json({ error: "mode alani 'replace' veya 'append' olmali." });
      return;
    }

    const backupBody = req.body?.backup && typeof req.body.backup === 'object' ? req.body.backup : req.body;
    const rawItems = backupBody?.items;
    if (!Array.isArray(rawItems)) {
      res.status(400).json({ error: 'Yedek dosyasi gecerli degil (items dizisi bulunamadi).' });
      return;
    }

    if (rawItems.length > MAX_BACKUP_ITEMS) {
      res.status(400).json({ error: `Tek seferde en fazla ${MAX_BACKUP_ITEMS} gorev ice aktarilabilir.` });
      return;
    }

    const normalizedItems = [];
    for (let index = 0; index < rawItems.length; index += 1) {
      const entry = rawItems[index];
      const itemNo = index + 1;
      const text = String(entry?.text || '').trim();
      if (!text || text.length > 200) {
        res.status(400).json({ error: `${itemNo}. gorev metni gecersiz.` });
        return;
      }

      const completedRaw = entry && hasOwn(entry, 'completed') ? entry.completed : false;
      const completed = parseBooleanInput(completedRaw);
      if (completed === undefined) {
        res.status(400).json({ error: `${itemNo}. gorev completed alani true/false olmali.` });
        return;
      }

      const dueDateResult = parseDueDateInput(entry?.due_date);
      if (dueDateResult.error) {
        res.status(400).json({ error: `${itemNo}. gorev due_date gecersiz.` });
        return;
      }

      const priorityResult = parsePriorityInput(entry?.priority);
      if (priorityResult.error) {
        res.status(400).json({ error: `${itemNo}. gorev priority gecersiz.` });
        return;
      }

      const tagsResult = parseTagsInput(entry?.tags);
      if (tagsResult.error) {
        res.status(400).json({ error: `${itemNo}. gorev tags gecersiz.` });
        return;
      }

      const recurrenceResult = parseRecurrenceInput(entry?.recurrence);
      if (recurrenceResult.error) {
        res.status(400).json({ error: `${itemNo}. gorev recurrence gecersiz.` });
        return;
      }

      normalizedItems.push({
        text,
        completed: completed ? 1 : 0,
        completed_at: entry?.completed_at || null,
        due_date: dueDateResult.value,
        priority: priorityResult.provided ? priorityResult.value : 'medium',
        tags_json: JSON.stringify(tagsResult.provided ? tagsResult.value : []),
        recurrence_rule: recurrenceResult.provided ? recurrenceResult.value : 'none'
      });
    }

    const existingRows = mode === 'replace'
      ? await all('SELECT image_url FROM todos WHERE user_id = ?', [req.user.id])
      : [];

    const currentOrderRow = await get(
      'SELECT COALESCE(MAX(sort_order), 0) AS max_sort_order FROM todos WHERE user_id = ?',
      [req.user.id]
    );
    let sortOrder = mode === 'append' ? Number(currentOrderRow?.max_sort_order || 0) : 0;

    await run('BEGIN');
    try {
      if (mode === 'replace') {
        await run('DELETE FROM todos WHERE user_id = ?', [req.user.id]);
      }

      for (const item of normalizedItems) {
        sortOrder += 1;
        await run(
          `
            INSERT INTO todos (user_id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order)
            VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
          `,
          [
            req.user.id,
            item.text,
            item.completed,
            item.completed_at,
            item.due_date,
            item.priority,
            item.tags_json,
            item.recurrence_rule,
            sortOrder
          ]
        );
      }

      await run('COMMIT');
    } catch (error) {
      await run('ROLLBACK');
      throw error;
    }

    if (mode === 'replace') {
      await Promise.all(existingRows.map((row) => deleteUploadedImage(row.image_url)));
    }

    const rows = await all(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order, created_at
        FROM todos
        WHERE user_id = ?
        ORDER BY sort_order DESC, id DESC
      `,
      [req.user.id]
    );

    res.json({
      imported_count: normalizedItems.length,
      mode,
      todos: rows.map(transformTodo)
    });
  } catch (_error) {
    res.status(500).json({ error: 'Yedek ice aktarma basarisiz.' });
  }
});

app.patch('/api/todos/:id', requireAuth, upload.single('photo'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: 'Gecersiz gorev id.' });
      return;
    }

    const existing = await get(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule
        FROM todos
        WHERE id = ? AND user_id = ?
      `,
      [id, req.user.id]
    );

    if (!existing) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(404).json({ error: 'Gorev bulunamadi.' });
      return;
    }

    const updates = [];
    const params = [];
    let shouldDeleteOldImage = false;
    let nextText = existing.text;
    let nextDueDateBase = existing.due_date;
    let nextPriority = ALLOWED_PRIORITIES.includes(existing.priority) ? existing.priority : 'medium';
    let nextTagsJson = typeof existing.tags_json === 'string' ? existing.tags_json : '[]';
    let nextRecurrenceRule = ALLOWED_RECURRENCE_RULES.includes(existing.recurrence_rule)
      ? existing.recurrence_rule
      : 'none';
    let shouldCreateRecurringInstance = false;

    if (hasOwn(req.body || {}, 'text')) {
      const text = String(req.body.text || '').trim();
      if (!text) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: 'Gorev metni bos olamaz.' });
        return;
      }
      if (text.length > 200) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: 'Gorev en fazla 200 karakter olabilir.' });
        return;
      }
      updates.push('text = ?');
      params.push(text);
      nextText = text;
    }

    if (hasOwn(req.body || {}, 'completed')) {
      const completed = parseBooleanInput(req.body.completed);
      if (completed === undefined) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: 'completed alani true/false olmali.' });
        return;
      }
      updates.push('completed = ?');
      params.push(completed ? 1 : 0);
      if (completed) {
        updates.push('completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)');
      } else {
        updates.push('completed_at = NULL');
      }
      shouldCreateRecurringInstance = !Boolean(existing.completed) && completed;
    }

    if (hasOwn(req.body || {}, 'due_date')) {
      const dueDateResult = parseDueDateInput(req.body.due_date);
      if (dueDateResult.error) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: dueDateResult.error });
        return;
      }
      updates.push('due_date = ?');
      params.push(dueDateResult.value);
      nextDueDateBase = dueDateResult.value;
    }

    if (hasOwn(req.body || {}, 'priority')) {
      const priorityResult = parsePriorityInput(req.body.priority);
      if (priorityResult.error) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: priorityResult.error });
        return;
      }
      updates.push('priority = ?');
      params.push(priorityResult.value);
      nextPriority = priorityResult.value;
    }

    if (hasOwn(req.body || {}, 'tags')) {
      const tagsResult = parseTagsInput(req.body.tags);
      if (tagsResult.error) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: tagsResult.error });
        return;
      }
      updates.push('tags_json = ?');
      params.push(JSON.stringify(tagsResult.value));
      nextTagsJson = JSON.stringify(tagsResult.value);
    }

    if (hasOwn(req.body || {}, 'recurrence')) {
      const recurrenceResult = parseRecurrenceInput(req.body.recurrence);
      if (recurrenceResult.error) {
        if (req.file) {
          await deleteUploadedImage(`/uploads/${req.file.filename}`);
        }
        res.status(400).json({ error: recurrenceResult.error });
        return;
      }
      updates.push('recurrence_rule = ?');
      params.push(recurrenceResult.value);
      nextRecurrenceRule = recurrenceResult.value;
    }

    if (req.file) {
      updates.push('image_url = ?');
      params.push(`/uploads/${req.file.filename}`);
      if (existing.image_url) {
        shouldDeleteOldImage = true;
      }
    } else if (hasOwn(req.body || {}, 'remove_photo')) {
      const removePhoto = parseBooleanInput(req.body.remove_photo);
      if (removePhoto === undefined) {
        res.status(400).json({ error: 'remove_photo alani true/false olmali.' });
        return;
      }
      if (removePhoto) {
        updates.push('image_url = NULL');
        if (existing.image_url) {
          shouldDeleteOldImage = true;
        }
      }
    }

    if (updates.length === 0) {
      if (req.file) {
        await deleteUploadedImage(`/uploads/${req.file.filename}`);
      }
      res.status(400).json({ error: 'Guncellenecek alan gonderilmedi.' });
      return;
    }

    params.push(id, req.user.id);
    await run(`UPDATE todos SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`, params);

    if (shouldCreateRecurringInstance && nextRecurrenceRule !== 'none') {
      const nextDueDate = computeNextDueDate(nextDueDateBase, nextRecurrenceRule);
      const orderRow = await get(
        'SELECT COALESCE(MAX(sort_order), 0) AS max_sort_order FROM todos WHERE user_id = ?',
        [req.user.id]
      );
      const nextSortOrder = Number(orderRow?.max_sort_order || 0) + 1;
      await run(
        `
          INSERT INTO todos (user_id, text, completed, image_url, due_date, priority, tags_json, recurrence_rule, sort_order)
          VALUES (?, ?, 0, NULL, ?, ?, ?, ?, ?)
        `,
        [
          req.user.id,
          nextText,
          nextDueDate,
          nextPriority,
          nextTagsJson,
          nextRecurrenceRule,
          nextSortOrder
        ]
      );
    }

    const updated = await get(
      `
        SELECT id, text, completed, completed_at, image_url, due_date, priority, tags_json, recurrence_rule, sort_order, created_at
        FROM todos
        WHERE id = ? AND user_id = ?
      `,
      [id, req.user.id]
    );

    if (shouldDeleteOldImage && existing.image_url && existing.image_url !== updated.image_url) {
      await deleteUploadedImage(existing.image_url);
    }

    res.json(transformTodo(updated));
  } catch (_error) {
    if (req.file) {
      await deleteUploadedImage(`/uploads/${req.file.filename}`);
    }
    res.status(500).json({ error: 'Gorev guncellenemedi.' });
  }
});

app.delete('/api/todos/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Gecersiz gorev id.' });
      return;
    }

    const existing = await get(
      'SELECT id, image_url FROM todos WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (!existing) {
      res.status(404).json({ error: 'Gorev bulunamadi.' });
      return;
    }

    await run('DELETE FROM todos WHERE id = ? AND user_id = ?', [id, req.user.id]);

    if (existing.image_url) {
      await deleteUploadedImage(existing.image_url);
    }

    res.status(204).send();
  } catch (_error) {
    res.status(500).json({ error: 'Gorev silinemedi.' });
  }
});

app.use((error, _req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ error: 'Fotograf en fazla 5MB olabilir.' });
      return;
    }
    res.status(400).json({ error: 'Fotograf yukleme hatasi.' });
    return;
  }

  if (error && error.message === 'INVALID_IMAGE_TYPE') {
    res.status(400).json({ error: 'Sadece JPG, PNG, WEBP veya GIF yukleyebilirsin.' });
    return;
  }

  next(error);
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'API rotasi bulunamadi.' });
    return;
  }
  res.sendFile(path.join(publicDir, 'index.html'));
});

async function startServer() {
  try {
    await initDb();
    app.listen(PORT, HOST, () => {
      const localIps = getLocalIpv4Addresses();
      // eslint-disable-next-line no-console
      console.log(`Sunucu calisiyor: http://localhost:${PORT}`);
      if (localIps.length > 0) {
        // eslint-disable-next-line no-console
        console.log(`Ayni Wi-Fi icin: ${localIps.map((ip) => `http://${ip}:${PORT}`).join('  |  ')}`);
      }
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Sunucu baslatilamadi:', error);
    process.exit(1);
  }
}

startServer();

function shutdown() {
  db.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
