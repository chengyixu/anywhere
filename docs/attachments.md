# Private files

Authenticated `POST /api/attachments` accepts multipart `threadId` and `file`. Uploads are limited to 10 MiB; a run may select at most eight attachments. The store validates ownership, the owner/thread relationship, enabled scope, safe filenames and the selected MIME format. It retains the original bytes under a private ID and returns metadata with SHA256; no server path is exposed. The HTTP upload reauthenticates the submitting token after extraction, immediately before admission; the refreshed principal must have the same owner and current thread scope. Scope is checked again after extraction and on every metadata/read request.

Text/plain, Markdown and JSON decode as strict UTF-8 and keep their whole text; there is no character cap below the upload size limit. Filenames must be 1-240 characters with no `/`, `\\`, control or DEL characters and must not be `.` or `..`; the generated JSON Schema carries this rule. JSON must parse. PNG, JPEG and PDF have signature checks. Configured local tools can extract embedded PDF text, OCR PNG/JPEG screenshots and transcribe short audio. The canonical `extraction` value remains `text` or `unsupported`. Optional `extractionInfo` describes `{ method: 'utf8' | 'pdf' | 'ocr' | 'speech', truncated: boolean, notice?: string }`. Metadata is already JSONB; this field requires no database migration. Older attachments without this field remain readable, and enabling extraction does not reprocess existing attachments.

A media file receives `text` only when useful text was extracted. Missing configuration, missing tools, invalid media, empty recognition, capacity limits, deadline expiry and cancellation retain the original with `unsupported` and an honest notice. Failure notices do not expose subprocess stderr, private paths or credentials. OCR and transcripts include a recognition-error notice. Page, duration and text truncation are recorded even when only a prefix was read. PDF extraction reads embedded text; scanned PDFs with no embedded text report that OCR is required.

Run `attachmentIds` are checked against the selected thread before admission. Hosted Pi receives only a list of the run's files (ID, name, type, character count, notice) and reads their whole text itself with `attachment_read`, page by page with Pi's native read bounds (2000 lines or 50 KB). Each read rechecks the run's current authorization and the attachment's thread, so later turns can reread earlier files of the same thread after compaction. Pages are ordinary session history; Pi's context window and compaction decide what stays visible. Native runtime targets receive terminal input and cannot call tools: they get a 48,000-character excerpt pasted into the run, labelled untrusted source evidence with its method, truncation and notice. An `unsupported` attachment must never be described as read. Raw downloads use `application/octet-stream` and `nosniff`, never active inline HTML. Back up private bytes with metadata; raw reads verify SHA256. Originals are not modified by extraction. A database write with an unknown outcome preserves its original bytes rather than deleting a possibly committed attachment.

## Explicit local configuration

`AttachmentStore` accepts an optional configured `Extractor`. It never discovers executables or models from PATH, downloads models, changes providers or invokes a network extraction service. `LocalMediaExtractor` and its types are exported from `src/infrastructure/attachments/index.ts`.

```ts
const extractor = new LocalMediaExtractor({
  tempRoot: resolve(stateDir, 'extraction-jobs'), // Absolute private directory.
  pdf: { pdftotextPath, pdfinfoPath },
  ocr: { tesseractPath, tessdataPath, languages: ['eng', 'chi_sim', 'chi_tra'] },
  speech: { ffmpegPath, ffprobePath, whisperPath, modelPath, language: 'auto' },
  limits: {
    deadlineMs: 45000,
    maxPages: 20,
    maxPixels: 16000000,
    maxAudioSeconds: 60,
    maxTextChars: 100000,
    maxOutputBytes: 1048576,
    maxConcurrentJobs: 2,
  },
});
const attachments = new AttachmentStore({
  pool, store, schema, root: resolve(stateDir, 'attachments'),
  extractor, extractionTimeoutMs: 45000,
});
await attachments.create(principal, input, bytes, {
  signal: request.signal,
  authorize: async () => {
    const current = await store.authenticate(submittingTokenHash);
    if (!current) throw new AppError('UNAUTHORIZED', 'Submitting token is no longer valid', 401);
    return current;
  },
});
```

Each `pdf`, `ocr` or `speech` group is optional; omit a group to leave that method explicitly unavailable. Executable, tessdata and model paths must be absolute. OCR languages must be explicitly selected from installed `eng`, `chi_sim` and `chi_tra` data. Speech uses the explicitly configured existing weights and CPU execution; it does not change weights or attempt GPU-to-provider fallback. The interface is `extract({ bytes, mimeType }, { signal? }): Promise<{ text?: string; extractionInfo }>`. The store enforces its own maximum 45-second extraction deadline, caps returned text without splitting Unicode surrogate pairs and revalidates the result against the canonical metadata schema. The optional upload `authorize: () => Promise<Principal>` callback runs after extraction before the final scope check and metadata insertion. An authorization failure removes bytes only while no insertion has been attempted; direct controlled calls may omit the callback.

The server maps these environment variables to the options above. Configure complete groups; partial configuration is an error. A private state directory is required.

| Method | Environment variables |
| --- | --- |
| Embedded PDF text | `ANYWHERE_PDFTOTEXT_PATH`, `ANYWHERE_PDFINFO_PATH` |
| Screenshot OCR | `ANYWHERE_TESSERACT_PATH`, `ANYWHERE_TESSDATA_PATH`, `ANYWHERE_OCR_LANGUAGES` (comma-separated installed languages) |
| Local speech | `ANYWHERE_FFMPEG_PATH`, `ANYWHERE_FFPROBE_PATH`, `ANYWHERE_WHISPER_PATH`, `ANYWHERE_WHISPER_MODEL_PATH` |

Every job uses a random private directory (0700), fixed generated filenames and private input bytes (0600). Processes receive literal argument arrays with `shell: false`, a minimal environment without inherited credentials, bounded combined stdout/stderr and the remaining shared deadline. Abort, timeout and output overflow kill the process group. Job directories are removed on success, failure and cancellation. No queue grows behind active work: excess concurrent jobs retain the original and report capacity unavailability. Images are dimension-checked before OCR. Audio probing/conversion allows only local file/pipe protocols and the declared audio demuxer, then normalizes a bounded prefix to mono 16 kHz PCM. Whisper receives the same duration bound and explicit weights path.

Limits can be reduced. Their hard maxima are 45,000 ms, 100 PDF pages, 40 million pixels, 120 audio seconds, 100,000 text characters, 2 MiB combined process output and eight concurrent jobs. Defaults above favor useful short material while keeping extraction within an upload request. There is no image description, PDF page rendering or semantic model analysis.

## Verification

The focused tests run without PostgreSQL:

```sh
node --import tsx --test tests/attachments.test.ts tests/media-extraction.test.ts tests/media-installed.test.ts
```

`attachments.test.ts` verifies private-byte retention, JSON metadata, current scope, token expiry after extraction, refreshed-principal admission, Unicode truncation, UTF-8 validation, configured extraction, cancellation, deadline and output admission. `media-extraction.test.ts` controls the process boundary and also exercises real Node subprocesses for literal argv, timeout, cancellation and output overflow. `media-installed.test.ts` runs generated PDF, English/Chinese screenshot and short locally spoken English audio only when explicit test paths are supplied. No downloads or installation occur. Each installed test group is skipped unless all its fixture/tool paths are present.

The opt-in variables are `ANYWHERE_MEDIA_TEST_PDFTOTEXT_PATH`, `ANYWHERE_MEDIA_TEST_PDFINFO_PATH`; `ANYWHERE_MEDIA_TEST_TESSERACT_PATH`, `ANYWHERE_MEDIA_TEST_TESSDATA_PATH`, `ANYWHERE_MEDIA_TEST_PYTHON_PATH`, `ANYWHERE_MEDIA_TEST_LATIN_FONT_PATH`, `ANYWHERE_MEDIA_TEST_CHINESE_FONT_PATH`; and `ANYWHERE_MEDIA_TEST_FFMPEG_PATH`, `ANYWHERE_MEDIA_TEST_FFPROBE_PATH`, `ANYWHERE_MEDIA_TEST_WHISPER_PATH`, `ANYWHERE_MEDIA_TEST_MODEL_PATH`, `ANYWHERE_MEDIA_TEST_SAY_PATH`, `ANYWHERE_MEDIA_TEST_SAY_VOICE`. Python runs in isolated mode and uses existing Pillow/font files. The audio fixture uses an already installed macOS voice and ffmpeg. `ANYWHERE_MEDIA_TEST_SPEECH_EXPECT_UNAVAILABLE=1` explicitly verifies failure retention for a known unusable installed model; it does not establish transcription acceptance.

Local macOS evidence on 2026-10-15: installed Poppler extracted the literal generated PDF and respected the page limit. Installed Tesseract with `eng+chi_sim+chi_tra` recognized the generated screenshot's English budget note and Chinese `项目预算 2500 保持风险` (with OCR spaces). ffmpeg/ffprobe successfully normalized a short `say` audio fixture. The existing `/opt/homebrew/Cellar/whisper.cpp/1.8.4/share/whisper-cpp/models/ggml-small.bin` is 144,569,784 bytes and failed Whisper loading with “expected 479, got 78” tensors; the upload correctly remains `unsupported`. The installed incomplete file was left untouched. A complete copy of the same multilingual small model was fetched into Anywhere private state from public revision `5359861c739e955e79d9a303bcbc70fb988958b1`,487,601,967 bytes, SHA256 `1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b`. The actual installed-tools test then transcribed the synthetic spoken English project-budget/tomorrow sentence using the configured CPU pipeline in about5seconds. Local speech extraction is accepted for that sample; broader language accuracy and cloud extraction remain unverified.

The file store does not duplicate gateway conversation capture. Original attachments are local artifacts not otherwise guaranteed to be retained in model traffic; extracted text becomes part of an ordinary Magpie request when the user selects the attachment for discussion.
