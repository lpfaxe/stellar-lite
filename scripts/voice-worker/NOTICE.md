# NOTICE

This directory contains code extracted/adapted from @memef1f1y/dsh-plugin-tts
version 0.12.1 (MIT), source repository github.com/1624318455/dsh-plugin-tts.
Original installed copy: upstream installed worker package (local installation path omitted).

Files:
- edge-worker-source.mjs: EDGE_WORKER_SRC adapted from lib/index.mjs; removed bundled client-token literal, requiring an explicitly configured environment value.
- rvc-server.py: same API as the plugin server; copied from the local rvc-portable copy with the 2026-12-07 compatibility patch for the newer RVC layout (infer/vc + infer/module). The unmodified plugin copy expects the older infer/modules layout and failed to import in the local runtime.
- index.mjs: adapted from the plugin host synthesis/RVC logic; removed DSH routes,
  session listeners, UI and all other provider implementations; added CLI/JSONL.

See LICENSE-upstream.txt for the full MIT permission notice. No endorsement by
the upstream author is implied.
