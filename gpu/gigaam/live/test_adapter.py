"""Run in the WLK image using unittest."""

import unittest

from wlk_gigaam import MODEL, as_wlk_result


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.sample = {
            "duration": 2.0,
            "model": MODEL,
            "text": "Привет, world.",
            "segments": [
                {
                    "text": text,
                    "start": i,
                    "end": i + 1,
                    "words": [{"start": i + 0.1, "end": i + 0.9, "word": text}],
                }
                for i, text in enumerate(["Привет,", "world."])
            ],
        }

    def test_wlk_concatenation_and_timing(self):
        result = as_wlk_result(self.sample, 2)
        self.assertEqual(
            "".join(w.word for w in result.words).strip(), self.sample["text"]
        )
        self.assertEqual(
            [(w.start, w.end) for w in result.words], [(0.1, 0.9), (1.1, 1.9)]
        )

    def test_silence(self):
        result = as_wlk_result(dict(self.sample, text="", segments=[]), 2)
        self.assertEqual([], result.words)

    def test_reject_untimed_and_mismatched_results(self):
        for fields in ({"segments": []}, {"duration": 3}, {"model": "wrong"}):
            with self.assertRaises(ValueError):
                as_wlk_result({**self.sample, **fields}, 2)
        self.sample["segments"][0]["words"][0]["end"] = 1.5
        with self.assertRaises(ValueError):
            as_wlk_result(self.sample, 2)


if __name__ == "__main__":
    unittest.main()
