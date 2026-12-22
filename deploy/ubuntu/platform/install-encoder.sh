#!/bin/bash
# Run as ubuntu. Only verified model artifacts are installed under /opt.
set -euo pipefail
dest=/opt/agent-encoder
mkdir -p "$HOME/bge"
cd "$HOME/bge"
for file in tokenizer.json onnx/model_quantized.onnx; do
    target=$(basename "$file")
    if [[ ! -s $target ]]; then
        curl -fsSL --retry 2 --max-time 180 "https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/$file" -o "$target.part"
        mv "$target.part" "$target"
    fi
done
sha256sum -c <<'SUMS'
15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc  model_quantized.onnx
48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26  tokenizer.json
SUMS
getent group agent-search >/dev/null || sudo groupadd --system agent-search
sudo python3 -m venv "$dest"
sudo "$dest/bin/pip" install --only-binary=:all: -i https://mirrors.cloud.tencent.com/pypi/simple onnxruntime==1.22.1 tokenizers==0.21.4 numpy==2.2.6
sudo install -m644 tokenizer.json model_quantized.onnx "$dest/"
