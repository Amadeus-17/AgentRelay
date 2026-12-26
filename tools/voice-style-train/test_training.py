"""CPU-only tests for the exact assistant boundary and non-generative metrics."""
import unittest
from train_lora import encode
from eval_fidelity import fidelity


class Template:
    eos_token_id = 9

    def apply_chat_template(self, messages, tokenize, add_generation_prompt):
        return [1, 2, 3, 4] if add_generation_prompt else [1, 2, 3, 4, 5, 6, 9, 10]


class TrainingTests(unittest.TestCase):
    def test_only_assistant_and_eos_contribute_to_loss(self):
        item = encode({"messages": [{}, {}, {}]}, Template())
        self.assertEqual(item["labels"], [-100] * 4 + [5, 6, 9])
        self.assertEqual(item["input_ids"], [1, 2, 3, 4, 5, 6, 9])
        self.assertEqual(item["attention_mask"], [1] * 7)

    def test_refuse_ambiguous_template(self):
        class Incorrect(Template):
            def apply_chat_template(self, messages, tokenize, add_generation_prompt):
                return [2, 1] if add_generation_prompt else [2, 3, 4]
        with self.assertRaises(ValueError):
            encode({"messages": [{}, {}, {}]}, Incorrect())

    def test_preserved_and_invented_entities_are_separate(self):
        rows = ["使用 Codex v0.6.49 在 /tmp/Ui 监听端口 8080"]
        perfect = fidelity(rows, rows, rows)
        for key in ("terms", "paths", "versions", "numbers", "ports"):
            self.assertEqual(perfect[key]["retention"], 1)
            self.assertEqual(perfect[key]["added"], 0)
        self.assertEqual(perfect["char_similarity"], 1)
        self.assertEqual(perfect["length_ratio"], 1)
        extra = fidelity(rows, rows, [rows[0].replace("Ui", "ui").replace("Codex", "codex") + " 8090"])
        self.assertEqual(extra["terms"]["retention"], 1)
        self.assertEqual(extra["paths"]["retention"], 0)
        self.assertEqual(extra["ports"]["added"], 1)
        self.assertEqual(extra["numbers"]["exact_rows"], 0)


if __name__ == "__main__":
    unittest.main()
