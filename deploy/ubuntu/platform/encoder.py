"""CPU-only BGE encoder, served on a group-restricted local socket."""
import json
import socketserver

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
options.enable_cpu_mem_arena = False
model = ort.InferenceSession("model_quantized.onnx", sess_options=options, providers=["CPUExecutionProvider"])
tokenizer = Tokenizer.from_file("tokenizer.json")
tokenizer.enable_truncation(max_length=512)


class Handler(socketserver.StreamRequestHandler):
    timeout = 4

    def handle(self):
        try:
            text = json.loads(self.rfile.readline(24000))
            if not isinstance(text, str) or not 1 <= len(text) <= 5000:
                return
            item = tokenizer.encode(text)
            inputs = {"input_ids": [item.ids], "attention_mask": [item.attention_mask],
                      "token_type_ids": [item.type_ids]}
            hidden = model.run(["last_hidden_state"], inputs)[0][0, 0]
            embedding = hidden / np.linalg.norm(hidden)
            self.wfile.write(json.dumps(embedding.tolist(), allow_nan=False).encode() + b"\n")
        except (OSError, ValueError):
            return


with socketserver.UnixStreamServer("/run/agent-encoder/embed.sock", Handler) as server:
    server.serve_forever()
