# Changelog

## Unreleased

### Audio processing and recovery

- Reserve an independent recording before dispatching archive diarization. Audio Pipeline and Jobs show active recordings and reasons for waiting. Eco processes one recording at a time, Auto keeps one local process slot for other queues when possible and Turbo uses the configured capacity.
- Preserve the range, priority and provider on a manual diarization request while capacity is full, the provider recovers or a dispatch lease expires. Other work can use the slot during the delay. Recheck the queue after stale audio claims are cleared.
- Resume pending summaries after a retry deadline or restart even when polling is disabled. Limit readiness checks to the work that fits in the free slots. The recording player now clips transcript text at the same word boundaries as the summary.
- Retry discovery when a provider or its slots block a follow-up batch. A new automatic transcription batch can use a healthy alternative. Explicitly pinned routes stay pinned.
- Retain the FLAC file transport and upload deadlines from rc.1 together with the meeting icons from rc.2. Provider failures now include the HTTP status even for an empty response. The optional GigaAM Live adapter is separate from the file worker and does not switch existing profiles.
- Group incoming speech until a pause, a full window or one minute of inactivity. Publish each sequence and its chunk assignments together. An isolated chunk can use an unassigned silent lead-in.
- Recheck busy audio workers and delayed transcriptions even when polling is off. HTTP 401, 403, 404, 429 and server errors pause new jobs for the affected STT profile for five minutes.
- Limit background Deno processes across queues with `JOB_PROCESS_LIMIT`. The default is four in development and unlimited in production. Diarization now bounds candidate reads and speaker indexing reuses published partitions for ordinary appends. Late active segments invalidate the affected prefix. Startup and daily checks detect insertions missed during downtime.
- Refresh the pending classification indicator on nested edits, including classifications without a type flag. Repeated star edits preserve the latest summary history, and transcript links no longer remove the words in their labels.

### Recording Notes

- Save pending changes before opening meeting export. With autosave off, choose whether to save or discard edits. Removing a citation leaves ordinary parenthetical corrections and code intact.
- If a summary arrives while saving a card, reapply pending stars to the updated history and retry unrelated edits once. Concurrent changes to the same field leave a draft for review.
- Save a new conversation before generating a summary. Long clips include transcripts beyond the first 1,000 records. At a clip boundary the note and its transcript links use the same aligned words. Export preserves plain recaps and code examples in Markdown notes.
- Choose **Auto** for a takeaway, agreed tasks, topics and open questions. Short voice memos can fit in one sentence. **Detailed** keeps more context, and **Actions** focuses on commitments.
- Open a timestamp to check a point against the current transcript. The model chooses the supporting lines, so verify important decisions and deadlines before acting on them.
- Regenerate a single clip without losing earlier summaries or stars. Add up to 4,000 characters of context, such as name spellings or an agenda. Automatic summaries and bulk reruns skip conversations with several clips to keep speech in the gaps private. Use **Export meeting** for these conversations. Text recaps omit internal transcript links from saved notes.
- **Copy Markdown** and **Download .md** include the title, selected summary and transcript links. The export omits the separate notes field and other versions. Check the generated text before sharing it. The links include your server address and require access to Mycelia.

### Language and model behavior

- Auto uses speech to choose the language of the note and title. It corrects mismatched English and Russian task and question headings. Short recordings, mixed speech and languages that share an alphabet can still be misclassified.
- Optional notes go to the configured model with the transcript, even for short clips, and are saved with the job and summary. The provider can be a cloud service. For stray words, Auto may send one additional request with short excerpts of the generated note to the same model and provider profile.
- Incomplete token or cost totals are marked as partial. Summarization still defaults to reasoning off. If reasoning exhausts the output budget before the model answers, the error now suggests turning it off.

### Upgrade

Back up MongoDB and keep the previous revision for rollback. Update the frontend and backend together, including the backend Deno lockfile for the Markdown parser. Let the backend run migrations `0099` through `0105` in order. Migration `0105` adds the sparse index for pending summary retries. Migrations `0100` and `0101` build two transcript indexes. Allow disk space and time for index creation. Migrations `0099`, `0102` and `0103` add the templates and upgrade matching stock Auto text. The original unedited **2-3 Paragraph Summary** default switches to Auto on a standard installation. Review the selection in **Settings → Prompts**. Custom defaults and existing summaries are preserved. Regenerate a summary to use the new format.

Migration `0104` invalidates the old pending entity count. On startup, the catalog worker rechecks previously active catalogs in batches. Once the version 3 catalog is ready, refresh exact counts in Jobs. For a new or unprepared catalog, run **Object-list catalog backfill** first.

For rollback, pause processing and preserve any work created since the backup. With this release still installed, roll back these migrations in reverse order (`0105`, `0104`, `0103`, `0102`, `0101`, `0100`, `0099`) only if they were applied by this upgrade and are the last seven applied. After downgrading, run the previous catalog backfill before relying on its indexed counts. Check that the selected prompt works with the previous backend, then restore both application components. Restoring the pre-upgrade database instead discards later writes.

## v2026.12.30-rc.2

### Meeting icons

- **Save as one conversation** now gives the new card a meeting icon. An explicit icon takes priority, followed by an emoji in the title. Otherwise Mycelia chooses the emoji that covers the most time across fully included conversations. Overlapping time counts once per emoji. If no icon can be selected, the card gets 🤝.
- When you check individual conversations, only those conversations contribute. Saving by time range excludes earlier meeting exports. You can still change or remove the icon after saving.
- Selection runs locally during creation, with no extra model request or transcription. Existing cards and their summaries stay unchanged.

### Upgrade

This source prerelease builds directly on v2026.12.27-rc.1. It does not include the audio transport changes from v2026.12.30-rc.1. Do not install rc.2 over that candidate if you need to keep those changes. No database migration is required. Update the backend and frontend together. Older clients that omit the selection IDs use time ranges. Keep the previous revision for rollback.

[Full comparison](https://github.com/mycelia-tech/mycelia/compare/v2026.12.27-rc.1...v2026.12.30-rc.2)

## v2026.12.30-rc.1

### Lossless audio uploads

- Send long recordings to compatible GigaAM and Parakeet file servers as FLAC. The backend checks the selected model and advertised formats first. It keeps WAV for short clips, servers without FLAC support and conversions that save less than 10%. The source audio stays unchanged.
- Run either of the optional [GigaAM](https://github.com/mycelia-tech/mycelia/blob/v2026.12.30-rc.1/gpu/gigaam/README.md) and [Parakeet](https://github.com/mycelia-tech/mycelia/blob/v2026.12.30-rc.1/gpu/parakeet/README.md) file services on a private GPU host. Both validate mono 16 kHz PCM16 audio and reject incomplete uploads.
- Keep short replies when the GigaAM adapter confirms speech detection. Explicit model IDs must match the file profile, including for queued jobs.

### Recovery during network interruptions

- Apply the remaining batch time to the local request, upload and response. File servers stop waiting after 90 seconds without an upload chunk. This limit ends when the upload finishes.
- Claim targeted and automatic transcription work atomically. A failed request releases the next prefetched item if the same job still owns it. The client makes one upload attempt per invocation. Normal recovery can process an item again if the server finished but its response was lost.

### Upgrade

No database migration or queue reset is required. Existing speech profiles stay in place. The three supported model IDs require an authenticated model list. Install the optional FLAC decoder on the file server to enable compression. Keep the previous route available until queued work has completed. See [transport requirements and timeout settings](https://github.com/mycelia-tech/mycelia/blob/v2026.12.30-rc.1/DEVELOPMENT.md#file-asr-over-a-constrained-link) before using a short batch deadline with a slow link.

This prerelease includes source code. Model weights and deployment credentials are separate.

## v2026.12.27-rc.1

### Meeting export and playback

- Choose an interval on Timeline, select several Conversations or start from a source recording. Preview the edges and review missing audio. Selected clips play in chronological order without the breaks between them. Within a clip, missing audio becomes silence.
- Download M4A audio or a ZIP with the available transcript, subtitles, searchable offline player and optional recap. Choose compact audio for a smaller attachment. Generating a recap sends text to the configured model, which can be a cloud service. Review the contents before sharing. Direct WAV downloads remain available without a meeting preview and reject oversized requests (1,000 chunks including pre-roll or 10,000 seconds).
- Save selected intervals and a recap as a separate conversation. Switch clips in its player without changing the originals. Short conversations use browser playback.
- See numbered speakers in raw transcripts, conversations and exports after diarization. Numbers are assigned within the displayed range, recording and processing run. They can change as you load earlier turns. Confirmed speaker names require a separate opt-in for export. Spoken or written names may still appear in the content.

### Voice Memos Bridge on macOS

- Quitting preserves the automatic import preference. Pausing disables it. A failed check no longer turns off future scheduled checks. Automatic import stays off until enabled.
- Launch the app with `--background` to keep it in the menu bar. [Login setup](https://github.com/mycelia-tech/mycelia/blob/v2026.12.27-rc.1/native/voice-memos-bridge/README.md#starting-at-login) is optional and separate from the importer helper.

### Upgrade

This source prerelease adds no database migration. Update the frontend and backend together. The backend needs FFmpeg with Opus and AAC and temporary disk space for decoded audio. Rebuild the native Bridge separately if used. Check its saved automatic import setting before relaunching. Login startup was not tested through an actual macOS sign-out or reboot. Keep the previous revision and a backup for rollback.

[Full comparison](https://github.com/mycelia-tech/mycelia/compare/v2026.12.26-rc.1...v2026.12.27-rc.1)

## v2026.12.26-rc.1

### Telegram Archive and speaker search

- Connect a read-only Telegram Archive reader and browse messages in Messenger, Search, Timeline and People. Media streams on demand. Each chat starts with AI access off.
- New archive history indexes use Zstandard compression and support both directions of pagination. Full-history status reuses verified per-chat counts where available. Totals can lag the current import.
- Continue opt-in AI indexing in bounded pages even when no new messages arrive. An unfinished ID-only checkpoint is replayed safely using the existing chat index.
- Find conversations by speaker, phrase and date. Timed words and surrounding transcript context are shown separately. Link a voice to an existing person and review coverage before activation.
- Search stored text, transcripts, image descriptions and OCR locally without a query embedding. RAG rechecks source documents before returning search hits and chunks.

- Protect manual Telegram links during person merges and deletion. Conflicting links require an explicit unlink. An owner can reconnect an author whose old person was deleted.
- Score enrollment samples locally with the Python worker. The worker image now downloads and verifies the DNSMOS model at build time. Rebuild it before using quality previews.
- Use a fresh connection for each diarization request. A dropped response does not trigger an automatic replay of the audio.
- Keep test imports separate from desktop ingestion. Restore frozen dependency installation and Linux compatibility for the verification jobs.

### Upgrade

Back up MongoDB and keep the previous application revision before upgrading. Apply the included migrations through 0098. The optional Telegram reader requires separate private configuration. Review the [setup and index maintenance guide](https://github.com/mycelia-tech/mycelia/blob/v2026.12.26-rc.1/docs/MESSENGER_SYSTEM.md#telegram-archive) before enabling it. Existing history indexes stay in place until a verified maintenance window. There is no automatic history rewrite, speaker recalculation or activation.

This prerelease contains source code only. Test the upgrade on a copy of your database before deployment.
