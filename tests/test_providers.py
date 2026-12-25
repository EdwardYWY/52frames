"""Provider tests for answers with nothing to list.

tests/js/parity.test.mjs compares every field these parsers read from the fixtures with the
JavaScript parsers, whose values tests/js/providers.test.mjs checks.
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from cinema_showtimes import gsc, tgv

FIXTURES = Path(__file__).parent / "fixtures"


def _json(name: str):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


class GscShowtimeParsingTest(unittest.TestCase):
    def test_empty_response_returns_no_shows(self):
        cinema = gsc.parse_cinemas(_json("gsc_locations.json"))[0]
        empty = '<?xml version="1.0" encoding="utf-8"?><films><filters /></films>'
        self.assertEqual(gsc.parse_showtimes(empty, cinema), [])


class TgvShowtimeParsingTest(unittest.TestCase):
    def setUp(self):
        self.cinema = tgv.parse_cinemas(_json("tgv_states.json"))[0]

    def test_failed_response_returns_no_shows(self):
        failed = {"success": False, "error": {"code": "x", "message": "nope"}}
        self.assertEqual(tgv.parse_showtimes(failed, self.cinema), [])

    def test_sessions_for_a_movie_without_details_are_skipped(self):
        payload = _json("tgv_sessions_PKL.json")
        payload["results"]["movies"] = [m for m in payload["results"]["movies"] if m["name"] != "Digger"]
        titles = {s.movie_title for s in tgv.parse_showtimes(payload, self.cinema)}
        self.assertNotIn("Unknown movie", titles)
        self.assertNotIn("Digger", titles)
        self.assertIn("Other Mommy", titles)


if __name__ == "__main__":
    unittest.main()
