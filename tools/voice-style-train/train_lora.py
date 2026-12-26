"""Assistant-only LoRA, single Linux CUDA GPU. The data functions also run without torch."""
import argparse
import json
from pathlib import Path

BASE = "Qwen/Qwen2.5-1.5B-Instruct"


def read_rows(path):
    rows = [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]
    if not rows:
        raise ValueError(f"Empty split: {path}")
    for row in rows:
        messages = row["messages"]
        if [m["role"] for m in messages] != ["system", "user", "assistant"] or any(
                not m["content"].strip() for m in messages):
            raise ValueError("Expected exactly one system, user and nonempty assistant message")
    return rows


def encode(row, tokenizer):
    messages = row["messages"]
    prefix = tokenizer.apply_chat_template(messages[:2], tokenize=True, add_generation_prompt=True)
    complete = tokenizer.apply_chat_template(messages, tokenize=True, add_generation_prompt=False)
    n = len(prefix)
    if not n or complete[:n] != prefix or len(complete) <= n:
        raise ValueError("Chat template has no exact assistant boundary")
    # Include the assistant's end-of-message token, exclude any following template tokens.
    if tokenizer.eos_token_id in complete[n:]:
        complete = complete[:complete.index(tokenizer.eos_token_id, n) + 1]
    if len(complete) > 4096:
        raise ValueError("Example exceeds context length")
    return {"input_ids": complete, "attention_mask": [1] * len(complete),
            "labels": [-100] * n + complete[n:]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default=BASE)
    parser.add_argument("--train", default="data/train.jsonl")
    parser.add_argument("--val", default="data/val.jsonl")
    parser.add_argument("--out", type=Path, default=Path("output"))
    parser.add_argument("--epochs", type=float, default=3)
    parser.add_argument("--lr", type=float, default=2e-4)
    parser.add_argument("--lora-r", type=int, default=16)
    parser.add_argument("--lora-alpha", type=int, default=32)
    parser.add_argument("--batch-size", type=int, default=2)
    args = parser.parse_args()
    train, val = read_rows(args.train), read_rows(args.val)
    if {r["meta"]["sourceId"] for r in train} & {r["meta"]["sourceId"] for r in val}:
        raise ValueError("Overlapping train/val sourceId")
    import torch
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model
    from transformers import (AutoModelForCausalLM, AutoTokenizer, DataCollatorForSeq2Seq,
                              Trainer, TrainingArguments, set_seed)
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA required")
    set_seed(42)
    bf16 = torch.cuda.is_bf16_supported()
    tokenizer = AutoTokenizer.from_pretrained(args.model)
    tokenizer.padding_side = "right"
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    train_ds, val_ds = (Dataset.from_list([encode(r, tokenizer) for r in rows]) for rows in (train, val))
    base = AutoModelForCausalLM.from_pretrained(args.model, torch_dtype=torch.bfloat16 if bf16 else torch.float16)
    base.config.use_cache = False
    model = get_peft_model(base, LoraConfig(task_type="CAUSAL_LM", r=args.lora_r, lora_alpha=args.lora_alpha,
        lora_dropout=0.05, bias="none", target_modules=["q_proj", "k_proj", "v_proj", "o_proj",
                                                       "gate_proj", "up_proj", "down_proj"]))
    settings = TrainingArguments(output_dir=str(args.out / "checkpoints"), num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size, per_device_eval_batch_size=1,
        gradient_accumulation_steps=4, learning_rate=args.lr, warmup_ratio=0.03, logging_steps=5,
        eval_strategy="epoch", save_strategy="epoch", save_total_limit=2, load_best_model_at_end=True,
        metric_for_best_model="eval_loss", greater_is_better=False, label_names=["labels"],
        prediction_loss_only=True, gradient_checkpointing=True, gradient_checkpointing_kwargs={"use_reentrant": False},
        bf16=bf16, fp16=not bf16, report_to="none", seed=42)
    trainer = Trainer(model=model, args=settings, train_dataset=train_ds, eval_dataset=val_ds,
                      data_collator=DataCollatorForSeq2Seq(tokenizer, label_pad_token_id=-100, pad_to_multiple_of=8))
    trainer.train()
    if trainer.state.best_model_checkpoint is None:
        raise RuntimeError("No evaluated checkpoint")
    print("Best eval_loss", trainer.state.best_metric)
    adapter, merged = args.out / "lora-adapter", args.out / "merged-hf"
    model.save_pretrained(adapter, safe_serialization=True)
    tokenizer.save_pretrained(adapter)
    model.gradient_checkpointing_disable()
    result = model.to("cpu").merge_and_unload(safe_merge=True)
    result.config.use_cache = True
    result.save_pretrained(merged, safe_serialization=True)
    tokenizer.save_pretrained(merged)


if __name__ == "__main__":
    main()
