# Changelog

## v2026.12.30-rc.2

### Meeting icons

- **Save as one conversation** now gives the new card a meeting icon. An explicit icon takes priority, followed by an emoji in the title. Otherwise Mycelia chooses the emoji that covers the most time across fully included conversations. Overlapping time counts once per emoji. If no icon can be selected, the card gets 🤝.
- When you check individual conversations, only those conversations contribute. Saving by time range excludes earlier meeting exports. You can still change or remove the icon after saving.
- Selection runs locally during creation, with no extra model request or transcription. Existing cards and their summaries stay unchanged.

### Upgrade

This source prerelease builds directly on v2026.12.27-rc.1. It does not include the audio transport changes from v2026.12.30-rc.1. Do not install rc.2 over that candidate if you need to keep those changes. No database migration is required. Update the backend and frontend together. Older clients that omit the selection IDs use time ranges. Keep the previous revision for rollback.

[Full comparison](https://github.com/mycelia-tech/mycelia/compare/v2026.12.27-rc.1...v2026.12.30-rc.2)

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
