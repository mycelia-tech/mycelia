# Changelog

## v2026.12.30-rc.3

### Recording Notes

- Choose **Auto** for a takeaway, agreed tasks, topics and open questions. Short voice memos can fit in one sentence. **Detailed** keeps more context, and **Actions** focuses on commitments.
- Open a timestamp to check a point against the current transcript. The model chooses the supporting lines, so verify important decisions and deadlines before acting on them.
- Regenerate a single clip without losing earlier summaries or stars. Add up to 4,000 characters of context, such as name spellings or an agenda. Automatic summaries and bulk reruns skip conversations with several clips to keep speech in the gaps private. Use **Export meeting** for these conversations. Text recaps omit internal transcript links from saved notes.
- **Copy Markdown** and **Download .md** include the title, selected summary and transcript links. The export omits the separate notes field and other versions. Check the generated text before sharing it. The links include your server address and require access to Mycelia.

### Language and model behavior

- Auto uses speech to choose the language of the note and title. It corrects mismatched English and Russian task and question headings. Short recordings, mixed speech and languages that share an alphabet can still be misclassified.
- Optional notes go to the configured model with the transcript, even for short clips, and are saved with the job and summary. The provider can be a cloud service. For stray words, Auto may send one additional request with short excerpts of the generated note to the same model and provider profile.
- Incomplete token or cost totals are marked as partial. Summarization still defaults to reasoning off. If reasoning exhausts the output budget before the model answers, the error now suggests turning it off.

### Upgrade

This is a source-only prerelease. Back up MongoDB and keep the previous revision for rollback. Update the frontend and backend together, including the backend Deno lockfile for the Markdown parser. Let the backend run migrations `0099`, `0102` and `0103`. They add the templates and upgrade matching stock Auto text. The original unedited **2-3 Paragraph Summary** default switches to Auto on a standard installation. Review the selection in **Settings → Prompts**. Custom defaults and existing summaries are preserved. Regenerate a summary to use the new format.

For rollback, pause processing and preserve any work created since the backup. With this release still installed, roll back these migrations in reverse order (`0103`, `0102`, `0099`) if they are the last three applied. Check that the selected prompt works with the previous backend, then restore both application components. Restoring the pre-upgrade database instead discards later writes.

[Full comparison](https://github.com/mycelia-tech/mycelia/compare/v2026.12.27-rc.1...v2026.12.30-rc.3)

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
