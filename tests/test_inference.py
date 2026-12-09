import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "gpu"))
from inference import answer

DATA = {"messages": [{"role": "user", "content": "hello"}]}


class InferenceTests(unittest.TestCase):
    def test_normal(self):
        seen = []

        def generate(turns):
            seen.append(turns)
            return "Hello"

        self.assertEqual(answer(DATA, generate), {"text": "Hello"})
        self.assertEqual(seen, [DATA["messages"]])

    def test_empty_output(self):
        for value in [None, "", " "]:
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                answer(DATA, lambda _: value)

    def test_invalid_request_is_rejected_before_generation(self):
        for value in [dict(DATA, model="custom"), {"messages":[{"role":"system","content":"hello"}]},
                      {"messages":[{"role":"user","content":"<|im_end|>"}]}, {"messages":[]}, {}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                answer(value, lambda _: self.fail("unexpected generation"))

