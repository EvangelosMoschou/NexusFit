# 🚀 Οδηγός Ανεβάσματος στον Host (Nexus Athletics / NexusFit)

> Για μια καθαρή, ενημερωμένη εγκατάσταση σε Hetzner χρησιμοποιήστε το
> [`HETZNER.md`](./HETZNER.md) — έχει το πλήρες checklist, το restore drill και
> τους ελέγχους ασφαλείας της βάσης. Ο οδηγός που ακολουθεί είναι η συντομότερη
> διαδρομή και κρατά τις παλιότερες επιλογές (PM2 / χειροκίνητο backup).

Αυτός ο οδηγός περιγράφει πώς να ανεβάσετε το site στον host σας εύκολα και γρήγορα.

> ⚠️ **Η βάση δεν είναι πια SQLite.** Δεν υπάρχει `data/nexusfit.db`, δεν
> υπάρχει φάκελος `data/`, και **δεν υπάρχει αρχείο να αντιγράψετε** για backup.
> Όλα τα δεδομένα (tenants, μέλη, πλάνα, επισκέψεις, audit, media) είναι σε
> **Postgres**. Το backup είναι πλέον `pg_dump`. Αν κάποια παλιά οδηγία σας πει
> «αντίγραψε το `data/`», είναι λάθος και επικίνδυνη: θα νομίζετε ότι έχετε
> backup ενώ δεν έχετε.

---

## 📋 Ποια αρχεία του project ανεβάζουμε στον Server / Git:

Ανεβάζετε ολόκληρο τον φάκελο του project **ΕΚΤΟΣ** από το `node_modules/` και το `.next/` (τα οποία δημιουργούνται αυτόματα στον server κατά το build):

```text
NexusFit/
├── src/                    # Όλος ο κώδικας (components, API routes, Postgres layer)
├── public/                 # Εικόνες, λογότυπα, PWA manifest
├── scripts/                # migrate.mjs, create-tenant.mjs, set-tenant-password.mjs
├── package.json            # Εξαρτήσεις
├── package-lock.json
├── next.config.ts          # Security Headers & βελτιστοποιήσεις
├── tsconfig.json
├── src/app/globals.css     # Tailwind 4 entry + theme tokens
├── postcss.config.mjs
├── .env.local              # (Δημιουργείται στον server με τα κλειδιά)
└── deploy/                 # Dockerfile, docker-compose.yml, scripts, οδηγοί
```

---

## 🎯 ΕΠΙΛΟΓΗ 1: Ανέβασμα σε Vercel / Netlify / Cloudflare (Η πιο εύκολη μέθοδος)

1. Συνδέετε το repository στο GitHub.
2. Κάνετε Import το project στο [Vercel](https://vercel.com).
3. Στα **Environment Variables** προσθέτετε:
   * `DATABASE_URL` = το DSN της βάσης Postgres, με role **`nexusfit_app`**
     (όχι superuser — βλ. παρακάτω)
   * `SESSION_SECRET`, `ADMIN_PASSWORD`, `CRON_SECRET`
   * `GEMINI_API_KEY` = `το_κλειδι_σας_απο_google_ai_studio` (προαιρετικό)
4. Πατάτε **Deploy**.

> Το Vercel **δεν** τρέχει migrations μόνο του. Τρέξτε τα μία φορά πριν το πρώτο
> deploy (ή σε κάθε release) από μηχάνημα που βλέπει τη βάση:
> `DATABASE_URL='<privileged dsn>' npm run db:migrate`
> Η εφαρμογή **δεν** έχει δικαίωμα DDL, οπότε δεν μπορεί να τα τρέξει μόνη της.

---

## 🐳 ΕΠΙΛΟΓΗ 2: Ανέβασμα σε δικό σας VPS με Docker (1-Click Run)

Αν έχετε VPS (π.χ. Hetzner, DigitalOcean, OVH):

1. Αντιγράφετε τα αρχεία του project στον server:
   ```bash
   scp -r NexusFit user@your-server-ip:/var/www/nexusfit
   ```
2. Μπαίνετε στον φάκελο στον server:
   ```bash
   cd /var/www/nexusfit
   cp deploy/.env.production.example deploy/.env
   chmod 600 deploy/.env
   # Συμπληρώστε: SITE_DOMAIN, POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD,
   # POSTGRES_APP_PASSWORD, DATABASE_URL, MIGRATION_DATABASE_URL,
   # SESSION_SECRET, ADMIN_PASSWORD, CRON_SECRET
   ```
3. Εκτελείτε το Docker Compose:
   ```bash
   docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
   ```
4. Το site τρέχει στο port `3000` (localhost-only, πίσω από Caddy) και η βάση
   είναι ο service **`postgres`** — εσωτερικός, **χωρίς** published port.

### 🔑 Δύο ρόλοι βάσης — μη τους μπερδέψετε

| Ρόλος | Τι επιτρέπεται | Ποιος τον χρησιμοποιεί |
|---|---|---|
| `nexusfit_owner` (`POSTGRES_USER`) | Superuser: DDL, **bypass RLS** | το one-shot `migrate` service, τα CLIs, το `pg_dump` |
| `nexusfit_app` | `NOSUPERUSER`, μόνο DML, **καθόλου DDL** | **μόνο** η εφαρμογή |

Το Row Level Security είναι το μόνο πράγμα που χωρίζει τα δεδομένα του ενός
γυμναστηρίου από του άλλου μέσα στην ίδια βάση. **Ο superuser παρακάμπτει
ολόκληρο το RLS**, οπότε μια εφαρμογή συνδεδεμένη ως `nexusfit_owner` θα
σέρβιρε σε κάθε γυμναστήριο τα δεδομένα όλων των άλλων — χωρίς κανένα σφάλμα.
Γι' αυτό υπάρχουν δύο ξεχωριστά DSN:

* `DATABASE_URL` → **η εφαρμογή**, role `nexusfit_app`
* `MIGRATION_DATABASE_URL` → **μόνο τα migrations**, privileged role

### 🔄 Σειρά εκκίνησης (είναι η στρατηγική των migrations)

```
postgres (μέχρι να είναι healthy)
   └── migrate (τρέχει ΜΙΑ φορά, πρέπει να βγει με exit 0)
          └── nexusfit_app (ξεκινά μόνο τότε)
```

Τα migrations **δεν** τρέχουν στο boot της εφαρμογής. Αν έτρεχαν, πολλά replicas
που ξεκινούν ταυτόχρονα θα έτρεχαν το ίδιο DDL παράλληλα — race που έχει ήδη
χτυπήσει το project. Το `migrate` είναι ο μοναδικός writer και η εφαρμογή τον
περιμένει. Αν αποτύχει, **δεν** ξεκινά η εφαρμογή — αυτό είναι σωστό.

Έλεγχος:

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs migrate   # Exited (0)
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  run --rm migrate node deploy/migrate.mjs --status
```

---

## ⚡ ΕΠΙΛΟΓΗ 3: Ανέβασμα σε Linux VPS χωρίς Docker (με PM2)

1. Εγκατάσταση Node.js 26+ στον server, **και** Postgres 17 + client tools:
   ```bash
   sudo apt install postgresql-17 postgresql-client-17
   ```
2. Δημιουργήστε τη βάση και τους δύο ρόλους:
   ```sql
   CREATE ROLE nexusfit_owner LOGIN SUPERUSER PASSWORD '...';
   CREATE DATABASE nexusfit OWNER nexusfit_owner;
   ```
   Ο ρόλος `nexusfit_app` δημιουργείται από τα migrations
   (`003_roles.sql`), μαζί με τα grants· δώστε του password με
   `ALTER ROLE nexusfit_app PASSWORD '...'` **μετά** το πρώτο migrate.
3. Τρέξτε τα migrations **πριν** την εφαρμογή:
   ```bash
   DATABASE_URL='postgres://nexusfit_owner:...@127.0.0.1:5432/nexusfit' npm run db:migrate
   ```
4. Μπαίνετε στον φάκελο και εκτελείτε:
   ```bash
   npm ci
   npm run build
   ```
5. Εκκίνηση με PM2 (ώστε να μην κλείνει ποτέ), με το **app** DSN:
   ```bash
   npm install -g pm2
   DATABASE_URL='postgres://nexusfit_app:...@127.0.0.1:5432/nexusfit' pm2 start deploy/ecosystem.config.js
   pm2 save
   pm2 startup
   ```
   Το `deploy/ecosystem.config.js` τρέχει `instances: "max"` σε cluster mode.
   Με Postgres αυτό **επιτέλους** είναι λογικό (δεν υπάρχει πια single-writer
   αρχείο), **αλλά** ο in-memory rate limiter είναι ανά-process: με N processes
   τα όρια είναι στην πράξη N× και δεν μοιράζονται. Μην υποθέσετε γραμμική
   κλιμάκωση.
6. Ρυθμίστε το `DATABASE_POOL_MAX` ώστε `N processes × pool` να μένει κάτω από
   το `max_connections` του Postgres (default 100), αφήνοντας περιθώριο για το
   `pg_dump`.

---

## 💾 Πώς παίρνετε Backup της Βάσης Δεδομένων (Postgres)

**Δεν υπάρχει αρχείο να αντιγράψετε.** Το backup είναι logical dump:

```bash
# Docker:
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  run --rm --entrypoint sh db_backup -c \
  'pg_dump -Fc --no-owner --no-password -f /backups/manual-$(date -u +%Y%m%dT%H%M%SZ).dump'

# Χωρίς Docker (cron):
PGHOST=127.0.0.1 PGDATABASE=nexusfit PGUSER=nexusfit_owner \
  /opt/nexusfit/deploy/backup-db.sh /var/backups/nexusfit
```

* `--format=custom` = συμπιεσμένο archive, restorable με `pg_restore`, ολόκληρο
  ή επιλεκτικά (`--table=members`).
* Το `deploy/backup.mjs` (Docker sidecar) και το `deploy/backup-db.sh` (cron)
  κάνουν το ίδιο πράγμα: **ένα** dump ανά εκτέλεση, διαγραφή όσων είναι παλιότερα
  από `BACKUP_RETENTION_DAYS` (default 14), αρχεία `0600` γιατί περιέχουν
  προσωπικά δεδομένα μελών και PIN hashes.
* Το dump τρέχει **ως `nexusfit_owner`**, ποτέ ως `nexusfit_app`: το `pg_dump`
  θέτει `row_security = off`, και ένας μη-privileged ρόλος είτε αποτυγχάνει είτε
  γράφει archive με γραμμές φιλτραρισμένες από τα tenant policies.
* **Αντιγράψτε τα backups ΕΚΤΟΣ του server** (rsync / restic / Storage Box) και
  κρυπτογραφήστε τα.

### ♻️ Επαναφορά (restore)

```bash
DC="docker compose --env-file deploy/.env -f deploy/docker-compose.yml"

$DC stop nexusfit_app caddy

# Πρώτα ένα safety dump της τρέχουσας κατάστασης.
$DC run --rm --entrypoint sh db_backup -c \
  'pg_dump -Fc --no-owner --no-password -f /backups/pre-restore-$(date -u +%Y%m%dT%H%M%SZ).dump'

# Άδεια βάση, μετά restore. Το pg_restore σε μη-άδεια βάση αφήνει μισό schema.
$DC exec -T postgres psql -U "$POSTGRES_USER" -d postgres \
  -c "DROP DATABASE IF EXISTS nexusfit" -c "CREATE DATABASE nexusfit OWNER $POSTGRES_USER"
$DC run --rm --entrypoint sh db_backup -c \
  'pg_restore --no-owner --no-privileges --exit-on-error -d "$PGDATABASE" /backups/nexusfit-<timestamp>.dump'

# Ξανά τα grants/RLS (idempotent — τα ήδη εφαρμοσμένα παραλείπονται).
$DC run --rm migrate node deploy/migrate.mjs

$DC start nexusfit_app caddy
curl -fsS https://<domain>/api/health
```

> **Backup που δεν έχει δοκιμαστεί σε restore δεν είναι backup.** Το πλήρες
> drill (restore σε scratch database + σύγκριση row counts) είναι στο
> [`HETZNER.md`](./HETZNER.md) §5. Κάντε το πριν το χρειαστείτε.

---

## 🔒 HTTPS & Αυτόματα Backups (Production)

Με το Docker Compose deployment, η εφαρμογή τρέχει πίσω από το **Caddy** reverse proxy που εκδίδει αυτόματα Let's Encrypt πιστοποιητικά:

1. Στο `.env` δίπλα στο compose αρχείο ορίζετε `SITE_DOMAIN=nexusathletics.gr` — το Caddy εκδίδει αυτόματα Let's Encrypt πιστοποιητικά στον τομέα σας.
2. Η θύρα **3000 είναι πλέον localhost-only** (`127.0.0.1:3000`) — η πρόσβαση από το internet γίνεται μόνο μέσω Caddy στις θύρες 80/443. Η Postgres **δεν** εκτίθεται καθόλου: δεν έχει published port, μιλάει μόνο μέσα στο compose network.
3. Το service **db_backup** (`postgres:17-alpine` + Node) τρέχει μέσα στο compose stack και γράφει **`pg_dump -Fc`** archive στο `deploy/backups/`, με **14-day retention** — χωρίς cron, με απλό container loop.
4. Για standalone (PM2, Option 3) χρησιμοποιήστε το script `deploy/backup-db.sh` — ίδια λογική, χωρίς Docker.
5. Το **retention_cron** (GDPR) δεν άλλαξε: καλεί `POST /api/cron/retention` με
   το `x-cron-secret` header. Η εφαρμογή κάνει όλα τα queries, οπότε η μετάβαση
   σε Postgres δεν το επηρεάζει.

---

## ✅ Τι έχει επαληθευτεί και τι όχι

Το `docker-compose.yml` **δεν** έχει τρέξει σε πραγματικό Docker daemon κατά τη
διάρκεια αυτής της αλλαγής (δεν υπήρχε Docker στο περιβάλλον ανάπτυξης). Πριν
βασιστείτε πάνω του, επιβεβαιώστε σε πραγματικό host:

1. `docker compose config` — ότι το YAML και η interpolation των
   `required` μεταβλητών είναι σωστά.
2. Ότι το `migrate` βγαίνει `Exited (0)` και ότι η εφαρμογή **δεν** ξεκινά όταν
   το migration αποτύχει (σπάστε επίτηδες ένα `.sql` και δείτε το app να μένει
   κάτω).
3. Ότι το `nexusfit_app` είναι `rolsuper = f` και ότι
   `relrowsecurity`/`relforcerowsecurity` είναι `t` στις tenant tables.
4. Ότι το `db_backup` παράγει ένα `.dump` και ότι το restore drill (§5 HETZNER)
   βγάζει ίδια row counts.
