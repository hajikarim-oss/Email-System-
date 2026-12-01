FROM python:3.11-slim

WORKDIR /app
COPY ai_engine/requirements.txt /app/ai_engine/requirements.txt
RUN pip install --no-cache-dir -r /app/ai_engine/requirements.txt

COPY ai_engine /app/ai_engine
ENV PYTHONPATH=/app
EXPOSE 8001

CMD ["uvicorn", "ai_engine.main:app", "--host", "0.0.0.0", "--port", "8001", "--workers", "2"]
