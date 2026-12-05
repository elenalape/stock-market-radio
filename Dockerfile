# The transmitter (server/station.py) for Cloudflare Containers. It uses the Stability API, so no GPU and no model weights.
FROM python:3.11-slim
WORKDIR /app
COPY requirements-transmitter.txt .
RUN pip install --no-cache-dir -r requirements-transmitter.txt
COPY server ./server
COPY web ./web
ENV SA3_ENGINE=api PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "-m", "uvicorn", "server.station:app", "--host", "0.0.0.0", "--port", "8080"]
