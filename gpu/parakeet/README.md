# File transcription with Photon

Mycelia runs one isolated NVIDIA worker for file transcription. It verifies the
local model cache, admits a cold start with at least 6200 MiB free, processes one
request at a time and releases the child after 120 idle seconds. A busy worker returns
HTTP 429. Mycelia keeps completed results and ends the batch. Automatic
recovery can reclaim the failed item after 30 minutes. The service
supports mono PCM16 16 kHz WAV and optional FLAC up to
one hour per request. Use a private encrypted network for the HTTP listener.

Compose mounts the common decoder from `../gigaam/audio_transport.py`.
Keep this relative path when copying the service to another host. See
[optional lossless transport](../gigaam/README.md#optional-lossless-transport)
for codec requirements, validation and health counters. The codec directory
belongs to this Compose project.

## Deploy

In this directory, create a private `.env` containing `ASR_PRIVATE_IP` (the
VPN address), `ASR_GPU` (a GPU UUID), numeric `ASR_UID` and `ASR_GID`, and
`PHOTON_STT_KEY` (a random bearer token of at least 32 characters). Never commit
this file. Place pinned Hugging Face hub snapshots under `weights/hub` with
their matching `refs/main` and blobs. See the commit IDs in `server.py`.

- [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), NVIDIA, CC BY 4.0.
- [Parakeet Ultra](https://huggingface.co/moondream/parakeet-ultra), Moondream, derived from NVIDIA v3, CC BY 4.0.

Both run unchanged using Moondream 2.6.1. See the
[license](https://creativecommons.org/licenses/by/4.0/).

Run `docker compose up -d --build` in this directory. Check `GET /health`
and authenticated `GET /v1/models`, then submit a sample WAV to
`POST /v1/audio/transcriptions` using multipart fields `file` and `model`.
The model list alone does not verify inference.

## Route recordings

Add an OpenAI-compatible speech-to-text profile using the private base URL
`http://<vpn-address>:8109`, the server's private bearer key and one of the
model identifiers above. Use a single slot. Both models share a GPU worker.
Keep previous profiles available for queued work. To roll back, restore
the previous route priorities and let the outstanding jobs finish.
