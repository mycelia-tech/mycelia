# Changelog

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
