#!/usr/bin/env node

const API_BASE = process.env.CLOUDFLARE_API_BASE || "https://api.cloudflare.com/client/v4";

const command = process.argv[2] || "help";
const rawArgs = process.argv.slice(3);
let cachedAuthHeaders;

const supportedRegistrationExtensions = new Set([
  "com", "org", "net", "app", "dev", "cc", "xyz", "info", "cloud", "studio",
  "live", "link", "pro", "tech", "fyi", "shop", "online", "tools", "run",
  "games", "build", "systems", "world", "news", "site", "network", "chat",
  "space", "family", "page", "life", "group", "email", "solutions", "day",
  "blog", "ing", "icu", "academy", "today"
]);

main().catch((error) => {
  if (error?.isUsage) {
    console.error(error.message);
    process.exit(2);
  }

  if (error?.details) {
    console.error(error.message);
    console.error(formatJson(error.details));
  } else {
    console.error(error?.message || String(error));
  }

  process.exit(1);
});

async function main() {
  const { values, positionals } = parseArgs(rawArgs);

  switch (command) {
    case "help":
    case "--help":
    case "-h":
      printHelp();
      return;
    case "doctor":
      await doctor(values);
      return;
    case "onboard":
      await onboard(values);
      return;
    case "accounts":
      await accounts(values);
      return;
    case "search":
      await searchDomains(positionals, values);
      return;
    case "check":
      await checkDomains(positionals, values);
      return;
    case "buy":
    case "register":
      await buyDomain(positionals, values);
      return;
    case "registrations":
      await listRegistrations(values);
      return;
    case "registration":
      await getRegistration(positionals, values);
      return;
    case "registration-status":
      await getRegistrationStatus(positionals, values);
      return;
    case "update-status":
      await getUpdateStatus(positionals, values);
      return;
    case "zones":
      await listZones(values);
      return;
    case "zone-create":
      await createZone(positionals, values);
      return;
    case "dns-list":
      await listDns(positionals, values);
      return;
    case "dns-add":
      await addDns(positionals, values);
      return;
    case "dns-delete":
      await deleteDns(positionals, values);
      return;
    case "raw":
      await rawRequest(positionals, values);
      return;
    default:
      throw usage(`Unknown command: ${command}\nRun: infry help`);
  }
}

function printHelp() {
  console.log(`Infry - Cloudflare Registrar and DNS CLI

Usage:
  infry doctor
  infry onboard [--wrangler-login]
  infry accounts
  infry search <query> [--extensions com,dev,app] [--limit 20]
  infry check <domain...>
  infry buy <domain> --confirm <domain> [--years 1] [--auto-renew] [--contact-file contacts.json]
  infry registrations
  infry registration <domain>
  infry registration-status <domain>
  infry update-status <domain>
  infry zones [--name example.com]
  infry zone-create <domain>
  infry dns-list <zone-name> [--type A] [--name www]
  infry dns-add <zone-name> <type> <name> <content> [--ttl 1] [--proxied true|false]
  infry dns-delete <zone-name> <record-id>
  infry raw <METHOD> <PATH> [--body '{"ok":true}']

Environment:
  CLOUDFLARE_API_TOKEN
  CLOUDFLARE_ACCOUNT_ID, optional when the token can list exactly one account
  Or: wrangler login, with wrangler available on PATH

Global flags:
  --account <id>     Cloudflare account id
  --zone-id <id>     Cloudflare zone id for DNS commands
  --json             Print raw JSON
`);
}

async function doctor(values) {
  const report = await buildDoctorReport(values);
  if (values.json) {
    console.log(formatJson(report));
    return;
  }
  printDoctorReport(report);
}

async function onboard(values) {
  let report = await buildDoctorReport(values);
  if (!report.ready && values["wrangler-login"]) {
    if (!report.wrangler.installed) {
      report.nextSteps.unshift("Install Wrangler first: npm install -g wrangler");
    } else if (!report.auth.usable) {
      console.error("Starting Wrangler login. Complete the browser flow, then Infry will re-check auth.");
      await runInteractiveWranglerLogin();
      cachedAuthHeaders = undefined;
      report = await buildDoctorReport(values);
    }
  }

  if (values.json) {
    console.log(formatJson(report));
    return;
  }
  printDoctorReport(report);
}

async function accounts(values) {
  const data = await cfFetch("/accounts", { values });
  output(data.result?.map((account) => ({
    id: account.id,
    name: account.name,
    type: account.type
  })) || [], values);
}

async function searchDomains(positionals, values) {
  const query = positionals[0];
  if (!query) throw usage("Usage: infry search <query> [--extensions com,dev,app] [--limit 20]");

  const accountId = await resolveAccountId(values);
  const params = new URLSearchParams({ q: query });
  if (values.extensions) {
    for (const extension of String(values.extensions).split(",").map((value) => value.trim()).filter(Boolean)) {
      params.append("extensions", extension.replace(/^\./, ""));
    }
  }
  if (values.limit) params.set("limit", String(values.limit));

  const data = await cfFetch(`/accounts/${accountId}/registrar/domain-search?${params}`, { values });
  output(data.result?.domains || data.result || [], values, formatDomainRows);
}

async function checkDomains(positionals, values) {
  const domains = positionals.map(normalizeDomain);
  if (domains.length === 0) throw usage("Usage: infry check <domain...>");
  if (domains.length > 20) throw usage("Cloudflare domain-check accepts at most 20 domains per request.");

  const result = await authoritativeCheck(domains, values);
  output(result.domains || [], values, formatDomainRows);
}

async function buyDomain(positionals, values) {
  const domain = normalizeDomain(positionals[0] || "");
  if (!domain) throw usage("Usage: infry buy <domain> --confirm <domain> [--years 1]");

  if (values.confirm !== domain) {
    throw usage(`Refusing billable registration without exact confirmation.\nRun again with: --confirm ${domain}`);
  }

  const extension = registrableExtension(domain);
  if (!supportedRegistrationExtensions.has(extension)) {
    console.error(`Warning: .${extension} is not in Infry's known programmatic-registration list. Cloudflare may reject it.`);
  }

  const check = await authoritativeCheck([domain], values);
  const checked = (check.domains || []).find((entry) => entry.name === domain);
  if (!checked) throw new Error(`Cloudflare did not return a check result for ${domain}.`);
  if (!checked.registrable) {
    throw new Error(`${domain} is not registrable via API: ${checked.reason || "unknown reason"}`);
  }
  if (checked.tier === "premium") {
    throw new Error(`${domain} is premium priced. Cloudflare Registrar API does not support premium registration.`);
  }

  const price = checked.pricing
    ? `${checked.pricing.registration_cost} ${checked.pricing.currency} first year, ${checked.pricing.renewal_cost} ${checked.pricing.currency} renewal`
    : "pricing unavailable";
  console.error(`Billable registration confirmed for ${domain}: ${price}`);

  const body = {
    domain_name: domain,
    privacy_mode: values["privacy-mode"] || "redaction"
  };

  if (values.years) body.years = Number(values.years);
  if (values["auto-renew"]) body.auto_renew = true;
  if (values["contact-file"]) body.contacts = await readJsonFile(values["contact-file"]);

  const accountId = await resolveAccountId(values);
  const headers = values.async ? { Prefer: "respond-async" } : {};
  const data = await cfFetch(`/accounts/${accountId}/registrar/registrations`, {
    method: "POST",
    body,
    headers,
    values
  });

  output(data.result, values, formatWorkflow);
}

async function listRegistrations(values) {
  const accountId = await resolveAccountId(values);
  const params = paginationParams(values);
  const data = await cfFetch(`/accounts/${accountId}/registrar/registrations${params}`, { values });
  output(data.result || [], values, (rows) => rows.map((row) => ({
    domain: row.domain_name,
    status: row.status,
    expires: row.expires_at,
    autoRenew: row.auto_renew,
    locked: row.locked
  })));
}

async function getRegistration(positionals, values) {
  const domain = normalizeDomain(positionals[0] || "");
  if (!domain) throw usage("Usage: infry registration <domain>");
  const accountId = await resolveAccountId(values);
  const data = await cfFetch(`/accounts/${accountId}/registrar/registrations/${encodeURIComponent(domain)}`, { values });
  output(data.result, values);
}

async function getRegistrationStatus(positionals, values) {
  const domain = normalizeDomain(positionals[0] || "");
  if (!domain) throw usage("Usage: infry registration-status <domain>");
  const accountId = await resolveAccountId(values);
  const data = await cfFetch(`/accounts/${accountId}/registrar/registrations/${encodeURIComponent(domain)}/registration-status`, { values });
  output(data.result, values, formatWorkflow);
}

async function getUpdateStatus(positionals, values) {
  const domain = normalizeDomain(positionals[0] || "");
  if (!domain) throw usage("Usage: infry update-status <domain>");
  const accountId = await resolveAccountId(values);
  const data = await cfFetch(`/accounts/${accountId}/registrar/registrations/${encodeURIComponent(domain)}/update-status`, { values });
  output(data.result, values, formatWorkflow);
}

async function listZones(values) {
  const params = new URLSearchParams();
  if (values.name) params.set("name", normalizeDomain(values.name));
  if (values.status) params.set("status", values.status);
  if (values.page) params.set("page", String(values.page));
  if (values.per_page || values.limit) params.set("per_page", String(values.per_page || values.limit));

  const suffix = params.toString() ? `?${params}` : "";
  const data = await cfFetch(`/zones${suffix}`, { values });
  output(data.result || [], values, (rows) => rows.map((zone) => ({
    id: zone.id,
    name: zone.name,
    status: zone.status,
    paused: zone.paused,
    plan: zone.plan?.name,
    nameservers: (zone.name_servers || []).join(",")
  })));
}

async function createZone(positionals, values) {
  const domain = normalizeDomain(positionals[0] || "");
  if (!domain) throw usage("Usage: infry zone-create <domain>");
  const accountId = await resolveAccountId(values);
  const body = {
    account: { id: accountId },
    name: domain,
    type: values.type || "full"
  };
  const data = await cfFetch("/zones", { method: "POST", body, values });
  output(data.result, values);
}

async function listDns(positionals, values) {
  const zoneName = normalizeDomain(positionals[0] || values.zone || "");
  const zoneId = await resolveZoneId(zoneName, values);
  const params = new URLSearchParams();
  if (values.type) params.set("type", String(values.type).toUpperCase());
  if (values.name) params.set("name", recordName(values.name, zoneName));
  if (values.page) params.set("page", String(values.page));
  if (values.per_page || values.limit) params.set("per_page", String(values.per_page || values.limit));

  const suffix = params.toString() ? `?${params}` : "";
  const data = await cfFetch(`/zones/${zoneId}/dns_records${suffix}`, { values });
  output(data.result || [], values, (rows) => rows.map((record) => ({
    id: record.id,
    type: record.type,
    name: record.name,
    content: record.content,
    proxied: record.proxied,
    ttl: record.ttl
  })));
}

async function addDns(positionals, values) {
  const [zoneArg, typeArg, nameArg, contentArg] = positionals;
  const zoneName = normalizeDomain(zoneArg || values.zone || "");
  const type = String(typeArg || "").toUpperCase();
  const name = nameArg;
  const content = contentArg;

  if (!zoneName || !type || !name || !content) {
    throw usage("Usage: infry dns-add <zone-name> <type> <name> <content> [--ttl 1] [--proxied true|false]");
  }

  const zoneId = await resolveZoneId(zoneName, values);
  const body = {
    type,
    name: recordName(name, zoneName),
    content,
    ttl: values.ttl ? Number(values.ttl) : 1
  };

  if (values.proxied !== undefined) body.proxied = parseBoolean(values.proxied, "proxied");
  if (values.comment) body.comment = String(values.comment);
  if (values.priority !== undefined) body.priority = Number(values.priority);

  const data = await cfFetch(`/zones/${zoneId}/dns_records`, { method: "POST", body, values });
  output(data.result, values);
}

async function deleteDns(positionals, values) {
  const [zoneArg, recordId] = positionals;
  const zoneName = normalizeDomain(zoneArg || values.zone || "");
  if (!zoneName || !recordId) throw usage("Usage: infry dns-delete <zone-name> <record-id>");
  const zoneId = await resolveZoneId(zoneName, values);
  const data = await cfFetch(`/zones/${zoneId}/dns_records/${encodeURIComponent(recordId)}`, {
    method: "DELETE",
    values
  });
  output(data.result, values);
}

async function rawRequest(positionals, values) {
  const method = String(positionals[0] || "").toUpperCase();
  const path = positionals[1];
  if (!method || !path) throw usage("Usage: infry raw <METHOD> <PATH> [--body JSON]");
  const body = values.body ? JSON.parse(values.body) : undefined;
  const data = await cfFetch(path, { method, body, values });
  output(data, values);
}

async function authoritativeCheck(domains, values) {
  const accountId = await resolveAccountId(values);
  const data = await cfFetch(`/accounts/${accountId}/registrar/domain-check`, {
    method: "POST",
    body: { domains },
    values
  });
  return data.result || { domains: [] };
}

async function buildDoctorReport(values) {
  const report = {
    ready: false,
    auth: {
      cloudflareApiToken: Boolean(process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN),
      source: null,
      usable: false,
      verified: false
    },
    wrangler: {
      installed: false,
      loggedIn: false
    },
    account: {
      explicit: Boolean(values.account || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID),
      resolved: false,
      id: values.account || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || null,
      visibleCount: null
    },
    nextSteps: []
  };

  const wranglerVersion = await runCommand(process.env.INFRY_WRANGLER_COMMAND || "wrangler", ["--version"]);
  report.wrangler.installed = wranglerVersion.ok;
  if (wranglerVersion.ok) {
    report.wrangler.version = firstLine(wranglerVersion.stdout);
  } else {
    report.wrangler.error = wranglerVersion.error;
  }

  if (report.auth.cloudflareApiToken) {
    report.auth.source = "CLOUDFLARE_API_TOKEN";
    report.auth.usable = true;
  } else if (report.wrangler.installed) {
    const wranglerAuth = await tryReadWranglerAuth();
    if (wranglerAuth.ok) {
      const token = wranglerTokenFromAuth(wranglerAuth.auth);
      if (token) {
        report.auth.source = "wrangler";
        report.auth.usable = true;
        report.wrangler.loggedIn = true;
        cachedAuthHeaders = { Authorization: `Bearer ${token}` };
      } else {
        report.wrangler.authError = `Wrangler returned unsupported auth type: ${wranglerAuth.auth?.type || "unknown"}`;
      }
    } else {
      report.wrangler.authError = wranglerAuth.error;
    }
  }

  if (!report.auth.usable) {
    report.nextSteps.push("Set CLOUDFLARE_API_TOKEN, or run `wrangler login`.");
    if (!report.wrangler.installed) {
      report.nextSteps.push("Install Wrangler if you want browser login: `npm install -g wrangler`.");
    } else {
      report.nextSteps.push("Run `infry onboard --wrangler-login` to start the Wrangler browser login flow.");
    }
    return report;
  }

  try {
    const verify = await cfFetch("/user/tokens/verify", { values });
    report.auth.verified = true;
    report.auth.status = verify.result?.status || "active";
  } catch (error) {
    report.auth.verifyError = error.message;
  }

  try {
    const data = await cfFetch("/accounts", { values });
    const accounts = data.result || [];
    report.account.visibleCount = accounts.length;
    if (report.account.id) {
      report.account.resolved = true;
    } else if (accounts.length === 1) {
      report.account.id = accounts[0].id;
      report.account.name = accounts[0].name;
      report.account.resolved = true;
    } else if (accounts.length > 1) {
      report.account.candidates = accounts.map((account) => ({
        id: account.id,
        name: account.name
      }));
      report.nextSteps.push("Set CLOUDFLARE_ACCOUNT_ID, because this token can see multiple accounts.");
    } else {
      report.nextSteps.push("The token cannot see any Cloudflare accounts. Check token scopes.");
    }
  } catch (error) {
    report.account.error = error.message;
    report.nextSteps.push("Grant account-read access, or set CLOUDFLARE_ACCOUNT_ID explicitly.");
  }

  report.ready = report.auth.usable && report.account.resolved;
  if (report.ready) {
    report.nextSteps.push("Ready. Try: `infry check example.com`.");
  }
  return report;
}

async function resolveAccountId(values) {
  const explicit = values.account || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
  if (explicit) return String(explicit);

  const data = await cfFetch("/accounts", { values });
  const accounts = data.result || [];
  if (accounts.length === 1) return accounts[0].id;

  const visible = accounts.map((account) => `${account.id} ${account.name || ""}`).join("\n");
  throw new Error(`Set CLOUDFLARE_ACCOUNT_ID or pass --account. Visible accounts:\n${visible || "(none)"}`);
}

async function resolveZoneId(zoneName, values) {
  if (values["zone-id"] || process.env.CLOUDFLARE_ZONE_ID || process.env.CF_ZONE_ID) {
    return String(values["zone-id"] || process.env.CLOUDFLARE_ZONE_ID || process.env.CF_ZONE_ID);
  }

  if (!zoneName) throw usage("A zone name or --zone-id is required.");

  const params = new URLSearchParams({ name: zoneName });
  const data = await cfFetch(`/zones?${params}`, { values });
  const zones = data.result || [];
  if (zones.length === 1) return zones[0].id;
  if (zones.length === 0) throw new Error(`No Cloudflare zone found for ${zoneName}. Run zone-create first or pass --zone-id.`);

  const visible = zones.map((zone) => `${zone.id} ${zone.name} ${zone.status}`).join("\n");
  throw new Error(`Multiple zones matched ${zoneName}; pass --zone-id.\n${visible}`);
}

async function cfFetch(path, options = {}) {
  const method = options.method || (options.body ? "POST" : "GET");
  const url = path.startsWith("http") ? path : `${API_BASE}${path.startsWith("/") ? "" : "/"}${path}`;
  const headers = {
    Accept: "application/json",
    ...(await resolveAuthHeaders()),
    ...options.headers
  };

  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  const response = await fetch(url, { method, headers, body });
  const text = await response.text();
  const data = text ? parseJsonResponse(text, url) : {};

  if (!response.ok || data.success === false) {
    const message = data.errors?.map((error) => error.message).join("; ") || `${method} ${url} failed with HTTP ${response.status}`;
    const error = new Error(message);
    error.details = data;
    throw error;
  }

  return data;
}

async function resolveAuthHeaders() {
  if (cachedAuthHeaders) return cachedAuthHeaders;

  const apiToken = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (apiToken) {
    cachedAuthHeaders = { Authorization: `Bearer ${apiToken}` };
    return cachedAuthHeaders;
  }

  const wranglerAuth = await readWranglerAuth();
  const token = wranglerTokenFromAuth(wranglerAuth);
  if (token) {
    cachedAuthHeaders = { Authorization: `Bearer ${token}` };
    return cachedAuthHeaders;
  }

  throw new Error(`Unsupported Wrangler auth type: ${wranglerAuth.type || "unknown"}`);
}

async function readWranglerAuth() {
  const commandName = process.env.INFRY_WRANGLER_COMMAND || "wrangler";
  const { spawn } = await import("node:child_process");

  return await new Promise((resolve, reject) => {
    const child = spawn(commandName, ["auth", "token", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", () => {
      reject(new Error("Set CLOUDFLARE_API_TOKEN, or install/login with Wrangler so `wrangler auth token --json` returns an OAuth/API token."));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Wrangler auth is not available. Set CLOUDFLARE_API_TOKEN or run \`wrangler login\`.\n${stderr.trim()}`));
        return;
      }

      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Could not parse \`wrangler auth token --json\` output: ${error.message}`));
      }
    });
  });
}

async function tryReadWranglerAuth() {
  try {
    return { ok: true, auth: await readWranglerAuth() };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function wranglerTokenFromAuth(auth) {
  if (!auth || typeof auth !== "object") return null;
  if (typeof auth.token === "string" && auth.token) return auth.token;
  if (typeof auth.access_token === "string" && auth.access_token) return auth.access_token;
  if (typeof auth.api_token === "string" && auth.api_token) return auth.api_token;
  if (typeof auth.apiToken === "string" && auth.apiToken) return auth.apiToken;
  return null;
}

async function runInteractiveWranglerLogin() {
  const commandName = process.env.INFRY_WRANGLER_COMMAND || "wrangler";
  const { spawn } = await import("node:child_process");
  await new Promise((resolve, reject) => {
    const child = spawn(commandName, ["login"], {
      stdio: "inherit",
      env: process.env
    });
    child.on("error", (error) => {
      reject(new Error(`Could not start Wrangler login: ${error.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Wrangler login exited with code ${code}.`));
      }
    });
  });
}

async function runCommand(commandName, args) {
  const { spawn } = await import("node:child_process");
  return await new Promise((resolve) => {
    const child = spawn(commandName, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      resolve({ ok: false, error: error.message, stdout, stderr });
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, code, stdout, stderr, error: code === 0 ? null : firstLine(stderr) || `exit ${code}` });
    });
  });
}

function parseArgs(args) {
  const values = {};
  const positionals = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }

    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
      const next = args[index + 1];

      if (inlineValue !== undefined) {
        values[key] = inlineValue;
      } else if (next && !next.startsWith("--")) {
        values[key] = next;
        index += 1;
      } else {
        values[key] = true;
      }
      continue;
    }

    positionals.push(arg);
  }

  return { values, positionals };
}

function output(data, values, projector = (value) => value) {
  if (values.json) {
    console.log(formatJson(data));
    return;
  }

  const projected = projector(data);
  if (Array.isArray(projected)) {
    printTable(projected);
    return;
  }

  if (projected && typeof projected === "object") {
    console.log(formatJson(projected));
    return;
  }

  console.log(String(projected ?? ""));
}

function formatDomainRows(rows) {
  return rows.map((row) => ({
    domain: row.name || row.domain_name,
    registrable: row.registrable,
    tier: row.tier || "",
    reason: row.reason || "",
    register: row.pricing ? `${row.pricing.registration_cost} ${row.pricing.currency}` : "",
    renew: row.pricing ? `${row.pricing.renewal_cost} ${row.pricing.currency}` : ""
  }));
}

function formatWorkflow(workflow) {
  if (!workflow) return {};
  return {
    state: workflow.state,
    completed: workflow.completed,
    created: workflow.created_at,
    updated: workflow.updated_at,
    self: workflow.links?.self,
    resource: workflow.links?.resource,
    domain: workflow.context?.domain_name || workflow.context?.registration?.domain_name,
    action: workflow.context?.action,
    error: workflow.error?.message || workflow.error?.code
  };
}

function printTable(rows) {
  if (rows.length === 0) {
    console.log("(no results)");
    return;
  }

  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const widths = Object.fromEntries(keys.map((key) => [
    key,
    Math.max(String(key).length, ...rows.map((row) => String(row[key] ?? "").length))
  ]));

  console.log(keys.map((key) => String(key).padEnd(widths[key])).join("  "));
  console.log(keys.map((key) => "-".repeat(widths[key])).join("  "));
  for (const row of rows) {
    console.log(keys.map((key) => String(row[key] ?? "").padEnd(widths[key])).join("  "));
  }
}

function printDoctorReport(report) {
  console.log(`Infry doctor: ${report.ready ? "ready" : "needs setup"}`);
  console.log("");
  console.log(`Auth source: ${report.auth.source || "none"}`);
  console.log(`CLOUDFLARE_API_TOKEN: ${report.auth.cloudflareApiToken ? "present" : "missing"}`);
  console.log(`Auth usable: ${yesNo(report.auth.usable)}`);
  console.log(`Token verified: ${yesNo(report.auth.verified)}${report.auth.status ? ` (${report.auth.status})` : ""}`);
  if (report.auth.verifyError) console.log(`Token verify error: ${report.auth.verifyError}`);
  console.log("");
  console.log(`Wrangler installed: ${yesNo(report.wrangler.installed)}${report.wrangler.version ? ` (${report.wrangler.version})` : ""}`);
  console.log(`Wrangler logged in: ${yesNo(report.wrangler.loggedIn)}`);
  if (report.wrangler.authError) console.log(`Wrangler auth: ${report.wrangler.authError}`);
  if (!report.wrangler.installed && report.wrangler.error) console.log(`Wrangler check: ${report.wrangler.error}`);
  console.log("");
  console.log(`Account ID explicit: ${yesNo(report.account.explicit)}`);
  console.log(`Account resolved: ${yesNo(report.account.resolved)}${report.account.id ? ` (${report.account.id})` : ""}`);
  if (report.account.name) console.log(`Account name: ${report.account.name}`);
  if (report.account.visibleCount !== null) console.log(`Visible accounts: ${report.account.visibleCount}`);
  if (report.account.error) console.log(`Account check error: ${report.account.error}`);
  if (report.account.candidates?.length) {
    console.log("Account candidates:");
    for (const account of report.account.candidates) {
      console.log(`  ${account.id}  ${account.name || ""}`);
    }
  }
  console.log("");
  console.log("Next steps:");
  for (const step of report.nextSteps) {
    console.log(`- ${step}`);
  }
}

function yesNo(value) {
  return value ? "yes" : "no";
}

function firstLine(value) {
  return String(value || "").split(/\r?\n/).find((line) => line.trim())?.trim() || "";
}

function paginationParams(values) {
  const params = new URLSearchParams();
  if (values.page) params.set("page", String(values.page));
  if (values.per_page || values.limit) params.set("per_page", String(values.per_page || values.limit));
  const text = params.toString();
  return text ? `?${text}` : "";
}

function recordName(name, zoneName) {
  if (name === "@") return zoneName;
  const normalized = String(name).replace(/\.$/, "").toLowerCase();
  if (normalized.endsWith(`.${zoneName}`)) return normalized;
  return `${normalized}.${zoneName}`;
}

function registrableExtension(domain) {
  const labels = domain.split(".");
  if (labels.length < 2) return "";
  return labels.slice(1).join(".");
}

function normalizeDomain(domain) {
  return String(domain || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "").toLowerCase();
}

function parseBoolean(value, name) {
  if (value === true) return true;
  if (value === false) return false;
  const normalized = String(value).toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw usage(`--${name} must be true or false`);
}

async function readJsonFile(path) {
  const fs = await import("node:fs/promises");
  return JSON.parse(await fs.readFile(path, "utf8"));
}

function parseJsonResponse(text, url) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const wrapped = new Error(`Expected JSON from ${url}, got: ${text.slice(0, 200)}`);
    wrapped.cause = error;
    throw wrapped;
  }
}

function formatJson(data) {
  return JSON.stringify(data, null, 2);
}

function usage(message) {
  const error = new Error(message);
  error.isUsage = true;
  return error;
}
