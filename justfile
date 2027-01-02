# justfile - Blog publishing workflow for justcarlson.com
# Usage: just <recipe> or just --list

set dotenv-load := true
set shell := ["bash", "-uc"]

# Default: show available commands
default:
    @just --list

# === Setup ===

# Configure Obsidian vault path (interactive)
setup:
    ./scripts/setup.sh

# Bootstrap development environment (idempotent)
bootstrap:
    ./scripts/bootstrap.sh

# === Development ===

# Start Astro dev server (accessible from container/network)
preview:
    npm run dev -- --host

# Run Biome lint and UI color token check
lint:
    npm run lint

# Run Biome check and UI color token check
check:
    npm run check

# Verify UI source files contain no unratcheted raw hex or rgb()/rgba() colors
check-colors:
    npm run check:colors

# Run full build with type checking
build:
    npm run build:check

# Format code with Biome
format:
    npm run format

# Verify SessionStart hook bundle, types, lint, format, and tests
check-hooks:
    npm run hooks:check
    npm run hooks:typecheck
    npm run hooks:lint
    npm run hooks:format:check
    npm run hooks:test

# Sync Astro content collections
sync:
    npm run sync

# === Publishing ===

# Create an unpublished draft in the configured Obsidian vault
draft title:
    ./scripts/new-draft.sh "{{title}}"

# Normalize existing Obsidian blog notes and the blog template
migrate-vault *args='':
    ./scripts/migrate-vault.sh {{args}}

# Publish posts from Obsidian vault (use --dry-run to preview)
publish *args='':
    ./scripts/publish.sh {{args}}

# === Utilities ===

# List posts from Obsidian (default: unpublished, use --all or --published for more)
list-posts *args='':
    ./scripts/list-posts.sh {{args}}

# Remove a post from blog repo (keeps Obsidian source)
unpublish file *args='':
    ./scripts/unpublish.sh {{file}} {{args}}
