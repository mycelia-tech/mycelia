FROM python:3.12-slim

WORKDIR /app

# Install build dependencies for pyaudio and other native packages
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    libc-dev \
    portaudio19-dev \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir uv==0.7.3

# Include Microsoft's DNSMOS P.835 model for offline enrollment scoring.
ENV MYCELIA_DNSMOS_MODEL=/usr/local/share/dnsmos/sig_bak_ovr.onnx
RUN mkdir -p /usr/local/share/dnsmos && \
    python -c "import os, urllib.request; urllib.request.urlretrieve('https://raw.githubusercontent.com/microsoft/DNS-Challenge/82f1b17e7776a43eee395d0f45bae8abb700ad00/DNSMOS/DNSMOS/sig_bak_ovr.onnx', os.environ['MYCELIA_DNSMOS_MODEL'])" && \
    echo "269fbebdb513aa23cddfbb593542ecc540284a91849ac50516870e1ac78f6edd  ${MYCELIA_DNSMOS_MODEL}" | sha256sum -c -

COPY python/pyproject.toml python/uv.lock ./

RUN --mount=type=cache,id=mycelia-python-uv,target=/root/.cache/uv,sharing=locked \
    uv export --frozen --no-dev > /tmp/requirements.txt && \
    uv pip install --system --require-hashes --link-mode=copy -r /tmp/requirements.txt && \
    rm -f /tmp/requirements.txt

COPY python/ .

# Run the worker server
CMD ["uvicorn", "worker_server:app", "--host", "0.0.0.0", "--port", "8000"]
