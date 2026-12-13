# Native desktop capture delivery
Runtime owns the capture and independent artifact verification. Desktop MCP
requires a ready Observation, verified Verifier receipt, matching SHA-256,
bytes, format and actual pixel dimensions before emitting an image block.
A capture and delivery are separate outcomes. On mismatch the adapter returns
an explicit delivery failure, never an old image or placeholder.
Original PNGs are kept unchanged. Above the 4 MiB inline limit, bounded PNG
decoding and area averaging create a transport-only preview with source and
preview dimensions, byte counts and digests. Maximum source: 64 MiB / 50 MP.
Use the original verified file for downstream original-resolution work; a
preview or screenshot is not an original application attachment.
Native UI telemetry records metadata, not text, binary, screenshot contents
or clipboard. Windows GUI local consent and component integrity remain required.
Test: tests/mcp-native-image.test.mjs (MCP Streamable HTTP native content,
bad receipt, digest mismatch, scaling, preserved original bytes, authorization).
