#!/usr/bin/env python3
"""Seed disposable iOS app data with a snapshot the retired store could open."""

import gzip
import hashlib
import json
import sys
from pathlib import Path
from uuid import uuid4


def main():
	fixture = Path(__file__).resolve().parents[1] / "test/fixtures/legacy-fleet/snapshot"
	manifest = json.loads((fixture / "manifest.json").read_text())
	archive = (fixture / f"{manifest['id']}.sqlite.gz").read_bytes()
	database = gzip.decompress(archive)
	if (
		len(archive) != manifest["compressedByteLength"]
		or hashlib.sha256(archive).hexdigest() != manifest["compressedSha256"]
		or len(database) != manifest["byteLength"]
		or hashlib.sha256(database).hexdigest() != manifest["sha256"]
		or not database.startswith(b"SQLite format 3\x00")
	):
		raise SystemExit("Legacy snapshot does not match its manifest")

	container = Path(sys.argv[1]).resolve(strict=True)
	state = container / "Library/Application Support/SubwaysForNerds"
	state.mkdir(parents=True, exist_ok=True)
	pack = state / "FleetDownload"
	preferences = state / "preferences.json"
	# The favorite gives the UI test a positive check that launch retained the fixture.
	for path in [pack, preferences, state / "settings.json", state / "settings.json.backup"]:
		if path.exists() or path.is_symlink():
			raise SystemExit(f"Use a disposable app container without existing setup data: {path.name}")
	pack.mkdir()
	file_name = f"{manifest['id']}-{uuid4()}.sqlite"
	(pack / file_name).write_bytes(database)
	(pack / "active.json").write_text(json.dumps({"manifest": manifest, "fileName": file_name}))
	with preferences.open("x") as file:
		json.dump({"stationID": "602", "favorites": ["602"], "recent": [], "theme": "subway", "stations": {}}, file)
	print(f"Seeded an installed fleet snapshot ({len(database)} bytes), active manifest, and station favorite")


if __name__ == "__main__":
	main()
