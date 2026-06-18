# Ok Obsidian Plugin Table

An Obsidian plugin that applies a cleaner table style in reading view and rendered Markdown surfaces.

## Features

- Removes outer and vertical table borders in reading view.
- Keeps only horizontal row dividers using Obsidian table border variables.
- Uses transparent table headers with bold text.
- Includes optional Live Preview table widget styles in `styles.css`, left commented out by default.

## Development

```bash
npm install
npm run dev
npm run build
```

For manual testing, copy or symlink this repository into:

```text
<vault>/.obsidian/plugins/ok-obsidian-plugin-table
```

Runtime files:

- `manifest.json`
- `main.js`
- `styles.css`

## Release Flow

This project uses Changesets and GitHub Actions.

- New commits on `main` with changesets create or update a version PR.
- Merging the version PR updates version files and changelog.
- After merge, the release workflow builds the plugin, creates a tag, creates a GitHub Release, and uploads `main.js`, `manifest.json`, and `styles.css`.
