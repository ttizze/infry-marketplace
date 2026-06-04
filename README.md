# Infry Codex Plugin

Infry is a Codex plugin for Cloudflare domain work. It uses the official Cloudflare API MCP connection for OAuth-based Cloudflare authentication, with a local CLI fallback for development.

## Install From This Repository

```bash
codex plugin marketplace add ttizze/infry-marketplace --ref main
codex plugin add infry@infry
```

For a local checkout:

```bash
codex plugin marketplace add /absolute/path/to/infry-marketplace
codex plugin add infry@infry
```

Open a new Codex thread after installation so the plugin skill and Cloudflare MCP connection are loaded.

## Cloudflare Auth

Infry declares the official Cloudflare API MCP server:

```text
https://mcp.cloudflare.com/mcp
```

Authenticate Cloudflare from the Codex plugin/MCP connection UI during setup or first use. The local CLI fallback also supports:

```bash
export CLOUDFLARE_API_TOKEN=...
node plugins/infry/scripts/infry.mjs doctor
```

## Common CLI Fallback Commands

```bash
node plugins/infry/scripts/infry.mjs doctor
node plugins/infry/scripts/infry.mjs check example.com
node plugins/infry/scripts/infry.mjs buy example.com --years 1 --confirm example.com
```

Domain purchase commands are guarded and require exact `--confirm <domain>`.
