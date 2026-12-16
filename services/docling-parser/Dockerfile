FROM ai-rag-pdf-analysis:latest

ARG PIP_INDEX_URL=https://pypi.org/simple
ENV PIP_INDEX_URL=${PIP_INDEX_URL}

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --timeout 1000 --retries 10 -r requirements.txt
COPY app.py .

ENV HF_HUB_DISABLE_SYMLINKS=1 \
    HF_HUB_DISABLE_XET=1 \
    PYTHONUNBUFFERED=1

EXPOSE 8092
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8092"]
