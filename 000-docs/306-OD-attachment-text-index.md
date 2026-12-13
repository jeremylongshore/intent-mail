# Local attachment text index

Status: **In development**. Schema v26 and an opt-in, local extraction worker are implemented. The index is derived data; preserved attachment bytes remain authoritative.

## Supported boundary

- `text/plain` and `text/csv`: strict UTF-8 decoding, maximum 20 MiB source and 1 million extracted characters.
- `application/pdf`: PDF.js 6.5.438 in a separate Node child process, maximum 20 MiB source, 250 pages, 1 million extracted characters, 256 MiB V8 heap, and a 10-second default deadline (15-second absolute maximum).
- Other formats, including ZIP/Office containers and images, remain downloadable and are marked unsupported. No archive expansion, macros, OCR, remote URL retrieval, or cloud parser is used.
- Password-protected PDFs are marked encrypted. Invalid inputs and parser crashes produce safe per-item error codes; timed-out children are killed.

The owner must opt in per account with `attachmentTextSearch: true` in the account content policy before indexing. Search joins attachment FTS through the owning message and applies the same account boundary; the SQL predicate also checks the account policy so disabling it immediately hides extracted text from search. Tool responses contain counts and safe error codes, never extracted attachment text.

Each indexed attachment stores its source SHA-256 and the pinned extractor version. Rebuild clears only derived text for the selected account and repopulates a bounded batch; preserved attachment bytes and messages remain intact. The focused synthetic qualification covers text/PDF retrieval, account isolation, policy disablement, deterministic rebuild, encrypted and corrupt PDFs, unsupported ZIP content, hard worker timeout, and continued sync after parser failure.

This does not yet claim clean-host restore, OCR/image indexing, office-document support, large-corpus throughput or provider-provided attachment parity. Those remain separate qualification work; do not describe the feature as universal attachment search.
