# Development Guide

This guide is for developers who want to contribute to Mycelia or run it in
development mode with hot reload.

The [2026-10-28 main-stack rollout report](docs/reports/hardening-rollout-2026-10-28.md)
records deployed revisions, preserved Redis data, live verification and measured
CPU limits. It distinguishes running changes from pending maintenance work.

## Development Setup

### Verification and source guard

Use Deno 2.9.5 and uv 0.7.3 (Python 3.12 for the worker). `deno.lock` is the
authoritative TypeScript dependency graph; use `deno install --frozen`, not npm
install, in backend/frontend. The frontend npm lockfile has been retired.
The backend's Express 4.22.3 lock resolves body-parser 1.20.9. JSON/form parser
errors have a dedicated safe response handler; compatibility checks are in
`backend/app/middleware/body-parsers.test.ts`. Remaining dependency findings are
tracked in [the dated triage](docs/reports/dependency-triage-2026-10-28.md).

```sh
deno task verify --list
deno task verify sdk repo
deno task verify
deno task doctor --expected-root "$PWD" --probe-readiness
```

Verification uses the same groups in CI and stops on failure. Backend integration
tests need a local Docker engine. The parent runner owns one disposable
MongoDB/Redis pair, uses a private session manifest and sequential test modules,
and awaits cleanup after success, failure or interruption. Each database fixture
uses a unique database. Published test ports are bound to 127.0.0.1 and checked
against Docker inspect. Application connection settings are not test targets.
Run integration tests through `deno task verify backend` or the wrapper below;
direct `deno test` remains suitable for tests without database fixtures. All
verification groups clear inherited service credentials and paths, retain only
explicit tool/runtime settings and request Python 3.12. RAG uses an explicit
`RAG_ENV_FILE` during verification; see its README for deployment configuration.

Python startup loads the repository `.env` or `MYCELIA_ENV_FILE` explicitly,
with process environment taking precedence. Shared audio utility imports do
not reload dotenv. Relative `MYCELIA_ENV_FILE` paths resolve against the
repository root. See [Python configuration](python/README.md) for standalone
scripts and notebook callers.

Backend test admission requires the pinned Deno 2.9.5 executable and at least
5 GiB available on both the checkout and `/tmp` filesystems. Check `deno --version`
when multiple installations are on PATH. A private per-user OS lock serializes
updated runners across worktrees and Docker contexts; a competing run exits
before creating containers. Do not remove
`/tmp/mycelia-backend-tests-<uid>/runner.lock`: the kernel releases ownership when
the runner exits, including after a crash, and the same file must remain in place.
Legacy runners do not participate in this lock. Existing running test Mongo/Redis
containers are reported for inspection; the runner never stops another run.

The full `deno task verify backend` command runs three sequential Deno test
shards. Each releases its test databases before the next starts. Install
FFmpeg and ExifTool locally for the media tests. A focused run through
`app/tests/run-backend-tests.ts` still uses one pair by default.

Test Mongo has a 1 GiB memory limit, 1 CPU and 256 MiB WiredTiger cache. Test Redis
has 256 MiB memory, 0.5 CPU, a 128 MiB data limit and `noeviction`, so exhaustion
fails explicitly. Both containers have swap disabled; actual limits and loopback
bindings are inspected before running tests. These limits apply only to the test
pair. Low disk space is a refusal to start, not an instruction to prune working
data or weaken the limits. Pure unit tests can still run without Docker.

The doctor is read-only and exits nonzero for source mismatch or public
Mongo exposure; running/healthy/readiness are reported separately. Resolve a
checkout mismatch before deploying application changes. Do not automatically
replace the running worktree's bind mounts.
It reports exit codes, Docker's recorded OOM flag and configured resource limits
without inferring the exit cause. Stopped services have `health` and `readiness`
set to `not-running`; `recordedHealth` retains Docker's last health result.
`published` shows active port bindings, while `configuredPublished` also reveals
ports that will reopen on a subsequent start.

Mongo host access now requires the explicit loopback-only
`docker-compose.mongo-local.yml` overlay. The separate RAG stack connects through
the shared private Docker network. See [Mongo migration](docs/MONGO_AUTH.md) and
[hardening contracts](docs/HARDENING.md) before changing existing deployments.

Python notebook/debug dependencies are separate from runtime; use
`uv run --extra notebooks ...`, `uv run --extra recorder ...`, or
`uv run --group dev pytest` for the corresponding role. Explicit
`MYCELIA_ENV_FILE`, `MYCELIA_IMPORTERS_FILE`, and `MYCELIA_LOG_DIR` avoid cwd and
host-log coupling in isolated tests. Trust local TLS CAs instead of disabling
HTTPS verification.

### Access-log memory and recovery

Redis stream acknowledgement (`XACK`) does not release its payloads. When
investigating memory use, compare `INFO memory`, `INFO keyspace`, `XLEN access_logs`,
`MEMORY USAGE access_logs SAMPLES 1` and `XINFO GROUPS access_logs`. Use the existing
local credential mechanism, never passwords in command arguments or copied logs.
These metadata checks do not read document bodies or modify the stream.

The access-log worker uses a separate Redis connection for blocking reads. It
retries pending events in batches of at most 100, upserts normal/quarantined
events by stable stream identity, then atomically acknowledges the exact saved
IDs. It removes these payloads only when its consumer group is the sole group.
Mongo writes require majority/journal acknowledgement; a failure retains the
batch for retry with a one-second backoff. Redis commands have a ten-second
deadline and Mongo bulk writes have a fifteen-second total deadline. Stopping
interrupts Redis reads/backoff; an outstanding shared Mongo connection lookup
still follows the existing application connection retry policy.

The upgrade does **not** trim historical acknowledged entries. Older code could
acknowledge even after both Mongo writes failed, so acknowledgement is not proof
of archival completeness. Older Mongo rows also lack stream IDs; retrying a
legacy pending event can create one duplicate across the version boundary.
Before reclaiming historical payloads, preserve a recoverable archive, establish
which events are durable, and review an explicit migration/rollback plan. Do not
`FLUSHDB`, delete the stream or apply an arbitrary `MAXLEN` retention policy.
For a rollout that must preserve all existing payloads, including pending ones,
capture the stream's `last-generated-id` after stopping the old backend and set
`ACCESS_LOG_RETAIN_THROUGH_ID` to that inclusive boundary in backend environment.
Keep the setting on subsequent starts. These events can still be durably
persisted/acknowledged, but their Redis payloads remain; only later IDs qualify
for normal release. Changing the boundary is not a cleanup operation.

### Python CPU budgets and VAD measurement

`PYTHON_WORKER_CPU_LIMIT` caps the container's total CPU usage; it does not limit
native library thread pools. Compose now also sets `OMP_NUM_THREADS` before
Python starts, from `PYTHON_WORKER_OMP_THREADS` (default `1`). This avoids OpenMP
oversubscription observed in the ARM64 worker even when PyTorch reports one
intra-op thread. The setting affects native OpenMP operations throughout the
worker; deployments with different CPU workloads may explicitly override it.
Changing this environment variable requires recreating the Python worker after
its active jobs drain. Changing only Docker's CPU quota does not apply it.

The offline benchmark uses the explicitly selected, already cached Silero model
and public example audio. It downloads nothing and does not read application
recordings, enqueue jobs or write Mongo/Redis. From the `python/` directory:

```sh
OMP_NUM_THREADS=1 uv run --frozen benchmarks/vad.py --hub-dir "$SILERO_HUB_DIR"
```

Set `SILERO_HUB_DIR` to a trusted existing `snakers4_silero-vad_master` cache.
The report includes model/sample hashes, three timed passes in an executor
thread, and speech/silence/noise/partial-window probabilities. Compare outputs
as well as CPU/wall time; a lower CPU quota alone is not an optimization.

### Shared GPU audio service

The optional [shared audio deployment](gpu/SHARED_AUDIO.md) adds WhisperLiveKit
without loading another Whisper model. Its source is in `gpu/whisper_shared`,
`gpu/livekit`, and the private adapter `gpu/proxy/live_server.py`. The standard
file API remains on port 8001; live PCM uses authenticated WebSocket port 8010
over Tailscale. The live adapter's port 8002 is Docker-internal only.

GPU service code is built into release images and does not reload from this
checkout. Use the shared-audio deployment and drain procedure; restarting the
Mycelia frontend/backend does not update these services. Verify real batch and
streaming inference in addition to health, scheduler status, and readiness.

### Host-side backups

The host CLI `scripts/backupctl` provides read-only preflight/status, Keychain
bootstrap, incremental file/config snapshots, and accepted-file verification.
`scripts/backup-cold-resumable.ts start` requires a stopped source, takes a
strict APFS clone, transfers with rsync partial-file retries, and verifies every
file and an isolated restore on bastion. `resume <run-id>` reuses that immutable
snapshot. It includes app configuration but not external media; data at rest is
not encrypted. State is under `.local/backup/cold-resumable/`. Never restart the
source on a nearly full disk without accounting for APFS copy-on-write growth.
See [the short backup guide](docs/BACKUP.md) for setup, manual runs, and errors;
the guide links to the technical design and test plan. The standalone host command
`deno run -A scripts/backup-mongo-bastion.ts` streams a full Mongo archive with
oplog to bastion, verifies SHA-256, and records separate per-run status under
`.local/backup/bastion-mongo/`. It does not encrypt at rest or test restoration.
Mongo bootstrap/PITR in `backupctl` and automatic scheduling are not yet
implemented. Explicit optional external sources use
`BACKUP_OPTIONAL_SOURCE_ROOTS_JSON` and report omitted-root/source counts;
they do not claim complete original-media coverage. These host-script changes
need no application restart; later Mongo auth/PBM Compose changes must follow the
readiness and targeted-recreation procedure below.

Keychain preparation retries clean up only their own fresh helper when no
bootstrap record was published; recorded state, credentials, and unknown helpers
are preserved. Regression tests cover native UUID generation and failed retries.

### Option A: Docker with Hot Reload

The fastest way to get a development environment with hot reload:

```bash
# Set APP_MODE=dev in .env, then apply it:
docker compose build frontend && docker compose up -d --no-deps --force-recreate frontend backend && docker compose restart nginx
```

#### Application Mode Variable

| Variable   | Default | Dev Value | Effect                                                          |
| ---------- | ------- | --------- | --------------------------------------------------------------- |
| `APP_MODE` | `prod`  | `dev`     | Selects both the frontend runtime and the backend reload policy |

`APP_MODE` is optional and defaults to production mode. In dev mode, frontend
changes are handled by Vite HMR and backend changes restart the Deno process
through `deno --watch`.

`APP_MODE` selects `Dockerfile.dev`/`Dockerfile.prod`, a separate local frontend
image tag, and the matching backend task. Switching it therefore requires a
frontend build, frontend/backend recreation, and an nginx restart. The backend
image itself does not need to be rebuilt.

After changing `APP_MODE` in `.env`, apply it without rebuilding the unchanged
backend image:

```bash
docker compose build frontend && docker compose up -d --no-deps --force-recreate frontend backend && docker compose restart nginx
```

Use this rebuild matrix to avoid unnecessary work:

| Change                        | Dev mode                                                 | Production mode                                                                      |
| ----------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `frontend/src`                | Vite HMR; no build/recreate                              | Build and recreate `frontend`, then restart nginx                                    |
| Backend source                | Deno watcher reloads it                                  | Recreate `backend`, then restart nginx; no image build for the bind-mounted checkout |
| Python source                 | Recreate `python-worker`; no image build                 | Same                                                                                 |
| `APP_MODE`                    | Build frontend; recreate frontend/backend; restart nginx | Same; no backend image build                                                         |
| Dockerfile or dependency lock | Build and recreate only the affected service             | Same                                                                                 |
| Runtime `.env` value          | Recreate only affected services                          | Same                                                                                 |

Backend, frontend, and python-worker builds use Dockerfile-specific allowlists.
Only their source tree (plus `myceliasdk` where needed) enters the build
context; worktrees, database files, logs, local virtual environments,
`node_modules`, and existing frontend output cannot invalidate application-image
layers.

#### Environment file consistency

Audit `.env` against `.env.example` after pulling changes:

```bash
./scripts/check-env.sh --all
./scripts/check-env.sh
./scripts/check-env.sh --strict
./scripts/check-env.sh --json
```

The report contains key names and line numbers but never values. It shows file
statistics, missing required keys, optional keys, undocumented keys, duplicate
definitions, blank values, malformed assignments, and formatting issues. The
command exits non-zero when the files need attention, so `--json` can be used in
CI or other automation. `--all` treats the root contract as required and the
standalone diarizator, GPU, and RAG deployments as optional; missing optional
`.env` files are reported without failing the audit.

Apply only safe automatic repairs with:

```bash
./scripts/check-env.sh --fix
```

`--fix` creates a private timestamped `.env.backup-*`, adds required missing
keys, securely generates a missing blank `SECRET_KEY`, normalizes assignment
spacing, and removes identical duplicate definitions while preserving their
effective last value. It never deletes undocumented keys and refuses to modify
conflicting duplicates or malformed assignments.

After reviewing the reported names, remove keys that are no longer owned by a
specific template with an explicit, single-contract command:

```bash
./scripts/check-env.sh --fix --prune-undocumented
./scripts/check-env.sh \
  --env diarizator/.env \
  --example diarizator/.env.template \
  --fix --prune-undocumented
```

The deployment contracts remain separate because they are loaded by different
services. Compose services pass explicit diarizator and RAG variables instead
of injecting an entire application `.env` containing unrelated secrets.

#### Readiness and reload diagnostics

Container `running` status is not sufficient evidence that the application has
loaded its current source. Follow the readiness logs and Docker health state:

```bash
docker compose ps
docker compose logs -f frontend backend \
  | rg --line-buffered '\[SERVICE\]|\[READY\]|ready in|Restarting'

curl -fsS http://localhost:3210/ >/dev/null
curl -fkSs https://localhost:4433/health >/dev/null
```

Expected readiness records:

```text
[READY] frontend ready mode=development hmr=enabled ...
[READY] backend ready mode=dev workers=true ... readiness=/readiness ...
```

The backend `/readiness` endpoint returns `503` while resources and workers are
starting and `200` only after workers, triggers, and maintenance have started.
Worker manifest discovery stays sequential to limit startup CPU/RAM. Each child
has a 60-second deadline and a combined 1 MiB stdout/stderr limit; a timed-out or
noisy child is killed and reaped. `[worker-discovery] Inspecting` / `Inspected`
records identify the module and elapsed time. A failed, invalid or duplicate
manifest aborts discovery before any workers are registered: startup must not
reach `[READY]` with a partial registry. Failure logs identify the module and
reason without copying arbitrary module output that could contain credentials.

**Meeting exports.** The authenticated `POST /api/audio/meeting` endpoint takes
half-open epoch-millisecond ranges. Request `preview` first and send its
`revision` with `audio` or `zip` to detect changes since review. Mongo reads
use the caller's permissions. Preview measures decoded samples before padding,
including short final chunks with no duration metadata. Only a same-source
continuation on the next 10-second boundary bridges up to 7 ms of Opus encoder
delay. The revision includes audio digests. A bounded in-memory cache holds
only digests and lengths. The server decodes up to 10 seconds per chunk in
batches, writes a temporary 16 kHz mono track under `/tmp` and encodes AAC.
Subtitles use offsets in the assembled track. Source-specific coverage
excludes unrelated speech and gaps. The direct WAV handler rejects overlong
or truncated reads before decoding. A cut through a segment keeps
only fully contained timed words. Untimed crossing sentences are skipped and
counted. Active turns are aligned to words from the same recording using
`myceliasdk/word-alignment.ts`. The anonymous preview reads timing, source,
run and cluster fields only. Set `includeConfirmedNames` consistently across
preview and download to opt in to manual matches from `speaker-segments`.
Uncertain assignments remain anonymous. The revision covers the selected
mode and exported labels. Test with `cd backend && deno test -A app/lib/audio/meeting.test.ts`
(requires FFmpeg with Opus and AAC support). Browser selection and download
tests in `frontend/e2e/meetingExport.spec.ts` use fictional data. The backend
integration test `app/tests/api.audio.meeting.test.ts` exercises the HTTP handler
with isolated databases, generated Opus, ZIP extraction and stale revision checks.

Saving a meeting calls `objects.create` with `isConversation`, `timeRanges` and
a summary marked by `model: "meeting"` or nonempty `exportRanges`. An explicit
`icon` wins. Otherwise `app/lib/objects/meeting-icon.ts` picks an emoji before
the initial insert and history write. Pass `meetingSourceIds` on the request
for checked conversations. This temporary filter stays out of the saved card.
Time-only saves exclude earlier exports. Matching `db/objects` read policies
apply to the lookup, including denials and row filters. Without a matching
Mongo policy, the caller needs `objects:read` to use source icons. A failed
lookup falls back to 🤝. Overlapping time counts once per emoji. Ties favor
the earliest clip. No background job revisits the icon.

An ordinary frontend `src/` edit uses HMR without a full restart. Editing
`vite.config.ts` restarts Vite and can briefly return `502` until the next
frontend `[READY]` record. Vite includes a digest of `frontend/deno.lock` in
its dependency optimizer configuration. After a lockfile change, the next
frontend start generates fresh dependency URLs. The first page load may
wait for dependency optimization even after `[READY]`.

A backend source edit restarts the Deno process and
may keep `/readiness` unavailable while worker startup checks run.

The Media page uses the same development backend. A `502 Bad Gateway` during a
source edit means nginx temporarily had no ready upstream; wait for the next
backend `[READY]` line and retry the local proposal. Clustering validation and
per-item cost guards return structured application errors instead of 502. The
Media library never loops over visible cards to queue recognition. The separate
`/media/analysis` page sends one exact server-side selection receipt; the
coordinator creates separate photo jobs so one rejected item does not fail the
rest of the batch. Large mounted-folder sync and recognition batches return
immediately, resume in 25-file chunks or a bounded photo-job window, and the
30-second watchdog resumes a broken continuation after restart. Browsing,
filtering, and local import remain available while older batches run. Google
profiles use Vertex visual understanding/embedding plus strict-EU Vision OCR;
self-hosted profiles receive the same fixed visual-understanding + OCR request
without a Google call. Global labels/objects are excluded from this bulk path.

General vision connections are configured at `/settings/photo-analysis`.
They reference `llmProfiles.profiles[].id`, share the text-provider limiter,
and use an explicit model rather than text aliases. New photo-only connections
are excluded from text routing. Metadata-only settings/history reads never
test an external model. **Test image** requires explicit consent and sends a
synthetic PNG. Photo jobs send sanitized previews, accept descriptions without
embeddings, store unknown monetary cost as `null`, and retry only HTTP 429
(at most three requests). Timeouts remain outcome-unknown, with no automatic
billable repetition. Explicit reanalysis binds its new run to the immutable
batch receipt while leaving the old accepted projection intact until success.
The exact batch preview displays the bound endpoint, model, language and output
token limit. Unknown-priced providers have no enforced monetary ceiling; the
photo-count and token limits are not a dollar budget. Results remain visible
after a failed replacement and are excluded from ordinary unprocessed batches.

`externalServices.google.enabled` defaults to `false`, independently of ADC or
provider configuration. It gates Google token acquisition and direct/brokered
Gemini inference; enabling media analysis does not enable Google. The optional
Google settings page has a separate explicit opt-in. No credentials, originals,
or historical results are removed by this switch. Existing paused recognition
workers remain paused until resumed in Jobs; saving a provider starts no batch.

The dependency watchdog uses its own one-connection MongoDB pool. Long-running
imports and worker rebuilds may make ordinary queries slower, but they must not
starve the watchdog or cause `[SELF-HEAL]` restarts from an application-pool
`connection checkout` timeout.

Mongo change notifications use a separate four-connection pool and two cursors:
an Objects cursor preserving the selective lookup/catalog behavior, and a
database cursor excluding Objects. They no longer allocate one long-poll cursor
per collection from the application query pool. Startup logs
`[ChangeStream] Started 2 isolated cursors (objects + database)`.

When a change is not visible:

1. Run `git status --short` and preserve unrelated work from parallel agents.
2. Verify the live bind mounts point at this checkout:

   ```bash
   docker inspect mycelia-backend-1 \
     --format '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}'
   docker inspect mycelia-frontend-1 \
     --format '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}'
   ```

3. Confirm the effective commands with `docker compose config`: backend must use
   `deno task dev`, while frontend must use `Dockerfile.dev`.
4. Source changes should reload automatically. Changes to Dockerfiles,
   dependencies, Compose configuration, or `.env` require rebuilding or
   recreating the affected service.
5. After recreating frontend or backend, restart nginx because the container IP
   may have changed: `docker compose restart nginx`.
6. Do not restart MongoDB or Redis for an application-code reload.

#### Photo/PDF Knowledge in the main UAT stack

The main `sky-uat` stack keeps its existing project, database, ports, and other
overlays. To expose the mounted media source and Google ADC to that backend,
set absolute `MEDIA_SOURCE_HOST_PATH` and `GCP_ADC_HOST_PATH` values in the
uncommitted `.env`, then append `docker-compose.media-uat.yml` to the same UAT
Compose command. Do not copy the ADC JSON into the repository.

```bash
docker compose \
  -f docker-compose.yml \
  -f docker-compose.media-uat.yml \
  up -d --no-deps --force-recreate backend

docker compose \
  -f docker-compose.yml \
  -f docker-compose.media-uat.yml \
  restart nginx
```

If UAT already uses another overlay, keep it in both commands and append the
media overlay last. Verify that `/media-source` and `/run/secrets/gcp-adc` are
read-only mounts, wait for backend `[READY]`, then require `/readiness = 200`.
Missing host variables or paths fail at Compose time rather than producing a
later `MEDIA_SOURCE_ROOT is not configured` request error. MongoDB and Redis do
not need to be recreated.

#### Isolated Photo/PDF Knowledge development

Use the media overlays when the feature must run without sharing the main
checkout's Docker state. The overlay fixes the Compose project name to
`mycelia-media-89da`, publishes `3211`/`4443`, removes the Mongo host port, uses
distinct app image tags, and creates separate Mongo/Redis volumes.

```bash
cp .env.media.example .env.media.local
# Set absolute MEDIA_SOURCE_HOST_PATH and replace development secrets.

docker compose \
  --env-file .env.media.local \
  -f docker-compose.yml \
  -f docker-compose.media-dev.yml \
  up -d --build mongo redis backend frontend nginx
```

Verify the actual checkout and runtime before testing:

```bash
docker inspect mycelia-media-89da-backend-1 \
  --format '{{range .Mounts}}{{println .Source "->" .Destination .RW}}{{end}}'
docker inspect mycelia-media-89da-frontend-1 \
  --format '{{range .Mounts}}{{println .Source "->" .Destination .RW}}{{end}}'

docker compose \
  --env-file .env.media.local \
  -f docker-compose.yml \
  -f docker-compose.media-dev.yml \
  ps

curl -fsS http://127.0.0.1:3211/readiness
```

The source folder must appear at `/media-source` with `RW=false`; backend must
report `mode=dev`, frontend `mode=development`, and both must emit `[READY]`.
Run `bash scripts/smoke-media-local.sh` to verify analyze → confirm → protected
WebP retrieval without queueing recognition. Add `docker-compose.media-gcp.yml`
when testing ADC/GCP; keep it on every backend recreate so the credential mount
is not dropped. Untouched upload previews expire after one hour, while an
interrupted confirmation has a bounded seven-day idempotent recovery lease.

For removable disks on macOS, append `docker-compose.media-disks.yml` after
the primary media overlay. It mounts the stable `/Volumes` directory read-only,
so individual disks are optional at startup. In **Media → Choose folder**, open
**Connected disks**, refresh after connecting a disk, and select a disk or folder
before scanning. Disks use an independent `/media-disks` mount while saved
`disks/...` and alias paths remain unchanged. An absent local import folder is
created empty by the UAT overlay; without an explicit path it uses
`./.local/media-import`. The folder picker explains empty/unavailable sources
and retains disk selection. The default local-folder scan excludes these sources.
Required credential/code binds are checked by `deno task deploy` before any
application recreation. A pre-existing Google folder stream pins its resolved
source path; after switching from a nested disk mount, pause and review/re-enable
that stream before further recognition. No stream authorization is migrated.
See [External photo libraries](docs/MEDIA_KNOWLEDGE.md#external-photo-libraries)
for stable aliases that preserve existing original-file references.

When switching from a direct disk mount, remove only its old overlay from the
local `.env` `COMPOSE_FILE` (for example, `docker-compose.media-external.yml` or
a local `docker-compose.media-local.yml`). Keep the primary media and credential
overlays. Run `docker compose config --quiet`, then
`docker compose up -d --no-deps backend` and `docker compose restart nginx`;
verify `/readiness`. Do not create an empty replacement for a disconnected disk.

Full setup and the provider-neutral
visual-understanding/embedding contract, configurable gross-cost guards
(24-hour Free Trial confirmation or persistent project-bound paid mode), and
visible committed/reserved cost ledger, multipart managed uploads, EXIF/GPS
extraction, and preview-confirm deletion of managed originals are in
[docs/MEDIA_KNOWLEDGE.md](docs/MEDIA_KNOWLEDGE.md).
The same guide covers the separate local photo-event proposal → group consent →
provider analysis → Event Object publication flow; event analysis is never
triggered automatically by import. Reanalysis also uses its own exact-thumbnail
preview and confirmation; cancelling a worker after the provider-start fence is
not proof that the remote request was cancelled or unbilled.

For the 900-photo campaign, place originals under
`MEDIA_SOURCE_HOST_PATH/900-photos/` and select `900-photos` in the mounted
folder browser on `/media`; `.` remains the default recursive root. Local folder
sync does not call Google. Its single normal `mediaFolderImport` job loops over
durable 25-file commits and publishes checked/total progress, speed and ETA to
Media and Jobs. A later sync still inventories and stats the selected tree, but
reuses a prior item SHA and metadata only when owner, relative path, byte size,
and modification time all match; `reused SHA` in the campaign report makes this
visible. New or changed files are hashed normally. Restart/recovery attempts
remain durable history, but Jobs
groups the same `campaignId` into one visible campaign row. On
`/media/analysis`, a batch preview can select an explicit set or every eligible
asset matching the current server-side filters, not only the visible gallery
page. The shared date-range picker uses the configured application timezone;
the **Unprocessed by capture-date range** shortcut waits for the new server
scope, selects all matching pages, and never reuses a stale page after a filter
reload fails. The preview rechecks retained-original and sanitized-WebP
pointers plus active reservations. It then fixes visual-understanding + OCR and
shows the authoritative eligible count and batch ceiling before consent. With a
Google profile this means Vertex
visual understanding/embedding plus strict-EU Vision OCR; a self-hosted profile
sends the same feature request only to its configured endpoint. Photos with
local time/GPS are queryable through indexed Timeline/Map projections in every
recognition state. At close map zoom, grouped markers expand into a thumbnail,
caption, status, and capture-time list; the adaptive Photos Timeline track opens
the same library links from overlapping markers or a selected density bucket.
Missing values are kept in Unplaced and can be edited without a provider call.
Jobs presents the durable recognition campaign as one
`mediaRecognitionBatch` row with aggregate done/total and state counters;
per-photo `mediaRecognition` jobs are hidden from the normal list and retained
only for explicit diagnostics. Jobs launch/restart actions follow the worker
catalog's `manualRun` capability. Generic cancel/clear actions leave folder
imports, recognition batches, and paid per-photo work untouched; manage those
campaigns on `/media` and `/media/analysis` instead.

Optional **Import + Google** uses `previewFolderStream` → `confirmFolderStream`
to authorize a source-scoped total gross ceiling (not a snapshot of all future
photos). A running folder campaign can be upgraded without restarting discovery.
The local coordinator overlaps bounded directory pages and 25-file inspection /
preview steps. Its 24-hour job timeout replaces the generic 15-minute timeout;
Mongo cursors/claims still recover if interrupted. Local-only scan → review →
confirm is unchanged.

The independent `mediaRecognitionBatch` coordinator dispatches one immutable
wave per stream at a time, up to 500 photos (UI default 100), flushing a partial
wave after 30 seconds or local completion. `0084_media_folder_streams` creates
authorization TTL, runnable-stream, batch lookup and unique campaign/asset
assignment indexes. The exact pending preview and integer-microdollar allocation
are committed together before dispatch; crash recovery replays the receipt.
Confirmed authorizations are retained; unconfirmed previews expire in one hour.
Late duplicate files and failed photos are not automatically recharged by the
same stream. Retry failures through a fresh explicit Analysis batch.

`pauseFolderStream` stops **new waves**, not previously confirmed batches or local
import. Resume reviews the **total** ceiling including already allocated waves;
allocation is conservative, not actual spend, and unused wave estimates are not
automatically refunded. Profile/source changes pause the stream. Monthly budget
exhaustion (or daily exhaustion when enabled) defers new waves to the next UTC
window. An explicit `mediaKnowledge.promoGuard.dailyGrossLimitUsd: null` disables
only the daily stop; dispatch then uses monthly capacity while continuing to
record daily usage. Missing values retain the guarded default. Per-photo ledger
reservations remain the final race-safe limit. No Google request is authorized
merely by starting a local scan.

#### Disabling Google without deleting media

An expired credit is not an application-level stop switch. Set the global
Google switch off in optional Google settings (`externalServices.google.enabled:
false`) and disable its photo profile. On older deployments without this switch,
disable all Google/Gemini profiles and environment fallbacks; if Google is the
only recognition provider, also set `mediaKnowledge.enabled` to false. Local
uploads, folder import, previews and stored results remain available.

Pause Google folder streams and cancel any unstarted confirmed Google batches.
When no non-Google photo work shares the queues, pause `mediaRecognition` and
`mediaRecognitionBatch` through Jobs as an additional durable safeguard. Pause
stops new work; a provider request that already started may still finish. Do not
clear queues, delete history, remove originals or restart MongoDB/Redis to stop
cloud processing. The global switch gates token acquisition and the final Google
network boundary, including photo events with a previously prepared token.
This does not disable APIs in the Google account.

Re-enabling photo queues later requires a deliberate review of their pending
provider snapshots; an old Google batch must not silently become a local-model
batch. The general connection and results-review feature is described
in the [provider-neutral photo design](docs/superpowers/specs/2026-09-30-provider-neutral-photo-analysis-design.md);
that document is a design, not a claim that the new adapter is deployed.

The Media workspace uses progressive disclosure: the folder tree is collapsed
until **Choose folder** is activated, while durable campaign progress remains
visible. Status, placement, sorting, page/all-results selection, and processing
actions share one compact toolbar. Long provider, privacy, placement, and
incremental-sync explanations belong in the reusable hover/focus `MediaHint`
rather than in always-visible paragraphs; the tooltip trigger must retain an
accessible name for keyboard and screen-reader users.

Media detail exposes one **Storage & deletion…** panel. **Remove from Mycelia**
deletes an external-reference or preview-only library record together with its
Mycelia WebP previews and derived projections, writes a local deletion receipt,
and never deletes the mounted original. A later folder sync may import that
still-present original again. **Ignore for processing** instead preserves the
record, previews, original reference, and existing analysis while excluding it
from unprocessed/attention selection; **Return to processing** clears that
flag. Managed originals must still use their separate preview-and-confirm
deletion before the remaining library item can be removed. These mutations must
claim the same per-asset reservation used by recognition batches and are
rejected while recognition is reserved, queued, or processing. A managed
original deletion remains preview-and-confirm; cancelling its review must call
`cancelOriginalDeletionPreview` so the reservation claim is released instead
of waiting for expiry.

#### Isolated Qdrant RAG development

The vector projection has its own Compose project, ports, state database, model
cache, and Qdrant volume. Do not add it to the main `docker compose up` command
or restart MongoDB/Redis while iterating on RAG code.

```bash
cp .env.rag.example .env.rag.local

docker compose \
  --env-file .env.rag.local \
  -f docker-compose.rag.yml \
  up -d --build
```

Default host ports are RAG API `48091`, Qdrant REST/dashboard `46333`, and
Qdrant gRPC `46334`. They do not overlap the main application. Verify process,
dependency readiness, and projection readiness separately:

```bash
docker compose \
  --env-file .env.rag.local \
  -f docker-compose.rag.yml \
  ps
curl -fsS http://127.0.0.1:48091/health
curl -fsS http://127.0.0.1:48091/ready
curl -fsS http://127.0.0.1:48091/v1/status
```

`/health` is only liveness. `/ready` checks for a compatible active Qdrant
projection/alias and enforces the optional read-only-principal gate;
`/v1/status` is the authoritative view of build/catch-up/active and checkpoint
freshness state. A failed blue/green rebuild must leave the previous active
collection intact. Evidence search separately bulk-revalidates candidate source
revisions and filters against MongoDB and therefore fails closed if that
canonical read is unavailable. The complete lifecycle, connection modes, control
semantics, and deferred authorization/read-only-user migration are documented in
[docs/RAG_QDRANT.md](docs/RAG_QDRANT.md).

The default inference profile is the local
`fastembed-minilm-bm25-v1` baseline with pinned MiniLM/BM25 artifact revisions and
no reranker. `/v1/status` and **Settings → Knowledge index** show the full
embedding-space fingerprint and executor state. A future Qwen3/4090 service is a
separate HTTP executor and new blue/green projection; it is not enabled by any
Stage 1 environment variable. The Stage 1 model, revision, tokenizer,
instructions, dimensions, and normalization values are immutable and invalid
overrides stop configuration loading. Future local/remote executors must report
the same embedding fingerprint and chunker contract before they can write or
query one generation.

#### Objects browse and Timeline density rollout

The Objects page does not run MongoDB aggregation pipelines in the browser. Each
section uses the bounded `objects.listCards` action: 9 cards on the first page,
cursor-based pages of up to 30 afterwards, at most two section requests at once,
and a 3-second database deadline. Sections are loaded as they approach the
viewport. Cached type counts refresh separately from the more expensive orphan
count; a failed orphan refresh keeps the last value instead of replacing it with
zero.

Two Jobs tasks prepare the indexed projections used by this path.

- `objectListCatalogBackfill` fills `_listCategories` in batches of 1000 and
  verifies category counts and the pending classification flag before enabling
  the catalog. Migration `0104` discards the old cursor and invalidates the v2
  count. Only previously ready v2 catalogs request a one-time background
  rebuild at startup. An interrupted upgrade resumes at the next startup.
  The backfill, its verification query and the entity worker all apply the same
  Unicode whitespace rules to names.
- `objectTimelineDensityRebuild` builds the isolated `object_timeline_density`
  projection in 31-day source windows. At a far zoom, the Timeline reads only
  this projection and makes no raw object-list request.

For an existing database, use a controlled rollout:

1. In **Jobs**, pause the `diarization` worker and wait for its active job to
   finish. Pausing prevents new work; it does not kill an active job.
2. Recreate only the changed backend/frontend application services, restart
   nginx, and wait for backend `[READY]`, `/readiness = 200`, and healthy app
   containers. Migrations `0051`, `0052`, and `0053` create the indexes, empty
   projection collections, and durable density queue. `0053` idempotently
   repairs installations that recorded an earlier `0052` before the queue and
   state fields existed. Migration `0063` adds the Jobs dashboard snapshots,
   run-history rollups, Timeline campaign lifecycle, and the indexed entity
   typing marker. Do not restart MongoDB or Redis.
3. For an unprepared catalog, run `objectListCatalogBackfill` once.
   Its `hasMore` continuations drain the catalog. After the manual run or
   automatic v2 upgrade, verify `object_list_state` has
   `schemaVersion: 3, ready: true, entityTypingReady: true`. Refresh the
   exact backlog in Jobs to calculate the new pending count.
4. Run one `objectTimelineDensityRebuild` job. Enable/accept the far-zoom bars
   only after `object_timeline_density_state._id = "current"` reports
   `ready: true` and `building: false`.
5. Recheck MongoDB load and application readiness, then resume diarization.

Both rebuilds preserve canonical object timestamps. A failed catalog parity
check leaves `ready: false` and `listCards` on its bounded legacy predicate. A
density rebuild never writes the shared Timeline histogram collections.

#### Historical diarization cursor guardrails

Historical diarization scans `audio_chunks` through a metadata-only cursor
(`_id`, source, sequence position, timestamps, and retry state). An expiring,
token-scoped recording lease prevents two jobs from preparing the same source.
For archive-wide `missing` jobs, the automatic trigger and continuations
reserve one eligible `original_id` in `diarization_recording_leases` under
the existing provider admission lock before writing a new job. If no source
is free, the trigger stops filling slots. Waiting for a recording is normal.
When the local process pool admits a job, the backend rechecks eligibility,
rotates the queued token and passes the dispatch token only to the child.
Delayed jobs can replace expired reservations and skip spawning if no work
remains. Both provisional leases expire after 120 seconds.

Python adopts a live dispatch lease by matching the recording, job ID, owner
and token. It rotates the token again and opens a sequence cursor scoped to
the selected recording. Cleanup matches the exact owner and token at each
stage. Targeted jobs and generation builds retain their own selection rules.
Roll out Python before the backend so the worker can adopt reservations.

With prefetch disabled, each sequence is synchronously hydrated and decoded
under its lease
before it is claimed immediately ahead of the provider POST. With
`DIARIZATION_PREFETCH_SEQUENCES=1`, the same preparation may overlap one
provider call as a single bounded lookahead; promotion still requires a claim.
The cursor uses the diarization work index, a 5-second Mongo deadline, and an
explicit `mongo.closeCursor` call whenever a batch stops early.

For missing audio, candidate selection first probes the ready backlog index
without sorting. Its first hit can be newer than a retry, so a second probe
checks for strictly earlier eligible work using the same retry cutoff.
Only a proven lower bound is applied to the time-ordered pending cursor.
After three inconclusive probes the cursor uses the original range. Targeted
recordings and generation builds skip this optimization. TypeScript excludes
all unexpired recording leases in the indexed probe. The legacy Python
candidate cursor reads 16 references per page. Sequence pages hold 64 metadata
rows, with the existing 5,000-row cap per cursor. Audio stays out of both
projections.

One `diarization-…` campaign is the durable identity of a historical backfill,
not a container and not a single BullMQ job. Every bounded job and its `hasMore`
continuation keep the same campaign id. A successful batch schedules the next
one; the five-minute trigger is a watchdog that resumes eligible work after a
crash or broken continuation. Pausing the diarization worker prevents new
batches and lets active work finish; resuming continues the same campaign. Route
enablement and slot counts control parallelism independently of campaign
identity. The Audio Pipeline card shows only progress, rolling speed, useful
realtime, active/queued work, ready slots, and errors; detailed jobs remain on
the Jobs page.

Current workers add `result.processedRange` and the same live progress field
from the earliest through latest successfully processed audio in each job. Jobs
links that interval to Timeline without querying `audio_chunks` again.
Older/manual jobs fall back to their requested `data.start`/`data.end`; a job
with neither field has no range rendered rather than an inferred one.

The Job Detail page keeps a batch's recorded diarization errors as historical
evidence, but resolves each affected range against current `audio_chunks` so it
can distinguish recovered retries, pending retries, and exhausted failures. Raw
job payloads, worker logs, and access-audit rows remain available in closed
technical sections instead of expanding the page by default.

Deploy changes to this path by pausing only the diarization worker, draining its
active jobs, recreating `backend` and `python-worker`, and then resuming the
same worker. Do not clear waiting or delayed jobs, and do not restart MongoDB or
Redis. After rollout, verify metadata cursor requests omit `data`, hydration is
limited to the current sequence plus at most one leased lookahead, stopped
batches leave no application cursor registered in the backend, and expired
`diarization_recording_leases` can be acquired by a new worker.

Archive-wide `diarization` jobs in `missing` mode use route affinity as a
preference, not a hard constraint. A continuation keeps its previous route when
that slot is free, otherwise admission may select another healthy route only
when `modelId`, `modelVersion`, and `embeddingSpaceId` match exactly.
Enrollment, profile re-enrollment, targeted diarization, and generation builds
retain hard route affinity. Every newly routed job snapshots this runtime
contract from the route readiness payload, and the Python worker checks the
inference response again before it persists diarizations or profile embeddings.
Legacy or unknown fingerprints never qualify for compatible fallback. On every
diarizator terminal event, the backend first drains persisted work in
priority/FIFO order and then immediately fills any remaining provider capacity
with archive-wide missing work. This refill uses live BullMQ reservations and
healthy route slots; Mongo waiting rows are history/admission state and must not
suppress an otherwise free GPU. The 60-second maintenance pass remains only a
watchdog for missed events.

The Audio Pipeline page does not run exact corpus counts on a timer. A small
`/api/audio/pipeline/live` response polls the current global campaign, the
BullMQ-reconciled diarization queue, effective worker concurrency, and enabled
and healthy route slots every five seconds while the tab is visible. The
scheduler matches active queue IDs against live Python-owned recording
leases. Queued reservations, dispatch handoffs and jobs waiting for a local
process are excluded from the running count. The reason distinguishes pause,
provider or local capacity, reserved recordings, retry time and idle work. Route
capacity is derived from current settings; the dashboard never hardcodes a GPU
count. The full corpus snapshot is loaded only through **Calculate current
stats**. Within that snapshot, diarization probes at most one indexed ready
chunk: zero is exact, while existing work is shown either as the persisted
campaign estimate (`≈N`, with its update time) or as `Work remains` when no
estimate is available.

The Pipeline page offers two separate import choices: **Voice Memos app**
(the native Bridge, with build/launch/Applications-copy instructions) and
**Import from a folder** (the existing host daemon). The latter saves
`host_ingestion_config` / `_id: audio-folder` with an absolute `path` and an
`automatic` flag (enabled by default for a new folder). Once saved, it replaces legacy discovery: manual mode polls
settings without importing; automatic mode scans only that folder and consumes
20 files per cycle. Manual jobs capture `sourceFolder` in their payload and
import one bounded batch. No config document preserves the old source setup;
config read failures fail closed. Folder discovery and uploads share the host
lock with Bridge. Both Mongo selection and pre-upload path validation confine
work to that folder; symlink audio is excluded. Folders containing a Voice
Memos catalog preserve UUID/date handling; ordinary files use path/date metadata.
Changes to Python require reloading the host ingestion service after its batch
finishes. Saving a path does not grant macOS access or copy protected recordings.

Last import/scan timestamps remain visible. Import diagnostics, processing
details and source files are initially collapsed. Legacy Apple permission text
is suppressed in the Bridge flow; selected-folder failures remain actionable
in the folder panel. The daemon's status is under diagnostics.

The **Audio import** card uses authenticated
`GET /api/audio/pipeline/operations`, cached/coalesced for 15 seconds per
authorization scope. Each refresh reads host ingestion `/health`, three BullMQ
queue counters, one `_id`-indexed persisted snapshot, and at most five recent
imports. The latter uses migration `0082_audio_imports_recent.ts`'s
`audio_imports_recent_v1` index and a 1-second Mongo deadline; a missing index
returns an explicit warning, never an unhinted fallback scan. No corpus counts
or audio payloads are read by this endpoint. **Update audio counts** reuses the
existing explicit pipeline calculation and saves its small summary in
`jobs_dashboard_snapshots` (`audio_operations:v1`). A failed core-audio count keeps
the last complete data and timestamp, marking it stale instead of publishing
fallback zeros; unrelated job-history failures do not invalidate audio counts.
Publishing a snapshot invalidates the lightweight cache immediately.
The host adds scan start/finish/trigger, interval/batch settings,
and a bounded read of the configured staging database's publication receipt.
Changing Python source requires restarting only the host ingestion LaunchAgent;
frontend/backend readiness does not prove the host daemon has reloaded.

Jobs **First 8 on** enables diarization routes in displayed order up to the
enforced eight-slot total. Routes that do not fit remain disabled, and the card
keeps the enabled/total route count visible. The same maximum applies to saved
provider capacity and BullMQ worker concurrency.

Jobs → Workers uses the backend worker catalog shared with Settings. Worker
descriptions, availability, queue state, and history stay visible by default;
Concurrency, Batch, and Schedule are available through **Advanced columns**.
Rows are grouped as **Pipeline**, **Maintenance**, and **Diagnostics**. In each
external-service card, the worker action reads **Resume workers** whenever any
routed worker is paused; otherwise it reads **Pause workers**. Diarization route
health and slots stay in External services & routing, so there is no second
live-slots dashboard.

Conversation extraction fills its configured runtime concurrency with atomically
distinct chunk claims. Provider concurrency remains a separate inference limit:
keep a one-slot local LLM profile and the extractor worker at 1, while a tested
OpenRouter profile may use a higher worker value (currently up to 8). The
provider-specific tuning contract and the deferred RTX 4090 two-slot experiment
are documented in `docs/CONVERSATION_EXTRACTION_TROUBLESHOOTING.md`.

#### Speaker directory and recalculation

`/speakers` reads active diarization turns, manual annotations and active model
projections. `participant-activity` looks up recordings and chunks before joining
conversation objects. Time overlap alone never links different recordings.
The browser filters loaded pages and shows when additional clips are available.
Word timestamps must fit inside a turn and reproduce the saved text. Other
overlapping ASR segments are displayed as context. Multiple voices can overlap.

`speaker_profiles.personId` is an optional ObjectId referring to an existing
person. Link and unlink operations check the previous value. Person merges
redirect voice references without changing voice revisions. Linking does not
enroll samples or import messages. Local text search uses MongoDB text indexes
and `media.search-local` for saved descriptions, labels and OCR. It does not
invoke a query embedding provider. Search outside the speaker view is unscoped.

After changing samples, check **Manage samples** and rebuild if necessary.
After changing labels or a profile revision, check calibration. **Recalculate**
previews the scope. **Resume indexing** retries an observed blocked source
index using its checkpoint and normal membership checks. It never starts
classification. Review the selected period before launching classification.
Activate ready results from **Review & index**. The previous active model stays
visible until activation, subject to stale-profile checks.

#### Timeline layout and time ruler

Timeline keeps each track title above its data. Diarization coverage colors sit
beside the coverage track; voice selection, speaker colors, and separate voice
and result-status filters sit beside the speaker identity track. Controls wrap
on narrow screens. The time ruler has labeled major ticks and smaller calendar
ticks that adapt from seconds/minutes through hours, days, months, and years as
the view zooms. Labels stay within the ruler and avoid collisions. Selection
dates and duration occupy a separate wrapping row below the ruler.

Wheel scrolling inside the timeline zooms around the pointer; outside it,
scrolling moves the page. Dragging a track pans through time. Go to date offers
a full calendar day or the Monday–Sunday week containing the selected date,
using the Timeline time zone (including daylight-saving boundaries).
Available object, photo, and audio/transcript histogram ranges bound navigation,
with one to seven days of padding. The viewport is also limited to one second
through 30 years (within the object-density bucket limit).
Invalid/out-of-calendar URL ranges recover to the last 30 days. Resize and
track visibility changes preserve the visible interval and zoom bindings.

#### Timeline density maintenance and rebuild recovery

Timeline density repairs affect only derived audio/transcription density buckets
(the bars historically called histograms). They never rewrite raw audio,
transcript text, transcription completion markers, or speaker identity. Speaker
identity reads active speaker segments directly, so diarizations are not part of
density totals or repairs.

Ordinary audio ingestion, transcription inserts, VAD changes, source-date moves,
and source deletion through the Mongo resource automatically queue the affected
UTC days. Date moves queue both old and new dates; deletions retain the old
dates before removing source rows. Each automatic job rebuilds one day at
5-minute, hourly, and daily resolution, updates its parent weekly bucket from
daily buckets, and verifies the resulting counts before acknowledging that day.
It uses the same `histRecalculation` queue at concurrency one as manual repairs.
Automatic jobs split raw-source aggregation into hourly windows, keeping a
large day's audio documents out of a single long-running database query.

Pending dates and source-write intents are persisted in MongoDB, so repeated
writes coalesce by day and backend restarts do not discard work. A day becomes
eligible after 30 seconds without another change, or after the five-minute
coalescing deadline during sustained changes. This deadline bounds batching,
not total completion time: active source writes, an existing rebuild, a paused
queue, or retries can delay execution. The scheduler reconciles at startup,
every 30 seconds, and after a rebuild completes. It recreates missing queued
work and recovers expired source-write intents. Failures retain the pending day
and retry with exponential backoff capped at five minutes.

Timeline hides the processing notice when density is current. Pending updates
and incomplete recovery show only a short notice with a link to Jobs. All
diagnostics, audit timestamps, progress, and recovery actions live in Jobs,
where normal pending work appears as **Updating**, or **Retry scheduled** during
transient failures. Repeated failures and unresolved legacy mismatches remain
warnings, including when other dates are updating. Verified
daily receipts update source count totals and clear only resolved count issues
against the saved per-day audit baseline. **Counts updated** is separate from
**Full check**: automatic maintenance does not rerun the full audit or refresh
its coverage ranges and bucket-table snapshot. Jobs polls pending maintenance
every five seconds and idle status every 30 seconds; Timeline uses the same
pending interval and a 60-second idle interval.

The manual exact check compares UTC-day raw counts with daily density totals and
automatically queues any mismatched days for bounded maintenance. Manual repair
controls can also merge adjacent affected days into a sparse durable campaign,
or select a known continuous period. Rebuilding all history is reserved for a density
schema change or widespread corruption that cannot be localized and always
requires an explicit manual action. Direct database writes that bypass the
Mongo resource hooks, and mismatches that predate automatic maintenance, still
need **Check now** to discover and queue the affected dates.

Every manual repair creates a durable `timeline_rebuild_campaigns` row before
its first bounded job. Long continuous periods split into 31-day jobs; disjoint affected
dates remain disjoint. `histRecalculation` runs at concurrency one and reports
its delete, 5-minute, hourly, daily, and weekly phases. The backend reconciles
an explicitly started, unpaused campaign every 30 seconds and restores the next
selected range. A legacy campaign remains `paused_legacy` until an operator
confirms **Resume**; page load or deployment never starts it. Pause/Resume and
campaign links are available from Jobs, and the job list filters by
`campaignId`.

Campaign completion requires a manual exact Timeline audit after all planned
batches finish. Jobs -> Timeline density integrity shows **Run exact
verification** while the campaign is `verifying`, and polls every two seconds
while the audit runs. This manual audit scans date-bearing raw rows for exact
counts; maintained collection metadata is used only for fast campaign range
planning because it can lag behind recent bulk ingestion. Matching source and
density totals closes the campaign as `completed`; remaining differences close
it as `completed_with_errors`, release the rebuild control, and require a new
bounded campaign over the affected dates. Stale buckets use **Update stale
ranges**. Transcription completion-marker repair is separate: **Check markers**
is read-only, and **Repair markers** is needed only when the check finds chunks
whose completed/empty sequence still has `transcribed_at=null`. It never creates
or changes transcript text.

The Jobs summary keeps Timeline density integrity in a compact two-row card
above **Work ready now**. **Details** opens the full recovery controls in a
centered modal on the same page.

For the automatic-maintenance rollout:

1. Apply migration `0085_timeline_density_maintenance.ts`. Normal `serve`
   startup applies pending migrations before starting workers, unless
   `--skip-checks` is set. The migration creates the pending-date, write-intent,
   receipt, and maintenance-state collections and their indexes, plus required
   `start` indexes on sources and density buckets. It does not rebuild history.
   Check migration status with:

   ```bash
   docker compose exec backend deno run -A server.ts migrate-status
   ```

   Use the migration commands below if startup checks are disabled.

2. Follow **Readiness and reload diagnostics** for source mounts, `APP_MODE`,
   application reloads, `[READY]`, and Docker health. Workers must be enabled;
   a paused `histRecalculation` queue remains paused. Source-only backend edits
   require no backend image build; production frontend changes require the
   normal frontend build and recreation.

3. Run **Check now** once to establish the per-day audit baseline on an older
   installation. Old snapshots without that baseline retain their historical
   differences until a new exact check. That check queues existing mismatches
   for automatic bounded repair; manual controls remain available for exceptions.

4. Verify a representative source change reaches **Updating** and then reduces
   the pending-day count, advances **Counts updated**, and changes the affected
   density bars. Backend readiness alone does not establish that maintenance
   completed. The **Full check** timestamp should remain unchanged during this
   automatic update.

Recent source-file metadata loads independently once and is ordered by
`source_files.updatedAt`, `start`, and `_id`; it is not described as downstream
processing activity. Opening one row issues one bounded detail request. Closed
rows make no audio-chunk, transcription, conversation-chunk, or object query.
Migration `0060_pipeline_recent_sources_cursor.ts` adds the stable cursor index.

Treat campaign `pendingChunks` as an operational estimate, not as an exact
scheduler input; claiming and completion continue to use canonical chunk state.
Campaign totals are atomically accounted once per job. Throughput and ETA use
one rolling wall-clock window of up to five minutes. Completed
`diarization_campaign_rate_samples` are clipped at the window boundary; active
jobs contribute their end-to-end average only for the part of that window in
which they have run. Their estimated chunks are added and divided by the common
window duration, so continuation-job rotation does not reset the displayed speed
and idle gaps lower it honestly. The live endpoint refreshes this bounded sample
set (at most 500 indexed records) and BullMQ progress every five seconds. A
stalled active job's contribution decays as its runtime grows. Until either
source exists, the UI labels the campaign EWMA as a legacy single-lane estimate.

#### Mongo dashboard load guardrails

Keep live service availability separate from corpus-wide statistics:

- Jobs and Settings read one canonical worker catalog. The last successful
  catalog is persisted in `jobs_dashboard_snapshots`; discovery or Python
  `/capabilities` failure marks rows stale/degraded instead of returning an
  empty list. `ingestion` is daemon-managed: only a bounded **Run now** request
  is allowed; daemon pause, schedule, and concurrency remain host-controlled.
- Page load reads only live queue totals and persisted snapshots. **Update
  history**, **Update backlog**, and the Timeline audit action return an
  operation id immediately; old values remain visible while the leased refresh
  runs. A failed refresh marks the snapshot stale without erasing its data.
- Run history is stored in `job_run_history_daily`. Its first manual build
  creates the terminal-job baseline; later updates scan the `(updatedAt, _id)`
  cursor and rebuild only affected UTC day/type rollups. Clearing terminal rows
  is a soft archive and does not delete the underlying records.
- Exact backlog metrics run sequentially and keep their own freshness/error
  state. A timeout preserves that metric's previous value. Entity typing never
  falls back to the former negative full scan: after `objectListCatalogBackfill`
  validates schema v3, it uses the partial `_entityTypingPending` index.
  Saving an entity classification clears the pending indicator in the same
  write, including an `other` result without a type flag. Clearing the marker
  makes a named object eligible again only if no type flag is present. An
  explicit `false` flag still counts as a manual decision.
- Voice identity status reads profile/campaign metadata only. The global active
  diarization classification `$group` runs only through **Calculate exact**. A
  calibration is usable only when its profile id, profile revision, and
  embedding space all match the current primary profile. Adding a sample
  advances the revision. Removing a retained sample clears the old embedding,
  marks the profile rebuild pending, and queues `profileReenrollment`; a failed
  rebuild therefore blocks classification instead of reusing stale thresholds.
- Completed summarization claims are released in indexed batches of at most 100
  per maintenance pass. Do not replace this with an unbounded `updateMany`
  predicate over all objects.
- The Map page reads conversations only from the durable
  `location_conversation_projection`. It never falls back to scanning raw
  `objects`; while the first generation is absent it returns a typed
  `not-built`/`building` state. Summary requests use projection revision,
  viewport, zoom, range, layers and principal in their bounded LRU/single-flight
  cache key. The legacy manual `conversations-on-map` action remains only for
  UAT parity and is no longer called by the Map page. Historical diarization
  metadata cursors stop after 5000 documents per job and retain the five-second
  deadline.

Migration `0056_pipeline_dashboard_indexes.ts` adds the partial Jobs index used
for recent completed transcription batch history and the compound Map index for
conversation time ranges. Migration `0063_jobs_dashboard_snapshots.ts` adds the
dashboard cursor/rollup indexes, durable snapshot and campaign collections, the
unique campaign/batch constraint, and the partial entity-typing marker index.
Apply pending migrations before relying on the new query hints.

#### Location Map projection rollout

Migrations `0068_location_conversation_projection.ts` and
`0069_location_route_projection.ts` create only derived collections, state and
indexes. They do not scan conversations, reparse track files or rebuild data at
startup. Canonical `objects`, `location_points`, source geometry and saved
originals remain unchanged.

For an existing database, use this controlled rollout:

1. Recreate only the changed application services, restart nginx, and verify
   their bind mounts and effective dev commands as described in **Readiness and
   reload diagnostics**. Wait for frontend/backend `[READY]`, healthy app
   containers and `/readiness = 200`; do not restart MongoDB or Redis.
2. In **Jobs**, run **Location map index** with `mode: "all"` and
   `reparseOriginals: true`. Reparse upgrades retained GPX `trkseg` and KML/gx
   track boundaries before route projection. An unavailable or invalid original
   is marked `routeBoundaryCompleteness: "incomplete"`; existing raw geometry is
   retained.
3. Treat conversations as ready only when
   `location_conversation_projection_state._id = "current"` has `ready: true`,
   `building: false`, an `activeGeneration` and a revision. During later
   rebuilds, the previous generation stays readable with `stale: true` until the
   atomic generation swap.
4. Treat routes as ready only when
   `location_route_projection_state._id = "current"` has `ready: true`,
   `building: false`, `dirty: false` and an `activeGeneration`. Review pending
   `location_route_conflicts`; a decision changes derived visibility and never
   deletes the source geometry.
5. Verify a representative far-zoom density request, a zoom-14+ route-detail
   request and a coincident conversation cluster. Summary responses must be
   bounded to at most 2000 clusters; route responses over 50,000 simplified
   coordinates must return overview data with `detailLimited: true`, not a
   silently truncated detail path.

Conversation/object changes enter `location_conversation_projection_pending`;
location segment changes request a coalesced full association rebuild.
Track/geometry changes mark the route state dirty. The `locationMapProjection`
watchdog drains both paths and has concurrency one. A failed rebuild leaves the
prior published generation intact where one exists and records the error in the
corresponding state document.

Route detail filters fragment envelopes in MongoDB and reads only the selected
geometry chunks by their indexed IDs, with a shared read deadline. The backend
keeps a bounded in-memory cache of prepared fragments for panning, zooming and
time ranges that include the same complete fragments. The cache keys include
the published projection generation and gap settings. Each request still
clips and simplifies the cached runs for its current viewport and zoom. The map
keeps the previous routes visible during viewport refreshes for the same time
range and only shows its loading indicator when the requested layer has yet to
load. Repeated dirty markers for an already stale route projection do not
invalidate route queries.
Source colours receives only the source summaries for rendered fragments in
the route-detail response, and route geometry reads project only the point
index, position and timestamp. The legacy recorded-track list remains available
to consumers that need the track paths.
The map skips segment-list requests while Presence is off. Fit selected data
can request segments for the current range on demand and waits for that range
before fitting the map.

Incremental conversation projection queries only the nearest accepted GPS
points before and after the conversation anchor inside a move segment, using
`location_point_canonical_cursor_v1`. Full rebuilds read the point history once
for the entire rebuild. Location status reads the GeoNames count from MongoDB
metadata and caches the exact accepted, visible GPS count for up to a minute.
Mongo change events invalidate that cache when point membership changes.

Mongo's Compose health check is an exec-form, one-row native `mongostat` probe
every 30 seconds, with 1.5-second connection/server/socket deadlines and a
5-second container timeout. It avoids both timed-out shell accumulation and the
short CPU/PID burst from starting Node-based `mongosh` for every probe. Because
health-check configuration is attached at container creation, apply this
particular Compose change only during a planned Mongo restart:

```bash
docker compose up -d --force-recreate mongo
docker compose ps mongo
```

Recreating Mongo is not required for backend or frontend source reloads.

#### Location import sources

Run the source audit against the current Compose backend. The first command
reports counts by application. The second adds missing metadata using Reitti
checkpoints or a recognized GPX exporter header. Rerunning the audit preserves
explicit labels and unresolved files.

```sh
docker compose exec -T backend deno run -A --cached-only utils/backfill-location-sources.ts
docker compose exec -T backend deno run -A --cached-only utils/backfill-location-sources.ts --apply
```

Source labels live on `location_imports.origin`. Map reads use the existing
file references and apply a source filter before loading route geometry or
aggregating presence. Source pickers load application counts on open and fetch
one page of filenames when an application is expanded. Processing listens for
import lifecycle changes. Source label changes require no processing job.

#### Location import recovery

Location imports use a two-phase `analyze → confirm` contract. Analysis may
stage an original in the `location_files` GridFS bucket, but it does not change
the canonical timeline. Confirmation writes an import in `committing` state,
uses idempotent point upserts, publishes newly-owned points, and only then sets
the import to `parsed`. The location worker also listens for this status update.

Migration `0050_location_import_review.ts` backfills `importIds[]` on legacy
points and marks points whose scalar `importId` has no `location_imports`
document as `visible: false, recoveryState: "orphaned"`. Before repairing a
failed legacy upload:

1. identify the exact import id, GridFS id, point count/hash and time range;
2. create and validate local dumps of `location_points`, `location_imports`,
   `location_files.files` and `location_files.chunks`;
3. re-analyze the original file and confirm it so identical hidden points are
   safely re-owned instead of inserted twice;
4. verify the receipt/counts, processing status and canonical point range;
5. delete only the verified superseded GridFS object. Never infer an orphan or
   delete points by filename/date range alone.

Migration `0054_location_full_geometry_metadata.ts` adds normalized full-route
chunks and durable metadata review. Existing `location_tracks.path` values are
copied to `renderPath` and receive `geometryCompleteness` of `render-only`; the
migration never claims that a previously decimated path is complete. Reparse
committed originals with the authenticated location resource action
`backfill-import` (one id) or `backfill-imports` (bounded batch). Backfill
verifies the GridFS source hash, fills full geometry/raw metadata and updates
the content passport without creating timeline observations.

Run backfill only while MongoDB and the backend readiness endpoint are healthy.
After each batch, verify the import's `contentProfileVersion`, exact geometry
point/chunk totals, saved-place/track provenance and pending metadata conflicts.
A missing source or hash mismatch is a failed backfill to investigate, never a
reason to reconstruct geometry from `renderPath` or delete canonical points.

Only Nginx entry-point ports are configurable from `.env`. Application service
ports remain internal to the Compose network; MongoDB keeps its explicit local
development port.

| Published endpoint | Variable          | Default |
| ------------------ | ----------------- | ------- |
| **Nginx HTTPS**    | `NGINX_PORT`      | `4433`  |
| **Nginx HTTP**     | `NGINX_HTTP_PORT` | `3210`  |
| **MongoDB**        | fixed mapping     | `27017` |

Example:

```bash
NGINX_PORT=5000 NGINX_HTTP_PORT=5001 docker compose up -d nginx
```

For more details on networking and SSL setup, see
**[NETWORKING.md](docs/NETWORKING.md)**.

## Parallel Development (Two Branches at Once)

You can work on two branches simultaneously — one instance keeps running
untouched while the other rebuilds. There are two setups, from cheapest to most
isolated.

### Option 1: Second frontend against the shared backend

Best when the second branch only changes frontend code. The Docker stack keeps
serving branch A; branch B runs as a plain local Vite dev server from a git
worktree:

```bash
git worktree add ../mycelia-b my-feature-branch
cd ../mycelia-b/frontend
deno task dev
```

This works without any extra configuration:

- The local Vite server listens on `5180`, which the backend already allows in
  its CORS whitelist (`backend/server.ts`).
- Point the app at the running backend on the `/setup` page — use
  `http://localhost:3210` (the non-HTTPS nginx port).

Limitation: the backend is shared, so backend changes in branch B cannot be
tested this way.

### Option 2: Second full stack (frontend + backend)

Best when the second branch changes backend code. Bind mounts in
`docker-compose.yml` are relative (`./frontend`, `./backend`), so a git worktree
plus a separate Compose project name gives a fully independent stack:

```bash
git worktree add ../mycelia-b my-feature-branch
cd ../mycelia-b
cp ../mycelia/.env .env
```

Create an (uncommitted) `docker-compose.override.yml` in the worktree to remap
the published ports and image tags — both are fixed in `docker-compose.yml` and
would otherwise collide with the first stack:

```yaml
services:
  nginx:
    ports: !override
      - "4434:4433"
      - "3211:80"
  mongo:
    ports: !override
      - "27018:27017"
  frontend:
    image: bakuutin/mycelia-frontend:dev-b
  backend:
    image: bakuutin/mycelia-backend:dev-b
  python-worker:
    image: bakuutin/mycelia-python:dev-b
```

The `!override` tag is required: without it Compose _merges_ the port lists and
the duplicated host ports conflict. The image overrides prevent a rebuild in
stack B from overwriting the `:dev` tags that stack A's next `--force-recreate`
would pick up.

Start the second stack under its own project name:

```bash
docker compose -p mycelia-b up -d --build
```

Stack B is served at `https://localhost:4434` with its own containers, network,
and volumes (`mycelia-b_mongo_data`, `mycelia-b_redis_data`), i.e. a fresh
database — run first-time setup on it. To work with the same data, clone the
primary database into the second stack's volume with `mongodump`/`mongorestore`
rather than sharing the live one.

### Do not share one database between two backends

Running two backends from different branches against the same MongoDB database
(same `DATABASE_NAME`) is unsafe:

- Both run BullMQ workers and periodic triggers (extraction and summarization
  every 5 minutes) and will race to process the same jobs with different branch
  code.
- With separate Redis instances, each backend's watchdog cancels the other's
  Mongo job records as `queue_record_missing`.
- Branches may be at different migration levels, so one backend writes schema
  the other does not know about.

If the stacks must share one `mongod` instance, give each backend its own
`DATABASE_NAME` (e.g. `mycelia_b`). Sharing the Redis instance is not supported
at all — the second stack should always run its own.

### Resource note

Compose defaults are 3 CPUs / 4 GiB for backend, 2 CPUs / 6 GiB for
MongoDB and 4 CPUs / 4 GiB for the Python worker. Check actual container
limits with `docker inspect` since local overrides can differ. Vite polls
bind mounts every 2.5 seconds in Docker and every second outside Docker.
For a second branch that only touches frontend code, prefer Option 1.

`JOB_PROCESS_LIMIT` caps concurrent Deno job subprocesses across queues in
one backend. It defaults to 4 in `APP_MODE=dev` and 0 (no shared cap) otherwise.
Set it in `.env` and recreate the backend to override the default. Use 0 or an
integer of at least 2. Per-worker concurrency and provider limits still apply.
BullMQ can report more active jobs than child processes because it renews the
locks of jobs waiting for a slot. The local timeout starts on admission.
Maintenance cancels an expired attempt only after BullMQ allows its removal.
Sequence creation runs one job at a time across backend replicas. A single
new speech chunk can include the preceding chunk only when it is present,
unassigned and confirmed silent. Long sequences retain their split overlap.
Admission follows arrival order except that media recognition coordinators
leave a slot for work they depend on. Other backend replicas, HTTP requests,
manifest discovery, and health checks are outside this cap.

For an interactive Mac with 10 cores, 32 GiB RAM and remote inference, start
with one Python CPU (`PYTHON_WORKER_CPU_LIMIT=1`) and one OpenMP thread.
Select **Eco** in Audio Pipeline for one archive recording during interactive
work. The `diarizationMode` setting accepts `eco`, `auto` (default), or
`turbo`. With a bounded `JOB_PROCESS_LIMIT`, Auto leaves one process slot
for other queues and Turbo can fill the pool. Both respect worker and
provider limits. Auto can use every healthy remote slot when the local
process budget permits. With an unbounded pool they use the same limits. Archive
reservations share one admission lock across automatic and manual dispatch.
A manual range keeps its BullMQ job, priority and provider during contention
or a provider outage. The delayed job releases the provider slot and retries
admission every 15 seconds under the shared route lock. An expired handoff
also defers the original manual request if its range still needs work.
A campaign waiting for its retry deadline does not block an independent
ready campaign in the scheduler's candidate window. The provider must
be healthy and have a slot before the recording can be dispatched again.
An interrupted reservation wakes the scheduler at lease expiry. The stale
claim reaper requests a new check if it releases chunks after that deadline.
Jobs and Audio Pipeline count a recording as running once Python holds
its lease for an active job. The status includes requests waiting for a
route in MongoDB and uses BullMQ progress to report a process wait on
another backend replica. Keep
transcription concurrency aligned with the sum of enabled provider slots.
Measure completed audio per hour, timeouts, host swap activity and container
CPU before increasing limits. Check the effective Compose file list and
`APP_MODE` before recreating services.

The speaker source worker reuses the previous partition summaries for appends
with unchanged membership. It starts a full scan on activation, repair,
forced rebuild, an invalid seed or the first append 24 hours after the last
full scan. The MongoDB change stream invalidates an affected prefix when
an active embedding arrives behind the cursor. At startup the worker
checks the indexed row count through the saved cursor, including unfinished
builds. It checks a ready index daily. Before publication it verifies
resumed builds and the first append to an index inherited from another
backend process, including a job already waiting when the backend restarts. Counts stop after the first extra row or 15 seconds.
Equal-count replacements made offline require
a forced rebuild for immediate visibility. If a forced build reaches
`blocked`, resume it explicitly or
request a new forced build. Redelivery of the same job ID does not override
the blocked state. The incremental job reports newly scanned rows, while the published
partition counts include the prefix. Migrations 0100 and 0101 add start-first and
end-first compound indexes for historical and recent transcript overlap reads. Use `explain("executionStats")` to compare
keys and documents examined separately. Long recordings can cross the window
start, so a fixed lookback would drop legitimate overlaps.

## Frontend Development

```bash
cd frontend

# Start development server
deno task dev

# Run tests
deno task test

# Type checking
deno task type-check

# Linting
deno lint

# Build for production
deno task build

# Preview production build
deno task preview
```

for mycelia url during development use: `http://localhost:3210` (non-https nginx
port)

### Tech Stack

- **Deno** runtime with npm compatibility
- **FFmpeg/ffprobe and ExifTool** for local media previews and metadata
- **React 18** + TypeScript
- **Vite** for build tooling
- **Zustand** for state management
- **D3.js** for timeline visualization
- **Tailwind CSS v4** for styling
- **Radix UI** for accessible components

### Import Conventions

Use `@/` alias for all imports (configured in `deno.json`):

```typescript
import { Component } from "@/components/Component";
import { useTimeline } from "@/hooks/useTimeline";
import type { TimelineItem } from "@/types/timeline";
```

### Date and time selection

Use `DateRangePicker` from `frontend/src/components/DateRangePicker.tsx` for
start/end ranges throughout the app. It keeps the date range in one calendar,
provides month and year dropdowns, defaults to minute precision, and can add the
audio-density timeline with `showAudioTimeline`. The picker opens in a
viewport-contained, internally scrolling dialog; users explicitly select the
Start or End boundary before editing its date or time. Use `precision="date"`
for date-only filters and opt into `precision="second"` only when the workflow
requires exact seconds.

Clicking Start or End also brings that boundary's month into view. Month/year
dropdowns support Arrow keys, Home/End, Enter/Space, Tab, and Escape; Escape
closes the dropdown without discarding the range. Date-only drafts are normalized
in the chosen timezone, so a same-day selection is valid even when incoming
timestamps contain a clock time. Exact-time edits respect `minDate`/`maxDate`.
Audio timeline handles preserve the untouched boundary and cannot snap outside
the visible timeline or collapse the range. At narrow widths the calendar shrinks
and the dialog body scrolls independently of its Apply/Cancel footer.

Use `DateTimePicker` from `frontend/src/components/ui/datetime-picker.tsx` for
a single instant, or `precision="date"` for a single calendar boundary (such as
an existing end-only capture filter). Date-only Apply returns midnight in the
configured timezone, with no clock fields. The standalone audio player's Apply
seeks immediately whether playback is paused or running; Cancel never seeks.
Do not assemble new range controls from separate native
`date`, `time`, or `datetime-local` inputs. Both shared controls use the
configured app timezone unless the caller explicitly supplies a contextual
Timeline timezone or UTC for a maintenance boundary.

See the [date-picker UAT report](docs/testing/date-picker-uat-2026-10-01.md)
for scenario coverage and the remaining runtime acceptance boundary.

## Backend Development

```bash
cd backend

# Start development server
deno task dev

# Create an API token
deno run -A server.ts token-create

# Run selected integration tests with an owned temporary MongoDB/Redis pair
deno run --frozen -A --deny-read=.env,../.env app/tests/run-backend-tests.ts \
  app/tests/data.audio.test.ts
```

## Inference Stack (GPU)

[Optional GigaAM](gpu/gigaam/README.md) and [Parakeet](gpu/parakeet/README.md)
accept completed recordings on a private network using existing speech-to-text
profiles. Both run as separate Compose projects. Use the exact model IDs
`gigaam-v4-rnnt`, `moondream/parakeet-ultra` or `nvidia/parakeet-tdt-0.6b-v3`.
The model endpoint must list the selected ID. The sample Parakeet server
accepts one request at a time. Some deployments also queue waiting clients.

### File ASR over a constrained link

For Photon and the GigaAM v4 RNN-T route, the backend checks the selected
model via authenticated `GET /v1/models` with a five-second deadline. A server
advertising `audio_formats: ["wav", "flac"]` can receive lossless FLAC for
16 kHz mono PCM16 WAV files of about 90 seconds or more. Encoding uses the
existing FFmpeg binary, one thread and a private temporary file. Smaller
files, savings below 10%, unsupported input and servers without this capability
keep WAV. Sources, model selection and diarization are
unchanged. Inspect `metadata.transport` and `/health` counters to verify use.

When the configured or requested model is a file ASR model, an explicit
model ID must match the profile. This applies to direct API requests and
queued jobs. To change models, add a separate profile and leave the old
one available while pinned jobs drain. A mismatch stops before upload.
The GigaAM adapter reports its own speech detection so short replies
survive the generic filter. Timestamp and artifact checks still apply.

The parent process gives the worker an absolute batch deadline. The backend
recalculates remaining time after local preparation. The remote deadline
covers the probe, conversion, upload and response body. GigaAM allows up to
300 seconds per request. Photon allows 540 seconds to accommodate up to
180 seconds waiting for a shared GPU and 240 seconds for inference. The
included single-slot Photon service returns HTTP 429 when busy. Both file
services bound each multipart body to one hour of PCM plus 2 MiB and allow
at most two in-flight uploads including inference. The remaining
batch budget takes precedence. The worker reserves 30 seconds before the
batch deadline and allows the local HTTP call five of those seconds to return.
Very large uploads over slow links can still exceed this budget.

The transport performs at most one audio POST per invocation. A failed probe
also follows the normal error cooldown to avoid repeated attempts during
outages. A prefetched sequence still owned by the same job returns to ready.
Previously completed work stays saved. During outages, let provider
health checks gate new jobs. A blocked automatic enqueue rechecks after 60
seconds. Error or stale processing sequences become eligible after 30 minutes.
A targeted request can explicitly retry an error sooner. Targeted and automatic
work use atomic claims. Recovery after a worker crash can still repeat a remote
inference if its response was lost. Eligibility does not guarantee immediate
scheduling. Check Jobs → Pipeline
health & recovery before manual intervention. Avoid resending a timed-out
POST because the GPU might have already completed it.

The file servers time out after 90 seconds without another upload chunk,
independently of GPU inference. See the [codec setup](gpu/gigaam/README.md#optional-lossless-transport).
Run `deno test -A app/lib/transcription/file-transport.test.ts` in the backend
and `uv run python -m unittest test_audio_transport` in `gpu/gigaam`. The
decoder test needs the optional codec and Linux prlimit.
For long Photon requests allow at least 570 seconds plus preparation time
in the job settings. The default budget for a single item is shorter.

### Local GPU inference

For local GPU inference (Whisper, Ollama, Diarization):

```bash
cd gpu

# Create .env with required tokens
echo "HF_TOKEN=your_huggingface_token" >> .env
echo "PROXY_API_KEY=your_api_key" >> .env

# Start all services
docker compose up -d --build
```

See [gpu/README.md](gpu/README.md) for detailed setup and VRAM requirements.

## Speaker Identification

For diarization, voice enrollment, speaker recognition, and historical backfill:

1. Start Mycelia and apply migrations.
2. Run diarization locally on CPU or remotely on an NVIDIA GPU.
3. Configure and verify the route in Settings → Diarization.
4. Complete missing diarization coverage.
5. In Settings → Voice Identity, choose **Working with voice** (the selection is
   preserved as `profileId` across Review, Jobs, Operations, Timeline, and
   Transcript), then build Sky from clean, single-speaker profile samples. Use
   ordinary review labels for Timeline/calibration; add a clip to the profile
   only when it represents a missing recording condition.
6. Press **Start recommended review** and label enough independent recordings
   for Learn and Check. Timeline-derived profile samples are excluded from both
   sets; legacy Timeline samples without recording provenance must be re-added.
7. Save a calibration only after Check has at least 20 Sky labels, 20 not-Sky
   labels, and 20 safe automatic Sky matches at the selected precision. If
   held-out not-Sky decisions are not proven, the server keeps them uncertain.
8. Use the embedded **Classify all compatible history** action. The server
   freezes a cutoff, partitions real active segments by run and embedding space,
   and resumes batches with deterministic job ownership. Raw technical IDs
   remain in Advanced/Jobs for diagnostics only.
9. If Voice Identity reports empty active coverage, open **Operations &
   generations**, inspect the non-destructive repair preview, and confirm repair
   separately before classification. Never purge as part of repair.
10. After the campaign reports zero real remaining segments, activate the
    **Ready** identity model set with **Show results on Timeline**. Open Timeline
    with **Selected voice only**. Multiple matching profiles remain
    `ambiguous`; the UI never chooses a winner automatically.

See [the architecture guide](docs/SPEAKER_IDENTIFICATION.md) and
[operator runbook](docs/VOICE_IDENTITY_RUNBOOK.md) for exact commands, UI
workflow, safety gates, and troubleshooting.

#### Optional voice review data

A regular installation needs no review queue to search speaker clips. Candidate
voices and My samples also support precomputed snapshots from an operator.
This release does not generate snapshots. The reader uses the newest active
version 1 document in `speaker_archive_reviews` with a string `profileId`,
numeric `profileRevision`, an array of candidate arrays in `groups`, one array
in `samples` and a list of skipped segment IDs in `skipped`. Each candidate
needs the string `id` of an active diarization segment. Scores are optional.
The server resolves current annotations when reading the snapshot.

The Python worker image includes a checksum-verified DNSMOS P.835 model.
Rebuild that image before using sample previews. A standalone worker can set
`MYCELIA_DNSMOS_MODEL` to a local copy matching the digest in
`python/lib/voice_sample_quality.py`. Scoring runs locally and is optional.

### Speaker directory and search

After migrations `0096_voice_directory.ts` and `0097_flat_transcripts.ts`, **Speakers** searches the selected
voice across cursor pages. Sparse searches continue until a page of matches is
available. Pause a long search or use **Search more clips** to continue.
The date filter uses the browser’s calendar day. **Confirmed only** refers to
manual voice labels. **Timed words only** excludes titles and context, including
overlapping voices and invalid ASR timing. Context can contain other speakers.
**Local text** searches stored records independently of the selected voice.
Recordings display up to eight indexed text matches. If fewer are available,
older flat transcripts fill the remaining slots independently.

Automatic speaker identification checks for new segments when the source
index publishes a revision. Mongo change events carry field names. The
worker listens for `publishedRevision` and checks the current ready snapshot
and active model set in Mongo before scheduling work. Progress updates
alone do not trigger classification. The interval check remains a fallback.

Use **Recalculate…** to preview coverage after an import. A paused source index
can resume from its checkpoint when its failure timestamp is known. A changed
membership epoch invalidates the checkpoint. A successful preflight does not
activate matches. Rebuild and activate a replacement if coverage is outdated.
The empty activation repair applies run changes, segment restoration and
source index invalidation in one MongoDB transaction. This requires a replica
set. Preserve a separate backup before operational repairs.

## Database Migrations

Migrations are in `backend/migrations/`. Apply them with:

```bash
# Check status
docker compose exec backend deno run -A server.ts migrate-status

# Apply all pending
docker compose exec backend deno run -A server.ts migrate-up

# Rollback last migration
docker compose exec backend deno run -A server.ts migrate-down
```

See [docs/MIGRATIONS.md](docs/MIGRATIONS.md) for details.

Migration `0098_speaker_identity_coverage.ts` adds a covering index for the
final voice classification count. The worker compares persisted projections
against the frozen segment ID and time bounds of each source partition before
marking a model set ready. Check `totalDocsExamined` in the count's execution
plan if that step times out.

Migration `0088` adds a partial index for tag lists (including sorting by name)
and a non-unique index for exact object-name lookups during entity extraction.
Migration `0089` adds a partial index for streaming unassigned speech chunks
newest first. The sequence creator's queue check uses the existing statistics
index, and both queries exclude chunks whose sequence field is explicitly null.
On large databases, build the index before restarting the backend to avoid
holding up startup. Use `listIndexes` with `includeBuildUUIDs: true` to
distinguish a finished index from one still being built.

### AI chat state and resource boundary

The `/chat` UI uses the authenticated `ChatResource` for chat history,
preferences, favorites, pins, and read state. This resource is deliberately not
registered as a model-callable tool. All actions scope records to the current
user and the Mycelia chat platform. The model sees only the curated tool set;
raw Mongo writes and internal maintenance actions are excluded.

With the trip search tool enabled, chat checks `search_searchTrips` for personal whereabouts.
It groups geocoded GPS stays by country, or by city for a city query. Another
destination or an observation gap over 72 hours starts a separate visit. Date
filters clip the observed interval. Each visit includes local calendar dates
and a map link. For simple Russian and English visit-date questions, the chat
streams a dated answer directly from a successful GPS tool result, preserving
the tool activity and avoiding a second model request. Missing coverage leaves arrival and departure times uncertain.

Each generation has a durable `chat_runs` record. `activeRunId` protects the
chat summary from stale completions, and an approval continuation keeps the same
run and assistant message. The `chat:self` WebSocket subscription is mapped to a
hashed user-scoped backend channel and carries only summary/run events.

The composer stays usable during generation. The Chat page keeps a per-chat
queue in memory, sends the next message after the current run ends, and pauses
after a local send error until the user retries or dismisses it. A chat opened
during a run in another tab refreshes its history before sending queued input.
The composer shows elapsed time while sending or streaming, based on the local
submission time or the server's run start for a response in another tab.

After up to five tool-enabled model steps, a final request includes the prior
tool results and omits tool definitions. Approval requests still pause the
run. A final step that returns tool calls or DeepSeek DSML in the text is
recorded as incomplete. The chat hides the raw markup and reports skipped calls
when viewing or streaming the response. Assistant tool markup is removed from
subsequent model context. Mongo read tools decode Extended JSON dates and IDs
before schema and authorization checks.

Migration `0057_chat_experience.ts` adds the chat list, pin, and run indexes and
backfills counts, title sources, tool defaults, and last actual model/provider.
Migration `0058_chat_archive_and_pins.ts` adds the active/archive list index and
backfills the materialized pinned-message count used by compact chat cards.
Apply pending migrations before testing the updated UI.

Targeted checks for this feature:

```bash
cd backend
deno run --frozen -A --deny-read=.env,../.env app/tests/run-backend-tests.ts \
  app/lib/chat/tools.server.test.ts \
  app/lib/chat/resource.server.test.ts app/lib/chat/runs.server.test.ts \
  app/routes/api.chat.test.ts \
  app/services/updates.websocket.server.test.ts

cd ../frontend
deno run -A npm:vitest run src/lib/chat.test.ts \
  src/hooks/useStableChatSessionId.test.tsx src/lib/chatMessages.test.ts \
  src/stores/notificationStore.test.ts \
  src/components/chat/ChatPinnedNavigation.test.tsx src/pages/ChatPage.test.tsx
```

## Troubleshooting

### Empty or loading-model chat responses

Memory Chat records `X-Mycelia-Request-Id` with assistant responses and failed
chat setup requests. The model picker refreshes provider catalogues when
opened and reports catalogue failures separately for each provider. If chat
creation fails, the unsent message stays visible with Copy message and Retry.
Retry reuses the same chat and message IDs.

When the provider returns `Loading model`, the backend waits with bounded
backoff for the same provider/model instead of silently routing an exact model
ID elsewhere.
It also retries a nominally successful SSE response that closes without text or
tool calls, including a reasoning-only response truncated before visible text,
and a network reset while that pre-output prefix is being read. If the retry
budget is exhausted, the request is reported as a provider failure rather than a
completed empty assistant message. Historical empty assistant messages remain
visible as diagnostics but are omitted from later model context, so they cannot
make every retry fail UI-message validation.

Use the request ID shown in the chat error to correlate the attempt:

```bash
docker compose logs --tail=500 backend \
  | rg '\[apiChatHandler\]|<request-id>'
```

The provider still has to be reachable. A successful `/v1/models` response is
only catalogue evidence; verify readiness with a small authenticated
`/v1/chat/completions` request before retrying a private chat. Do not move an
exact self-hosted model ID to an unrelated cloud provider as a recovery step.

### Queue recovery and process restarts

For unattended local use, prefer the stable runtime (`APP_MODE=prod`). Use
Docker hot reload only while actively editing: Vite and the Deno watcher consume
more memory, and a watcher can keep its container alive after the child
application has failed.

Docker restart policies react to a stopped container, not to an `unhealthy`
status. In `APP_MODE=dev`, Deno's watcher intentionally remains as PID 1 after
an application failure and waits for a file change, so Docker cannot restart it.
If unattended recovery matters, use `APP_MODE=prod`; after a source or
configuration change, recreate only `backend` and restart `nginx`.

Check the whole stack without changing data:

```bash
docker compose ps
docker compose logs --tail=150 mongo redis backend frontend nginx \
  | rg '\[READY\]|\[WATCHDOG\]|\[SELF-HEAL\]|error|unhealthy|OOM|Killed'
curl -fkSs https://localhost:4433/readiness
```

MongoDB and Redis have Docker health checks, and the backend also waits for the
updates Pub/Sub subscriber to reconcile before becoming ready. Once ready, the
backend checks all three every 30 seconds. After three consecutive failed checks
it logs a `[SELF-HEAL]` record and exits; Docker's `restart: unless-stopped`
policy then starts it again. The backend log also emits `[READY]` only after
workers, periodic triggers, and maintenance are running.

Browser update WebSockets share one process-scoped Redis Pub/Sub connection. The
backend does not become ready until that subscriber passes Redis's ready check.
If Redis reconnects, the hub restores its reference-counted channels and the
frontend invalidates canonical API queries because Pub/Sub cannot replay events
that were emitted during the delivery gap.

The worker assembles recording prompts in `backend/app/lib/jobs/recording-notes.ts`.
Migration `0099_recording_notes.ts` seeds Auto, Detailed and Actions. It selects
Auto only for the original unedited paragraph default. Migrations
`0102_compact_recording_notes.ts` and `0103_recording_auto_v3.ts` upgrade Auto
in place only if its name and text still match the preceding version.
Keep versioned prompt snapshots immutable so upgrades and rollbacks can
recognize the installed text. The Qwen-tuned instructions are shared by
models using Auto. Length, section order and evidence density are prompt
guidance. The worker does not truncate the transcript or the returned note to
meet a word target. Custom defaults and previous generations remain available.
Each job snapshots the selected template at enqueue time. At generation time,
`backend/app/lib/jobs/recording-language.ts` localizes the stock Auto V3
instructions using speech alone, before adding timestamps, source IDs or notes.
It estimates the 35% Russian threshold by word count and looks for common
Russian or English words. Ambiguous input uses multilingual instructions
without a fixed example. The worker normalizes the two reserved Markdown
headings in Russian and English. If it finds stray words in the title or text,
it can make one additional request to the same model and provider profile
with fallback and reasoning disabled. The request contains up to 16 short
fragments with nearby text from the generated note, and has an output limit
of at most 512 tokens. Usage adds reported token counts and costs
independently and marks partial totals when data is missing. Only validated
substitutions are applied. An unavailable or invalid translation leaves the
original wording intact. Custom templates bypass these steps. The saved
summary includes the rendered system prompt.

Summarization defaults to reasoning off and an 8,192-token output limit.
When enabled, reasoning can exhaust that budget before a final answer.
A response truncated during reasoning is rejected with a hint to turn it
off. The worker never saves a truncated summary.

Add `{{transcript_sources}}` to a custom template to opt in to
numbered speech and links. The worker maps source IDs to filtered utterance
ranges. It uses the CommonMark parser from the frontend Markdown stack
(`mdast-util-from-markdown`) to discard model-supplied transcript links and
reference definitions before resolving citations. Ordinary link labels,
including emphasized words, stay in the note. Citation IDs inside code
and ordinary parenthetical corrections are preserved. The displayed offset
is relative to the start of the recording range.
The link opens the current transcript for that interval. The model chooses
which statements each line supports, so verify important claims against speech.

Optional `recordingNotes` are limited to 4,000 characters and one recording or
range. Entering notes requests inference even on short clips. They are stored
with the job and summary, separate from the system prompt. Batch jobs never
inherit them. The object form requires a saved conversation before generation.
For long recordings the worker pages transcripts by start time and ID. At
a cut it uses only whole words that still align with the edited segment.
Without that evidence it skips the crossing segment. Worker settings reject `recordingNotes`, `objectId`, `start`, and
`end` for summarization. Both enqueue and execution ignore legacy defaults for
these fields. Manual regeneration appends a version and keeps previous stars.
Jobs targeting an object require one clip. Explicit bounds must fit inside it.
Batch selection and bulk reruns exclude multi-clip conversations. Use Export
meeting for those. A single-object request fails before reading speech if
the conversation now has multiple clips or no longer contains the requested
range. During batch processing the worker skips changed targets and releases
the claim. It rechecks the clip before inference and before saving.
The page applies pending star changes in order to the latest history by job
ID or unambiguous legacy timestamp. Internal navigation waits for autosave
or asks about manual edits. An object update checks the version and returns
the written document in one MongoDB operation.
On a conflict the worker tries once to append to the latest history, reusing
the existing response without calling the model again.

Mongo change metadata triggers indexed checks for pending audio and summary
jobs. Closing a clip also triggers a check. Automatic summaries select single,
closed, positive-length clips before limiting the batch. The default polling
fallback runs every five minutes. If all worker slots are busy, pending audio
and summary checks retry in five seconds, including in event-only mode.
Releasing a speech chunk triggers another check for transcription. Merged
extraction and summarization schedule a check for the earliest retry or
stale claim. A summary readiness check counts at most one batch per free
slot. Migration `0105` adds a sparse index on `_summarizationFailure.retryAfter`.
Apply it before enabling the new backend on large archives. Its rollback
drops only that index. The recording player applies the same word alignment
and clip bounds as the summary when a segment crosses a cut.
The diarization scheduler retries offline providers once a minute when work is
pending and the worker is enabled.

After an STT profile returns HTTP 401, 403, 404, 429 or 5xx, new transcription
jobs avoid that profile for five minutes. The backend shares this pause
through Redis. If no eligible profile remains, a one-minute health timer
rechecks pending work. The failed sequence retains its own 30-minute delay.
When polling is disabled, the backend schedules a check for the oldest error
or abandoned claim and reconstructs the deadline from MongoDB at startup.
The transport never resends an ambiguous POST within an attempt.

`force` and `cursor` on a speaker source index rebuild apply only to the
individual job.

Extraction and summarization retain failed sources and retry them with
bounded exponential backoff:

- conversation extraction: 5 minutes, increasing up to 6 hours;
- summarization content-filter failures: 15 minutes, increasing up to 24 hours;
- completed summarization claims left by an interrupted run are released by
  maintenance once the summary exists.
- photo-event analysis runs are reconciled at startup and every minute. A run
  that has not crossed the provider fence releases its reservation; a stale
  post-fence run becomes `provider_outcome_unknown` and is never replayed
  automatically. An early duplicate worker is delayed until the saved lease can
  be reconciled instead of being recorded as completed.
- active Mongo job records whose BullMQ record disappeared after a process
  restart are cancelled with `queue_record_missing`; summarization claims are
  released and interrupted extraction chunks return to the retry backlog.

Open **Jobs → Pipeline health & recovery** at <https://localhost:4433/jobs>.
`Run now` immediately retries eligible and previously errored source records
(bypassing backoff for that manual run). `Retry one failed` recreates one
historical failed job while preserving the original failure. Resume only the
affected worker if its card says it is paused. Do not use **Reset worker**
merely to retry errors: reset drains live queue state and is reserved for an
explicitly confirmed queue reset.

Restart application code without touching MongoDB or Redis:

```bash
docker compose up -d --build --force-recreate frontend backend
docker compose restart nginx
docker compose ps
docker compose logs --tail=100 backend frontend nginx \
  | rg '\[READY\]|\[WATCHDOG\]|\[SELF-HEAL\]|error'
```

Restart a failed dependency only when its health check or logs identify it:

```bash
docker compose restart redis       # queue unavailable
docker compose restart mongo       # database unavailable
docker compose restart backend     # reconnect workers after dependency recovery
docker compose ps
```

Speech-to-text is a separate external dependency. An unavailable STT provider
blocks transcription but does not block conversation extraction or summarization
when their LLM provider is healthy.

#### Check speech boundaries after transcription

The sequence creator groups recently ingested speech until a confirmed
silence, a full 30-chunk window or 60 seconds without another speech chunk.
The worker schedules a check for any open tail. Older records without an
ingestion timestamp remain immediately eligible. Publishing a ready sequence
and assigning its chunks share one MongoDB transaction. This requires the
replica set used by the change stream. Long sequences keep the existing
one-chunk overlap for context.

For an isolated speech chunk, the sequence creator may include the preceding
10 s chunk if it is silent and unassigned. A segment at offset zero can include that
silent lead-in in the conversation's playback range. Check the effective
`whisperVadFilter` on the provider and compare the segment offset with the
actual audio or diarization before changing the ingest VAD threshold. See
[shared audio VAD checks](gpu/SHARED_AUDIO.md#file-and-live-voice-activity-detection).

#### Repair a sparse conversation

Silero stores the highest speech probability in each audio chunk. One positive
32 ms window can qualify a 10 s chunk for STT. The transcription also records
the provider's independent VAD setting when reported. Inspect
`audio_chunks.vad`, `transcriptions.metadata.whisperVadFilter`, and the
extraction job's raw and resolved boundaries when investigating a sparse card.

New ASR timestamps are bounded by the decoded WAV duration. Known standalone
subtitle credits are excluded during transcription and on extraction or
summarization of older transcripts. The summary uses overlapping segments in
the half-open card interval. A single utterance of up to three words uses the
transcript directly by default. Set `minDurationForLlm=0` to request inference.

Preview a single card using its object ID. The preview checks the original
summary sources, extraction receipt, and the current transcript. It proposes a
change when the receipt selected one brief utterance, the stored end advanced
to a subtitle credit, and the title and interval still match the extraction.

```sh
docker compose exec -T backend deno run --allow-env --allow-read --allow-net --allow-sys utils/repair-sparse-conversations.ts --object OBJECT_ID
```

Append `--apply` to that command to update the title and time range and append
the supported transcript as the latest summary. The change and field history
are written in one MongoDB transaction. The original audio, transcript, and
previous summary remain available. A link with an old `summaryJobId` opens
that historical version. Open the plain object link to see the correction.

For a read-only archive review, replace `--object OBJECT_ID` with `--scan`.
The command prints candidate IDs and counts by result. A brief utterance or
missing source receipt alone cannot establish a false conversation. The scan
does not enqueue jobs. Applying a correction takes an explicit object ID.

### Automatic pending-work contract

Every worker with a change-event or interval trigger must declare a cheap,
indexed `hasPendingWork` preflight. Its eligibility predicate must be the same
predicate used by batch selection and the final `hasMore` check, including due
retries and stale claims. A scheduled trigger with no eligible source work must
not create a durable job. The registry test enforces this contract for newly
added automatic workers.

Return boolean `true` when the preflight only proves that work exists and every
free concurrency slot may claim independently. Return a number only when it is
an actual estimate of how many jobs are worth starting; returning numeric `1`
deliberately caps each trigger to one new job.

For a historical conversation-chain recovery, use a bounded pilot before opening
the automatic cursor to the full history:

1. Record Mongo pending counts and BullMQ active/waiting state. Do not reset
   MongoDB, Redis, or failed-job history.
2. Enqueue `conversation_chunk_creator` with an explicit `start`/`end` range and
   `force:false`. Confirm that transcriptions gain `chunk_id`, chunks reach
   `completed`/`empty`, and objects plus summaries appear without repeated
   source errors.
3. Preserve the current pause state, pause only the affected conversation
   queues, apply the migration and code, and wait for backend `[READY]`, Docker
   health, `/health=200`, and `/readiness=200`.
4. Resume only queues that were running before the change. Let the automatic
   pending predicate drain the remaining history; do not start a duplicate
   diarization campaign or force-reprocess existing summaries.
5. Finish only when pending work is zero or every remainder is classified as an
   active claim, delayed retry, or terminal failure. Repeating automatic jobs
   with `processed:0` while eligible pending work remains is a contract
   violation, not an idle state.

Conversation extraction has a second safety boundary in addition to queue
retries. New conversation chunks are finalized at source-file changes or before
their formatted transcript would exceed `maxPromptChars` (32,000 by default),
and the merged extractor partitions legacy oversized chunks into the same
bounded windows before inference. If a bounded window still ends with
`finish_reason=length`, it is adaptively bisected by utterance and retried, up
to eight splits per chunk. Do not raise the default `maxTokens=8192` solely for
a large source chunk; inspect Job Detail window diagnostics first.

### FFmpeg Import Errors

1. Check `~/Library/mycelia/logs/daemon.log` for details
2. Common causes:
   - Corrupted audio file
   - Unsupported codec
   - Missing, stale, or unreadable staging archive
3. Failed files remain cached until an explicit retry with
   `python/manage_errors.py`; fixing staging access does not clear old errors.

### macOS Voice Memos staging boundary

The supported background configuration avoids Full Disk Access for `uv` and
`tech.mycelia.ingestion`:

1. Set `MYCELIA_APPLE_VOICEMEMOS_MODE=staged`.
2. Point `MYCELIA_APPLE_VOICEMEMOS_ROOT` at the local published
   `~/Library/mycelia/voice-memos-staging/audio-original` directory and
   `MYCELIA_APPLE_VOICEMEMOS_DB` at the stable local SQLite snapshot.
3. From an already trusted interactive Terminal, preview with
   `bash scripts/refresh-voice-memos-staging.sh`, then refresh with
   `bash scripts/refresh-voice-memos-staging.sh --apply`.
4. Let the running LaunchAgent pick up the atomic snapshot on its next cycle.

The refresh wrapper runs the existing `icloud-archive-tool`, performs a full
archive verification, then hash-verifies and materializes the audio at or after
`MYCELIA_APPLE_VOICEMEMOS_NOT_BEFORE` alongside the newest completed SQLite
snapshot in `~/Library/mycelia/voice-memos-staging`. The database is replaced
last and atomically. The archive and local audio staging are additive; the
wrapper does not delete source or archived recordings. Incremental refreshes
reuse size-and-hash-verified files.
The capacity check budgets only audio needing copying, the temporary SQLite
snapshot, and a 1 GiB reserve. Full replacement-file sizes are included while
old files still exist. Duplicate catalog paths count once. Existing staged
audio symlinks are copied into regular files, even when target hashes match;
symlinked staging directories are rejected before publication. Keeping audio local
also prevents launchd from crossing the removable-volume privacy boundary. A
fully unattended read of Apple's Group Container still requires a
TCC-authorized background process, so `live` mode remains an explicit legacy
opt-in rather than the normal LaunchAgent configuration. If no interactive
process may read the protected library either, export recordings from Voice
Memos to a user-readable folder and import that folder instead.

The optional [native Voice Memos Bridge](native/voice-memos-bridge/README.md)
uses a read-only folder grant without granting FDA to an interpreter.
Run `bash scripts/test-voice-memos-bridge.sh`, build with
`bash scripts/build-voice-memos-bridge.sh`, and open the resulting `.app` as
documented there. Its sandboxed Swift process has read-only source access,
outgoing network permission and read-only access to one private pairing file.
There is no staging write exception or permanent archive copy. The code fixes
all importer traffic to `127.0.0.1:8012` and refuses redirects/proxies; the OS
network entitlement itself is not destination-scoped. The UI's **Importer setup**
shows/copies a shell-quoted command for the user to run in Terminal, installing the idle
`tech.mycelia.voicememos-importer` LaunchAgent. It uses the existing `.env` and
does not alter the legacy 8001 ingestion service or access Apple's folder.
No executable Terminal document is opened from the sandbox. Setup is disabled
while the helper is ready or an import is active, so it cannot replace an import
headline. The app icon is built from the existing Mycelia SVG with `BuildIcon.swift`
and `iconutil`; no new sandbox entitlements are added.

**Scan library / Import pending / Retry failed / Pause** drive direct imports.
The helper accepts one SHA-256-verified transient recording at a time, reuses
`chunking.ingest_source` with cancellable ffmpeg, and preserves UUID/source/date
identity and bounded idempotent Opus upserts. Temporary input/chunks are removed
before success/failure/cancellation is reported. A hard kill can leave temp
files; inspect the exact helper-owned candidate before cleanup. A 1 GiB disk
reserve is enforced. Mongo still needs storage. Status polls use in-memory
progress; explicit scans page through projected `source_files` metadata using
the `_id` index (100 rows/page, 101-row lookahead, 5-second deadlines, 10,000-row
client cap). They never scan audio payloads. Full-catalog reconciliation happens
before local date filtering; absent source files are not proof of deletion.
The UI separates Apple presence from Mycelia import state, retains the last
completed summary as explicitly stale on reopen, and shows duplicate IDs,
checked time, selected date range and actual pending-recording dates. Removed
or missing sources never enter the transfer queue. These are display-only
observations: no source deletion flags or cached errors are changed in Mongo.
Sandboxed preferences retain a bounded metadata-only catalog history, so later
removal remains visible even for scanned recordings that never reached Mongo.
Import-time UUID lookups still use the bounded UUID index.
Encoding telemetry uses a bounded nonblocking ffmpeg `-progress` pipe with
one-second callbacks: encoded audio seconds, speed, elapsed time and last actual
audio progress time. It adds no Mongo queries. The UI displays encoding separately
from acknowledged chunk writes; a 30-second progress gap is a visible warning,
not an automatic retry or failure. Reload the host helper only after pausing
and confirming a terminal job state; resume with a fresh scan / Import pending.
Updated CLI/server imports share `ingestion_lock.py`; stop older running
processes before using the UI. Cross-host concurrency is not covered.

Closing the window keeps the menu-bar process running; **Pause/Quit** stop new
work. Automatic imports default off, with 1/5/15-minute intervals. Bridge login
startup is opt-in via a separate login item or LaunchAgent. Quit preserves the
preference and Pause disables it. A failed run can retry on the next tick. Builds remain local ad-hoc signatures, not notarized
apps. Readiness, source access, successful ingestion and downstream VAD/STT
remain separately verified states. See the native guide for setup and tests.

When `/health` is `degraded`, inspect `appleVoiceMemosMode` and
`lastCycle.sources` and `lastCycle.ingestion` before changing any data. The
ingestion counts are `attempted`, `succeeded`, `failed`, `remaining`, and
`cached_errors`, scoped to this daemon's eligible sources or explicitly
selected IDs. Current failures and unresolved cached errors degrade health;
pending work alone does not. A readable source with no new
files is `completed` with `discovered: 0`; SQLite corruption and missing-path
failures are explicit. Health describes the latest cycle's discovery and
eligible ingestion work; full media verification and snapshot freshness must
be checked through the interactive staging refresh. For a bounded
recovery, also set `MYCELIA_APPLE_VOICEMEMOS_NOT_BEFORE` to a timezone-aware ISO
timestamp. Stop the LaunchAgent only when running a separate foreground
recovery process; publishing a new staging snapshot is atomic and does not
require a stop.

Apple UUID lookup uses paginated Mongo finds with projection, sort, and limit
under `options`; catalogs and existing duplicate sets can exceed 1,000 records.
A single pending UUID match can have its path updated to a readable regular
file in the configured root. The guarded update preserves source identity,
metadata, and cached failures. Completed sources are not rebound; ambiguous
matches and unreadable replacement paths produce discovery warnings. A catalog
with multiple paths for the same UUID is skipped with a warning before either
insertion or path repair, including when that UUID has only one Mongo record. Cached
errors still require explicit retries through `python/manage_errors.py`.

Before invoking the archive tool for a plan, refresh, or verification, the
staging wrapper loads its `scripts/common.sh` and calls `load_config`. Its
effective `ARCHIVE_TARGET` must resolve to the same directory as
`MYCELIA_VOICE_MEMOS_ARCHIVE_ROOT`; a mismatch fails before that archive command
runs. Configure a custom root in both places. The archive tool uses
`ICLOUD_ARCHIVE_CONFIG`, falling back to its `config.env`, which can override
shell environment values. Equivalent paths through archive symlinks are
accepted; staging-directory symlinks remain rejected.

The host service's `/readiness` endpoint reports application startup with
`service: mycelia-host-ingestion` and includes current ingestion health. The
installer polls it for at most 90 seconds; readiness is independent of slow
authentication, discovery, and audio processing. A ready service with
`starting` or `degraded` ingestion health is installed successfully, with that
state printed for inspection. `/health` remains the ingestion outcome signal.
Invalid batch or interval settings fail startup before readiness is enabled.
The installer uses a total transfer timeout and a subprocess deadline for each
HTTP probe, both bounded by the remaining 90-second budget. Interrupted and
malformed responses are retried; late responses cannot report success.

Source ingestion writes audio chunks as unordered 50-operation `bulkWrite`
batches. The `$setOnInsert` contract on `(original_id, index)` makes a retry
idempotent; do not replace it with plain inserts when changing batch size.

## Project Structure

```
mycelia/
├── frontend/           # React SPA (Deno + Vite)
│   ├── src/
│   │   ├── components/ # Reusable UI components
│   │   ├── pages/      # Route page components
│   │   ├── hooks/      # Custom React hooks
│   │   ├── stores/     # Zustand state stores
│   │   ├── lib/        # Utilities (API client, auth)
│   │   ├── modules/    # Feature modules
│   │   └── types/      # TypeScript definitions
│   ├── Dockerfile.dev  # Dev server with hot reload
│   └── Dockerfile.prod # Production nginx build
├── backend/            # Deno API server
├── python/             # Audio import, STT, conversation extraction
├── native/             # macOS Voice Memos sandbox access experiment
├── diarizator/         # Speaker diarization service (FastAPI)
├── friend/             # Friend-Lite companion app
├── gpu/                # GPU inference stack
├── myceliasdk/         # Shared TypeScript SDK
├── misc/               # Infrastructure configs (nginx, mongo)
└── docs/               # Additional documentation
```

## Contributing

1. Fork the repo
2. Create a feature branch
3. Make your changes with tests
4. Run linting and type checks
5. Submit a PR

Join the [Discord](https://discord.gg/hPfYbpp2am) for discussions.

### Guarded application updates

Use `deno task deploy --project mycelia backend` to inspect the source guard;
it is read-only by default. A different mounted checkout blocks the command.
The fully resolved candidate Compose configuration is checked too, including
application/SDK mounts and build contexts, without printing resolved secrets.
After reviewing configuration and rollout, append `--apply` to rebuild/recreate
only the named application services and restart nginx. Pass every deployment
overlay explicitly with repeated `--file` options. The wrapper does not restart
MongoDB/Redis, migrate authentication or switch worktrees. First installations
and database/network migrations use their separate runbooks.
Application readiness and configured health checks have a shared 180-second
post-update deadline; a timeout or unhealthy selected service is a failure.

Browser acceptance tests use fictional intercepted APIs and an isolated
browser profile. Install Chromium once with
`cd frontend && node node_modules/@playwright/test/cli.js install chromium`, then
run `deno task verify e2e` from the repository root. CI installs Chromium itself.
For a locally installed Chrome, set `PLAYWRIGHT_CHANNEL=chrome`.

### Telegram Archive

See [Messenger setup](docs/MESSENGER_SYSTEM.md#telegram-archive) for the
private reader configuration, Jobs controls and database boundaries.
The backend bind mount supplies the optional file in dev. After a credential
rotation, reload the backend to clear its in-memory Viewer sessions.
The private file identifies the local provider with `"local": "mac"` or
`"local": "bastion"`. Each server stores its own selection in the archive
database. The server checks for work every minute when workers are enabled
and alternates between full imports. A disconnected provider cannot serve
previously issued media tickets or receive new sync tasks.

Messenger, Search, Timeline and person pages request Telegram status with
`includeMessageCount: false` to avoid scanning the message index. Jobs and
Settings request the full status. If an exact count exceeds its 2.5-second
MongoDB limit, the response omits `messages` and the UI reports the count
as unavailable. Chat controls remain usable.

Run the isolated backend tests with
`cd backend && deno run --frozen -A --deny-read=.env,../.env,.env.telegram.local.json app/tests/run-backend-tests.ts app/lib/telegram/normalize.test.ts app/lib/telegram/read.test.ts app/lib/telegram/related.test.ts app/lib/telegram/sync.test.ts app/lib/telegram/providers.test.ts`.
The browser fixtures in `frontend/e2e/telegramArchive.spec.ts` and
`frontend/e2e/telegramDiscovery.spec.ts` use fictional messages.

### Reitti GPS synchronization

The `reitti_sync` worker uses the standard location upload/commit pipeline and
Jobs scheduling (a cheap 60-second due check; exports at most once per hour). Configuration and recovery are documented in
[docs/REITTI_SYNC.md](docs/REITTI_SYNC.md). Its UTC planner and export validation
are covered by `backend/app/lib/location/reitti-sync.test.ts`. Changes to the
private `REITTI_*` environment require recreating only backend using the active
Compose overlays, then restarting nginx and checking `[READY]` and `/readiness`.

Map tiles require an origin Referer. nginx sends
`Referrer-Policy: strict-origin-when-cross-origin`, so HTTPS tile requests receive
only the app origin, not map paths or coordinate query parameters. This follows
the [OSM tile policy](https://operations.osmfoundation.org/policies/tiles/).

### Map history and continuity display

`MapTimeNavigator` displays separate dwell-time and conversation histogram rows,
with independent scales, date ticks, and one two-handle date range control.
The selected range is highlighted across the chart and slider. Changes commit
on release, with live start/end times and duration while dragging. **Edit dates**
accepts local dates and times and commits once on Apply. Accessible thumbs
announce the selected date/time. The shortcuts and exact dates stay visible
when history is collapsed. **All dates** uses the timeline summary's recorded
extent. Selecting a chart bar inspects a moment, and **Show this period**
commits that bar's start and end to the shared map range.

`MapExperiencePage` uses `RouteProjectionLayer` for both Routes and Source colours.
Do not overlay raw `RecordedTracksLayer` previews here: they can join recording
gaps and ignore the selected time window. Source metadata supplies colours and
selection details only. Optional recording-gap connectors remain separate,
faint dashed geometry; `layers=connectors` controls their visibility in the URL.
`map-route-detail` uses the original indexed points at every zoom. It splits
them at the selected distance or time limit before clipping and simplifying
each continuous section. The map remembers edited thresholds and independent
route and gap opacities in the browser's settings store. Explicit `gapM` and
`gapMin` in a link override the thresholds for that view. Opening a link
leaves the saved preferences intact. Opacity changes only affect rendering.
The Map settings popover groups gap visibility, thresholds, and line opacity.
The map reports loading, indexing, and empty results for enabled layers in the
upper-right corner of the map without resizing the map or shifting the timeline.
Budget limits omit sections and mark the response as limited; the map no longer
falls back to a point-stride overview that can draw shortcuts across a route.
Display thresholds do not alter the source or require rebuilding the route index.
When a map link already has a viewport, Photos starts with a bounded query
and does not auto-fit the map to the entire collection.

The map review lists deferred conflicts separately from the pending count.
Deferring leaves the conflict pending with `resolution: "defer"`, so both
overlapping route sources remain eligible for display. Route comparisons read
only the pair over its common time range and bypass saved display decisions.
Review lists attach each route's earliest retained committed import. The UI
orders the comparison by import date when available and keeps decision IDs
bound to the original track order.
Undo checks the observed decision timestamp, returns the pair to review, and
bumps the route projection revision. Bulk metadata review applies the confirmed
page's IDs sequentially and reports partial failures.
