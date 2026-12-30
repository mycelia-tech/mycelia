# GigaAM Live with WhisperLiveKit and Sortformer

The optional Omi Live profile runs a second WhisperLiveKit 0.2.26 CPU
frontend in Omi ingress's network namespace. It listens only on
`127.0.0.1:10310`. LocalAgreement sends overlapping audio windows to the
existing GigaAM v4 RNN-T file service on the private GPU host. This uses
full-context decoding on each window. It does not use native GigaAM streaming.
The GPU worker serializes requests, so long batch jobs can delay previews.
The live HTTP timeout is eight seconds.

The adapter checks the model, duration and word times, then converts the
per-segment words to the flat tokens WLK consumes. The pinned Omi short
preview, CPU placement guard and Sortformer still handle drafts, speaker
turns, session control and end-of-stream draining. Speaker numbers are local
to a session. This profile has two session slots. Its default buffer is 0.8 s
with drafts enabled and a limit of three speakers.

## Host setup

This overlay targets an existing private installation with the pinned
`sky-livekit-wlk-1` image and read-only overrides, Omi Docker ingress and
the [GigaAM file service](../README.md). Place this directory under the file
deployment. Run the commands from that directory's `live` subdirectory as the
deployment owner. Keep the existing container and cache volume intact.

```bash
set -eu
umask 077
mkdir -p runtime
test -e wlk.key || openssl rand -hex 32 > wlk.key
chmod 600 wlk.key
model=models--nvidia--diar_streaming_sortformer_4spk-v2
revision=84edd514b8ef68004c10086918cd62f2148cbd59
test -e runtime/sortformer.nemo || docker cp -L \
  "sky-livekit-wlk-1:/root/.cache/huggingface/hub/$model/snapshots/$revision/diar_streaming_sortformer_4spk-v2.nemo" \
  runtime/sortformer.nemo
uv run --offline --no-project --python python3 prepare.py
docker compose -f compose.json config --quiet
docker compose -f compose.json up -d --no-build --pull never --wait --wait-timeout 105 wlk
docker exec -w /opt -i gigaam-live-wlk-1 python - <test_adapter.py
```

The renderer uses Python 3.11 or newer and its standard library. It validates
the deployed WLK modules against `modules.sha256`, the image, key permissions
and the Sortformer digest before
writing a host-specific Compose file. For the existing ASR watch, create the
`enabled` flag and call `../gigaam-v4/live/launch` from the mounted deployment's
`multilingual-asr/watch`. The launcher checks the current ingress ID and uses
the shared GPU operations lock. It leaves a matching live instance alone.

## Trial and rollback

Save an external Omi Live profile named **GigaAM v4 + Sortformer** with
`ws://127.0.0.1:10310/asr/omi` and the key from `wlk.key`. Use the private
provider registry. The file service credential stays on the GPU host. The
client uses a separate Live credential. Saving a profile leaves the selected
profile unchanged. Activate between recordings and choose the previous
WhisperLiveKit profile to revert. Finished transcription and Pyannote
are independent.

For a comparison, keep one saved Live profile at each of ports 8010 and
10310 with the path `/asr/omi`. Choose a 16 kHz mono PCM16 WAV with distinct
speakers. No profiles are activated and no transcripts are imported.

```bash
docker exec -i omiloc-docker-app-1 python -u -c "$(cat benchmark.py)" \
  w:0.8 g:0.8 < two-speakers.wav
```

Repeat with reversed order. The benchmark uses the deployed Omi relay and
preview code, sends 100 ms packets at normal speed and waits for the final
acknowledgment. Times are in seconds from the start of playback. `first`
includes drafts, `commit` is the first confirmed line, `label` the first
numbered speaker, and `flush` the delay after end of input. Separate cold
starts from warm sessions. The command reports counts and speaker numbers
without printing text. It excludes the microphone, phone transport and UI.

Before retiring the overlay, select WhisperLiveKit and drain active sessions.
Disable its watch by moving `enabled` to `disabled`, then stop only this
frontend with `docker compose -f compose.json stop wlk`. Update the host's
service inventory accordingly. Leave the file service and Omi ingress running.
