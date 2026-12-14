import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { parseJson, toPosix } from "./t-tools-source.ts";

export type ResolvedEntry = {
  ref: string;
  path: string;
  when: string;
  origin: "source" | "override" | "append";
  overrides?: string;
};

export type ProjectConfig = {
  configPath: string;
  domains: string[];
  supportedPhases: string[];
  guides: Record<string, ResolvedEntry[]>;
  protocols: Record<string, ResolvedEntry[]>;
  guideOverrides: Record<string, string>;
  warnings: string[];
};

export type ProjectConfigFilter = {
  guideTopics?: readonly string[];
  protocolStages?: readonly string[];
};

const TOP_LEVEL_KEYS = new Set(["$schema_version", "domains", "supported_phases", "guides", "protocols", "custom"]);
const PHASE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new Error(`${label}: unknown keys ${unknown.join(", ")}.`);
  }
}

function parsePrefixedPath(
  ref: unknown,
  allowedPrefixes: readonly ("source" | "local")[],
  label: string,
): { prefix: "source" | "local"; rel: string } {
  if (typeof ref !== "string" || !ref.trim()) {
    throw new Error(`${label}: path must be a non-empty string.`);
  }
  const colon = ref.indexOf(":");
  if (colon <= 0) {
    throw new Error(`${label}: path "${ref}" must start with ${allowedPrefixes.map((p) => `${p}:`).join(" or ")}.`);
  }
  const prefix = ref.slice(0, colon);
  const rel = ref.slice(colon + 1);
  if (!allowedPrefixes.includes(prefix as "source" | "local")) {
    throw new Error(`${label}: prefix "${prefix}:" is not allowed.`);
  }
  if (!rel || rel.includes("\\")) {
    throw new Error(`${label}: relative path in "${ref}" must be non-empty and use forward slashes "/".`);
  }
  if (rel.startsWith("/") || WINDOWS_DRIVE.test(rel)) {
    throw new Error(`${label}: absolute path is forbidden in "${ref}".`);
  }
  const segments = rel.split("/");
  if (rel.includes("//") || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`${label}: path traversal or non-normalized segment is forbidden in "${ref}".`);
  }
  return { prefix: prefix as "source" | "local", rel };
}

async function resolveRefFile(
  prefix: "source" | "local",
  rel: string,
  sourceReal: string,
  projectReal: string,
  label: string,
): Promise<string> {
  const baseReal = prefix === "source" ? sourceReal : projectReal;
  const candidate = join(baseReal, ...rel.split("/"));
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${label}: target file does not exist: ${prefix}:${rel}.`);
    }
    throw error;
  }
  const relToBase = relative(baseReal, resolved);
  if (!relToBase || isAbsolute(relToBase) || relToBase === ".." ||
      relToBase.startsWith("..\\") || relToBase.startsWith("../")) {
    throw new Error(`${label}: resolved path escapes ${prefix} root: ${prefix}:${rel}.`);
  }
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`${label}: target path is not a file: ${prefix}:${rel}.`);
  }
  return toPosix(resolved);
}

type RawEntry = { path: string; when: string };

function readEntryList(value: unknown, allowedPrefixes: readonly ("source" | "local")[], label: string): RawEntry[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label}: must be an array of { path, when } objects.`);
  }
  return value.map((item, index) => {
    const entryLabel = `${label}[${index}]`;
    if (!isPlainObject(item)) {
      throw new Error(`${entryLabel}: must be an object.`);
    }
    assertAllowedKeys(item, new Set(["path", "when"]), entryLabel);
    parsePrefixedPath(item.path, allowedPrefixes, entryLabel);
    if (typeof item.when !== "string" || !item.when.trim()) {
      throw new Error(`${entryLabel}: "when" must be a non-empty string.`);
    }
    return { path: item.path as string, when: item.when.trim() };
  });
}

function readSectionMap(
  value: unknown,
  allowedPrefixes: readonly ("source" | "local")[],
  label: string,
): Record<string, RawEntry[]> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    throw new Error(`${label}: must be an object mapping topic/stage names to entry arrays.`);
  }
  const result: Record<string, RawEntry[]> = {};
  for (const [key, rawEntries] of Object.entries(value)) {
    if (!key.trim()) throw new Error(`${label}: group key must be a non-empty string.`);
    result[key] = readEntryList(rawEntries, allowedPrefixes, `${label}.${key}`);
  }
  return result;
}

/**
 * Load and validate `.agents/t-tools.json` per protocols/project-routing-contract.md.
 * Returns undefined when the project has not initialized `.agents/t-tools.json`.
 */
export async function loadProjectConfig(cwd: string, sourceRoot: string): Promise<ProjectConfig | undefined> {
  const configPath = join(cwd, ".agents", "t-tools.json");
  let rawText: string;
  try {
    rawText = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }

  const label = `Project config (${toPosix(configPath)})`;
  const data = parseJson(rawText, label);
  if (!isPlainObject(data)) {
    throw new Error(`${label}: root must be a JSON object.`);
  }
  assertAllowedKeys(data, TOP_LEVEL_KEYS, label);

  if (typeof data.$schema_version !== "number" || !Number.isInteger(data.$schema_version) || data.$schema_version !== 1) {
    throw new Error(`${label}: "$schema_version" must be integer 1.`);
  }

  if (!Array.isArray(data.domains) || !data.domains.length ||
      data.domains.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${label}: "domains" must be a non-empty array of non-empty strings.`);
  }
  const domains = data.domains.map((item: string) => item.trim());
  if (new Set(domains).size !== domains.length) {
    throw new Error(`${label}: "domains" must not contain duplicates.`);
  }

  if (!Array.isArray(data.supported_phases) || !data.supported_phases.length) {
    throw new Error(`${label}: "supported_phases" must be a non-empty array of kebab-case strings.`);
  }
  const supportedPhases: string[] = [];
  const seenPhases = new Set<string>();
  for (const [index, item] of data.supported_phases.entries()) {
    if (typeof item !== "string" || !PHASE_NAME_PATTERN.test(item)) {
      throw new Error(`${label}.supported_phases[${index}]: phase name must match ^[a-z][a-z0-9-]*$.`);
    }
    if (seenPhases.has(item)) {
      throw new Error(`${label}.supported_phases[${index}]: duplicate phase name "${item}".`);
    }
    seenPhases.add(item);
    supportedPhases.push(item);
  }

  const rawGuides = readSectionMap(data.guides, ["source"], `${label}.guides`);
  const rawProtocols = readSectionMap(data.protocols, ["source"], `${label}.protocols`);

  const rawOverrides: Record<string, string> = {};
  let rawGuidesAppend: Record<string, RawEntry[]> = {};
  let rawProtocolsAppend: Record<string, RawEntry[]> = {};

  if (data.custom !== undefined) {
    if (!isPlainObject(data.custom)) {
      throw new Error(`${label}.custom: must be an object.`);
    }
    assertAllowedKeys(data.custom, new Set(["guides", "protocols"]), `${label}.custom`);

    if (data.custom.guides !== undefined) {
      if (!isPlainObject(data.custom.guides)) {
        throw new Error(`${label}.custom.guides: must be an object.`);
      }
      assertAllowedKeys(data.custom.guides, new Set(["overrides", "append"]), `${label}.custom.guides`);
      if (data.custom.guides.overrides !== undefined) {
        if (!isPlainObject(data.custom.guides.overrides)) {
          throw new Error(`${label}.custom.guides.overrides: must be an object mapping source: to local: paths.`);
        }
        for (const [srcRef, localRef] of Object.entries(data.custom.guides.overrides)) {
          parsePrefixedPath(srcRef, ["source"], `${label}.custom.guides.overrides key`);
          parsePrefixedPath(localRef, ["local"], `${label}.custom.guides.overrides[${JSON.stringify(srcRef)}]`);
          rawOverrides[srcRef] = localRef as string;
        }
      }
      rawGuidesAppend = readSectionMap(data.custom.guides.append, ["source", "local"], `${label}.custom.guides.append`);
    }

    if (data.custom.protocols !== undefined) {
      if (!isPlainObject(data.custom.protocols)) {
        throw new Error(`${label}.custom.protocols: must be an object.`);
      }
      if (Object.hasOwn(data.custom.protocols, "overrides")) {
        throw new Error(
          `${label}: custom.protocols.overrides is forbidden by protocols/project-routing-contract.md; use custom.protocols.append instead.`,
        );
      }
      assertAllowedKeys(data.custom.protocols, new Set(["append"]), `${label}.custom.protocols`);
      rawProtocolsAppend = readSectionMap(data.custom.protocols.append, ["source", "local"], `${label}.custom.protocols.append`);
    }
  }

  const [sourceReal, projectReal] = await Promise.all([realpath(sourceRoot), realpath(cwd)]);

  const guideOverrides: Record<string, string> = {};
  for (const [srcRef, localRef] of Object.entries(rawOverrides)) {
    const parsedLocal = parsePrefixedPath(localRef, ["local"], `${label}.custom.guides.overrides[${JSON.stringify(srcRef)}]`);
    guideOverrides[srcRef] = await resolveRefFile(
      parsedLocal.prefix, parsedLocal.rel, sourceReal, projectReal,
      `${label}.custom.guides.overrides[${JSON.stringify(srcRef)}]`,
    );
  }

  const matchedOverrides = new Set<string>();
  const guides: Record<string, ResolvedEntry[]> = {};
  const guideTopics = new Set([...Object.keys(rawGuides), ...Object.keys(rawGuidesAppend)]);
  for (const topic of guideTopics) {
    const entries: ResolvedEntry[] = [];
    for (const entry of rawGuides[topic] ?? []) {
      const overridePath = guideOverrides[entry.path];
      if (overridePath) {
        matchedOverrides.add(entry.path);
        entries.push({
          ref: rawOverrides[entry.path],
          path: overridePath,
          when: entry.when,
          origin: "override",
          overrides: entry.path,
        });
      } else {
        const parsed = parsePrefixedPath(entry.path, ["source"], `${label}.guides.${topic}`);
        const resolvedPath = await resolveRefFile(parsed.prefix, parsed.rel, sourceReal, projectReal, `${label}.guides.${topic}`);
        entries.push({ ref: entry.path, path: resolvedPath, when: entry.when, origin: "source" });
      }
    }
    for (const entry of rawGuidesAppend[topic] ?? []) {
      const parsed = parsePrefixedPath(entry.path, ["source", "local"], `${label}.custom.guides.append.${topic}`);
      const resolvedPath = await resolveRefFile(parsed.prefix, parsed.rel, sourceReal, projectReal, `${label}.custom.guides.append.${topic}`);
      entries.push({ ref: entry.path, path: resolvedPath, when: entry.when, origin: "append" });
    }
    guides[topic] = entries;
  }

  const warnings: string[] = [];
  for (const srcRef of Object.keys(rawOverrides)) {
    if (!matchedOverrides.has(srcRef)) {
      warnings.push(`custom.guides.overrides key "${srcRef}" does not match any entry in guides.`);
    }
  }

  const protocols: Record<string, ResolvedEntry[]> = {};
  const protocolStages = new Set([...Object.keys(rawProtocols), ...Object.keys(rawProtocolsAppend)]);
  for (const stage of protocolStages) {
    const entries: ResolvedEntry[] = [];
    for (const entry of rawProtocols[stage] ?? []) {
      const parsed = parsePrefixedPath(entry.path, ["source"], `${label}.protocols.${stage}`);
      const resolvedPath = await resolveRefFile(parsed.prefix, parsed.rel, sourceReal, projectReal, `${label}.protocols.${stage}`);
      entries.push({ ref: entry.path, path: resolvedPath, when: entry.when, origin: "source" });
    }
    for (const entry of rawProtocolsAppend[stage] ?? []) {
      const parsed = parsePrefixedPath(entry.path, ["source", "local"], `${label}.custom.protocols.append.${stage}`);
      const resolvedPath = await resolveRefFile(parsed.prefix, parsed.rel, sourceReal, projectReal, `${label}.custom.protocols.append.${stage}`);
      entries.push({ ref: entry.path, path: resolvedPath, when: entry.when, origin: "append" });
    }
    protocols[stage] = entries;
  }

  return {
    configPath: toPosix(configPath),
    domains,
    supportedPhases,
    guides,
    protocols,
    guideOverrides,
    warnings,
  };
}

/**
 * Render concise project routing instructions for skill, workflow stage, or worker prompts.
 */
export function formatProjectConfigPrompt(config: ProjectConfig, filter?: ProjectConfigFilter): string {
  const lines = [
    `Project routing config is active at ".agents/t-tools.json" (domains: ${config.domains.join(", ")}; supported_phases: ${config.supportedPhases.join(", ")}). Follow its guide/protocol mapping instead of assuming unrelated stacks; resolve source: under \${CLAUDE_PLUGIN_ROOT} and local: under the project root.`,
  ];

  const overrideEntries = Object.entries(config.guideOverrides);
  if (overrideEntries.length) {
    lines.push("Active local guide overrides (read the local file instead of the overridden source guide):");
    for (const [srcRef, localPath] of overrideEntries) {
      lines.push(`- ${srcRef} -> ${JSON.stringify(localPath)}`);
    }
  }

  if (filter) {
    const selectedGuideTopics = filter.guideTopics
      ? Object.keys(config.guides).filter((topic) =>
        filter.guideTopics!.includes(topic) || config.guides[topic].some((entry) => entry.origin !== "source"))
      : Object.keys(config.guides);
    if (selectedGuideTopics.length) {
      lines.push("Applicable mapped guides for this context:");
      for (const topic of selectedGuideTopics) {
        for (const entry of config.guides[topic]) {
          const tag = entry.origin === "source" ? "" : ` [${entry.origin}]`;
          lines.push(`- [${topic}]${tag} ${JSON.stringify(entry.path)} (${entry.when})`);
        }
      }
    }

    const selectedProtocolStages = filter.protocolStages
      ? Object.keys(config.protocols).filter((stage) =>
        filter.protocolStages!.includes(stage) || config.protocols[stage].some((entry) => entry.origin === "append"))
      : Object.keys(config.protocols);
    if (selectedProtocolStages.length) {
      lines.push("Applicable mapped protocols for this context (appended local rules supplement, never override, shared protocols):");
      for (const stage of selectedProtocolStages) {
        for (const entry of config.protocols[stage]) {
          const tag = entry.origin === "source" ? "" : ` [${entry.origin}]`;
          lines.push(`- [${stage}]${tag} ${JSON.stringify(entry.path)} (${entry.when})`);
        }
      }
    }
  } else {
    const appendedGuides = Object.entries(config.guides)
      .flatMap(([topic, entries]) => entries.filter((entry) => entry.origin === "append").map((entry) => ({ topic, entry })));
    if (appendedGuides.length) {
      lines.push("Project-appended guides:");
      for (const { topic, entry } of appendedGuides) {
        lines.push(`- [${topic}] ${JSON.stringify(entry.path)} (${entry.when})`);
      }
    }
    const appendedProtocols = Object.entries(config.protocols)
      .flatMap(([stage, entries]) => entries.filter((entry) => entry.origin === "append").map((entry) => ({ stage, entry })));
    if (appendedProtocols.length) {
      lines.push("Project-appended protocol rules (supplement shared protocols; report conflicts without silently overriding):");
      for (const { stage, entry } of appendedProtocols) {
        lines.push(`- [${stage}] ${JSON.stringify(entry.path)} (${entry.when})`);
      }
    }
  }

  return lines.join("\n");
}
