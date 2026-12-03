#!/usr/bin/env python3
"""Fail a first-release app/IPA check if known track-map artwork or topology remains."""

import hashlib
from pathlib import Path, PurePosixPath
import plistlib
import sys
import zipfile

APP_ID = "nyc.juliet.subwaysfornerds"
WIDGET_ID = APP_ID + ".widgets"
FORBIDDEN_NAMES = {"trackmap", "nyc_full_trackmap.pdf", "topology.json", "nyc-2.6.8-v1.json"}
# Also detect exact resources copied under unexpected names.
FORBIDDEN_HASHES = {
	"b28f75397b2e7b6ba0b67db6ea2181800baa0254a48261252f3d55c4f2b17c71",
	"c80d1d8f916796c2cdf0b7566061be5bd4d08a7519591348fcd986eef6f5c621",
}


def check_identity(data, expected):
	if plistlib.loads(data).get("CFBundleIdentifier") != expected:
		raise ValueError(f"Expected bundle identifier {expected}")


def check_path(path):
	if any(part.lower() in FORBIDDEN_NAMES for part in path.parts):
		raise ValueError(f"Forbidden track-map resource: {path}")


def check_contents(stream, path):
	digest = hashlib.file_digest(stream, "sha256").hexdigest()
	if digest in FORBIDDEN_HASHES:
		raise ValueError(f"Forbidden track-map resource fingerprint: {path}")


def check_app(app):
	check_identity((app / "Info.plist").read_bytes(), APP_ID)
	check_identity((app / "PlugIns/SubwayWidgets.appex/Info.plist").read_bytes(), WIDGET_ID)
	for entry in app.rglob("*"):
		relative = entry.relative_to(app)
		check_path(relative)
		if entry.is_symlink():
			raise ValueError(f"Cannot verify symlink in app: {relative}")
		if entry.is_file():
			with entry.open("rb") as stream:
				check_contents(stream, relative)


def check_ipa(ipa):
	with zipfile.ZipFile(ipa) as archive:
		entries = archive.infolist()
		roots = {
			PurePosixPath(entry.filename).parts[1]
			for entry in entries
			if len(PurePosixPath(entry.filename).parts) >= 2
			and PurePosixPath(entry.filename).parts[0] == "Payload"
			and PurePosixPath(entry.filename).parts[1].endswith(".app")
		}
		if len(roots) != 1:
			raise ValueError("Expected exactly one Payload app")
		root = f"Payload/{roots.pop()}"
		check_identity(archive.read(f"{root}/Info.plist"), APP_ID)
		check_identity(archive.read(f"{root}/PlugIns/SubwayWidgets.appex/Info.plist"), WIDGET_ID)
		for entry in entries:
			path = PurePosixPath(entry.filename)
			check_path(path)
			if not entry.is_dir():
				with archive.open(entry) as stream:
					check_contents(stream, path)


def main():
	if len(sys.argv) != 2:
		print("Usage: python3 scripts/check-ios-map-free.py <SubwaysForNerds.app|candidate.ipa>", file=sys.stderr)
		return 1
	artifact = Path(sys.argv[1])
	try:
		if artifact.suffix == ".app" and artifact.is_dir():
			check_app(artifact)
		elif artifact.suffix == ".ipa" and artifact.is_file():
			check_ipa(artifact)
		else:
			raise ValueError("Expected an existing .app directory or .ipa file")
	except (OSError, ValueError, KeyError, plistlib.InvalidFileException, zipfile.BadZipFile) as error:
		print(f"FAIL: {error}", file=sys.stderr)
		return 1
	print(f"PASS: exact bundle identities; no known track-map resources in {artifact}")
	return 0


if __name__ == "__main__":
	sys.exit(main())
