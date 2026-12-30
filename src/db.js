const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const isProd = process.env.NODE_ENV === 'production';

if (!process.env.DATABASE_URL) {
  console.error('[DB] FATAL: DATABASE_URL environment variable is not set.');
  console.error('[DB] Attach a PostgreSQL database in Railway and redeploy.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isProd && !process.env.DATABASE_URL.includes('localhost') && !process.env.DATABASE_URL.includes('127.0.0.1')
    ? { rejectUnauthorized: false }
    : false,
  max: 10,
  idleTimeoutMillis: 30000
});

const DEFAULT_SETTINGS = {
  badge: 'Empowering Workplaces Across India',
  headline: 'Trusted Workforce. Smarter Facilities. Stronger Protection.',
  subtext: 'End-to-end manpower solutions spanning PSARA-compliant security, integrated facility management, MEP engineering, general & IT staffing, and on-demand home services — backed by digital attendance and a 24×7 command center.',
  hotline: '+91 40 4850 2470',
  email: 'info@bhadrakaliservices.in',
  address: 'Plot 42, Jubilee Enclave, Madhapur, Hyderabad, Telangana - 500081',
  statPersonnel: '12,500+',
  statClients: '420+',
  statSites: '680+',
  statRetention: '96.4%'
};

const DEFAULT_SERVICES = [
  {
    id: 'srv-1',
    name: 'Security & Surveillance Services',
    category: 'Security',
    image_key: 'security',
    sla: '99.8% Post Coverage',
    description: 'PSARA-aligned manned guarding, executive protection, event security, and 24×7 control room monitoring tailored for corporate, industrial, and residential assets.',
    features: ['Trained & background-verified guards', 'Patrol QR checkpoints & night audits', 'Access control & visitor management', 'Emergency evacuation & fire drill readiness'],
    active: true,
    sort_order: 1
  },
  {
    id: 'srv-2',
    name: 'Integrated Facility Management',
    category: 'Facility Mgmt',
    image_key: 'facility',
    sla: '98.5% Hygiene Score',
    description: 'Complete soft-services upkeep including mechanized housekeeping, janitorial staff, façade & glass cleaning, pest control, pantry management, and landscaping.',
    features: ['Eco-friendly certified consumables', 'Mechanized floor & carpet scrubbing', 'Façade & high-rise glass cleaning', 'Waste segregation & green landscaping'],
    active: true,
    sort_order: 2
  },
  {
    id: 'srv-3',
    name: 'Engineering & MEP Maintenance',
    category: 'Engineering',
    image_key: 'staffing',
    sla: '99.5% Asset Uptime',
    description: 'Preventive and corrective maintenance of HVAC, electrical substations, plumbing, STP/WTP water systems, fire safety panels, and building automation.',
    features: ['Licensed electricians & HVAC engineers', 'DG set & UPS preventive schedules', 'Fire & safety audit compliance', 'Energy optimization & BMS tracking'],
    active: true,
    sort_order: 3
  },
  {
    id: 'srv-4',
    name: 'General Staffing Solutions',
    category: 'Staffing',
    image_key: 'staffing',
    sla: '7–10 Day Ramp-Up',
    description: 'Scalable contract and temp staffing across logistics, retail, manufacturing, and back-office operations with 100% PF, ESI, and statutory payroll management.',
    features: ['Hire-Train-Deploy talent pipeline', 'End-to-end compliance & payroll', 'Dedicated on-site HR coordinators', 'Replacement guarantee within 48 hrs'],
    active: true,
    sort_order: 4
  },
  {
    id: 'srv-5',
    name: 'IT Staffing & Talent Sourcing',
    category: 'Staffing',
    image_key: 'campus',
    sla: '48-Hr Shortlist',
    description: 'Contractual, project-based, and permanent hiring of software developers, QA engineers, cloud specialists, and IT infrastructure support teams.',
    features: ['Pre-vetted full-stack & cloud talent', 'Flexible contract-to-hire models', 'Technical panel screening support', 'Multi-city onboarding coverage'],
    active: true,
    sort_order: 5
  },
  {
    id: 'srv-6',
    name: 'Home & On-Demand Services',
    category: 'Home Services',
    image_key: 'facility',
    sla: 'Same-Day Dispatch',
    description: 'Verified doorstep professionals for apartments and gated communities: deep cleaning, pest control, AC servicing, appliance repair, painting, and plumbing.',
    features: ['Transparent flat-rate service menus', 'Trained & uniformed technicians', 'Safe sanitization & deep-clean kits', 'Bulk society AMC packages available'],
    active: true,
    sort_order: 6
  }
];

const DEFAULT_BRANCHES = [
  { id: 'br-1', city: 'Hyderabad (HQ)', region: 'Telangana', lead: 'Srinivas Reddy', phone: '+91 40 4850 2470' },
  { id: 'br-2', city: 'Bengaluru', region: 'Karnataka', lead: 'Prakash Gowda', phone: '+91 80 4123 8910' },
  { id: 'br-3', city: 'Chennai', region: 'Tamil Nadu', lead: 'Arvind Kumar', phone: '+91 44 4208 5512' },
  { id: 'br-4', city: 'Visakhapatnam', region: 'Andhra Pradesh', lead: 'Satish Murthy', phone: '+91 891 274 3310' },
  { id: 'br-5', city: 'Mumbai', region: 'Maharashtra', lead: 'Deepak Patil', phone: '+91 22 4011 7820' },
  { id: 'br-6', city: 'Pune', region: 'Maharashtra', lead: 'Neha Joshi', phone: '+91 20 6721 4415' },
  { id: 'br-7', city: 'New Delhi', region: 'NCR', lead: 'Vikram Sharma', phone: '+91 11 4560 9901' },
  { id: 'br-8', city: 'Kolkata', region: 'West Bengal', lead: 'Ananya Sen', phone: '+91 33 4005 6120' }
];

async function initDatabase() {
  const schemaPath = path.join(__dirname, '..', 'sql', 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(schemaSql);

  // Seed default settings if missing
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [key, value]
    );
  }

  // Seed default services if table is empty
  const srvCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM services');
  if (srvCount.rows[0].cnt === 0) {
    for (const s of DEFAULT_SERVICES) {
      await pool.query(
        `INSERT INTO services (id, name, category, image_key, sla, description, features, active, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) ON CONFLICT (id) DO NOTHING`,
        [s.id, s.name, s.category, s.image_key, s.sla, s.description, JSON.stringify(s.features), s.active, s.sort_order]
      );
    }
  }

  // Seed default branches if table is empty
  const brCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM branches');
  if (brCount.rows[0].cnt === 0) {
    for (const b of DEFAULT_BRANCHES) {
      await pool.query(
        'INSERT INTO branches (id, city, region, lead, phone) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
        [b.id, b.city, b.region, b.lead, b.phone]
      );
    }
  }

  // Seed initial admin user from env vars if no users exist yet
  const userCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM users');
  if (userCount.rows[0].cnt === 0) {
    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@bhadrakaliservices.in').trim().toLowerCase();
    const adminPassword = process.env.ADMIN_PASSWORD || '';
    if (!adminPassword || adminPassword.length < 8) {
      console.warn('[AUTH] WARNING: ADMIN_PASSWORD is missing or shorter than 8 chars. Set a strong ADMIN_PASSWORD in Railway Variables!');
    }
    const finalPass = adminPassword || 'admin123';
    const hash = await bcrypt.hash(finalPass, 12);
    await pool.query(
      'INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING',
      [adminEmail, hash, 'admin']
    );
    console.log(`[AUTH] Seeded initial admin user: ${adminEmail}`);
  }

  // Purge expired sessions on startup
  await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  console.log('[DB] PostgreSQL schema migrated and verified.');
}

async function logAudit(userEmail, action, details = '') {
  try {
    await pool.query(
      'INSERT INTO audit_logs (user_email, action, details) VALUES ($1, $2, $3)',
      [userEmail, action, String(details).slice(0, 500)]
    );
  } catch (err) {
    console.error('[AUDIT] Failed to record audit log:', err.message);
  }
}

module.exports = { pool, initDatabase, logAudit };
