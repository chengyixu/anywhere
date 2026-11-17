"""Generate/verify the reviewed patch directly against the pinned upstream tar, never a dirty tree."""
import argparse
import difflib
import hashlib
import json
from pathlib import Path
import tarfile

VERSION = '0.12.4'
COMMIT = '33c1978d5bad52a31df75ea55143025dfad18d16'
ARCHIVE_SHA256 = '8e96883f640f9a072191344a87e67eff4ea5de9e8fd12c9befe28584c2c98e12'
FILES = (
    'src/lib/stores/voiceMode.ts',
    'src/lib/components/chat/Chat.svelte',
    'src/lib/components/chat/MessageInput.svelte',
    'src/lib/components/chat/ChatControls.svelte',
    'src/lib/components/chat/MessageInput/CallOverlay.svelte',
    'src/lib/components/chat/MessageInput/CallPanel.svelte',
    'src/lib/components/chat/MessageInput/VoiceModeSelector.svelte',
    'src/lib/components/common/RichTextInput.svelte',
)
HERE = Path(__file__).resolve().parent

def sha(data):
    return hashlib.sha256(data).hexdigest()

def generate(source, archive):
    archive_bytes = archive.read_bytes()
    if sha(archive_bytes) != ARCHIVE_SHA256:
        raise ValueError('Upstream archive checksum does not match the reviewed v0.12.4 source')
    chunks = []
    files = {}
    with tarfile.open(archive) as pristine:
        if pristine.pax_headers.get('comment') != COMMIT:
            raise ValueError('Upstream archive commit does not match the reviewed commit')
        root = pristine.getmembers()[0].name
        for name in FILES:
            try:
                handle = pristine.extractfile(f'{root}/{name}')
            except KeyError:
                handle = None
            before = handle.read() if handle else b''
            after = (source / name).read_bytes()
            if before == after:
                raise ValueError(f'Reviewed source file has no change: {name}')
            files[name] = {'before_sha256': sha(before) if handle else None, 'after_sha256': sha(after)}
            chunks.append(f'diff --git a/{name} b/{name}\n')
            if not handle:
                chunks.append('new file mode 100644\n')
            chunks.extend(difflib.unified_diff(
                before.decode().splitlines(keepends=True), after.decode().splitlines(keepends=True),
                fromfile=f'a/{name}' if handle else '/dev/null', tofile=f'b/{name}', n=3,
            ))
    patch = ''.join(chunks).encode()
    metadata = {
        'upstream_version': VERSION,
        'upstream_commit': COMMIT,
        'upstream_archive_sha256': ARCHIVE_SHA256,
        'patch_sha256': sha(patch),
        'files': files,
    }
    return patch, (json.dumps(metadata, indent=2, sort_keys=True) + '\n').encode()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path)
    parser.add_argument('--archive', required=True, type=Path)
    parser.add_argument('--check', action='store_true', help='Fail on drift; do not write')
    args = parser.parse_args()
    patch, metadata = generate(args.source, args.archive)
    outputs = {'voice-modes.patch': patch, 'manifest.json': metadata}
    if args.check:
        for name, data in outputs.items():
            if (HERE / name).read_bytes() != data:
                raise SystemExit(f'{name} differs from reviewed source/archive')
        print('Reviewed patch, manifest, pinned archive and source hashes match')
    else:
        for name, data in outputs.items():
            (HERE / name).write_bytes(data)
        print(f'Generated {len(FILES)}-file patch {sha(patch)}')

if __name__ == '__main__':
    main()
