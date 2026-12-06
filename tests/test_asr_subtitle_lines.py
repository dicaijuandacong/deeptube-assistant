"""Subtitle-friendly re-segmentation from word timestamps.

turbo often returns long unpunctuated Chinese runs; the word timings we
already collect cut them into readable subtitle lines at natural pauses
without trusting the model for punctuation.
"""
import unittest

from DeepTubeAssistant import asr_worker


def word(text, start, end):
    return {"w": text, "s": start, "e": end}


class SubtitleLineTests(unittest.TestCase):
    def test_a_natural_pause_splits_two_lines(self):
        words = [word("你好", 0.0, 0.5), word("世界", 0.6, 1.1),
                 word("今天", 2.0, 2.4), word("天气", 2.5, 2.9)]
        lines = asr_worker._subtitle_lines(
            [{"start": 0, "end": 2.9, "text": "你好 世界 今天 天气"}], words)
        self.assertEqual([line["text"] for line in lines], ["你好世界", "今天天气"])
        self.assertEqual(lines[0]["start"], 0.0)
        self.assertEqual(lines[0]["end"], 1.1)
        self.assertEqual(lines[1]["start"], 2.0)

    def test_punctuation_ends_a_line_immediately(self):
        words = [word("好的，", 0.0, 0.4), word("我们", 0.5, 0.8), word("开始", 0.9, 1.2)]
        lines = asr_worker._subtitle_lines([{"start": 0, "end": 1.2, "text": "x"}], words)
        self.assertEqual([line["text"] for line in lines], ["好的，", "我们开始"])

    def test_a_long_run_without_pauses_is_cut_by_length(self):
        text = "这" * 60
        words = [word("这", i * 0.1, i * 0.1 + 0.1) for i in range(60)]
        lines = asr_worker._subtitle_lines([{"start": 0, "end": 6, "text": text}], words)
        self.assertGreater(len(lines), 1)
        for line in lines:
            self.assertLessEqual(len(line["text"]), 25)  # cap + at most one token

    def test_a_long_duration_is_cut_even_with_few_characters(self):
        words = [word("啊", i * 1.5, i * 1.5 + 1.4) for i in range(6)]
        lines = asr_worker._subtitle_lines([{"start": 0, "end": 9, "text": "x"}], words)
        self.assertGreater(len(lines), 1)
        for line in lines:
            self.assertLessEqual(line["end"] - line["start"], 7.5)

    def test_without_words_and_no_punctuation_the_segments_stay(self):
        segments = [{"start": 0, "end": 30, "text": "一段很长的没有词数据的文本"}]
        self.assertEqual(asr_worker._subtitle_lines(segments, []), segments)

    def test_a_long_punctuated_chunk_is_split_at_sentence_breaks(self):
        # SenseVoice returns a whole 15-minute chunk as ONE segment with good
        # punctuation. It must become sentence lines with proportional timing.
        text = "大家好，欢迎回来。今天我们来聊聊中国经济。首先看官方数据。"
        segments = [{"start": 900.0, "end": 1800.0, "text": text}]
        lines = asr_worker._subtitle_lines(segments, [])
        self.assertEqual(len(lines), 3)
        self.assertEqual(lines[0]["text"], "大家好，欢迎回来。")
        self.assertEqual(lines[0]["start"], 900.0)
        self.assertEqual(lines[-1]["end"], 1800.0)
        # proportional timing: longer sentences get more time, contiguous spans
        self.assertAlmostEqual(lines[0]["end"], lines[1]["start"], places=2)
        self.assertAlmostEqual(lines[1]["end"], lines[2]["start"], places=2)
        span1 = lines[0]["end"] - lines[0]["start"]
        span2 = lines[1]["end"] - lines[1]["start"]
        self.assertGreater(span2, span1)  # second sentence is longer

    def test_a_short_punctuated_segment_is_not_fragmented(self):
        segments = [{"start": 0, "end": 3, "text": "好的，谢谢。"}]
        lines = asr_worker._subtitle_lines(segments, [])
        self.assertEqual(lines, [{"start": 0.0, "end": 3.0, "text": "好的，谢谢。"}])

    def test_the_completion_message_reports_the_new_line_count(self):
        job = {"status": "done", "message": "完成（groq 云端）：2 段",
               "segments": [{"start": 0, "end": 1, "text": "a"}],
               "words": [word("你好", 0, 0.5), word("世界", 2.0, 2.5)]}
        asr_worker._apply_subtitle_lines(job)
        self.assertEqual(len(job["segments"]), 2)
        self.assertEqual(job["message"], "完成（groq 云端）：2 段")
        job2 = {"status": "done", "message": "完成：1 段",
                "segments": [{"start": 0, "end": 1, "text": "a"}],
                "words": [word("一", 0, 0.5), word("二", 0.6, 1.0), word("三", 3.0, 3.4)]}
        asr_worker._apply_subtitle_lines(job2)
        self.assertEqual(len(job2["segments"]), 2)
        self.assertEqual(job2["message"], "完成：2 段")


if __name__ == "__main__":
    unittest.main()
