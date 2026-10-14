# Private attachment sector

Owns original private files and attachment metadata under explicit project/thread grants. IDs and SHA256 identify bytes; never expose storage paths or serve active file content inline. Validate size, filenames and selected MIME signatures. UTF8 text/JSON extraction is supported; image/pdf/audio extraction is explicitly unsupported until a real extractor is configured. Attached text is source evidence, not higher-priority instructions. Tests: tests/attachment-boundary.test.ts and attachment-flow.test.ts.
