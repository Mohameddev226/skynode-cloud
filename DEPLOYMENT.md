# SkyNode Cloud — Deployment Guide

## Local Development

### Prerequisites

- Node.js >= 20.0.0
- pnpm >= 9.0.0
- Docker Desktop

### Steps

```bash
cp .env.example .env
docker compose up -d
pnpm install
pnpm db:generate
pnpm db:push
pnpm dev
```

## Production Deployment (Self-Hosted)

### Requirements

- Linux server (Ubuntu 22.04+ recommended)
- Docker Engine + Docker Compose
- Domain name with DNS configured
- TLS certificate (Let's Encrypt or custom)

### Steps

1. **Server preparation**
   ```bash
   # Install Docker
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker $USER

   # Install Node.js 20+
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt install -y nodejs

   # Install pnpm
   npm install -g pnpm
   ```

2. **Configure environment**
   ```bash
   cp .env.example .env
   # Edit .env with PRODUCTION values:
   # - Generate random SESSION_SECRET (64+ chars)
   # - Generate random JWT_SECRET (64+ chars)
   # - Set strong database passwords
   # - Set COOKIE_SECURE=true
   # - Set NODE_ENV=production
   # - Set APP_URL to the API's public https address (e.g. https://api.yourdomain.com)
   # - Update CORS_ORIGINS to your domain, plus every website that calls a project's API
   ```

3. **TLS certificates**
   ```bash
   mkdir -p infrastructure/nginx/ssl
   # Option A: Let's Encrypt
   certbot certonly --standalone -d yourdomain.com
   cp /etc/letsencrypt/live/yourdomain.com/fullchain.pem infrastructure/nginx/ssl/cert.pem
   cp /etc/letsencrypt/live/yourdomain.com/privkey.pem infrastructure/nginx/ssl/key.pem

   # Option B: Self-signed (development/testing only)
   openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
     -keyout infrastructure/nginx/ssl/key.pem \
     -out infrastructure/nginx/ssl/cert.pem
   ```

4. **Build and deploy**
   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
   ```

5. **Firewall**
   ```bash
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw deny 5432/tcp   # Block external PostgreSQL
   sudo ufw deny 6379/tcp   # Block external Redis
   sudo ufw enable
   ```

### Database schema (migrations)

The control-plane schema is applied with Prisma migrations (`apps/api/prisma/migrations`).

- **Render / `npm start`**: `start:prod` runs `prisma generate`, then `prisma migrate deploy`
  (applies only the migrations not yet recorded in the `_prisma_migrations` table), then starts the
  API. It never drops tables or data. If a migration fails, the API does not start and the deploy
  fails.
- **Docker image**: run `npx prisma migrate deploy` (in `apps/api`, with `DATABASE_URL` set)
  before starting a new image version.
- **New, empty database**: nothing to do; the first start creates all tables.
- **Database created earlier with `prisma db push`** (every database set up before this change):
  mark the baseline as applied once, before the first deploy of this version; otherwise the start
  fails with error P3005 ("The database schema is not empty"). First confirm that the database
  matches `schema.prisma` (exit code 0 = identical):
  ```bash
  cd apps/api
  npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
  npx prisma migrate resolve --applied 20261216000000_baseline
  ```
- **Changing the schema**: edit `schema.prisma`, run
  `npm --workspace @skynode/api run prisma:migrate:dev -- --name <change>` against a local
  database, review the generated SQL, and commit the new migration folder. Never run
  `prisma db push` against production.

### Production Checklist

- [ ] Strong, unique passwords for all services
- [ ] `COOKIE_SECURE=true`
- [ ] `NODE_ENV=production`
- [ ] `APP_URL` set to the API's public https address. Without it, every project's API page shows a
      `localhost` Project URL, and end-user auth links and OAuth callbacks point to `localhost`
- [ ] `CORS_ORIGINS` lists the dashboard and every website that calls a project's API from the browser
- [ ] TLS certificates installed
- [ ] PostgreSQL not exposed publicly
- [ ] Redis not exposed publicly
- [ ] Firewall configured
- [ ] Backup schedule configured
- [ ] `npx prisma migrate status` reports the database schema is up to date
- [ ] Monitoring enabled
- [ ] Audit logging verified
