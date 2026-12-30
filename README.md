# Bhadrakali Services — Production Railway Deployment

Full-stack **Express + PostgreSQL** application ready for Railway:
- **`/`** — Clean public corporate website (zero admin UI/links)
- **`/admin`** — Dedicated Admin Console with `bcryptjs` hashed passwords & PostgreSQL-backed `HttpOnly` cookie sessions
- **`/health`** — Healthcheck endpoint verifying PostgreSQL connectivity

## What's Production-Hardened
- **Database:** PostgreSQL (`pg`) with automatic idempotent schema migration (`sql/schema.sql`), indexes, constraints, and transactional CMS updates
- **Auth & Sessions:** `bcryptjs` password hashing (12 rounds), SHA-256 hashed session tokens stored in PostgreSQL, `HttpOnly; SameSite=Lax; Secure` cookies (revoked immediately on sign-out)
- **Security Middleware:** `helmet` headers with CSP, `express-rate-limit` on `/api/admin/login` (10 req / 15 min) and public forms (25 req / 10 min), strict server-side input validation & sanitization
- **Audit Logging:** Every admin login, service edit, lead status change, roster update, branch edit, and password rotation is logged in `audit_logs`
- **Email Alerts:** Optional Nodemailer SMTP notifications for new quote requests & job applications

## Deploy on Railway (5 Minutes)

1. **Push to GitHub**
   Extract this zip and push all files to a new GitHub repository.
2. **Create Railway Project + PostgreSQL**
   - In [railway.app](https://railway.app), click **New Project** → **Deploy from GitHub Repo**
   - Click **+ New** → **Database** → **Add PostgreSQL** (Railway automatically injects `DATABASE_URL` into your web service; if deploying separately, reference `${{Postgres.DATABASE_URL}}` in Variables)
3. **Set Required Environment Variables**
   In your web service → **Variables**:
   ```env
   NODE_ENV=production
   ADMIN_EMAIL=admin@bhadrakaliservices.in
   ADMIN_PASSWORD=UseAStrongUniquePassword!2026
   ```
   *(Optional SMTP alerts)*
   ```env
   SMTP_HOST=smtp.resend.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=resend
   SMTP_PASS=your_api_key
   SMTP_FROM="Bhadrakali Services <no-reply@yourdomain.com>"
   NOTIFY_EMAIL=sales@yourdomain.com
   ```
4. **Deploy & Visit**
   Railway runs `npm install` and `npm start` automatically. Tables and the initial admin user are created on first startup.
   - Public Website: `https://your-app.up.railway.app/`
   - Admin Console: `https://your-app.up.railway.app/admin`
   - Health Check: `https://your-app.up.railway.app/health`

## Local Development
```bash
cp .env.example .env
# Update DATABASE_URL, ADMIN_EMAIL, and ADMIN_PASSWORD in .env
npm install
npm start
```
