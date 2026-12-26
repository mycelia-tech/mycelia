# Messenger System

Platform-extensible messenger UI with unified Person objects across platforms.

## Key Files

### Frontend
- `frontend/src/pages/MessengerPage.tsx` - Main messenger interface (`/messaging`, `/messaging/:chatId`)
- `frontend/src/modules/messenger/core/registry.ts` - Platform registry
- `frontend/src/modules/messenger/core/types.ts` - Platform interface
- `frontend/src/modules/messenger/platforms/` - Platform implementations (telegram, signal, mycelia, default)
- `frontend/src/modules/messenger/components/` - MessageBubble, ChatListItem

### Backend
- `backend/app/lib/messenger/sdk.server.ts` - TypeScript SDK: `getOrCreatePersonByMessengerId()`
- `backend/app/lib/messenger/resource.server.ts` - Mongo resource handler
- `backend/app/routes/api.chat.ts` - Chat API (uses messenger SDK)

### Python
- `python/lib/messenger_sdk.py` - Python SDK: `get_or_create_person_by_messenger_id()`
- `python/tg.py` - Telegram import script

## Telegram Archive

Open **Settings → Telegram Archive** to check connections, see the most
recent successful sync and manage AI access. **Jobs** shows progress and
offers pause and resume. The local archive is the initial default and starts
a full import. The existing desktop imports remain at `/messaging?view=legacy`.

Each installation lists only its configured readers. To keep the Mac key on
the Mac, configure only the Bastion reader on Bastion. The Mac can still
connect to both archives. In **Settings → Telegram Archive**
choose the import mode for each configured reader and turn on **Enabled**.
**Full history** schedules continuous import. **On demand** syncs the catalog
and retrieves messages as you open chats. Set the default for Messenger,
Search, Timeline and People independently of these import choices. Explicit
links always refer to their original archive. Disconnecting hides that source,
stops its import and revokes all its AI permissions. Previously imported
history and checkpoints stay on disk for reconnection.

### Connect a reader

Create a private, Git-ignored `backend/.env.telegram.local.json` with mode
`0600`. The default backend bind mount makes this file available in the
container. For a different mount set `TELEGRAM_ARCHIVE_CONFIG` to its
container path. Use HTTPS or an existing local tunnel. Replace all sample
values and omit an unconfigured source. Viewer and MCP must use the same
read-only scope. The backend requires a Viewer account with role `viewer`.

```json
{
  "local": "mac",
  "bastion": {
    "viewer": "https://viewer.example.org",
    "publicUrl": "https://viewer.example.org",
    "mcp": "https://archive-mcp.example.org/mcp",
    "token": "<MCP reader token>",
    "username": "<Viewer reader>",
    "password": "<Viewer password>"
  },
  "mac": {
    "viewer": "http://host.docker.internal:8002",
    "publicUrl": "http://127.0.0.1:8002",
    "mcp": "http://host.docker.internal:18084/mcp",
    "token": "<separate MCP reader token>",
    "username": "<separate Viewer reader>",
    "password": "<separate Viewer password>"
  }
}
```

`publicUrl` is the browser-facing archive address for deep links. The two
other addresses are reached from the backend. Use **Test connection** for
connectivity. Set `local` to `bastion` on Bastion. If omitted, Mycelia selects
Mac when configured and Bastion otherwise. Additional readers are initially
disabled and set to on-demand. Open a chat or use MCP search to fetch its
context on demand. The two sources keep separate identifiers even if the same
chat appears in both. The integration never sends messages or marks them read.

### Storage and recovery

The `telegram_archive_sync` worker checks for changes every minute, subject
to an active job and Viewer latency. It saves its cursor after each successful
page, reduces page size on slow chats and periodically revisits old pages.
The catalog and folder membership refresh separately. A verified chat matches
the archive's count and first and last timestamps. A mismatch is retried.
These checks measure the data held by the archive. A missing original stays
unavailable. A local copy of an attachment is never required for search.

Check the last successful sync and errors before resuming a paused source.
The worker pauses when the MongoDB volume reports less than 12 GiB free.
An interrupted worker resumes after its queue lock and source lease expire.
Local search and cached messages remain available during a network outage.
History that has yet to sync is accessible via the Messenger MCP search.

The dedicated MongoDB database `<app database>_telegram` holds the message
cache, versions, manual author links and checkpoints. Include it in any
backup intended to preserve these local settings. History is served through
the owner-only `/api/telegram` API. The owner principal defaults to `admin`
and can be set with `TELEGRAM_ARCHIVE_OWNER`. It needs an authenticated
credential with `telegram/archive` read and manage permissions. Media uses
short-lived tickets and forwards HTTP byte ranges to Viewer.

### Telegram index maintenance

New archives use WiredTiger Zstandard compression for the three message
history indexes. Each uses ascending `date` and `_id` after its equality
prefix. MongoDB can scan the same index backwards for newest-first pages.
The approximate full-history total sums the last verified counts for visible
chats. Until each chat has a count, and for on-demand archives, the status
query counts messages using the unique source, reference and message ID index.

Sync keeps an existing descending index for each prefix to avoid rebuilding
millions of rows on startup. For an existing archive, deploy the compatible
reader and sync worker first. Build the replacement indexes alongside the
originals in the archive database's `messages` collection using the names
and key patterns in `backend/app/lib/telegram/db.ts`. Compare hinted pages
in both directions, including ties, and check execution plans and sizes
before retiring the corresponding old time indexes. Keep the unique,
version queue and full-text indexes. For size comparisons use the database's
`indexSize` and `storageSize`. Reusable space is already included in these
values.

### Finding messages and managing privacy

- Search → Telegram uses a MongoDB text index over current text, captions and
  available transcripts. Deleted content and versions require explicit reveal.
- Enable Telegram in Timeline to inspect activity. Search, Timeline and People
  link to `/messaging/:chatId?messageId=…`. People uses exact Telegram user IDs
  or manual links. Importing a group creates no person records.
- AI access is off by default. Enabling a chat allows its current text
  and transcripts to enter Mycelia's ordinary messages collection, AI tools
  and optional RAG pipeline. A configured model may use an external provider.
  Disabling access removes the projection transactionally. The index processes
  deletions asynchronously. Previous requests already sent to a provider cannot
  be recalled. Enabling an archive does not grant access to AI.

## Desktop import architecture

**Platform System**: Extensible platform registry for custom message rendering per platform (Telegram, Signal, etc.)

**Person Objects**: All messages link to Person objects via `senderId`. Person objects stored in `objects` collection with `isPerson: true` and `messenger.<platform>.id` field.

**Data Access**: Frontend uses Mongo resource API to fetch chats and messages via `callResource()`.

## Routing

- `/messaging` - Messenger page (no chat selected)
- `/messaging/:chatId` - Messenger page with specific chat selected
