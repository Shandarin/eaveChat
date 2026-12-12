import runpod
import torch
from transformers import AutoModelForCausalLM, AutoTokenizer
from inference import answer


class Engine:
    def __init__(self, path):
        self.tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True)
        self.model = AutoModelForCausalLM.from_pretrained(path, torch_dtype=torch.float16,
                    local_files_only=True).to("cuda").eval()

    @torch.inference_mode()
    def complete(self, messages, limit):
        formatted = self.tokenizer.apply_chat_template(messages, tokenize=False,
                                                       add_generation_prompt=True)
        inputs = self.tokenizer(formatted, return_tensors="pt", add_special_tokens=False).to("cuda")
        size = inputs.input_ids.shape[1]
        if size + limit > 24576:
            raise ValueError("context too long")
        result = self.model.generate(**inputs, max_new_tokens=limit, do_sample=False,
                                     pad_token_id=self.tokenizer.eos_token_id)
        return self.tokenizer.decode(result[0, size:], skip_special_tokens=True).strip()


chat = Engine("/models/chat")


def generate(turns):
    instructions = {"role": "system", "content": "You are EaveChat, a helpful personal assistant. Refuse sexual content involving minors. Answer in the user's language."}
    if turns[0]["role"] == "system":
        instructions["content"] += "\n" + turns[0]["content"]
        turns = turns[1:]
    return chat.complete([instructions, *turns], 512)


def handler(job):
    try:
        return answer(job["input"], generate)
    except Exception:
        # Keep request data out of job errors.
        raise RuntimeError("EaveChat could not complete this request") from None


runpod.serverless.start({"handler": handler})
