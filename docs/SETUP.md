# Run QADIYA on a new machine

QADIYA is three programs and one database. Each program is its own repository.

| Part | Repository | Branch | Port |
|---|---|---|---|
| Database | PostgreSQL (local, or a Neon branch) | | 5432 |
| AI Service | `MaiarHadi/qadiya-ai` | `main` | 8000 |
| Backend | `sondosalqu/Qadiya_backend` | `sondos` | 4000 |
| Frontend | `sondosalqu/Qadiya_front`, folder `Qadiya_web` | `sondos` | 3000 |

The browser talks only to the Backend. The Backend talks to the database, the AI Service and Gemini.

Checked on 2027-01-01 with a clean clone and an empty database, on Windows 11 (commands below are PowerShell).

## 1. What to install

- Git
- Node.js 24 (the version used for the checks)
- Python 3.12 (the version used for the checks)
- PostgreSQL 18, or an account on Neon. `psql` is needed in both cases
- About 1.5 GB free for the AI Service (packages about 900 MB, models about 250 MB). No graphics card is needed

Put the three repositories side by side:

```powershell
git clone https://github.com/MaiarHadi/qadiya-ai.git
git clone -b sondos https://github.com/sondosalqu/Qadiya_backend.git Qadiya_Backend
git clone -b sondos https://github.com/sondosalqu/Qadiya_front.git Qadiya_Front1
```

## 2. Database

**Joining the team's database:** it already has every table. Ask for the connection string, skip to step 3,
and never run the files below on it.

**A new, empty database:** run these files from `Qadiya_Backend/database`, in this order. Stop at the first error.

```powershell
$env:PGCLIENTENCODING = "UTF8"
createdb -U postgres qadiya
foreach ($f in "schema_v4","migration_v4.2","migration_v4.3","migration_v4.4","migration_v4.5","migration_v4.6","migration_v4.7","migration_v4.8","migration_v4.9","migration_v4.10","migration_v4.10.1","migration_v4.11") { psql -U postgres -d qadiya -v ON_ERROR_STOP=1 -f "QADIYA_$f.sql"; if ($LASTEXITCODE) { break } }
```

- **Leave out `QADIYA_migration_v4.10.2.sql`.** `QADIYA_schema_v4.sql` already contains it, so on a new database it stops
  with "already applied?". It is only for a database made before it.
- Do not run `prisma db push` or `prisma migrate`: Prisma cannot write the triggers and the deferred keys.
- The `seed_*.sql` files and `qd201_talking_heads.sql` are not part of the setup.
- The result was compared with the Neon test branch. The one difference is `uq_findings_evidence_progress`, a unique key on
  `findings (evidence_id, progress_id)` that no SQL file creates. `evidence_id` is already the primary key, so nothing
  depends on it.

## 3. AI Service

```powershell
cd qadiya-ai
py -3.12 -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements-lock.txt
.\.venv\Scripts\python -m uvicorn app.main:app --port 8000
```

- The first start downloads the English and Arabic OCR models, and the first comparison downloads the Lab model. Both need
  the internet once; they are kept in `.paddlex` in the user's folder.
- Wait for two "model ready" lines (about 40 seconds on a laptop, once downloaded). `http://localhost:8000/health` answers
  before the models are ready.
- It needs no keys. Optional variables: `OCR_PRELOAD` (default `en,ar`), and `OCR_DISABLE_MKLDNN=1` if OCR crashes on a CPU.
- **Keep port 8000 private.** The service has no login; only the Backend may reach it.

## 4. Backend

```powershell
cd Qadiya_Backend
npm ci
copy .env.example .env
npx prisma generate
npm run dev
```

Fill in `.env` before `npm run dev`:

| Variable | Needed | What it is |
|---|---|---|
| `DATABASE_URL` | yes | The database of step 2 |
| `JWT_SECRET` | yes | At least 32 random characters |
| `CORS_ORIGINS` | yes | Must contain `http://localhost:3000` |
| `AI_SERVICE_URL` | yes | `http://localhost:8000` |
| `PUBLIC_BASE_URL` | yes | `http://localhost:4000`; links to pictures start with it |
| `FILE_URL_SECRET` | in production | Signs links to hidden files. Not the same value as `JWT_SECRET` |
| `GEMINI_API_KEY` | for interviews and voice | Without it, asking a question answers `503 AI_NOT_CONFIGURED` and the finale has subtitles only |
| `SMTP_USER`, `SMTP_PASS` | for email codes | A Gmail address and its App Password |
| `TEST_DATABASE_URL` | for `npm run test:api` | Only the Neon branch "test", never the shared database |

Make a random secret:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Make the first admin (an account made this way needs no email code):

```powershell
npx tsx scripts/create-user.ts "Full Name" username email@example.com PASSWORD admin
```

`uploads/` holds the pictures and videos and is not in Git. On a machine that joins an existing database, copy this folder
too, or the cases open without pictures.

## 5. Frontend

```powershell
cd Qadiya_Front1\Qadiya_web
npm ci
Set-Content .env 'VITE_API_URL="http://localhost:4000/api"'
npm run dev
```

Open `http://localhost:3000`. The Gemini key belongs in the Backend only, never in this folder.

## 6. Check that the parts work together

Start order: database, AI Service, Backend, Frontend.

1. `http://localhost:8000/health` and `http://localhost:4000/api/health` both answer.
2. Sign in as the admin and import `Qadiya_Backend/tests/importer/cases/QD-007_The_Wedding_Hall.docx`.
3. As a player in a published case, save an area of a crime scene. That one action uses all four parts.

Automatic checks: `npm run typecheck`, `npm run test:unit`, `npm run test:api` in the Backend; `npm run lint`, `npm test`,
`npm run build` in the Frontend.

## 7. When something fails

| What you see | Why |
|---|---|
| `503 AI_SERVICE_DOWN` ("Image service is not available") | The AI Service is not running, or `AI_SERVICE_URL` is wrong. The player loses no points |
| `503 AI_NOT_CONFIGURED` | `GEMINI_API_KEY` is empty |
| "Invalid environment variables" and the Backend stops | The message names the variable |
| The browser reports a CORS error | The page's address is not in `CORS_ORIGINS` |
| `Cannot find module ... generated/prisma` | `npx prisma generate` was not run |
| A Lab result says "OpenCV" without "AI model" | The Lab model did not load (usually no internet on first use). Scores are then not comparable with the usual 0.60 limit |
| The Lab finds a change but gives no clue | The player's area must cover the clue's region closely enough ("Match needed" in the region editor) |
