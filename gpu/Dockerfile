FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime
WORKDIR /app
RUN pip install --no-cache-dir transformers==4.53.3 runpod==1.7.13 huggingface-hub==0.33.4 accelerate==1.8.1
RUN python -c "from huggingface_hub import snapshot_download as get; files=['*.json','*.safetensors','*.txt','*.model','*.jinja','LICENSE*','NOTICE*','README.md']; get('Qwen/Qwen2.5-3B-Instruct',local_dir='/models/chat',allow_patterns=files)"
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1
COPY inference.py worker.py ./
CMD ["python", "-u", "worker.py"]
