#!/usr/bin/env node
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkTachyonAccessibility, formatAccessibilityDiagnostic } from "./accessibility.js";
import { createCodePreviewReport, renderCodePreviewHtml } from "./code-preview.js";
import { generateTachyonModuleTypes, generateTemplateTypes, pagesFromRouteFiles } from "./app.js";
import {
  explainCompiledTemplate,
  formatTemplateExplanation,
  generateClientModule,
  generateServerModule,
  generateServerStreamModule,
} from "./compiler/index.js";
import type { TemplateExplanation } from "./compiler/explain.js";
import type { CompiledTemplate } from "./compiler/types.js";
import {
  generateScriptOnlyModule,
  generateSfcComponentExport,
  hasSfcComponentBinding,
  transformSfcScript,
} from "./compiler/sfc.js";
import { diagnoseTachyonSfc, diagnosticFromCompilerError, formatDiagnostic } from "./diagnostics.js";
import { scanFileRoutes } from "./router-node.js";
import { appendInlineSourceMap, createSourceMap } from "./source-map.js";
import { checkTachyonTemplateTypes, formatTemplateTypeDiagnostic } from "./template-typecheck.js";
import { err, ok, type Result } from "./result.js";

export type CliCompileOptions = {
  command: "compile";
  input: string;
  output?: string;
  target: "client" | "server" | "stream";
  reactive: boolean;
  sourcemap: boolean;
};

export type CliRoutesOptions = {
  command: "routes";
  routesDir: string;
  output?: string;
};

export type CliServerOptions = {
  command: "dev" | "preview" | "build";
  host: string;
  port: number;
};

export type CliAddPageOptions = {
  command: "add-page";
  name: string;
  routesDir: string;
  force?: boolean;
};

export type CliTypegenOptions = {
  command: "typegen";
  input: string;
  output?: string;
  module?: boolean;
  typeName?: string;
};

export type CliTypecheckOptions = {
  command: "typecheck";
  input: string;
  scopeType?: string;
};

export type CliInitOptions = {
  command: "init";
  outDir: string;
  template: "basic" | "ssr";
  force?: boolean;
};

export type CliLanguageServerOptions = {
  command: "language-server";
  transport: "stdio";
};

export type CliExplainOptions = {
  command: "explain";
  input: string;
  format: "text" | "json";
};

export type CliAccessibilityOptions = {
  command: "a11y";
  input: string;
  format: "text" | "json";
};

export type CliCodePreviewOptions = {
  command: "code-preview";
  input: string;
  output?: string;
  format: "html" | "json";
};

export type CliOptions =
  | CliCompileOptions
  | CliExplainOptions
  | CliAccessibilityOptions
  | CliCodePreviewOptions
  | CliRoutesOptions
  | CliServerOptions
  | CliAddPageOptions
  | CliTypegenOptions
  | CliTypecheckOptions
  | CliInitOptions
  | CliLanguageServerOptions;

const usage =
  "Usage: tachyon-dom <compile|explain|code-preview|a11y|routes|dev|build|preview|add|typegen|typecheck|init|language-server>. Use compile for templates, explain for runtime selection, code-preview for source and generated JavaScript, a11y for static accessibility findings, routes for file-route manifests, dev/build/preview with Vite, add for route files, typegen for template scopes, typecheck for TypeScript diagnostics, init for starters, and language-server for editor diagnostics.";

const commandUsage: Record<string, string> = {
  add: "Usage: tachyon-dom add page <name> [--routes-dir src/routes] [--force]. Existing files are preserved unless --force is explicit.",
  a11y: "Usage: tachyon-dom a11y <input> [--json]",
  build: "Usage: tachyon-dom build [--host 127.0.0.1] [--port 4173]",
  "code-preview": "Usage: tachyon-dom code-preview <input> [--out report.html] [--json]",
  compile:
    "Usage: tachyon-dom compile <input> [--target client|server|stream] [--out file] [--reactive] [--no-sourcemap]",
  dev: "Usage: tachyon-dom dev [--host 127.0.0.1] [--port 5173]",
  explain: "Usage: tachyon-dom explain <input> [--json]",
  init: "Usage: tachyon-dom init [--out dir] [--template basic|ssr] [--force]. Any conflict aborts all writes unless --force is explicit.",
  "language-server": "Usage: tachyon-dom language-server --stdio",
  preview: "Usage: tachyon-dom preview [--host 127.0.0.1] [--port 4173]",
  routes: "Usage: tachyon-dom routes <routes-dir> [--out route-manifest.json]",
  typegen: "Usage: tachyon-dom typegen <input> [--out file] [--type TemplateScope] [--module]",
  typecheck: "Usage: tachyon-dom typecheck <input> [--type ScopeType]",
};

export const isCreateEntrypoint = (entrypoint: string | undefined): boolean => {
  if (!entrypoint) {
    return false;
  }
  const name = basename(entrypoint).replace(/\.(cmd|ps1)$/i, "");
  return name === "create-tachyon-dom";
};

export const normalizeCliArgv = (argv: readonly string[], entrypoint = process.argv[1]): readonly string[] => {
  if (!isCreateEntrypoint(entrypoint)) {
    return argv;
  }
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    return ["init", "--help"];
  }
  const [outDir, ...rest] = argv;
  if (!outDir || outDir.startsWith("-")) {
    return ["init", ...argv];
  }
  return ["init", "--out", outDir, ...rest];
};

const packageVersion = async (): Promise<string> => {
  const packageUrl = new URL("../package.json", import.meta.url);
  const packagePath = packageUrl.protocol === "file:" ? packageUrl : join(process.cwd(), "package.json");
  const packageJson = JSON.parse(await readFile(packagePath, "utf8")) as {
    version?: string;
  };
  return packageJson.version ?? "0.0.0";
};

const parseCompileArgs = (input: string, rest: readonly string[]): Result<CliCompileOptions, string> => {
  if (!input) {
    return err(
      "Usage: tachyon-dom compile <input> [--target client|server|stream] [--out file] [--reactive] [--no-sourcemap]",
    );
  }
  const options: CliCompileOptions = {
    command: "compile",
    input,
    target: "client",
    reactive: false,
    sourcemap: true,
  };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--target") {
      const target = rest[++index];
      if (target !== "client" && target !== "server" && target !== "stream") {
        return err("--target must be client, server, or stream.");
      }
      options.target = target;
    } else if (arg === "--out") {
      const output = rest[++index];
      if (!output) {
        return err("--out requires a file path.");
      }
      options.output = output;
    } else if (arg === "--reactive") {
      options.reactive = true;
    } else if (arg === "--no-sourcemap") {
      options.sourcemap = false;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseExplainArgs = (input: string, rest: readonly string[]): Result<CliExplainOptions, string> => {
  if (!input) return err(commandUsage.explain as string);
  const options: CliExplainOptions = { command: "explain", input, format: "text" };
  for (const arg of rest) {
    if (arg === "--json") options.format = "json";
    else return err(`Unknown argument: ${arg}`);
  }
  return ok(options);
};

const parseAccessibilityArgs = (input: string, rest: readonly string[]): Result<CliAccessibilityOptions, string> => {
  if (!input) return err(commandUsage.a11y as string);
  const options: CliAccessibilityOptions = { command: "a11y", input, format: "text" };
  for (const arg of rest) {
    if (arg === "--json") options.format = "json";
    else return err(`Unknown argument: ${arg}`);
  }
  return ok(options);
};

const parseCodePreviewArgs = (input: string, rest: readonly string[]): Result<CliCodePreviewOptions, string> => {
  if (!input) return err(commandUsage["code-preview"] as string);
  const options: CliCodePreviewOptions = { command: "code-preview", input, format: "html" };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--json") options.format = "json";
    else if (arg === "--out") {
      const output = rest[++index];
      if (!output) return err("--out requires a file path.");
      options.output = output;
    } else return err(`Unknown argument: ${arg}`);
  }
  return ok(options);
};

const parseRoutesArgs = (routesDir: string, rest: readonly string[]): Result<CliRoutesOptions, string> => {
  if (!routesDir) {
    return err("Usage: tachyon-dom routes <routes-dir> [--out route-manifest.json]");
  }
  const options: CliRoutesOptions = { command: "routes", routesDir };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--out") {
      const output = rest[++index];
      if (!output) {
        return err("--out requires a file path.");
      }
      options.output = output;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseServerArgs = (
  command: "dev" | "preview" | "build",
  rest: readonly string[],
): Result<CliServerOptions, string> => {
  const options: CliServerOptions = { command, host: "127.0.0.1", port: command === "dev" ? 5173 : 4173 };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--host") {
      const host = rest[++index];
      if (!host) {
        return err("--host requires a value.");
      }
      options.host = host;
    } else if (arg === "--port") {
      const port = Number.parseInt(rest[++index] ?? "", 10);
      if (!Number.isFinite(port)) {
        return err("--port requires a number.");
      }
      options.port = port;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseAddArgs = (kind: string, name: string, rest: readonly string[]): Result<CliAddPageOptions, string> => {
  if (kind !== "page" || !name) {
    return err("Usage: tachyon-dom add page <name> [--routes-dir src/routes]");
  }
  const options: CliAddPageOptions = { command: "add-page", name, routesDir: "src/routes" };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--routes-dir") {
      const routesDir = rest[++index];
      if (!routesDir) {
        return err("--routes-dir requires a path.");
      }
      options.routesDir = routesDir;
    } else if (arg === "--force") {
      options.force = true;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseTypegenArgs = (input: string, rest: readonly string[]): Result<CliTypegenOptions, string> => {
  if (!input) {
    return err("Usage: tachyon-dom typegen <input> [--out file] [--type TemplateScope] [--module]");
  }
  const options: CliTypegenOptions = { command: "typegen", input, module: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--out") {
      const output = rest[++index];
      if (!output) {
        return err("--out requires a file path.");
      }
      options.output = output;
    } else if (arg === "--type") {
      const typeName = rest[++index];
      if (!typeName) {
        return err("--type requires a type name.");
      }
      options.typeName = typeName;
    } else if (arg === "--module") {
      options.module = true;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseTypecheckArgs = (input: string, rest: readonly string[]): Result<CliTypecheckOptions, string> => {
  if (!input) {
    return err("Usage: tachyon-dom typecheck <input> [--type ScopeType]");
  }
  const options: CliTypecheckOptions = { command: "typecheck", input };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--type") {
      const scopeType = rest[++index];
      if (!scopeType) return err("--type requires a TypeScript scope type.");
      options.scopeType = scopeType;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseInitArgs = (rest: readonly string[]): Result<CliInitOptions, string> => {
  const options: CliInitOptions = { command: "init", outDir: ".", template: "basic" };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--out") {
      const outDir = rest[++index];
      if (!outDir) {
        return err("--out requires a directory.");
      }
      options.outDir = outDir;
    } else if (arg === "--template") {
      const template = rest[++index];
      if (template !== "basic" && template !== "ssr") {
        return err("--template must be basic or ssr.");
      }
      options.template = template;
    } else if (arg === "--force") {
      options.force = true;
    } else {
      return err(`Unknown argument: ${arg}`);
    }
  }
  return ok(options);
};

const parseLanguageServerArgs = (rest: readonly string[]): Result<CliLanguageServerOptions, string> =>
  rest.length === 1 && rest[0] === "--stdio"
    ? ok({ command: "language-server", transport: "stdio" })
    : err("Usage: tachyon-dom language-server --stdio");

export const parseArgs = (argv: readonly string[]): Result<CliOptions, string> => {
  const [command, input, ...rest] = argv;
  if (input === "--help" || input === "-h" || input === "help") {
    return err(commandUsage[command ?? ""] ?? usage);
  }
  if (command === "compile") {
    return parseCompileArgs(input ?? "", rest);
  }
  if (command === "explain") {
    return parseExplainArgs(input ?? "", rest);
  }
  if (command === "a11y") {
    return parseAccessibilityArgs(input ?? "", rest);
  }
  if (command === "code-preview") {
    return parseCodePreviewArgs(input ?? "", rest);
  }
  if (command === "routes") {
    return parseRoutesArgs(input ?? "", rest);
  }
  if (command === "dev" || command === "preview" || command === "build") {
    return parseServerArgs(
      command,
      [input, ...rest].filter((arg): arg is string => Boolean(arg)),
    );
  }
  if (command === "add") {
    return parseAddArgs(input ?? "", rest[0] ?? "", rest.slice(1));
  }
  if (command === "typegen") {
    return parseTypegenArgs(input ?? "", rest);
  }
  if (command === "typecheck") {
    return parseTypecheckArgs(input ?? "", rest);
  }
  if (command === "init") {
    return parseInitArgs([input, ...rest].filter((arg): arg is string => Boolean(arg)));
  }
  if (command === "language-server") {
    return parseLanguageServerArgs([input, ...rest].filter((arg): arg is string => Boolean(arg)));
  }
  return err(usage);
};

const compileSfcSource = (
  source: string,
  input: string,
  target: CliCompileOptions["target"],
  reactive: boolean,
): Result<{ code: string; template?: CompiledTemplate }, string> => {
  const result = diagnoseTachyonSfc(source, { target });
  if (!result.ok) {
    return err(formatDiagnostic(result.error, input));
  }
  // Generated entries normalize an omitted scope to `{}`, which keeps every
  // setup binding; emitting the narrowed return here would only add bytes.
  const script = transformSfcScript(result.value.descriptor.script);
  if (!script.ok) {
    return err(formatDiagnostic(diagnosticFromCompilerError(source, script.error), input));
  }
  const code = result.value.scriptOnly
    ? generateScriptOnlyModule(target)
    : target === "server"
      ? generateServerModule(
          result.value.template,
          script.value.defaultScopeName ? { defaultScopeName: script.value.defaultScopeName } : {},
        )
      : target === "stream"
        ? generateServerStreamModule(
            result.value.template,
            script.value.defaultScopeName ? { defaultScopeName: script.value.defaultScopeName } : {},
          )
        : generateClientModule(result.value.template, {
            reactive,
            ...(script.value.defaultScopeName ? { defaultScopeName: script.value.defaultScopeName } : {}),
          });
  const moduleCode = `${script.value.code}${code}${result.value.scriptOnly || hasSfcComponentBinding(result.value.descriptor.script) ? "" : generateSfcComponentExport(target)}`;
  return ok({ code: moduleCode, ...(result.value.scriptOnly ? {} : { template: result.value.template }) });
};

export const compileFile = async (options: Omit<CliCompileOptions, "command">): Promise<Result<string, string>> => {
  const source = await readFile(options.input, "utf8");
  const compiled = compileSfcSource(source, options.input, options.target, options.reactive);
  if (!compiled.ok) return compiled;
  const output = options.sourcemap
    ? appendInlineSourceMap(compiled.value.code, createSourceMap(source, options.input, options.output))
    : compiled.value.code;
  if (options.output) {
    await writeFile(options.output, output);
  }
  return ok(output);
};

/**
 * Reports the cost decisions behind a template: the runtime module each `<for>` and `<if>` compiles to and
 * why, the runtime imports of the client module, and the hydration constraints the compiler recorded.
 */
export const explainFile = async (options: Omit<CliExplainOptions, "command">): Promise<Result<string, string>> => {
  const source = await readFile(options.input, "utf8");
  const result = diagnoseTachyonSfc(source, { target: "client" });
  if (!result.ok) return err(formatDiagnostic(result.error, options.input));
  if (result.value.scriptOnly) {
    return ok(
      options.format === "json"
        ? `${JSON.stringify({ regions: [], runtimeImports: [], hydrationDiagnostics: [] })}\n`
        : "Script-only file: no template.\n",
    );
  }
  const explanation = explainCompiledTemplate(result.value.template);
  return ok(
    options.format === "json" ? `${JSON.stringify(explanation, null, 2)}\n` : formatTemplateExplanation(explanation),
  );
};

export const accessibilityFile = async (
  options: Omit<CliAccessibilityOptions, "command">,
): Promise<Result<string, string>> => {
  const source = await readFile(options.input, "utf8");
  const result = checkTachyonAccessibility(source);
  if (!result.ok) return err(formatDiagnostic(result.error, options.input));
  return ok(
    options.format === "json"
      ? `${JSON.stringify(result.value, null, 2)}\n`
      : result.value.length > 0
        ? `${result.value.map((finding) => formatAccessibilityDiagnostic(finding, options.input)).join("\n")}\n`
        : "No static accessibility findings.\n",
  );
};

export const codePreviewFile = async (
  options: Omit<CliCodePreviewOptions, "command">,
): Promise<Result<string, string>> => {
  const source = await readFile(options.input, "utf8");
  const compiled = compileSfcSource(source, options.input, "client", false);
  if (!compiled.ok) return compiled;
  const explanation: TemplateExplanation = compiled.value.template
    ? explainCompiledTemplate(compiled.value.template)
    : { regions: [], runtimeImports: [], hydrationDiagnostics: [] };
  const report = createCodePreviewReport(options.input, source, compiled.value.code, explanation);
  const output = options.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderCodePreviewHtml(report);
  if (options.output) await writeFile(options.output, output);
  return ok(output);
};

export const typecheckFile = async (options: Omit<CliTypecheckOptions, "command">): Promise<Result<string, string>> => {
  const source = await readFile(options.input, "utf8");
  const syntax = diagnoseTachyonSfc(source);
  if (!syntax.ok) return err(formatDiagnostic(syntax.error, options.input));
  const result = checkTachyonTemplateTypes(source, {
    fileName: options.input,
    ...(options.scopeType ? { scopeType: options.scopeType } : {}),
  });
  if (!result.ok) return err(result.error);
  if (result.value.length > 0) {
    return err(result.value.map((diagnostic) => formatTemplateTypeDiagnostic(diagnostic, options.input)).join("\n"));
  }
  return ok("");
};

export const buildRouteManifestFile = async (
  options: Omit<CliRoutesOptions, "command">,
): Promise<Result<string, string>> => {
  const manifest = await scanFileRoutes(options.routesDir);
  const output = `${JSON.stringify(manifest, null, 2)}\n`;
  if (options.output) {
    await writeFile(options.output, output);
  }
  return ok(output);
};

const titleCase = (value: string): string =>
  value
    .split(/[-_/\s]+/)
    .filter(Boolean)
    .map((part) => part.replace(/^\[\.\.\.(.+)]$/, "$1").replace(/^\[(.+)]$/, "$1"))
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");

const generatedRoutesMarker = "// Generated by tachyon-dom. Do not edit by hand.";

const routeRegistrySource = (files: readonly string[], routesDir: string, registryFile: string): string => {
  const pages = pagesFromRouteFiles(files, { rootDir: routesDir }).sort((left, right) =>
    left.path.localeCompare(right.path),
  );
  const imports = pages.map((page, index) => {
    const specifier = relative(dirname(registryFile), page.file).replaceAll("\\", "/");
    return `import routeSource${index} from ${JSON.stringify(`${specifier.startsWith(".") ? specifier : `./${specifier}`}?raw`)};`;
  });
  const entries = pages.map(
    (page, index) =>
      `  { assetPrefix: ${JSON.stringify(page.assetPrefix)}, fileName: ${JSON.stringify(page.fileName)}, path: ${JSON.stringify(page.path)}, template: routeSource${index} },`,
  );
  return `${generatedRoutesMarker}\n${imports.join("\n")}\n\nexport const pages = [\n${entries.join("\n")}\n] as const;\n`;
};

const pageSource = (title: string): string => `<script lang="ts">
export const scope = () => ({
  title: ${JSON.stringify(title)},
});
</script>
<section>
  <h1>{title}</h1>
</section>
`;

export const addPageFiles = async (options: Omit<CliAddPageOptions, "command">): Promise<Result<string, string>> => {
  const normalized = options.name.replace(/^\/+|\/+$/g, "");
  const segments = normalized.split("/");
  if (
    !normalized ||
    normalized.includes("\\") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    return err("Page name must be a route-local path without '..'.");
  }
  const targetDir = join(options.routesDir, normalized);
  const title = titleCase(normalized);
  const routeUrl = `/${normalized
    .split("/")
    .map((segment) =>
      segment.startsWith("[...") && segment.endsWith("]")
        ? `*${segment.slice(4, -1)}`
        : segment.startsWith("[") && segment.endsWith("]")
          ? `:${segment.slice(1, -1)}`
          : segment,
    )
    .join("/")}/`;
  const pageFile = join(targetDir, "page.td");
  const declarationFile = `${pageFile}.d.ts`;
  const registryFile = join(dirname(options.routesDir), "routes.generated.ts");
  let overwriting = false;
  let overwritingDeclarations = false;
  let overwritingRegistry = false;
  try {
    await access(pageFile);
    overwriting = true;
  } catch {
    // The target does not exist yet.
  }
  try {
    await access(declarationFile);
    overwritingDeclarations = true;
  } catch {
    // The declaration does not exist yet.
  }
  if (!options.force && (overwriting || overwritingDeclarations)) {
    const conflicts = [
      overwriting ? pageFile : undefined,
      overwritingDeclarations ? declarationFile : undefined,
    ].filter((file): file is string => file !== undefined);
    return err(`Refusing to overwrite existing page files:\n${conflicts.join("\n")}`);
  }
  try {
    const registry = await readFile(registryFile, "utf8");
    overwritingRegistry = true;
    if (!registry.startsWith(generatedRoutesMarker) && !options.force) {
      return err(`Refusing to replace non-generated route registry: ${registryFile}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const source = pageSource(title);
  const declarations = generateTachyonModuleTypes(source);
  if (!declarations.ok) return declarations;
  let existingRoutes: Awaited<ReturnType<typeof scanFileRoutes>> = [];
  try {
    existingRoutes = await scanFileRoutes(options.routesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const routeFiles = existingRoutes
    .filter((route) => route.kind === "template" && route.file !== pageFile)
    .map((route) => route.file);
  routeFiles.push(pageFile);
  await mkdir(targetDir, { recursive: true });
  await writeFile(pageFile, source);
  await writeFile(declarationFile, declarations.value);
  await writeFile(registryFile, routeRegistrySource(routeFiles, options.routesDir, registryFile));
  return ok(
    [
      overwriting ? `Overwrote ${pageFile}.` : `Created ${pageFile}.`,
      `Route URL: ${routeUrl}`,
      "Edit the generated page.td to define the route markup and scope.",
      overwritingDeclarations ? `Overwrote ${declarationFile}.` : `Generated declarations: ${declarationFile}`,
      overwritingRegistry ? `Updated route registry: ${registryFile}` : `Generated route registry: ${registryFile}`,
    ].join("\n"),
  );
};

export const generateTemplateTypesFile = async (
  options: Omit<CliTypegenOptions, "command">,
): Promise<Result<string, string>> => {
  const source = await readFile(options.input, "utf8");
  const result =
    options.module === true
      ? generateTachyonModuleTypes(source, options.typeName ? { typeName: options.typeName } : {})
      : generateTemplateTypes(source, options.typeName ? { typeName: options.typeName } : {});
  if (!result.ok) {
    return result;
  }
  if (options.output) {
    await mkdir(dirname(options.output), { recursive: true });
    await writeFile(options.output, result.value);
  }
  return result;
};

const starterPageSource = (): string => `<script lang="ts">
export const scope = () => ({
  message: "Edit src/routes/index/page.td to start building.",
  title: "Welcome",
});
</script>
<section>
  <h1>{title}</h1>
  <p>{message}</p>
</section>
`;

const starterAppSource = (): string => `import { defineApp } from "tachyon-dom/app";
import { pages } from "./routes.generated";

export const app = defineApp({
  lang: "en",
  title: "Tachyon App",
  templateWhitespace: "condense",
  pages,
});
`;

const starterClientSource = (): string => `// Client entry for Tachyon DOM runtime code.
// Add progressive enhancements, client routing, or island hydration imports here.
`;

const starterServerSource = (): string => `import { renderAppResponse } from "tachyon-dom/app";
import { app } from "./app";

export const render = (path = "/") => renderAppResponse(app, path, { minify: true });
`;

const starterSmokeTestSource = (): string => `import { describe, expect, it } from "vitest";
import { app } from "./app";

describe("starter app", () => {
  it("renders the starter page", () => {
    expect(app.renderRoute("/")).toContain("<h1>Welcome</h1>");
  });
});
`;

const starterViteConfigSource = (): string => `import { defineConfig } from "vite";
import { loadRouteApp, tachyonApp, tachyonDom } from "tachyon-dom/vite";

const templateWhitespace = "condense" as const;
const app = await loadRouteApp({
  lang: "en",
  routesDir: "src/routes",
  title: "Tachyon App",
  templateWhitespace,
});

export default defineConfig({
  build: {
    rollupOptions: {
      input: "src/client/main.ts",
    },
  },
  plugins: [tachyonDom({ reactive: true, templateWhitespace }), tachyonApp(app, { appScript: "/src/client/main.ts" })],
});
`;

const starterTsConfigSource = (): string =>
  `${JSON.stringify(
    {
      compilerOptions: {
        exactOptionalPropertyTypes: true,
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "Bundler",
        noUncheckedIndexedAccess: true,
        skipLibCheck: false,
        strict: true,
        target: "ES2022",
        types: ["vite/client", "node", "tachyon-dom/td-modules"],
      },
      include: ["src", "vite.config.ts"],
    },
    null,
    2,
  )}\n`;

const starterGitignoreSource = (): string => `node_modules/
dist/
.vite/
coverage/
`;

const starterCiSource = (): string => `name: CI

on:
  push:
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm typecheck
      - run: pnpm test
      - run: pnpm build
`;

const starterReadmeSource = (template: CliInitOptions["template"]): string => `# Tachyon DOM Starter

Edit \`src/routes/index/page.td\` to start building. Route-local \`.td\` files are the source of truth for page markup.

Use \`src/client/main.ts\` for client-side runtime code that should be bundled by Vite. Do not put application code in \`public/client/main.js\`; reserve \`public/\` for static assets such as images, icons, manifests, and service workers.

Run:

\`\`\`sh
pnpm install
pnpm dev
pnpm typecheck
pnpm test
pnpm build
\`\`\`

Add a page with:

\`\`\`sh
tachyon-dom add page settings/profile
\`\`\`

## Route registration

\`src/routes.generated.ts\` is the generated route registry used by the app, Vite, tests, and SSR. \`tachyon-dom add page\` updates it automatically. Do not edit it by hand. Dynamic directories use \`[id]\` and catch-all directories use \`[...slug]\` across the app and server route manifest.

The Vite plugin refreshes adjacent \`.td.d.ts\` declarations during development and builds. The starter and \`add page\` create the initial declaration, so \`pnpm typecheck\` works before the first Vite run. Do not run per-file type generation manually.

Adapters are lower-level deployment APIs for Node, Workers, and Lambda composition. A standard Tachyon DOM app should keep \`.td\` templates and the Vite plugins on the main development path.

Template: \`${template}\`.
${template === "ssr" ? "\n## SSR entry\n\nThe `ssr` template includes `src/server.ts` with a small `render(path)` helper for server-side composition.\n" : ""}
`;

const starterPackageJsonSource = (version: string): string =>
  `${JSON.stringify(
    {
      scripts: {
        build: "vite build",
        dev: "vite",
        preview: "vite preview",
        test: "vitest run",
        typecheck: "tsc --noEmit",
      },
      dependencies: {
        "tachyon-dom": `^${version}`,
      },
      devDependencies: {
        "@types/node": "^24.0.3",
        "oxc-parser": "^0.136.0",
        typescript: "^5.8.3",
        vite: "^8.0.0",
        vitest: "^4.1.9",
      },
      packageManager: "pnpm@10.32.1",
      type: "module",
    },
    null,
    2,
  )}\n`;

export const createStarterFiles = async (options: Omit<CliInitOptions, "command">): Promise<Result<string, string>> => {
  const managedFiles = [
    "src/routes/index/page.td",
    "src/routes/index/page.td.d.ts",
    "src/routes.generated.ts",
    "src/app.ts",
    "src/client/main.ts",
    "src/app.test.ts",
    ...(options.template === "ssr" ? ["src/server.ts"] : []),
    "vite.config.ts",
    "tsconfig.json",
    ".gitignore",
    ".github/workflows/ci.yml",
    "README.md",
    "package.json",
  ].map((file) => join(options.outDir, file));
  const conflicts: string[] = [];
  for (const file of managedFiles) {
    try {
      await access(file);
      conflicts.push(file);
    } catch {
      // Missing targets are safe to create after the full preflight.
    }
  }
  if (conflicts.length > 0 && !options.force) {
    return err(`Refusing to overwrite existing starter files:\n${conflicts.join("\n")}`);
  }
  const version = await packageVersion();
  await mkdir(join(options.outDir, "src", "routes", "index"), { recursive: true });
  await mkdir(join(options.outDir, "src", "client"), { recursive: true });
  await mkdir(join(options.outDir, ".github", "workflows"), { recursive: true });
  const starterPageFile = join(options.outDir, "src", "routes", "index", "page.td");
  const starterRegistryFile = join(options.outDir, "src", "routes.generated.ts");
  const starterSource = starterPageSource();
  const starterDeclarations = generateTachyonModuleTypes(starterSource);
  if (!starterDeclarations.ok) return starterDeclarations;
  await writeFile(starterPageFile, starterSource);
  await writeFile(`${starterPageFile}.d.ts`, starterDeclarations.value);
  await writeFile(
    starterRegistryFile,
    routeRegistrySource([starterPageFile], join(options.outDir, "src", "routes"), starterRegistryFile),
  );
  await writeFile(join(options.outDir, "src", "app.ts"), starterAppSource());
  await writeFile(join(options.outDir, "src", "client", "main.ts"), starterClientSource());
  await writeFile(join(options.outDir, "src", "app.test.ts"), starterSmokeTestSource());
  if (options.template === "ssr") {
    await writeFile(join(options.outDir, "src", "server.ts"), starterServerSource());
  }
  await writeFile(join(options.outDir, "vite.config.ts"), starterViteConfigSource());
  await writeFile(join(options.outDir, "tsconfig.json"), starterTsConfigSource());
  await writeFile(join(options.outDir, ".gitignore"), starterGitignoreSource());
  await writeFile(join(options.outDir, ".github", "workflows", "ci.yml"), starterCiSource());
  await writeFile(join(options.outDir, "README.md"), starterReadmeSource(options.template));
  await writeFile(join(options.outDir, "package.json"), starterPackageJsonSource(version));
  return ok(
    [
      conflicts.length > 0
        ? `Overwrote Tachyon DOM starter files in ${options.outDir}.`
        : `Created Tachyon DOM starter in ${options.outDir}. Edit src/routes/index/page.td to start building.`,
      ...conflicts.map((file) => `Overwrote ${file}.`),
    ].join("\n"),
  );
};

export const serverCommandMessage = (options: CliServerOptions): string =>
  options.command === "build"
    ? "Build the tachyon-dom app with Vite."
    : options.command === "dev"
      ? `Start Vite dev server with tachyon-dom plugin on ${options.host}:${options.port}.`
      : `Start Vite preview server for the built tachyon-dom app on ${options.host}:${options.port}.`;

const startViteServer = async (options: CliServerOptions): Promise<Result<string, string>> => {
  const vite = await import("vite");
  if (options.command === "build") {
    await vite.build();
    return ok(serverCommandMessage(options));
  }
  const server =
    options.command === "dev"
      ? await vite.createServer({
          server: { host: options.host, port: options.port },
        })
      : await vite.preview({
          preview: { host: options.host, port: options.port },
        });
  if ("listen" in server && typeof server.listen === "function") {
    await server.listen();
  }
  const urls = "resolvedUrls" in server ? server.resolvedUrls?.local : undefined;
  return ok(urls?.join("\n") ?? serverCommandMessage(options));
};

export const runCli = async (
  argv: readonly string[] = process.argv.slice(2),
  entrypoint = process.argv[1],
): Promise<number> => {
  argv = normalizeCliArgv(argv, entrypoint);
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    console.log(usage);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v") {
    console.log(await packageVersion());
    return 0;
  }
  if ((argv[1] === "--help" || argv[1] === "-h" || argv[1] === "help") && commandUsage[argv[0] ?? ""]) {
    console.log(commandUsage[argv[0] ?? ""]);
    return 0;
  }
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 1;
  }
  let result: Result<string, string>;
  switch (parsed.value.command) {
    case "language-server": {
      const { startLanguageServer } = await import("./language-server.js");
      startLanguageServer();
      return 0;
    }
    case "dev":
    case "build":
    case "preview":
      result = await startViteServer(parsed.value);
      break;
    case "init":
      result = await createStarterFiles(parsed.value);
      break;
    case "add-page":
      result = await addPageFiles(parsed.value);
      break;
    case "typegen":
      result = await generateTemplateTypesFile(parsed.value);
      break;
    case "typecheck":
      result = await typecheckFile(parsed.value);
      break;
    case "compile":
      result = await compileFile(parsed.value);
      break;
    case "explain":
      result = await explainFile(parsed.value);
      break;
    case "a11y":
      result = await accessibilityFile(parsed.value);
      break;
    case "code-preview":
      result = await codePreviewFile(parsed.value);
      break;
    case "routes":
      result = await buildRouteManifestFile({
        routesDir: parsed.value.routesDir,
        ...(parsed.value.output ? { output: parsed.value.output } : {}),
      });
      break;
  }
  if (!result.ok) {
    console.error(result.error);
    return 1;
  }
  if (!("output" in parsed.value) || !parsed.value.output) {
    console.log(result.value);
  }
  return 0;
};

export const isCliEntrypoint = async (
  scriptPath: string | undefined = process.argv[1],
  moduleUrl = import.meta.url,
): Promise<boolean> => {
  if (!scriptPath) {
    return false;
  }
  try {
    return (await realpath(scriptPath)) === (await realpath(fileURLToPath(moduleUrl)));
  } catch {
    return scriptPath.endsWith("cli.js") && moduleUrl.endsWith("/cli.js");
  }
};

if (await isCliEntrypoint()) {
  process.exitCode = await runCli();
}
