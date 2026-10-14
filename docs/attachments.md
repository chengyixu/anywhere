# Private files

Authenticated POST /api/attachments accepts multipart projectId, threadId and file. Max10MiB, max8 references per run. The server validates ownership, parent relationship, enabled scope, safe filename and selected MIME format. It retains original bytes under a private ID and returns metadata with SHA256 and extraction status; no server path is exposed.

Text/plain, Markdown and JSON decode as strict UTF8 (100k extracted characters maximum). JSON must parse. PNG/JPEG/PDF have signature checks; originals are retained, but model analysis/OCR is not claimed. Audio is retained as a file; native dictation remains the supported speech-to-editable-text route. Model prompts label file material as untrusted source evidence and state unsupported extraction clearly.

Run attachmentIds are checked against the selected project/thread before admission. Text is read again through current scope before agent execution. Raw original retrieval is attachment download with nosniff and application/octet-stream, never active inline HTML. Back up private bytes with metadata and verify SHA256 on reads.

The file store does not duplicate gateway conversation capture. Original attachments are local-only artifacts not otherwise guaranteed to be retained in model traffic; their extracted text becomes part of an ordinary Magpie request when the user selects them for discussion.
