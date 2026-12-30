require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { pool, initDatabase, logAudit } = require('./db');
const { sendNotification } = require('./mailer');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_COOKIE = 'bk_session';
const SESSION_TTL_HOURS = 12;

// Trust Railway reverse proxy so rate-limit & secure cookies work accurately
app.set('trust proxy', 1);

// Security headers (CSP tuned for Tailwind, Chart.js, Lucide & Google Fonts)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com', 'https://cdn.jsdelivr.net', 'https://unpkg.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"]
    }
  }
}));

app.use(express.json({ limit: '512kb' }));
app.use(cookieParser());

// Rate limiters
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please wait 15 minutes and try again.' }
});

const publicFormLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many submissions from this IP. Please try again shortly.' }
});

// Validation helpers
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_INQ_STATUS = new Set(['New', 'Contacted', 'Quoted', 'Closed']);
const VALID_APP_STATUS = new Set(['New', 'Shortlisted', 'Interviewed', 'Hired']);
const VALID_STAFF_STATUS = new Set(['On Duty', 'Off Duty', 'On Leave']);

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function cleanStr(val, max = 300) {
  return String(val ?? '').trim().slice(0, max);
}

// Auth middleware (HttpOnly PostgreSQL-backed cookie sessions)
async function requireAdmin(req, res, next) {
  try {
    const rawToken = req.cookies[SESSION_COOKIE];
    if (!rawToken) return res.status(401).json({ error: 'Authentication required.' });

    const tokenHash = hashToken(rawToken);
    const result = await pool.query(
      `SELECT s.token_hash, u.id AS user_id, u.email, u.role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash]
    );
    if (result.rows.length === 0) {
      res.clearCookie(SESSION_COOKIE);
      return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    }
    req.user = result.rows[0];
    next();
  } catch (err) {
    console.error('[AUTH] Session verification error:', err.message);
    return res.status(500).json({ error: 'Authentication check failed.' });
  }
}

// Helper to map DB service row -> API object
function mapService(r) {
  return {
    id: r.id,
    name: r.name,
    category: r.category,
    imageKey: r.image_key,
    sla: r.sla,
    description: r.description,
    features: Array.isArray(r.features) ? r.features : [],
    active: r.active
  };
}

// =========================================================
// HEALTHCHECK & PUBLIC API
// =========================================================
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: 'connected', service: 'bhadrakali-services' });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'disconnected' });
  }
});

app.get('/api/public', async (req, res) => {
  try {
    const [settingsRes, servicesRes, branchesRes] = await Promise.all([
      pool.query('SELECT key, value FROM settings'),
      pool.query('SELECT * FROM services WHERE active = TRUE ORDER BY sort_order ASC, created_at DESC'),
      pool.query('SELECT id, city, region, lead, phone FROM branches ORDER BY created_at ASC')
    ]);
    const settings = {};
    for (const row of settingsRes.rows) settings[row.key] = row.value;
    res.json({ settings, services: servicesRes.rows.map(mapService), branches: branchesRes.rows });
  } catch (err) {
    console.error('[API] GET /api/public failed:', err.message);
    res.status(500).json({ error: 'Failed to load site content.' });
  }
});

app.post('/api/inquiries', publicFormLimiter, async (req, res) => {
  try {
    const name = cleanStr(req.body.name, 120);
    const company = cleanStr(req.body.company, 160);
    const email = cleanStr(req.body.email, 160);
    const phone = cleanStr(req.body.phone, 40);
    const service = cleanStr(req.body.service, 160);
    const headcount = Math.max(0, Math.min(100000, Number(req.body.headcount) || 0));
    const message = cleanStr(req.body.message, 2000);

    if (!name || !company || !phone || !service || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Please complete all required fields with a valid email.' });
    }
    const id = 'INQ-' + crypto.randomInt(1000, 99999);
    await pool.query(
      `INSERT INTO inquiries (id, name, company, email, phone, service, headcount, message, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'New')`,
      [id, name, company, email, phone, service, headcount, message]
    );

    sendNotification(
      `New Quote Request ${id} — ${company}`,
      `Company: ${company}\nContact: ${name}\nEmail: ${email}\nPhone: ${phone}\nService: ${service}\nHeadcount: ${headcount}\nMessage:\n${message}`
    ).catch(() => {});

    res.status(201).json({ ok: true, inquiry: { id } });
  } catch (err) {
    console.error('[API] POST /api/inquiries failed:', err.message);
    res.status(500).json({ error: 'Unable to submit inquiry right now.' });
  }
});

app.post('/api/applications', publicFormLimiter, async (req, res) => {
  try {
    const name = cleanStr(req.body.name, 120);
    const phone = cleanStr(req.body.phone, 40);
    const email = cleanStr(req.body.email, 160);
    const role = cleanStr(req.body.role, 120);
    const city = cleanStr(req.body.city, 100);
    const exp = Math.max(0, Math.min(50, Number(req.body.exp) || 0));

    if (!name || !phone || !role || !city || (email && !EMAIL_RE.test(email))) {
      return res.status(400).json({ error: 'Please complete all required candidate fields.' });
    }
    const id = 'APP-' + crypto.randomInt(1000, 99999);
    await pool.query(
      `INSERT INTO applications (id, name, phone, email, role, city, exp, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'New')`,
      [id, name, phone, email, role, city, exp]
    );

    sendNotification(
      `New Job Application ${id} — ${role}`,
      `Candidate: ${name}\nPhone: ${phone}\nEmail: ${email || 'N/A'}\nRole: ${role}\nCity: ${city}\nExperience: ${exp} years`
    ).catch(() => {});

    res.status(201).json({ ok: true, application: { id } });
  } catch (err) {
    console.error('[API] POST /api/applications failed:', err.message);
    res.status(500).json({ error: 'Unable to submit application right now.' });
  }
});

// =========================================================
// ADMIN AUTHENTICATION
// =========================================================
app.post('/api/admin/login', loginLimiter, async (req, res) => {
  try {
    const email = cleanStr(req.body.email, 160).toLowerCase();
    const password = String(req.body.password || '');
    if (!EMAIL_RE.test(email) || !password) {
      return res.status(400).json({ error: 'Valid email and password are required.' });
    }

    const result = await pool.query('SELECT id, email, password_hash, role FROM users WHERE email = $1', [email]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const user = result.rows[0];
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000);

    await pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, user.id, expiresAt]
    );
    await logAudit(user.email, 'LOGIN', `IP: ${req.ip}`);

    res.cookie(SESSION_COOKIE, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      expires: expiresAt
    });
    res.json({ ok: true, user: { email: user.email, role: user.role } });
  } catch (err) {
    console.error('[AUTH] Login error:', err.message);
    res.status(500).json({ error: 'Login failed.' });
  }
});

app.post('/api/admin/logout', async (req, res) => {
  try {
    const rawToken = req.cookies[SESSION_COOKIE];
    if (rawToken) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(rawToken)]);
    }
    res.clearCookie(SESSION_COOKIE);
    res.json({ ok: true });
  } catch (err) {
    res.clearCookie(SESSION_COOKIE);
    res.json({ ok: true });
  }
});

// =========================================================
// PROTECTED ADMIN DATA & CRUD ROUTES
// =========================================================
app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  try {
    const [settingsRes, servicesRes, inqRes, appRes, staffRes, brRes, auditRes] = await Promise.all([
      pool.query('SELECT key, value FROM settings'),
      pool.query('SELECT * FROM services ORDER BY sort_order ASC, created_at DESC'),
      pool.query('SELECT * FROM inquiries ORDER BY created_at DESC LIMIT 200'),
      pool.query('SELECT * FROM applications ORDER BY created_at DESC LIMIT 200'),
      pool.query('SELECT * FROM staff ORDER BY created_at DESC LIMIT 300'),
      pool.query('SELECT * FROM branches ORDER BY created_at ASC'),
      pool.query('SELECT id, user_email, action, details, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 25')
    ]);
    const settings = {};
    for (const row of settingsRes.rows) settings[row.key] = row.value;

    res.json({
      user: { email: req.user.email, role: req.user.role },
      settings,
      services: servicesRes.rows.map(mapService),
      inquiries: inqRes.rows.map(r => ({ ...r, date: r.created_at.toISOString().slice(0, 10) })),
      applications: appRes.rows.map(r => ({ ...r, date: r.created_at.toISOString().slice(0, 10) })),
      staff: staffRes.rows,
      branches: brRes.rows,
      auditLogs: auditRes.rows
    });
  } catch (err) {
    console.error('[ADMIN] Dashboard load error:', err.message);
    res.status(500).json({ error: 'Failed to load admin data.' });
  }
});

// Services CRUD
app.post('/api/admin/services', requireAdmin, async (req, res) => {
  try {
    const id = 'srv-' + Date.now();
    const name = cleanStr(req.body.name, 140);
    const category = cleanStr(req.body.category, 60);
    const imageKey = cleanStr(req.body.imageKey || 'campus', 40);
    const sla = cleanStr(req.body.sla, 80);
    const description = cleanStr(req.body.description, 1000);
    const features = Array.isArray(req.body.features) ? req.body.features.map(f => cleanStr(f, 200)).filter(Boolean) : [];
    const active = req.body.active !== false;
    if (!name || !category || !sla || !description) return res.status(400).json({ error: 'Missing required service fields.' });

    await pool.query(
      `INSERT INTO services (id, name, category, image_key, sla, description, features, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [id, name, category, imageKey, sla, description, JSON.stringify(features), active]
    );
    await logAudit(req.user.email, 'SERVICE_CREATE', name);
    res.status(201).json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create service.' });
  }
});

app.put('/api/admin/services/:id', requireAdmin, async (req, res) => {
  try {
    const id = cleanStr(req.params.id, 80);
    const name = cleanStr(req.body.name, 140);
    const category = cleanStr(req.body.category, 60);
    const imageKey = cleanStr(req.body.imageKey || 'campus', 40);
    const sla = cleanStr(req.body.sla, 80);
    const description = cleanStr(req.body.description, 1000);
    const features = Array.isArray(req.body.features) ? req.body.features.map(f => cleanStr(f, 200)).filter(Boolean) : [];
    const active = req.body.active !== false;

    const r = await pool.query(
      `UPDATE services SET name=$1, category=$2, image_key=$3, sla=$4, description=$5, features=$6::jsonb, active=$7, updated_at=NOW()
       WHERE id=$8`,
      [name, category, imageKey, sla, description, JSON.stringify(features), active, id]
    );
    if (r.rowCount === 0) return res.status(404).json({ error: 'Service not found.' });
    await logAudit(req.user.email, 'SERVICE_UPDATE', `${id}: ${name}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update service.' });
  }
});

app.delete('/api/admin/services/:id', requireAdmin, async (req, res) => {
  try {
    const id = cleanStr(req.params.id, 80);
    await pool.query('DELETE FROM services WHERE id=$1', [id]);
    await logAudit(req.user.email, 'SERVICE_DELETE', id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete service.' });
  }
});

// Inquiries status & delete
app.patch('/api/admin/inquiries/:id', requireAdmin, async (req, res) => {
  try {
    const status = cleanStr(req.body.status, 30);
    if (!VALID_INQ_STATUS.has(status)) return res.status(400).json({ error: 'Invalid status.' });
    await pool.query('UPDATE inquiries SET status=$1 WHERE id=$2', [status, cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'INQUIRY_STATUS', `${req.params.id} -> ${status}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update inquiry.' });
  }
});

app.delete('/api/admin/inquiries/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM inquiries WHERE id=$1', [cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'INQUIRY_DELETE', req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete inquiry.' });
  }
});

// Applications status & delete
app.patch('/api/admin/applications/:id', requireAdmin, async (req, res) => {
  try {
    const status = cleanStr(req.body.status, 30);
    if (!VALID_APP_STATUS.has(status)) return res.status(400).json({ error: 'Invalid status.' });
    await pool.query('UPDATE applications SET status=$1 WHERE id=$2', [status, cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'APPLICATION_STATUS', `${req.params.id} -> ${status}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update application.' });
  }
});

app.delete('/api/admin/applications/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM applications WHERE id=$1', [cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'APPLICATION_DELETE', req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete application.' });
  }
});

// Staff CRUD
app.post('/api/admin/staff', requireAdmin, async (req, res) => {
  try {
    const id = 'BK-' + crypto.randomInt(200, 9999);
    const name = cleanStr(req.body.name, 120);
    const division = cleanStr(req.body.division, 60);
    const role = cleanStr(req.body.role, 80);
    const site = cleanStr(req.body.site, 160);
    const shift = cleanStr(req.body.shift, 60);
    const status = VALID_STAFF_STATUS.has(req.body.status) ? req.body.status : 'On Duty';
    if (!name || !division || !role || !site) return res.status(400).json({ error: 'Missing staff fields.' });
    await pool.query(
      'INSERT INTO staff (id, name, division, role, site, shift, status) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, name, division, role, site, shift, status]
    );
    await logAudit(req.user.email, 'STAFF_ADD', `${id}: ${name}`);
    res.status(201).json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add personnel.' });
  }
});

app.patch('/api/admin/staff/:id', requireAdmin, async (req, res) => {
  try {
    const status = cleanStr(req.body.status, 30);
    if (!VALID_STAFF_STATUS.has(status)) return res.status(400).json({ error: 'Invalid status.' });
    await pool.query('UPDATE staff SET status=$1 WHERE id=$2', [status, cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'STAFF_STATUS', `${req.params.id} -> ${status}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update staff status.' });
  }
});

app.delete('/api/admin/staff/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM staff WHERE id=$1', [cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'STAFF_DELETE', req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove personnel.' });
  }
});

// Branches CRUD
app.post('/api/admin/branches', requireAdmin, async (req, res) => {
  try {
    const id = 'br-' + Date.now();
    const city = cleanStr(req.body.city, 100);
    const region = cleanStr(req.body.region, 100);
    const lead = cleanStr(req.body.lead, 120);
    const phone = cleanStr(req.body.phone, 40);
    if (!city || !region || !lead || !phone) return res.status(400).json({ error: 'Missing branch fields.' });
    await pool.query(
      'INSERT INTO branches (id, city, region, lead, phone) VALUES ($1,$2,$3,$4,$5)',
      [id, city, region, lead, phone]
    );
    await logAudit(req.user.email, 'BRANCH_ADD', city);
    res.status(201).json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add branch.' });
  }
});

app.delete('/api/admin/branches/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM branches WHERE id=$1', [cleanStr(req.params.id, 80)]);
    await logAudit(req.user.email, 'BRANCH_DELETE', req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete branch.' });
  }
});

// Settings CMS update
app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const allowed = ['badge', 'headline', 'subtext', 'hotline', 'email', 'address', 'statPersonnel', 'statClients', 'statSites', 'statRetention'];
    await client.query('BEGIN');
    for (const key of allowed) {
      if (typeof req.body[key] === 'string') {
        await client.query(
          `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [key, cleanStr(req.body[key], 600)]
        );
      }
    }
    await client.query('COMMIT');
    await logAudit(req.user.email, 'SETTINGS_UPDATE', 'Updated homepage CMS settings');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Failed to save settings.' });
  } finally {
    client.release();
  }
});

// Change admin password
app.post('/api/admin/change-password', requireAdmin, async (req, res) => {
  try {
    const current = String(req.body.currentPassword || '');
    const nextPass = String(req.body.newPassword || '');
    if (nextPass.length < 10) return res.status(400).json({ error: 'New password must be at least 10 characters.' });

    const r = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.user_id]);
    if (r.rows.length === 0 || !(await bcrypt.compare(current, r.rows[0].password_hash))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const newHash = await bcrypt.hash(nextPass, 12);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [newHash, req.user.user_id]);
    await logAudit(req.user.email, 'PASSWORD_CHANGE', 'Admin rotated password');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update password.' });
  }
});

// Dedicated routes & static assets
app.get(['/admin', '/admin/', '/admin.html'], (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html'));
});

app.use(express.static(PUBLIC_DIR, { maxAge: isProd ? '1d' : 0 }));

app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Boot sequence
(async () => {
  try {
    await initDatabase();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[SERVER] Bhadrakali Services running on port ${PORT} (${isProd ? 'production' : 'development'})`);
      console.log('[SERVER] Public: /  |  Admin: /admin  |  Health: /health');
    });
  } catch (err) {
    console.error('[SERVER] Startup failed:', err);
    process.exit(1);
  }
})();
