# GigaAM v4 for completed recordings

The service runs [GigaAM](https://github.com/salute-developers/GigaAM/tree/323ca6982c2238f9a7dd728e769dce09e1bcb908)
on one NVIDIA GPU. It keeps the v4 RNN-T encoder, formatted text decoder and
GigaAM VAD loaded. It accepts Russian and English, including mixed speech.
The language setting validates compatibility. The model recognizes both
languages automatically and returns no detected language label.

Use mono PCM16 WAV or lossless FLAC at 16 kHz, up to one hour per request. The service splits
at pauses, caps inference windows at 30 seconds and returns segment and word
times in seconds. One request runs inference at a time. A second request
can wait up to 90 seconds for the GPU before receiving HTTP 429. While
both requests are in flight, further uploads receive HTTP 429 immediately.
Allow room for the resident model alongside
other GPU workloads. Audio stays in memory or the container's temporary
filesystem. The API provides file ASR only. The optional [Omi Live adapter](live/README.md) sends overlapping windows to this API from a separate WhisperLiveKit process. Keep live preview and speaker
separation configured separately.

## Optional lossless transport

Deploy `audio_transport.py` alongside `server.py`. Both file servers accept
WAV. FLAC additionally requires the reference `flac` executable and
`prlimit` inside the container. Install both in the image, or stage a trusted,
ABI-compatible Linux `flac` binary and its runtime libraries in the ignored
`flac-runtime/` directory of the service. Compose mounts it read-only at
`/opt/photon-flac`. Verify the binary in the target image before rollout.
Check `audio_formats` on authenticated `GET /v1/models`. A missing codec
keeps the WAV-only path. FLAC streams must include a sample count and a
nonzero STREAMINFO checksum. The server bounds decoder time, memory and
output size and rejects truncated or corrupt audio. Monitor successful
requests by format in `GET /health` under `completed_audio`. Counters reset
with the process. A 90-second gap during upload returns HTTP 408.

## Prepare a private GPU host

Copy this directory to the host. Use a preloaded Linux CUDA image with
Python 3.12, PyTorch and torchaudio 2.11, NumPy 2, hydra-core 1.3,
omegaconf 2.3, soundfile, sentencepiece, tqdm, ONNX, ONNX Runtime,
FastAPI, uvicorn, python-multipart and httpx. Pin the local image tag and
verify its image ID before deployment. Compose never pulls an image.

Run once in a new deployment directory. The checkpoints and both tokenizers
come from the upstream distribution. Check hashes before loading them.

```bash
set -eu
umask 077
git clone https://github.com/salute-developers/GigaAM.git upstream
git -C upstream checkout --detach 323ca6982c2238f9a7dd728e769dce09e1bcb908
mkdir -p weights
while read -r hash path; do
  curl -fsSL --retry 2 "https://cdn.chatwm.opensmodel.sberdevices.ru/GigaAM/${path##*/}" -o "$path"
done < models.sha256
sha256sum -c models.sha256
test -e api.key || openssl rand -hex 32 > api.key
chmod 600 api.key
```

Set these values in a private `.env` file in this directory.

| Variable | Value |
| --- | --- |
| `ASR_IMAGE` | Local image tag |
| `ASR_PYTHON` | Absolute interpreter path inside that image, e.g. `/app/.venv/bin/python` |
| `ASR_UID`, `ASR_GID` | Numeric owner and group of the deployment files |
| `ASR_GPU` | One GPU UUID from `nvidia-smi -L` |
| `ASR_PRIVATE_IP` | This host's private VPN IPv4 address |

Bind only to an encrypted private network. Keep `api.key` out of shell
history and source control. Only `GET /health` permits anonymous access.
The model list and transcription endpoint require the bearer key.

```bash
docker compose config --quiet
docker compose up -d --wait --wait-timeout 90
docker compose ps
docker compose logs --tail 10 asr
docker compose exec -T asr /app/.venv/bin/python -c "$(cat smoke.py)" < speech.wav
```

Use the image's interpreter path and a spoken WAV for the last command.
It checks authentication, model selection, unsupported language, truncated
input, silence and word times. The check prints counts and timing only.
Measure first-use and warm calls separately. Compare identical audio through
each application's normal client to include upload and queue time.

## Select and roll back

- **Mycelia** — In **Settings → Speech-to-text**, add an OpenAI-compatible
  profile at `http://<vpn-address>:8110` with the key, model
  `gigaam-v4-rnnt`, priority 1 and one slot. Load the models and save.
  A single worker
  processes one recording at a time. Leave existing profiles available until
  queued work completes. To revert, restore the previous route priorities.
