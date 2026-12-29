FROM python:3.12-slim
RUN pip install --no-cache-dir moondream==2.6.1 fastapi uvicorn python-multipart && python -c "import moondream as m; print(m.photon_models())"
