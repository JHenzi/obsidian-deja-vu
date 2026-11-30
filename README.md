# Deja Vu

**Find what you've written about before.** Deja Vu is an Obsidian plugin that shows, as you type, the sentences from across your vault that say something similar to the one you're writing, along with the sentences around them.

![Deja Vu showing similar sentences from the vault while typing in Obsidian](docs/demo.gif)

[Watch the demo as video (MP4)](docs/demo.mp4)

You've thought this before. Maybe you wrote it in a daily note months ago, or halfway down a project page, or in different words. Deja Vu brings those earlier sentences back while you're writing, so you can link them, build on them, or notice that you keep coming back to the same idea.

- **Matches meaning, not keywords.** "I can't keep track of everything" finds "too many open loops are wearing me down."
- **Works on single sentences, not whole notes.** Related-notes and smart-connections tools score whole notes. Deja Vu finds the one line that matters, even inside an unrelated note.
- **Private.** A small embedding model runs on your computer. There's no API key and no server, and your notes never leave your device.

Good for journaling, a second brain or Zettelkasten, research notes, and anyone who wants their past notes to come back to them without searching for them.

## Install

In Obsidian, open **Settings → Community plugins → Browse**, search for **Deja Vu**, then install and enable it. Or open the [Deja Vu page in the plugin directory](https://community.obsidian.md/plugins/deja-vu).

To install by hand, download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/JHenzi/obsidian-deja-vu/releases/latest) into `.obsidian/plugins/deja-vu/` in your vault, then enable **Deja Vu** under Community plugins.

## How it works

![The Deja Vu panel: each match shows its similarity score, note name, age and surrounding sentences, with Open, Context and Insert link buttons](docs/screenshot.png)

- **Follows your cursor.** Click into a sentence and the panel matches that sentence. Keep typing and the panel matches the sentence as you've written it so far, updating every fraction of a second. Matching starts once the sentence has three words.
- **Context.** Each result shows the matching sentence highlighted, with one sentence before and after it. **Context** expands that to four sentences on each side. **Open** jumps to the sentence in its note, and **Insert link** adds a link to that note at your cursor. With a few words selected, they become the link's text (`[[Note|your words]]`). With lines or paragraphs selected, it adds a footnote marker at the end of the selection, with the link and the matching sentence at the bottom of the note. Your text is never replaced, and one undo removes the footnote.
- **Runs locally.** Sentences are embedded with [all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2), a small model that runs inside Obsidian through [transformers.js](https://github.com/huggingface/transformers.js) and ONNX Runtime (WebAssembly, one CPU thread). It needs no server, no Ollama and no API key.
- **Incremental index.** The first run indexes the whole vault, newest notes first, at roughly 40 sentences a second on a laptop. After that, only sentences you change are re-embedded.

## Privacy and network use

- The first time it starts, the plugin downloads the model files (about 23 MB) from `huggingface.co`, and Obsidian's browser cache keeps them. That is the only network request the plugin makes.
- Your notes never leave your computer. No text, telemetry or analytics is sent anywhere.
- The index is stored in the plugin folder (`.obsidian/plugins/deja-vu/`) as `index.json` and `index.bin`, and it includes the text of the indexed sentences. If you sync or back up `.obsidian`, those files go with it. You may want to exclude them, especially in a shared or public repository.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Minimum words | 4 | Shorter sentences aren't indexed. Rebuild the index after changing this. |
| Results | 20 | How many matches to show. |
| Minimum similarity | 0.35 | Cosine similarity from 0 to 1. Lower it to see looser matches. |
| Context sentences | 1 | Sentences shown before and after each match. |
| Include current note | off | Also match other lines in the note you're editing. |
| Excluded folders | none | Folder prefixes to skip, one per line, for example `Templates/`. |
| Model | `Xenova/all-MiniLM-L6-v2` | Any transformers.js feature-extraction model. Press Rebuild after changing it. |

## Commands

- **Open panel**
- **Find sentences like the selection:** search with selected text instead of the sentence at the cursor.
- **Rebuild index**

## What gets indexed

Prose in Markdown notes. Before splitting text into sentences, the plugin strips the Markdown itself (list markers, checkboxes, links, embeds, callouts, task dates). It skips frontmatter, code blocks, tables and `field::` lines.

## Requirements

Desktop only. `main.js` is about 3.7 MB. It bundles the ONNX Runtime WebAssembly binary, brotli-compressed from 14 MB and unpacked in memory at startup (well under a second), so the plugin works offline once the model is cached.

**Obsidian Sync:** `main.js` is under the 5 MB file limit, so Sync can carry the plugin itself. The index (`index.bin`, `index.json`) can be larger than 5 MB on big vaults. It doesn't need to sync, because each computer builds its own.

The runtime is bundled, not downloaded on first run, so the plugin never fetches code from the internet. The compressed copy lives in `vendor/`, and the build checks that it unpacks to exactly the WebAssembly file from the pinned `onnxruntime-web` package (regenerate it with `node scripts/compress-wasm.mjs`).

## Verifying a release

Release files are built from the tagged source by GitHub Actions and signed with [GitHub artifact attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations). To check a downloaded file:

```bash
gh attestation verify main.js --repo JHenzi/obsidian-deja-vu
```

## Building

```bash
npm install
npm run build   # writes dist/main.js, manifest.json, styles.css
npm test
```

## Roadmap

- **Index only the folders you choose.** Today Deja Vu lists every Markdown file in the vault (`vault.getMarkdownFiles`) and then skips excluded folders, so it sees every file path even in folders it never reads. The directory's automated review notes this as "vault enumeration." Planned: an "Only index these folders" setting that walks just those folders, so the plugin never lists paths outside them. Excluding folders will still work as it does now.

## Feedback wanted

This is the first release, and I'd love to hear how it works in your vault. Tell me about matches that felt spot on or way off, vaults where it was slow, Markdown it cleaned badly, or features you wish it had. Please [open an issue](https://github.com/JHenzi/obsidian-deja-vu/issues).

## Credits and licenses

- Plugin code: MIT, see [LICENSE](LICENSE).
- [transformers.js](https://github.com/huggingface/transformers.js): Apache-2.0.
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime): MIT.
- [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2): Apache-2.0. It is downloaded at runtime, not bundled.
