# SPDX-License-Identifier: GPL-3.0-or-later
"""Package pinned Windows Haas files, or extract the CLI for a native smoke."""
import argparse
import hashlib
import json
import pathlib
import stat
import zipfile


def member(archive, name, max_size):
    entries = [entry for entry in archive.infolist() if entry.filename == name]
    if len(entries) != 1:
        raise ValueError(f"Expected exactly one archive entry for {name}")
    entry = entries[0]
    mode = stat.S_IFMT(entry.external_attr >> 16)
    if mode not in (0, stat.S_IFREG) or not 0 < entry.file_size <= max_size:
        raise ValueError(f"Invalid archive file: {name}")
    return archive.read(entry)


def package(cache, target, pins):
    win = pins["targets"]["win32-x64"]
    loader = pins["windowsLoader"]
    with zipfile.ZipFile(cache / win["name"]) as original:
        files = {name: member(original, name, 64 * 1024 ** 2)
                 for name in ("speech.exe", "speech.dll")}
    with zipfile.ZipFile(cache / loader["name"]) as original:
        for name in ("vulkan-1.dll", "LICENSE-vulkan-loader.txt", "LICENSE-vulkan-headers-LICENSE"):
            files[name] = member(original, name, 2 * 1024 ** 2)
    for name, expected in pins["windowsFiles"].items():
        if hashlib.sha256(files[name]).hexdigest() != expected:
            raise ValueError(f"Unexpected bytes for {name}")
    for name in ("LICENSE-speech.txt", "LICENSE-ggml.txt"):
        files[name] = (cache / name).read_bytes()
    files["SOURCE.json"] = (json.dumps({
        "speechCommit": pins["speechCommit"],
        "ggmlCommit": pins["ggmlCommit"],
        "speechArchive": win,
        "loaderArchive": loader
    }, indent=2) + "\n").encode()
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as output:
        for name, data in sorted(files.items()):
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | (0o755 if name.endswith(".exe") else 0o644)) << 16
            output.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def extract(source, directory, windows):
    directory.mkdir(parents=True, exist_ok=True)
    names = ("speech.exe", "speech.dll", "vulkan-1.dll") if windows else ("speech",)
    with zipfile.ZipFile(source) as archive:
        for name in names:
            destination = directory / name
            destination.write_bytes(member(archive, name, 64 * 1024 ** 2))
            destination.chmod(0o755)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("package")
    build.add_argument("cache", type=pathlib.Path)
    build.add_argument("target", type=pathlib.Path)
    build.add_argument("lock", type=pathlib.Path)
    unpack = commands.add_parser("extract")
    unpack.add_argument("source", type=pathlib.Path)
    unpack.add_argument("directory", type=pathlib.Path)
    unpack.add_argument("--windows", action="store_true")
    options = parser.parse_args()
    if options.command == "package":
        package(options.cache, options.target, json.loads(options.lock.read_text()))
    else:
        extract(options.source, options.directory, options.windows)
