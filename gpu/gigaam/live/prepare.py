"""Render an isolated GigaAM frontend from the pinned, local WLK CPU deployment."""

import hashlib
import os
import json
import subprocess as sp
from pathlib import Path

os.umask(0o077)
if not __debug__:
    raise RuntimeError("Run with validation enabled")
if Path.cwd() != Path(__file__).resolve().parent:
    raise RuntimeError("Run from the live deployment directory")


def digest(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


# Keep the pinned module digests in the same format as sha256sum.
expected = {}
for line in Path("modules.sha256").read_text().splitlines():
    checksum, filename = line.split("  ", 1)
    if not filename or filename in expected or len(checksum) != 64:
        raise ValueError("Invalid or duplicate module pin")
    expected[filename] = checksum
if not expected:
    raise ValueError("Expected pinned WhisperLiveKit modules")
assert (
    digest("runtime/sortformer.nemo")
    == "b371afce2c4958186469df33d939936b9746c89f38b10a69cfd2c61254e83329"
)
for file in ["wlk.key", "../api.key"]:
    assert (
        Path(file).is_file()
        and Path(file).stat().st_mode & 0o077 == 0
        and Path(file).stat().st_size >= 32
    )
before = json.loads(sp.check_output(["docker", "inspect", "sky-livekit-wlk-1"]))[0]
assert (
    before["Image"]
    == "sha256:0a5442562653a79c4dc4d77c35c853b40c54d47106a71403be61ac9e65c24858"
)
path = "/app/.venv/lib/python3.12/site-packages/whisperlivekit/"
mounts = []
for m in before["Mounts"]:
    dest = m["Destination"]
    if not dest.endswith(".py") or Path(dest).name.startswith("._"):
        continue
    assert not m["RW"] and (
        dest.startswith(path) or dest == "/opt/omi_cpu_placement_guard.py"
    )
    assert digest(m["Source"]) == expected.pop(Path(dest).name)
    mounts.append(f'{m["Source"]}:{dest}:ro')
assert not expected
image = "bastion-omi-asr:0a5442562653a79c"
assert (
    sp.check_output(["docker", "image", "inspect", image, "--format", "{{.Id}}"])
    .decode()
    .strip()
    == before["Image"]
)
port = "10310"
entry = [
    "/app/.venv/bin/python",
    "/opt/wlk_gigaam.py",
    "--host",
    "127.0.0.1",
    "--port",
    port,
]
cmd = [
    "--backend-policy",
    "localagreement",
    "--backend",
    "openai-api",
    "--language",
    "auto",
    "--pcm-input",
    "--diarization",
    "--diarization-backend",
    "sortformer",
    "--sortformer-max-speakers",
    "3",
    "--warmup-file",
    "",
    "--asr-coalesce-min-s",
    "0.8",
    "--no-vac",
    "--buffer_trimming_sec",
    "15.0",
    "--sortformer-model-path",
    "/opt/sortformer.nemo",
]
env = {
    "CUDA_VISIBLE_DEVICES": "",
    "NVIDIA_VISIBLE_DEVICES": "void",
    "HF_HOME": "/tmp/hf",
    "HF_HUB_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
    "WLK_MAX_SESSIONS": "2",
    "USER": "asr",
    "HOME": "/tmp",
    "PYTHONDONTWRITEBYTECODE": "1",
    "OMP_NUM_THREADS": "4",
    "ASR_PRIVATE_IP": sp.check_output(["tailscale", "ip", "-4"]).decode().strip(),
}
mounts += [
    "./runtime/sortformer.nemo:/opt/sortformer.nemo:ro",
    "./wlk_gigaam.py:/opt/wlk_gigaam.py:ro",
    "./wlk.key:/run/secrets/wlk:ro",
    "../api.key:/run/secrets/asr:ro",
]
svc = dict(
    image=image,
    user=f"{os.getuid()}:{os.getgid()}",
    network_mode="container:omiloc-docker-ingress-1",
    environment=env,
    volumes=mounts,
    entrypoint=entry,
    command=cmd,
    init=True,
    read_only=True,
    tmpfs=["/tmp:size=2g"],
    cap_drop=["ALL"],
    security_opt=["no-new-privileges:true"],
    mem_limit="6g",
    pull_policy="never",
    healthcheck=dict(
        test=[
            "CMD",
            entry[0],
            "-c",
            'import urllib.request,json;assert json.load(urllib.request.urlopen("http://127.0.0.1:10310/health", timeout=3))["ready"]',
        ],
        start_period="100s",
        timeout="5s",
        interval="20s",
        retries=3,
    ),
    logging=dict(driver="json-file", options={"max-size": "2m", "max-file": "2"}),
)
Path("compose.json").write_text(
    json.dumps(dict(name="gigaam-live", services=dict(wlk=svc)), indent=2)
)
