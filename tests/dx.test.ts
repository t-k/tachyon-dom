import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { build as viteBuild, createServer, type Plugin } from "vite";
import {
  addPageFiles,
  accessibilityFile,
  buildRouteManifestFile,
  createStarterFiles,
  compileFile,
  codePreviewFile,
  generateTemplateTypesFile,
  isCliEntrypoint,
  normalizeCliArgv,
  parseArgs,
  runCli,
  serverCommandMessage,
  explainFile,
  typecheckFile,
} from "../src/cli";
import {
  defineApp,
  generateTachyonModuleTypes,
  generateTemplateTypes,
  pagesFromRouteFiles,
  renderAppDocument,
  renderAppResponse,
  type HtmlWhitespacePolicy,
} from "../src/app";
import { compileTemplate, generateClientModule } from "../src/compiler";
import type { TemplateWhitespacePolicy } from "../src/compiler/types";
import { diagnoseTachyonSfc, diagnoseTemplate, formatDiagnostic } from "../src/diagnostics";
import { appendInlineSourceMap, createSourceMap, shouldEmitSourceMap, type SourceMap } from "../src/source-map";
import { defineTemplate, templateScope, type TypedTemplate } from "../src/typed";
import { verifyPackageArtifacts } from "../src/package-integrity";
import { loadRouteApp, packageCloudflarePages, tachyonApp, tachyonDom, tachyonDomRoutes } from "../src/vite";
import * as viteIntegration from "../src/vite";
import { diagnosticsForTachyonDocument } from "../src/language-server";
import { renderTdForTest } from "../src/testing";
import { transformSfcScript } from "../src/compiler/sfc";

type PanelScope = {
  title: string;
  count: number;
};

const collectTypeScriptFiles = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return collectTypeScriptFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".ts") ? [entryPath] : [];
    }),
  );
  return files.flat();
};

const collectRelativeModuleSpecifiers = (sourceFile: ts.SourceFile): string[] => {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith(".")
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      const [specifier] = node.arguments;
      if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith(".")) {
        specifiers.push(specifier.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
};

type PublicMarkdownImport = {
  file: string;
  line: number;
  specifier: string;
  names: string[];
};

const collectMarkdownFiles = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return collectMarkdownFiles(entryPath);
      return entry.isFile() && entry.name.endsWith(".md") ? [entryPath] : [];
    }),
  );
  return nested.flat();
};

const collectPublicMarkdownImports = async (files: readonly string[]): Promise<PublicMarkdownImport[]> => {
  const imports: PublicMarkdownImport[] = [];
  for (const file of files) {
    const markdown = await readFile(file, "utf8");
    const fencePattern = /```(?:js|jsx|mjs|mts|ts|tsx|javascript|typescript)\s*\n([\s\S]*?)```/g;
    for (const fence of markdown.matchAll(fencePattern)) {
      const source = fence[1] ?? "";
      const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      for (const statement of sourceFile.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const specifier = statement.moduleSpecifier.text;
        if (specifier !== "tachyon-dom" && !specifier.startsWith("tachyon-dom/")) continue;
        const clause = statement.importClause;
        const names: string[] = [];
        if (clause && !clause.isTypeOnly) {
          if (clause.name) names.push("default");
          if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
            }
          }
        }
        const markdownLine = markdown.slice(0, fence.index).split("\n").length;
        const sourceLine = sourceFile.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
        imports.push({ file, line: markdownLine + sourceLine, specifier, names });
      }
    }
  }
  return imports;
};

describe("DX helpers", () => {
  it("resolves every tachyon-dom import in public Markdown", async () => {
    const manifest = JSON.parse(await readFile("package.json", "utf8")) as {
      exports: Record<string, { import?: string }>;
    };
    const markdownFiles = ["README.md", ...(await collectMarkdownFiles("docs"))];
    const imports = await collectPublicMarkdownImports(markdownFiles);

    for (const imported of imports) {
      const exportKey =
        imported.specifier === "tachyon-dom" ? "." : `.${imported.specifier.slice("tachyon-dom".length)}`;
      const target = manifest.exports[exportKey]?.import;
      expect(target, `${imported.file}:${imported.line}: ${imported.specifier} is not exported`).toBeDefined();
      if (!target) continue;
      const exports = (await import(pathToFileURL(path.resolve(target)).href)) as Record<string, unknown>;
      for (const name of imported.names) {
        expect(
          exports,
          `${imported.file}:${imported.line}: ${name} is not exported by ${imported.specifier}`,
        ).toHaveProperty(name);
      }
    }
  });

  it("keeps template and HTML tag whitespace policy types distinct", () => {
    expectTypeOf<TemplateWhitespacePolicy>().not.toEqualTypeOf<HtmlWhitespacePolicy>();
  });

  it("formats compiler diagnostics with line and column", () => {
    const result = diagnoseTemplate(`<main>\n<if></if>\n</main>`);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("Expected diagnostic.");
    }
    expect(result.error).toMatchObject({
      message: "<if> requires test={condition}.",
      line: 2,
      column: 1,
    });
    expect(formatDiagnostic(result.error, "bad.tachyon.html")).toContain(
      "bad.tachyon.html:2:1: <if> requires test={condition}.",
    );
  });

  it.each([
    ["if", `<main>\n  <p>valid</p>\n  <if></if>\n</main>`, 3, 3, 7],
    ["for", `<main>\n  <section>\n    <for each={items}></for>\n  </section>\n</main>`, 3, 5, 23],
    ["await", `<main>\n  <p>valid</p>\n  <await then="value"></await>\n</main>`, 3, 3, 23],
    ["component", `<main>\n  <section>\n    <component><p>child</p></component>\n  </section>\n</main>`, 3, 5, 16],
  ] as const)(
    "points a missing %s directive attribute at its opening tag",
    (_name, source, line, column, endColumn) => {
      const result = diagnoseTemplate(source);
      if (result.ok) throw new Error("Expected diagnostic.");

      expect(result.error).toMatchObject({ line, column, endLine: line, endColumn });
    },
  );

  it("points invalid bindings at the complete attribute range", () => {
    const result = diagnoseTemplate(`<main>\n  <input bind:value={user?.name}>\n</main>`);
    if (result.ok) throw new Error("Expected diagnostic.");

    expect(result.error).toMatchObject({
      message: "bind:value requires an assignable expression.",
      line: 2,
      column: 10,
      endLine: 2,
      endColumn: 33,
    });
  });

  it("maps semantic template ranges through preceding SFC scripts", () => {
    const result = diagnoseTachyonSfc(
      `<script>\nexport const scope = () => ({});\n</script>\n<main>\n  <if></if>\n</main>`,
    );
    if (result.ok) throw new Error("Expected diagnostic.");

    expect(result.error).toMatchObject({ line: 5, column: 3, endLine: 5, endColumn: 7 });
  });

  it("appends an inline source map with sourcesContent", () => {
    const output = appendInlineSourceMap(
      "export const value = 1;\n",
      createSourceMap("<main></main>", "view.tachyon.html"),
    );
    const encoded = output.split("base64,")[1]?.trim();
    if (!encoded) {
      throw new Error("Missing source map.");
    }
    const map = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { sourcesContent: string[] };

    expect(map.sourcesContent).toEqual(["<main></main>"]);
  });

  it.each([
    [{ command: "build", mode: "production" }, false],
    [{ command: "build", mode: "staging" }, false],
    [{ command: "build", mode: "test" }, false],
    [{ command: "build" }, false],
    [{ command: "serve", mode: "development" }, true],
    [{ command: "build", mode: "production", sourcemap: true }, true],
    [{ command: "build", mode: "production", productionSourceMap: true }, true],
    [{ command: "serve", mode: "development", sourcemap: false }, false],
    [{ command: "build", mode: "production", sourcemap: false, productionSourceMap: true }, false],
  ] as const)("resolves secure source-map defaults for %o", (context, expected) => {
    expect(shouldEmitSourceMap(context)).toBe(expected);
  });

  it("keeps template scope types available to TypeScript users", () => {
    const typed = defineTemplate<PanelScope, `<h1>{title}</h1>`>(`<h1>{title}</h1>`);
    const scoped = templateScope<PanelScope>().define(`<button>{count}</button>`);

    expect(typed satisfies TypedTemplate<PanelScope>).toEqual({ source: `<h1>{title}</h1>` });
    expect(scoped.source).toBe(`<button>{count}</button>`);

    defineApp({
      pages: [{ path: "/", fileName: "index.html", template: typed, scope: { title: "Home", count: 1 } }],
    });
    defineApp({
      pages: [
        // @ts-expect-error typed templates require a matching page scope
        { path: "/", fileName: "index.html", template: typed, scope: { count: 1 } },
      ],
    });
  });

  it("renders defineApp routes through a compiled SSR renderer", () => {
    const app = defineApp({
      pages: [
        {
          path: "/",
          fileName: "index.html",
          template: `<main><h1>{title.toUpperCase()}</h1><p>{count + 1}</p></main>`,
          scope: { title: "home", count: 1 },
        },
      ],
    });

    expect(app.renderRoute("/")).toBe(`<main><h1>HOME</h1><p>2</p></main>`);
  });

  it("applies template whitespace policy to defineApp and loadRouteApp route compilation", async () => {
    const source = `<section>\n  <p>Hello</p>\n</section>`;
    const condensed = defineApp({
      templateWhitespace: "condense",
      pages: [{ path: "/", fileName: "index.html", template: source }],
    });
    const preserved = defineApp({
      pages: [{ path: "/", fileName: "index.html", template: source }],
    });

    expect(condensed.renderRoute("/")).toBe(`<section> <p>Hello</p> </section>`);
    expect(preserved.renderRoute("/")).toBe(source);

    const directory = await mkdtemp(path.join(tmpdir(), "tachyon-template-whitespace-"));
    try {
      const routeDirectory = path.join(directory, "index");
      await mkdir(routeDirectory, { recursive: true });
      await writeFile(path.join(routeDirectory, "page.td"), source);
      const loaded = await loadRouteApp({ routesDir: directory, templateWhitespace: "condense" });
      expect(loaded.renderRoute("/")).toBe(condensed.renderRoute("/"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("marks the package as tree-shakable for bundlers", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
      sideEffects?: boolean;
      exports?: Record<string, unknown>;
    };

    expect(packageJson.sideEffects).toBe(false);
    expect(packageJson.exports).toHaveProperty("./runtime/list");
    expect(packageJson.exports).toHaveProperty("./router");
  });

  it("keeps compiler tooling out of runtime dependencies", async () => {
    const manifest = JSON.parse(await readFile("package.json", "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    for (const name of ["typescript", "oxc-parser", "vscode-languageserver", "vscode-languageserver-textdocument"]) {
      expect(manifest.dependencies?.[name], `${name} must not be a runtime dependency`).toBeUndefined();
      expect(manifest.devDependencies?.[name], `${name} must remain available to repository development`).toBeDefined();
      expect(manifest.peerDependencies?.[name], `${name} must declare its consumer-compatible range`).toBeDefined();
      expect(manifest.peerDependenciesMeta?.[name]).toEqual({ optional: true });
    }
    expect(manifest.dependencies?.parse5).toBeDefined();
  });

  it("declares npm release metadata for public package discovery", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
      description?: string;
      repository?: { type?: string; url?: string };
      keywords?: string[];
      engines?: { node?: string };
      publishConfig?: { access?: string };
    };

    expect(packageJson.description).toBe("A small TypeScript UI runtime and HTML-first compiler.");
    expect(packageJson.repository).toEqual({
      type: "git",
      url: "git+https://github.com/t-k/tachyon-dom.git",
    });
    expect(packageJson.keywords).toEqual(["compiler", "runtime", "ssr", "templates", "ui"]);
    expect(packageJson.engines?.node).toBe(">=24");
    expect(packageJson.publishConfig).toEqual({ access: "public" });

    const createPackageJson = JSON.parse(await readFile("packages/create-tachyon-dom/package.json", "utf8")) as {
      repository?: { type?: string; url?: string; directory?: string };
      publishConfig?: { access?: string };
    };
    expect(createPackageJson.repository).toEqual({
      type: "git",
      url: "git+https://github.com/t-k/tachyon-dom.git",
      directory: "packages/create-tachyon-dom",
    });
    expect(createPackageJson.publishConfig).toEqual({ access: "public" });
  });

  it("keeps example build output outside the published dist directory", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
      scripts?: Record<string, string>;
    };
    const script = packageJson.scripts?.["example:hacker-news:build"] ?? "";

    expect(script).toContain("--outdir examples/hacker-news/dist/worker");
    expect(script).not.toContain("--outdir dist/");
  });

  it("derives packaged starter tarball names from package manifests", async () => {
    const verifier = await readFile("scripts/verify-generated-starters.mjs", "utf8");

    expect(verifier).toContain("rootPackage.version");
    expect(verifier).toContain("createPackage.version");
    expect(verifier).not.toContain("tachyon-dom-0.1.1.tgz");
    expect(verifier).not.toContain("create-tachyon-dom-0.1.1.tgz");
  });

  it("documents the recommended application shape", async () => {
    const gettingStarted = await readFile("docs/getting-started.md", "utf8");
    const adapters = await readFile("docs/adapters.md", "utf8");

    expect(gettingStarted).toContain("src/routes/index/page.td");
    expect(gettingStarted).toContain("src/client/main.ts");
    expect(gettingStarted).toContain("Do not put application code in `public/client/main.js`");
    expect(adapters).toContain("## Shared Contract");
  });

  it("documents typed templates, environment validation, and release gates", async () => {
    const readme = await readFile("README.md", "utf8");
    const runtimeDocs = await readFile("docs/runtime.md", "utf8");
    const releasingDocs = await readFile("docs/releasing.md", "utf8");

    expect(runtimeDocs).toContain("tachyon-dom/typed");
    expect(runtimeDocs).toContain("tachyon-dom/env");
    expect(readme).toContain("createResource");
    expect(runtimeDocs).toContain("createErrorBoundary");
    expect(runtimeDocs).toContain("createI18n");
    expect(runtimeDocs).toContain("viewTransition");
    expect(runtimeDocs).toContain("restoreScroll");
    expect(readme).toContain("pnpm check:exports");
    expect(readme).toContain("pnpm check:size");
    expect(runtimeDocs).toContain("defineTemplate()");
    expect(runtimeDocs).toContain("readEnv()");
    expect(releasingDocs).toContain("npm publish --access public");
    expect(releasingDocs).toContain("Trusted Publisher");
    expect(releasingDocs).toContain("automatically generates provenance");
    expect(releasingDocs).toContain("directly to the release dist-tag");
    expect(releasingDocs).not.toContain("NPM_TOKEN");
    expect(releasingDocs).not.toContain("source repository is private");
  });

  it("runs package export/type and size gates in CI and release workflows", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
      scripts?: Record<string, string>;
      exports?: Record<string, { import?: string }>;
      "size-limit"?: Array<{ name?: string; path?: string; limit?: string }>;
    };
    const ci = await readFile(".github/workflows/ci.yml", "utf8");
    const release = await readFile(".github/workflows/release.yml", "utf8");
    const publisher = await readFile("scripts/publish-release-package.mjs", "utf8");
    const releaseContract = await readFile("scripts/release-contract.mjs", "utf8");
    const registryState = await readFile("scripts/npm-registry-state.mjs", "utf8");
    const publicJsExportNames = Object.entries(packageJson.exports ?? {}).flatMap(([specifier, target]) => {
      if (!target.import) {
        return [];
      }
      return specifier === "." ? ["index"] : [specifier.replace(/^\.\//, "")];
    });

    expect(packageJson.scripts?.["check:exports"]).toBe(
      "publint --strict && attw --pack --no-emoji --profile esm-only",
    );
    expect(packageJson.scripts?.["check:size"]).toBe("size-limit");
    expect(packageJson.scripts?.["check:browser-entry"]).toBe("node scripts/verify-browser-entry.mjs");
    expect(packageJson.scripts?.["check:browser-feature-budgets"]).toBe(
      "node scripts/verify-browser-feature-budgets.mjs",
    );
    expect(packageJson.scripts?.["check:client-bundle-attribution"]).toBe("node scripts/client-bundle-attribution.mjs");
    expect(packageJson.scripts?.["check:template-types"]).toBe("node scripts/verify-template-typecheck.mjs");
    expect(packageJson["size-limit"]?.map((entry) => entry.name)).toEqual(publicJsExportNames);
    expect(packageJson["size-limit"]?.some((entry) => entry.name === "td-modules")).toBe(false);
    expect(ci).toContain("workflow_dispatch");
    expect(ci).toContain("pnpm check:exports");
    expect(ci).toContain("pnpm check:size");
    expect(ci).toContain("pnpm check:browser-entry");
    expect(ci).toContain("pnpm check:browser-feature-budgets");
    expect(ci).toContain("pnpm check:client-bundle-attribution");
    expect(ci).toContain("pnpm check:template-types");
    expect(ci).toContain("pnpm verify:clean-consumer");
    expect(ci).toContain("pnpm verify:whitespace-types");
    expect(ci).toContain("github.event_name == 'workflow_dispatch'");
    expect(ci).toContain("pnpm bench:local:smoke");
    expect(release).toContain("tags:");
    for (const command of [
      "pnpm verify:starters",
      "pnpm check:browser-entry",
      "pnpm check:browser-feature-budgets",
      "pnpm check:client-bundle-attribution",
      "pnpm check:quick-example-size",
      "pnpm verify:whitespace-types",
    ]) {
      expect(ci).toContain(command);
    }
    expect(release).toContain("node scripts/publish-release-package.mjs --artifact-dir release-artifacts");
    expect(release).toContain("--package root");
    expect(release).toContain("--package create");
    expect(release).toContain("id-token: write");
    expect(release).not.toContain("finalize-release-tags.mjs");
    expect(release).not.toContain("NPM_TOKEN");
    expect(releaseContract).not.toContain('"--provenance"');
    expect(publisher).toMatch(/"publish",\s*entry\.filename,\s*"--access",\s*"public",\s*"--tag",\s*verified\.npmTag/);
    expect(publisher).not.toContain("stagingTagFor");
    expect(publisher).toContain("if (confirmed.integrity !== entry.integrity) throw error");
    const artifactReverification = publisher.indexOf("const reverified = await verifyReleaseArtifacts");
    const registryRecheck = publisher.indexOf(
      "const confirmedRegistry = await readRegistryState",
      artifactReverification,
    );
    const npmPublish = publisher.indexOf("output = await execFile(", artifactReverification);
    expect(artifactReverification).toBeGreaterThan(-1);
    expect(registryRecheck).toBeGreaterThan(artifactReverification);
    expect(registryRecheck).toBeLessThan(npmPublish);
    expect(registryState).not.toContain("stagingTagFor");
    expect(registryState).not.toContain("decideOwnedTagMutation");
    await expect(readFile("scripts/finalize-release-tags.mjs", "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("pins CI actions and limits the job to repository reads", async () => {
    const workflow = await readFile(".github/workflows/ci.yml", "utf8");
    const actionReferences = Array.from(workflow.matchAll(/uses:\s+([^\s#]+)/g), (match) => match[1]);

    expect(actionReferences.length).toBeGreaterThan(0);
    expect(
      actionReferences.every(
        (reference) => reference === "./.github/workflows/ci.yml" || /@[0-9a-f]{40}$/.test(reference ?? ""),
      ),
    ).toBe(true);
    expect(workflow).toContain("permissions: {}\n");
    expect(workflow).toMatch(/test:\n[\s\S]+?permissions:\n\s+contents: read\n\s+steps:/);
  });

  // A size baseline drifting by a few bytes used to stop the single CI job before the tests it was queued in
  // front of ever ran, so the run reported nothing about them. Each gate is its own job now, and no job waits
  // for another.
  it("reports proofs, tests, browser tests, and bundle sizes as jobs that cannot mask each other", async () => {
    const workflow = await readFile(".github/workflows/ci.yml", "utf8");
    const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
    const jobNames = Array.from(jobs.matchAll(/^ {2}([a-z][a-z-]*):$/gm), (match) => match[1] as string);
    const jobBody = (name: string) => {
      const start = jobs.indexOf(`\n  ${name}:\n`);
      const next = jobNames.map((other) => jobs.indexOf(`\n  ${other}:\n`)).filter((index) => index > start);
      return jobs.slice(start, next.length > 0 ? Math.min(...next) : jobs.length);
    };
    const runsIn = (name: string, command: string) => `${jobBody(name)}\n`.includes(`\n      - run: ${command}\n`);

    expect(jobNames).toEqual(["verify", "lean", "test", "browser", "sizes", "benchmark"]);
    expect(workflow).not.toContain("needs:");
    expect(jobBody("lean")).toContain('lake-package-directory: formal');
    expect(jobBody("lean")).toContain('build: "true"');
    expect(runsIn("test", "pnpm test")).toBe(true);
    expect(runsIn("browser", "pnpm test:browser")).toBe(true);
    expect(runsIn("sizes", "pnpm check:quick-example-size")).toBe(true);
    expect(runsIn("sizes", "pnpm check:client-bundle-attribution")).toBe(true);
    expect(runsIn("benchmark", "pnpm bench:local:smoke")).toBe(true);
    // The gates that used to sit in front of the tests do not run in their job any more.
    expect(runsIn("test", "pnpm check:quick-example-size")).toBe(false);
    expect(runsIn("test", "pnpm test:browser")).toBe(false);
    expect(runsIn("sizes", "pnpm test")).toBe(false);
  });

  // `leanchecker` replays every module that starts with the given name at once, and 4.36.0 can crash while it does
  // (leanprover/lean4#17082). The job starts one process per module file, so the root module may only import them:
  // a declaration of its own, or a module in a subdirectory, would never be replayed.
  it("replays every proof module through the kernel in its own process", async () => {
    const workflow = await readFile(".github/workflows/ci.yml", "utf8");
    const modules = (await readdir("formal/TachyonDom")).map((name) => name.replace(/\.lean$/, "")).sort();
    const root = (await readFile("formal/TachyonDom.lean", "utf8")).trim().split("\n");

    expect(workflow).toContain(`      - working-directory: formal
        run: |
          for file in TachyonDom/*.lean; do
            lake env leanchecker "TachyonDom.$(basename "$file" .lean)"
          done
`);
    expect(root).toEqual(modules.map((name) => `import TachyonDom.${name}`));
  });

  // Splitting the jobs moved each browser install next to the tests that obviously needed one, and left
  // `verify:starters` - which drives the generated starter through Chromium - in a job with none.
  it("installs a browser in every CI job that launches one", async () => {
    const workflow = await readFile(".github/workflows/ci.yml", "utf8");
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string> };
    const launchers = async (directory: string, extension: string) => {
      const names = (await readdir(directory)).filter((name) => name.endsWith(extension));
      const sources = await Promise.all(
        names.map(async (name) => [name, await readFile(path.join(directory, name), "utf8")] as const),
      );
      return sources.filter(([, source]) => source.includes(`from "playwright"`)).map(([name]) => name);
    };
    const browserScripts = await launchers("scripts", ".mjs");
    const browserTests = await launchers("tests", ".test.ts");
    expect(browserScripts.length).toBeGreaterThan(0);
    expect(browserTests.length).toBeGreaterThan(0);

    const browserCommands = [
      ...Object.entries(packageJson.scripts)
        .filter(([, command]) => browserScripts.some((file) => command.includes(file)))
        .map(([name]) => `pnpm ${name}`),
      // The suites that drive a browser from a test file, and the local comparison run.
      "pnpm test",
      "pnpm test:browser",
      "pnpm bench:local:smoke",
    ];

    const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
    const jobNames = Array.from(jobs.matchAll(/^ {2}([a-z][a-z-]*):$/gm), (match) => match[1] as string);
    const jobBody = (name: string) => {
      const start = jobs.indexOf(`\n  ${name}:\n`);
      const next = jobNames.map((other) => jobs.indexOf(`\n  ${other}:\n`)).filter((index) => index > start);
      return jobs.slice(start, next.length > 0 ? Math.min(...next) : jobs.length);
    };

    for (const name of jobNames) {
      const body = `${jobBody(name)}\n`;
      const launched = browserCommands.filter((command) => body.includes(`\n      - run: ${command}\n`));
      if (launched.length === 0) continue;
      expect([name, launched, body.includes("playwright install")]).toEqual([name, launched, true]);
    }
  });

  it("pins release actions and keeps verification read-only", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const actionReferences = Array.from(workflow.matchAll(/uses:\s+([^\s#]+)/g), (match) => match[1]);
    const verifyJob = workflow.slice(workflow.indexOf("  verify:"), workflow.indexOf("  publish:"));

    expect(actionReferences.length).toBeGreaterThan(0);
    expect(
      actionReferences.every(
        (reference) => reference === "./.github/workflows/ci.yml" || /@[0-9a-f]{40}$/.test(reference ?? ""),
      ),
    ).toBe(true);
    expect(verifyJob).toMatch(/permissions:\n\s+contents: read\n\s+steps:/);
    expect(verifyJob).not.toContain("contents: write");
    expect(verifyJob).not.toContain("id-token: write");
  });

  it("keeps the package root browser-safe and the request-scoped SSR example escaped", async () => {
    const indexSource = await readFile("src/index.ts", "utf8");
    const sfcSource = await readFile("src/compiler/sfc.ts", "utf8");
    const readme = await readFile("README.md", "utf8");
    const appViteDocs = await readFile("docs/app-vite.md", "utf8");

    expect(indexSource).not.toMatch(/\.\/app\.js|\.\/compiler\/|\.\/server\//);
    expect(sfcSource).toContain('compileTachyonSfc: "tachyon-dom/compiler"');
    expect(sfcSource).toContain('renderToReadableStream: "tachyon-dom/server/stream"');
    expect(appViteDocs).toContain('import { attr, html } from "tachyon-dom/server/html";');
    expect(appViteDocs).toContain("const body = html`");
    expect(appViteDocs).toContain('${attr("src", clientScript ?? "")}');
    expect(appViteDocs).toContain("new Response(String(body)");
    expect(appViteDocs).not.toContain("new Response(`<main>Hello ${user}</main><script");
    expect(readme).toContain("Events are attached once per created target");
  });

  it("documents the raw-text interpolation security contract", async () => {
    const syntax = await readFile("docs/syntax-spec.md", "utf8");

    expect(syntax).toContain("Expressions inside `script` and `style` are rejected");
    expect(syntax).toContain("serializeHydrationState(id, state)");
    expect(syntax).toContain("`textarea` and `title` remain RCDATA");
  });

  it("documents the trusted forwarded protocol contract", async () => {
    const adapters = await readFile("docs/adapters.md", "utf8");

    expect(adapters).toContain("exactly one `http` or `https` value");
    expect(adapters).toContain("Missing, invalid, and comma-separated values return `400 Bad Request`");
    expect(adapters).toContain("A configured `origin` takes precedence over forwarded protocol metadata");
  });

  it("documents contextual escaping for the server HTML helper", async () => {
    const security = await readFile("docs/security.md", "utf8");

    expect(security).toContain("Quote the complete attribute value when a template contains a prefix or suffix");
    expect(security).toContain("Direct `name=${value}` interpolation is quoted automatically");
    expect(security).toContain("`rawHtml()` is accepted only in text context");
  });

  it("documents the shared dangerous attribute policy", async () => {
    const security = await readFile("docs/security.md", "utf8");

    expect(security).toContain("Native `on*`, `srcdoc`, `innerhtml`, and `outerhtml` attributes are rejected");
    expect(security).toContain("Use `on:event={handler}` for compiler-managed event listeners");
    expect(security).toContain("compiler, client runtime, and direct server HTML helpers");
  });

  it("documents contextual URL safety and origin semantics", async () => {
    const security = await readFile("docs/security.md", "utf8");

    expect(security).toContain("sanitizeUrlAttribute(context)");
    expect(security).toContain("document-navigation`, `subresource`, or `form-submission`");
    expect(security).toContain("Omitting `allowedOrigins` accepts HTTP(S) origins");
    expect(security).toContain("Passing an empty `allowedOrigins` array rejects absolute HTTP(S) URLs");
    expect(security).toContain("HTML escaping does not make an active URL scheme safe");
  });

  it("documents secure session cookie option merging and prefix constraints", async () => {
    const routing = await readFile("docs/routing.md", "utf8");

    expect(routing).toContain("Partial cookie options are merged with these secure defaults");
    expect(routing).toContain("`__Host-` requires `Secure`, `Path=/`, and no `Domain`");
    expect(routing).toContain("Use a prefix-free cookie name when explicitly setting `secure: false`");
  });

  it("documents byte-preserving native middleware responses", async () => {
    const routing = await readFile("docs/routing.md", "utf8");

    expect(routing).toContain("Native `Response` bodies remain byte-for-byte unchanged");
    expect(routing).toContain("does not decode binary bodies through text");
    expect(routing).toContain("Workers, Node, and Lambda adapters");
  });

  it("uses Node ESM-compatible relative module specifiers in emitted source files", async () => {
    const files = await collectTypeScriptFiles(path.join(process.cwd(), "src"));
    const extensionlessSpecifiers: string[] = [];

    for (const file of files) {
      const source = await readFile(file, "utf8");
      const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      for (const specifier of collectRelativeModuleSpecifiers(sourceFile)) {
        if (!path.extname(specifier)) {
          extensionlessSpecifiers.push(`${path.relative(process.cwd(), file)} -> ${specifier}`);
        }
      }
    }

    expect(extensionlessSpecifiers).toEqual([]);
  });

  it("compiles template files through the CLI helper", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-"));
    try {
      const input = path.join(dir, "view.td");
      const output = path.join(dir, "view.js");
      await writeFile(input, `<main>{title}</main>`);

      const result = await compileFile({ input, output, target: "client", reactive: false, sourcemap: true });

      expect(result.ok).toBe(true);
      expect(await readFile(output, "utf8")).toContain(`export const templateHtml = "<main> </main>";`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compiles .td files with colocated script logic through the CLI helper", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-"));
    try {
      const input = path.join(dir, "counter.td");
      const output = path.join(dir, "counter.js");
      await writeFile(
        input,
        `<script>
export const pageTitle = "Counter";
export default () => ({
  count: 1,
  increment: () => undefined,
});
</script>
<button on:click={increment}>{count}</button>`,
      );

      const result = await compileFile({ input, output, target: "client", reactive: true, sourcemap: false });

      expect(result.ok).toBe(true);
      const code = await readFile(output, "utf8");
      expect(code).toContain(`export const pageTitle = "Counter";`);
      expect(code).toContain(`const __tachyonSfcDefaultScope = () => ({`);
      expect(code).toContain(`export { __tachyonSfcDefaultScope as default };`);
      expect(code).toContain(`const scope = __tachyonCreateScope(inputScope);`);
      expect(code).toContain(`export const templateHtml = "<button> </button>";`);
      expect(code).toContain(`scope.increment`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses named SFC scope exports as the page scope factory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-scope-"));
    try {
      const input = path.join(dir, "counter.td");
      const output = path.join(dir, "counter.js");
      await writeFile(
        input,
        `<script>
export const scope = () => ({
  count: 1,
  increment: () => undefined,
});
</script>
<button on:click={increment}>{count}</button>`,
      );

      const result = await compileFile({ input, output, target: "client", reactive: true, sourcemap: false });

      expect(result.ok).toBe(true);
      const code = await readFile(output, "utf8");
      expect(code).toContain(`export const scope = () => ({`);
      expect(code).toContain(`const __tachyonSfcScope = scope;`);
      expect(code).toContain(`typeof __tachyonSfcScope === "function"`);
      expect(code).toContain(`cleanups.push(__tachyonDelegate(root, "click", [], scope.increment));`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compiles script-only .td modules without requiring a template root", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-script-only-"));
    try {
      const input = path.join(dir, "app.td");
      const output = path.join(dir, "app.js");
      await writeFile(
        input,
        `<script>
export const createMessage = (name) => "Hello " + name;
</script>`,
      );

      const result = await compileFile({ input, output, target: "client", reactive: true, sourcemap: false });

      expect(result.ok).toBe(true);
      const code = await readFile(output, "utf8");
      expect(code).toContain(`export const createMessage = (name) => "Hello " + name;`);
      expect(code).toContain(`export const templateHtml = "";`);
      expect(code).toContain(`export const bind = () => undefined;`);
      expect(code).not.toContain(`tachyon-dom/runtime/`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compiles TypeScript SFC scripts and preserves typed module declarations", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-ts-"));
    try {
      const input = path.join(dir, "app.td");
      const output = path.join(dir, "app.js");
      const types = path.join(dir, "app.td.d.ts");
      await writeFile(
        input,
        `<script lang="ts">
export type AppState = { count: number };
export const mount = (root: HTMLElement, state: AppState): void => {
  root.textContent = String(state.count);
};
export const scope = (input: Partial<AppState> = {}) => ({
  count: input.count ?? 1,
});
</script>
<button>{count}</button>`,
      );

      const compiled = await compileFile({ input, output, target: "client", reactive: true, sourcemap: false });
      const generatedTypes = await generateTemplateTypesFile({
        input,
        module: true,
        output: types,
        typeName: "AppTemplateScope",
      });

      expect(compiled.ok).toBe(true);
      const code = await readFile(output, "utf8");
      expect(code).toContain(`export const mount = (root, state) => {`);
      expect(code).toContain(`export const scope = (input = {}) => ({`);
      expect(code).not.toContain(`AppState`);

      expect(generatedTypes.ok).toBe(true);
      const dts = await readFile(types, "utf8");
      expect(dts).toContain(`export type AppState = {`);
      expect(dts).toContain(`export declare const mount:`);
      expect(dts).toContain(`export type AppTemplateScope = __TachyonAssertScope<ReturnType<typeof scope>>;`);
      expect(dts).toContain(`export declare const bind:`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves template scripts after a leading SFC setup block", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-template-script-"));
    try {
      const input = path.join(dir, "page.td");
      const output = path.join(dir, "page.js");
      await writeFile(
        input,
        `<!-- leading -->
<script>export const scope = () => ({ title: "Page" });</script>
<main><script type="application/ld+json">[]</script><h1>{title}</h1></main>`,
      );

      const result = await compileFile({ input, output, target: "server", reactive: false, sourcemap: false });

      expect(result.ok).toBe(true);
      const code = await readFile(output, "utf8");
      expect(code).toContain('type=\\"application/ld+json\\"');
      expect(code).toContain(`[]`);
      expect(code).toContain(`export const scope = () => ({ title: "Page" })`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([`<main><script src="/client.js"></script></main>`, `<script type="application/ld+json">[]</script>`])(
    "keeps a non-component script in the template: %s",
    async (source) => {
      const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-nested-script-"));
      try {
        const input = path.join(dir, "page.td");
        const output = path.join(dir, "page.js");
        await writeFile(input, source);

        const result = await compileFile({ input, output, target: "server", reactive: false, sourcemap: false });

        expect(result.ok).toBe(true);
        const code = await readFile(output, "utf8");
        expect(code).toContain("<script");
        expect(code).toContain(source.includes("client.js") ? "/client.js" : "application/ld+json");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("reports invalid plain JavaScript in a leading SFC script", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-invalid-js-"));
    try {
      const input = path.join(dir, "page.td");
      await writeFile(input, `<script>\nconst broken = ;\n</script>\n<main>Page</main>`);

      const result = await compileFile({ input, target: "server", reactive: false, sourcemap: false });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected JavaScript diagnostic.");
      expect(result.error).toContain(":2:16: Expression expected.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compiles resolve-order stream await fragments without error", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-stream-await-resolve-"));
    try {
      const input = path.join(dir, "page.td");
      await writeFile(input, `<main>\n  <await value={message} then="value" reorder="resolve">Ready</await>\n</main>`);

      const result = await compileFile({ input, target: "stream", reactive: false, sourcemap: false });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.value).toContain(`reorder: "resolve"`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not parse a plain SFC script as TypeScript", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-js-language-"));
    try {
      const input = path.join(dir, "page.td");
      await writeFile(input, `<script>\nconst count: number = 1;\n</script>\n<main>{count}</main>`);

      const result = await compileFile({ input, target: "server", reactive: false, sourcemap: false });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected JavaScript diagnostic.");
      expect(result.error).toContain("Type annotations can only be used in TypeScript files");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports script setup bindings and auto-imported Tachyon helpers", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-setup-"));
    try {
      const input = path.join(dir, "counter.td");
      const output = path.join(dir, "counter.js");
      await writeFile(
        input,
        `<script setup lang="ts">
const count = createSignal(1);
const increment = (): void => {
  count.set(count() + 1);
};
</script>
<button on:click={increment}>{count}</button>`,
      );

      const result = await compileFile({ input, output, target: "client", reactive: true, sourcemap: false });

      expect(result.ok).toBe(true);
      const code = await readFile(output, "utf8");
      expect(code).toContain(`import { createSignal } from "tachyon-dom";`);
      expect(code).toContain(`const __tachyonSfcSetupScope = (inputScope = {}) => {`);
      expect(code).toContain(`return { count: count, increment: increment };`);
      expect(code).toContain(`typeof __tachyonSfcSetupScope === "function"`);
      expect(code).toContain(`scope.increment`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the complete setup scope for opaque imported template functions", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-sfc-scope-"));
    try {
      const input = path.join(dir, "panel.td");
      await writeFile(
        input,
        `<script setup lang="ts">
import { format } from "./format";
const count = createSignal(1);
const step = 2;
const increment = (): void => {
  count.set(count() + step);
};
const cache = new Map<string, string>();
</script>
<button on:click={increment}>{format(count())}</button>`,
      );

      const client = await compileFile({ input, target: "client", reactive: true, sourcemap: false });
      const server = await compileFile({ input, target: "server", reactive: false, sourcemap: false });
      expect(client.ok).toBe(true);
      expect(server.ok).toBe(true);
      if (!client.ok || !server.ok) throw new Error("Compile failed.");
      for (const code of [client.value, server.value]) {
        expect(code).toContain(
          `return { cache: cache, count: count, format: format, increment: increment, step: step };`,
        );
        expect(code).toContain("const step = 2;");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects top-level await in script setup but accepts nested async await", () => {
    const content = `const value = await loadValue();`;
    const topLevel = transformSfcScript({ attrs: "setup", content, offset: 0 });

    expect(topLevel.ok).toBe(false);
    if (topLevel.ok) throw new Error("Expected top-level await to fail.");
    expect(topLevel.error.message).toContain("top-level await");
    expect(topLevel.error.offset).toBe(content.indexOf("await"));

    const classStaticBlock = transformSfcScript({
      attrs: "setup",
      content: `class C { static { await loadValue(); } }`,
      offset: 0,
    });

    expect(classStaticBlock.ok).toBe(false);
    if (classStaticBlock.ok) throw new Error("Expected class static-block await to fail.");
    expect(classStaticBlock.error.message).toContain("top-level await");

    const nested = transformSfcScript({
      attrs: "setup",
      content: `const load = async () => await loadValue();`,
      offset: 0,
    });

    expect(nested.ok).toBe(true);
  });

  it("creates independent setup state for each client bind invocation", () => {
    const transformed = transformSfcScript({
      attrs: "setup",
      content: `const state = { count: 0 }; const increment = () => { state.count += 1; };`,
      offset: 0,
    });
    expect(transformed.ok).toBe(true);
    if (!transformed.ok) throw new Error(transformed.error.message);
    const factory = new Function(`${transformed.value.code}; return __tachyonSfcSetupScope;`)() as () => {
      state: { count: number };
      increment: () => void;
    };

    const first = factory();
    const second = factory();
    first.increment();

    expect(first.state.count).toBe(1);
    expect(second.state.count).toBe(0);
    expect(first.state).not.toBe(second.state);
  });

  it.each(["const value = 1; export { value };", "export default 1;"])(
    "rejects export syntax from script setup: %s",
    (content) => {
      const transformed = transformSfcScript({ attrs: "setup", content, offset: 0 });

      expect(transformed.ok).toBe(false);
      if (transformed.ok) throw new Error("Expected script setup export to fail.");
      expect(transformed.error.message).toContain("cannot contain exports");
    },
  );

  it("builds a file route manifest through the CLI helper", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-routes-"));
    try {
      const routesDir = path.join(dir, "routes");
      const output = path.join(dir, "route-manifest.json");
      await mkdir(path.join(routesDir, "users"), { recursive: true });
      await writeFile(path.join(routesDir, "index.td"), `<main>Home</main>`);
      await writeFile(path.join(routesDir, "users", "[id].td"), `<main>User</main>`);

      const result = await buildRouteManifestFile({ routesDir, output });

      expect(result.ok).toBe(true);
      expect(JSON.parse(await readFile(output, "utf8"))).toEqual([
        { id: "index", path: "/", file: path.join(routesDir, "index.td"), kind: "template" },
        {
          id: "users-id",
          path: "/users/:id",
          file: path.join(routesDir, "users", "[id].td"),
          kind: "template",
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("defines an SSR app from page templates without hand-written entry files", () => {
    const app = defineApp({
      title: "Docs",
      pages: [
        {
          path: "/",
          fileName: "index.html",
          template: `<section><h1>{title}</h1></section>`,
          scope: { title: "Home" },
        },
        {
          path: "/counter/",
          fileName: "counter/index.html",
          template: `<section><h1>{title}</h1><p>{count}</p></section>`,
          scope: { count: 1, title: "Counter" },
        },
      ],
      shell: ({ routeHtml }) => `<main id="app">${routeHtml}</main>`,
    });

    expect(renderAppDocument(app, "/counter/")).toContain(
      `<main id="app"><section><h1>Counter</h1><p>1</p></section></main>`,
    );
    expect(app.entries({ minify: true }).map((entry) => entry.fileName)).toEqual(["index.html", "counter/index.html"]);
    expect(app.entries({ minify: true })[1]?.source).toContain('<meta charset="UTF-8" />');
    expect(app.pageForPath("/missing/")).toBeUndefined();
    expect(app.renderRoute("/missing/")).toBe("");
    expect(() => renderAppDocument(app, "/missing/")).toThrow("No page found");
  });

  it("renders an SFC page source through defineApp", () => {
    const define = (title: string) =>
      defineApp({
        pages: [
          {
            path: "/",
            fileName: "index.html",
            template: `<script>export const scope = () => ({ title: ${JSON.stringify(title)} });</script><section><h1>{title}</h1></section>`,
          },
        ],
      });

    expect(define("Welcome").renderRoute("/")).toBe("<section><h1>Welcome</h1></section>");
    expect(define("Edited in page.td").renderRoute("/")).toBe("<section><h1>Edited in page.td</h1></section>");
  });

  it("rejects duplicate normalized app paths and output names", () => {
    expect(() =>
      defineApp({
        pages: [
          { path: "/", fileName: "root.html", template: `<h1>Root</h1>` },
          { path: "/index.html", fileName: "alias.html", template: `<h1>Alias</h1>` },
          { path: "/guide", fileName: "guide.html", template: `<h1>Guide</h1>` },
          { path: "/guide/", fileName: "guide-copy.html", template: `<h1>Guide copy</h1>` },
          { path: "/other", fileName: "guide.html", template: `<h1>Other</h1>` },
        ],
      }),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(
          /path \/: root\.html, alias\.html[\s\S]*path \/guide\/: guide\.html, guide-copy\.html[\s\S]*file guide\.html: guide\.html, guide\.html/,
        ),
      }),
    );
  });

  it("returns an explicit SSR status and configured page for unknown app paths", () => {
    const app = defineApp({
      title: "Docs",
      pages: [{ path: "/", fileName: "index.html", template: `<h1>Home</h1>` }],
      notFound: {
        title: "Missing",
        render: ({ path }) => `<h1>Missing ${path}</h1>`,
      },
    });

    expect(renderAppResponse(app, "/")).toMatchObject({ status: 200, html: expect.stringContaining("<h1>Home</h1>") });
    expect(renderAppResponse(app, "/missing")).toMatchObject({
      status: 404,
      html: expect.stringContaining("<title>Missing</title>"),
    });
    expect(renderAppResponse(app, "/missing").html).toContain("<h1>Missing /missing</h1>");
    expect(() => renderAppDocument(app, "/missing")).toThrow("No page found");
  });

  it("creates page definitions from route-local template files", () => {
    const pages = pagesFromRouteFiles(
      ["/repo/src/routes/index/page.td", "/repo/src/routes/counter/page.td", "/repo/src/routes/blog/[...slug]/page.td"],
      {
        rootDir: "/repo/src/routes",
      },
    );

    expect(pages).toEqual([
      { assetPrefix: ".", file: "/repo/src/routes/index/page.td", fileName: "index.html", path: "/" },
      {
        assetPrefix: "..",
        file: "/repo/src/routes/counter/page.td",
        fileName: "counter/index.html",
        path: "/counter/",
      },
      {
        assetPrefix: "../..",
        file: "/repo/src/routes/blog/[...slug]/page.td",
        fileName: "blog/[...slug]/index.html",
        path: "/blog/*slug/",
      },
    ]);
  });

  it("generates scope types from template bindings", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-typegen-"));
    try {
      const input = path.join(dir, "page.td");
      const output = path.join(dir, "page.td.ts");
      await writeFile(
        input,
        `<script>
export default { selected: false };
</script>
<button on:click={increment} class:active={selected}>{count}</button>`,
      );

      const inline = generateTemplateTypes(`<main>{title}</main>`, { typeName: "HomeScope" });
      const result = await generateTemplateTypesFile({ input, output, typeName: "CounterScope" });

      expect(inline.ok && inline.value).toContain("export type HomeScope");
      expect(result.ok).toBe(true);
      expect(await readFile(output, "utf8")).toContain("increment: unknown;");
      expect(await readFile(output, "utf8")).toContain("selected: unknown;");
      expect(await readFile(output, "utf8")).toContain("count: unknown;");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("adds route-local page files through the CLI helper", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-add-page-"));
    try {
      const routesDir = path.join(dir, "src", "routes");
      const result = await addPageFiles({ name: "settings/profile", routesDir });

      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error(result.error);
      }
      expect(result.value).toContain(path.join("settings", "profile", "page.td"));
      expect(result.value).toContain("Edit the generated page.td");
      expect(result.value).toContain("Route URL: /settings/profile/");
      expect(result.value).toContain("Generated declarations:");
      expect(result.value).toContain("Generated route registry:");
      expect(await readFile(path.join(routesDir, "settings", "profile", "page.td"), "utf8")).toContain(
        "<h1>{title}</h1>",
      );
      await expect(readFile(path.join(routesDir, "settings", "profile", "page.td.d.ts"), "utf8")).resolves.toContain(
        "__TachyonAssertScope",
      );
      await expect(readFile(path.join(dir, "src", "routes.generated.ts"), "utf8")).resolves.toContain(
        'path: "/settings/profile/"',
      );
      expect(await readFile(path.join(routesDir, "settings", "profile", "page.td"), "utf8")).toContain(
        `title: "Settings Profile"`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves an existing route-local page file on generator conflict", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-add-page-conflict-"));
    try {
      const routesDir = path.join(dir, "src", "routes");
      const page = path.join(routesDir, "settings", "page.td");
      const declarations = `${page}.d.ts`;
      await mkdir(path.dirname(page), { recursive: true });
      await writeFile(page, "user-authored\n");
      await writeFile(declarations, "user-authored declarations\n");

      const result = await addPageFiles({ name: "settings", routesDir });

      expect(result).toEqual({ ok: false, error: expect.stringContaining("Refusing to overwrite") });
      await expect(readFile(page, "utf8")).resolves.toBe("user-authored\n");

      const forced = await addPageFiles({ name: "settings", routesDir, force: true });
      expect(forced.ok && forced.value).toContain(`Overwrote ${page}`);
      expect(forced.ok && forced.value).toContain(`Overwrote ${declarations}`);
      await expect(readFile(page, "utf8")).resolves.toContain("<h1>{title}</h1>");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves an orphan route declaration unless force is explicit", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-add-page-orphan-declaration-"));
    try {
      const routesDir = path.join(dir, "src", "routes");
      const page = path.join(routesDir, "settings", "page.td");
      const declarations = `${page}.d.ts`;
      const registry = path.join(dir, "src", "routes.generated.ts");
      await mkdir(path.dirname(page), { recursive: true });
      await writeFile(declarations, "user-authored declarations\n");

      const result = await addPageFiles({ name: "settings", routesDir });

      expect(result).toEqual({ ok: false, error: expect.stringContaining(declarations) });
      await expect(readFile(declarations, "utf8")).resolves.toBe("user-authored declarations\n");
      await expect(access(page)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(registry)).rejects.toMatchObject({ code: "ENOENT" });

      const forced = await addPageFiles({ name: "settings", routesDir, force: true });
      expect(forced.ok && forced.value).toContain(`Overwrote ${declarations}`);
      await expect(readFile(page, "utf8")).resolves.toContain("<h1>{title}</h1>");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates route-local starter files for new apps", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-starter-"));
    try {
      const result = await createStarterFiles({ outDir: dir, template: "basic" });

      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error(result.error);
      }
      expect(result.value).toContain("Edit src/routes/index/page.td");

      const page = await readFile(path.join(dir, "src", "routes", "index", "page.td"), "utf8");
      const app = await readFile(path.join(dir, "src", "app.ts"), "utf8");
      const registry = await readFile(path.join(dir, "src", "routes.generated.ts"), "utf8");
      const declarations = await readFile(path.join(dir, "src", "routes", "index", "page.td.d.ts"), "utf8");
      const client = await readFile(path.join(dir, "src", "client", "main.ts"), "utf8");
      const viteConfig = await readFile(path.join(dir, "vite.config.ts"), "utf8");
      const gitignore = await readFile(path.join(dir, ".gitignore"), "utf8");
      const ci = await readFile(path.join(dir, ".github", "workflows", "ci.yml"), "utf8");
      const smokeTest = await readFile(path.join(dir, "src", "app.test.ts"), "utf8");
      const tsconfig = JSON.parse(await readFile(path.join(dir, "tsconfig.json"), "utf8")) as {
        compilerOptions?: { types?: string[] };
      };
      const readme = await readFile(path.join(dir, "README.md"), "utf8");
      const packageJson = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };

      expect(page).toContain("<h1>{title}</h1>");
      expect(page).toContain("Welcome");
      expect(app).toContain(`import { pages } from "./routes.generated";`);
      expect(app).toContain('templateWhitespace: "condense"');
      expect(app).toContain("pages,");
      expect(registry).toContain(`import routeSource0 from "./routes/index/page.td?raw";`);
      expect(registry).toContain('path: "/"');
      expect(declarations).toContain("ReturnType<typeof scope>");
      expect(client).toContain("Client entry for Tachyon DOM runtime code.");
      expect(viteConfig).toContain('const templateWhitespace = "condense" as const;');
      expect(viteConfig).toContain("templateWhitespace,");
      expect(viteConfig).toContain("tachyonDom({ reactive: true, templateWhitespace })");
      expect(viteConfig).toContain('tachyonApp(app, { appScript: "/src/client/main.ts" })');
      expect(viteConfig).toContain(`input: "src/client/main.ts"`);
      expect(gitignore).toContain("node_modules/");
      expect(gitignore).toContain("dist/");
      expect(ci).toContain("pnpm typecheck");
      expect(ci).toContain("pnpm test");
      expect(smokeTest).toContain("renders the starter page");
      expect(tsconfig.compilerOptions?.types).toEqual(["vite/client", "node", "tachyon-dom/td-modules"]);
      expect(packageJson.devDependencies?.["@types/node"]).toBe("^24.0.3");
      expect(packageJson.devDependencies).toHaveProperty("oxc-parser");
      expect(readme).toContain("Edit `src/routes/index/page.td`");
      expect(readme).toContain("Route registration");
      expect(readme).toContain("Do not put application code in `public/client/main.js`");
      expect(readme).toContain("Adapters are lower-level deployment APIs");
      expect(packageJson.scripts).toMatchObject({
        build: "vite build",
        dev: "vite",
        preview: "vite preview",
        typecheck: "tsc --noEmit",
      });
      const { version } = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
      expect(packageJson.dependencies).toEqual({ "tachyon-dom": `^${version}` });
      expect(packageJson.devDependencies).toHaveProperty("typescript");
      expect(packageJson.devDependencies).toHaveProperty("vite");
      expect(packageJson).toHaveProperty("packageManager", "pnpm@10.32.1");
      await expect(readFile(path.join(dir, "public", "client", "main.js"), "utf8")).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("renders generated and added pages through the real app and Vite path", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-starter-integration-"));
    let moduleServer: Awaited<ReturnType<typeof createServer>> | undefined;
    let devServer: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      const starter = await createStarterFiles({ outDir: dir, template: "basic" });
      if (!starter.ok) throw new Error(starter.error);
      const routesDir = path.join(dir, "src", "routes");
      for (const name of ["settings/profile", "users/[id]", "blog/[...slug]"]) {
        const added = await addPageFiles({ name, routesDir });
        if (!added.ok) throw new Error(added.error);
      }
      const dynamic = await addPageFiles({ name: "preview/[id]", routesDir });
      expect(dynamic.ok && dynamic.value).toContain("Route URL: /preview/:id/");
      const catchAll = await addPageFiles({ name: "archive/[...slug]", routesDir });
      expect(catchAll.ok && catchAll.value).toContain("Route URL: /archive/*slug/");
      const fileApp = await loadRouteApp({ routesDir, title: "Tachyon App" });
      expect(fileApp.renderRoute("/users/42/")).toContain("<h1>Users Id</h1>");
      const indexDeclaration = path.join(routesDir, "index", "page.td.d.ts");
      await writeFile(indexDeclaration, "stale declaration\n");

      moduleServer = await createServer({
        configFile: false,
        logLevel: "silent",
        root: dir,
        plugins: [tachyonDom({ reactive: true })],
        resolve: { alias: [{ find: "tachyon-dom/app", replacement: path.join(process.cwd(), "src", "app.ts") }] },
        server: { middlewareMode: true },
      });
      const loaded = (await moduleServer.ssrLoadModule("/src/app.ts")) as { app: ReturnType<typeof defineApp> };
      await expect(readFile(indexDeclaration, "utf8")).resolves.toContain("ReturnType<typeof scope>");
      expect(loaded.app.renderRoute("/")).toContain("<h1>Welcome</h1>");
      expect(loaded.app.renderRoute("/settings/profile/")).toContain("<h1>Settings Profile</h1>");
      expect(loaded.app.renderRoute("/users/42/")).toContain("<h1>Users Id</h1>");
      expect(loaded.app.renderRoute("/blog/2026/launch/")).toContain("<h1>Blog Slug</h1>");
      const typecheck = ts.createProgram(
        [
          path.join(dir, "src", "app.ts"),
          path.join(dir, "src", "routes.generated.ts"),
          ...loaded.app.pages.map((page) =>
            path.join(
              routesDir,
              page.path === "/" ? "index/page.td.d.ts" : `${page.fileName.replace(/index\.html$/, "page.td.d.ts")}`,
            ),
          ),
          path.join(process.cwd(), "src", "tachyon-html.d.ts"),
        ],
        {
          baseUrl: process.cwd(),
          ignoreDeprecations: "6.0",
          lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          paths: { "tachyon-dom/app": ["src/app.ts"] },
          skipLibCheck: false,
          strict: true,
          target: ts.ScriptTarget.ES2022,
        },
      );
      expect(
        ts
          .getPreEmitDiagnostics(typecheck)
          .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
      ).toEqual([]);

      await viteBuild({
        configFile: false,
        logLevel: "silent",
        root: dir,
        plugins: [tachyonDom({ reactive: true }), tachyonApp(loaded.app, { appScript: "/src/client/main.ts" })],
        build: { outDir: "dist", rollupOptions: { input: path.join(dir, "src", "client", "main.ts") } },
      });
      await expect(readFile(path.join(dir, "dist", "index.html"), "utf8")).resolves.toContain("Welcome");
      await expect(readFile(path.join(dir, "dist", "settings", "profile", "index.html"), "utf8")).resolves.toContain(
        "Settings Profile",
      );

      devServer = await createServer({
        configFile: false,
        logLevel: "silent",
        root: dir,
        plugins: [tachyonDom({ reactive: true }), tachyonApp(loaded.app, { appScript: "/src/client/main.ts" })],
        server: { host: "127.0.0.1", port: 0 },
      });
      await devServer.listen();
      const localUrl = devServer.resolvedUrls?.local.find((url) => url.startsWith("http://127.0.0.1"));
      if (!localUrl) throw new Error("Missing Vite URL.");
      const response = await fetch(localUrl);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Welcome");
    } finally {
      await devServer?.close();
      await moduleServer?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not partially create a starter when a managed file conflicts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-starter-conflict-"));
    try {
      await writeFile(path.join(dir, "package.json"), "user-authored\n");
      await writeFile(path.join(dir, "README.md"), "user-readme\n");

      const result = await createStarterFiles({ outDir: dir, template: "basic" });

      expect(result).toEqual({ ok: false, error: expect.stringContaining("Refusing to overwrite") });
      await expect(readFile(path.join(dir, "package.json"), "utf8")).resolves.toBe("user-authored\n");
      await expect(readFile(path.join(dir, "README.md"), "utf8")).resolves.toBe("user-readme\n");
      await expect(readFile(path.join(dir, "src", "routes", "index", "page.td"), "utf8")).rejects.toThrow();

      const forced = await createStarterFiles({ outDir: dir, template: "basic", force: true });
      expect(forced.ok && forced.value).toContain("Overwrote");
      expect(forced.ok && forced.value).toContain(path.join(dir, "package.json"));
      expect(forced.ok && forced.value).toContain(path.join(dir, "README.md"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates an SSR starter with an explicit server entry", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-ssr-starter-"));
    try {
      const result = await createStarterFiles({ outDir: dir, template: "ssr" });

      expect(result.ok).toBe(true);
      const server = await readFile(path.join(dir, "src", "server.ts"), "utf8");
      const readme = await readFile(path.join(dir, "README.md"), "utf8");

      expect(server).toContain("renderAppResponse");
      expect(readme).toContain("SSR entry");
      expect(result.ok && result.value).not.toContain("same Vite SSR shape as basic");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("maps the create-tachyon-dom bin to init arguments", () => {
    expect(normalizeCliArgv(["my-app", "--template", "ssr"], "/repo/node_modules/.bin/create-tachyon-dom")).toEqual([
      "init",
      "--out",
      "my-app",
      "--template",
      "ssr",
    ]);
    expect(normalizeCliArgv(["--template", "basic"], "/repo/node_modules/.bin/create-tachyon-dom")).toEqual([
      "init",
      "--template",
      "basic",
    ]);
  });

  it("ships a create-tachyon-dom package for npm create and pnpm create", async () => {
    const packageJson = JSON.parse(await readFile("packages/create-tachyon-dom/package.json", "utf8")) as {
      name?: string;
      bin?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    const entry = await readFile("packages/create-tachyon-dom/src/index.ts", "utf8");
    const readme = await readFile("README.md", "utf8");

    expect(packageJson.name).toBe("create-tachyon-dom");
    expect(packageJson.bin).toEqual({ "create-tachyon-dom": "./dist/index.js" });
    expect(packageJson.dependencies).toHaveProperty("tachyon-dom");
    expect(packageJson.dependencies).toHaveProperty("typescript");
    expect(entry).toContain(`runCli(process.argv.slice(2), "create-tachyon-dom")`);
    expect(readme).toContain("npm create tachyon-dom@latest my-app");
    expect(readme).toContain("pnpm create tachyon-dom my-app");
  });

  it("describes real dev and preview CLI commands", () => {
    expect(serverCommandMessage({ command: "dev", host: "127.0.0.1", port: 5173 })).toContain("Vite dev server");
    expect(serverCommandMessage({ command: "preview", host: "127.0.0.1", port: 4173 })).toContain(
      "Vite preview server",
    );
  });

  it("prints CLI help successfully", async () => {
    await expect(runCli(["--help"])).resolves.toBe(0);
  });

  it("prints the package version and command-specific CLI help", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
    const messages: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => {
      messages.push(String(message));
    };
    try {
      await expect(runCli(["--version"])).resolves.toBe(0);
      await expect(runCli(["compile", "--help"])).resolves.toBe(0);
      await expect(runCli(["dev", "--help"])).resolves.toBe(0);
      await expect(runCli(["add", "--help"])).resolves.toBe(0);
      await expect(runCli(["init", "--help"])).resolves.toBe(0);
    } finally {
      console.log = originalLog;
    }

    expect(messages[0]).toBe(packageJson.version);
    expect(messages[1]).toContain("tachyon-dom compile <input>");
    expect(messages[1]).toContain("--target client|server|stream");
    expect(messages[2]).toContain("tachyon-dom dev");
    expect(messages[2]).toContain("--host");
    expect(messages[2]).toContain("--port");
    expect(messages[3]).toContain("Existing files are preserved unless --force is explicit.");
    expect(messages[4]).toContain("Any conflict aborts all writes unless --force is explicit.");
  });

  it("parses explicit generator overwrite options", () => {
    expect(parseArgs(["add", "page", "settings", "--force"])).toMatchObject({
      ok: true,
      value: { command: "add-page", name: "settings", force: true },
    });
    expect(parseArgs(["init", "--out", "app", "--force"])).toEqual({
      ok: true,
      value: { command: "init", outDir: "app", template: "basic", force: true },
    });
    expect(parseArgs(["typecheck", "page.td", "--type", "PageScope"])).toEqual({
      ok: true,
      value: { command: "typecheck", input: "page.td", scopeType: "PageScope" },
    });
    expect(parseArgs(["explain", "page.td", "--json"])).toEqual({
      ok: true,
      value: { command: "explain", input: "page.td", format: "json" },
    });
    expect(parseArgs(["a11y", "page.td", "--json"])).toEqual({
      ok: true,
      value: { command: "a11y", input: "page.td", format: "json" },
    });
    expect(parseArgs(["code-preview", "page.td", "--out", "report.html"])).toEqual({
      ok: true,
      value: { command: "code-preview", input: "page.td", format: "html", output: "report.html" },
    });
    expect(parseArgs(["code-preview", "page.td", "--json"])).toEqual({
      ok: true,
      value: { command: "code-preview", input: "page.td", format: "json" },
    });
    expect(parseArgs(["code-preview", "page.td", "--out"])).toEqual({
      ok: false,
      error: "--out requires a file path.",
    });
  });

  it("explains the runtime modules a template compiles to from the CLI", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-explain-"));
    try {
      const input = path.join(dir, "page.td");
      await writeFile(input, `<ul><for each={rows} key={row.id}><li><input bind:value={row.label} /></li></for></ul>`);
      const result = await explainFile({ input, format: "text" });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toContain("<for> under root uses tachyon-dom/runtime/list.");
        expect(result.value).toContain("bind:value={row.label}");
      }
      const json = await explainFile({ input, format: "json" });
      expect(json.ok).toBe(true);
      if (json.ok) expect(JSON.parse(json.value).regions[0].runtime).toBe("tachyon-dom/runtime/list");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes an HTML code preview and exposes the same data as JSON", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-code-preview-"));
    try {
      const input = path.join(dir, "page.td");
      const output = path.join(dir, "report.html");
      await writeFile(input, `<ul><for each={rows} key={row.id}><li>{row.name}</li></for></ul>`);

      const html = await codePreviewFile({ input, output, format: "html" });
      expect(html.ok).toBe(true);
      if (html.ok) {
        expect(await readFile(output, "utf8")).toBe(html.value);
        expect(html.value).toContain("Source (.td)");
        expect(html.value).toContain("tachyon-dom/runtime/list-text");
      }
      expect(await runCli(["code-preview", input, "--out", output])).toBe(0);
      expect(await readFile(output, "utf8")).toContain("Generated JavaScript");

      const json = await codePreviewFile({ input, format: "json" });
      expect(json.ok).toBe(true);
      if (json.ok) {
        const report = JSON.parse(json.value);
        expect(report.version).toBe(1);
        expect(report.source).toContain("<for each={rows}");
        expect(report.generatedJavaScript).toContain("mountGeneratedTextKeyedList");
        expect(report.generatedJavaScriptBytes.brotli).toBeGreaterThan(0);
        const generated = ts.createSourceFile(
          "preview.js",
          report.generatedJavaScript,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.JS,
        );
        const imports = [
          ...new Set(
            generated.statements.flatMap((statement) =>
              ts.isImportDeclaration(statement) &&
              ts.isStringLiteral(statement.moduleSpecifier) &&
              statement.moduleSpecifier.text.startsWith("tachyon-dom/runtime/")
                ? [statement.moduleSpecifier.text]
                : [],
            ),
          ),
        ];
        expect(report.explanation.runtimeImports).toEqual(imports);
        expect(imports).toContain("tachyon-dom/runtime/list-text");
        expect(imports).toContain("tachyon-dom/runtime/component");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs the same script/template type checker from the CLI", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-typecheck-"));
    try {
      const input = path.join(dir, "page.td");
      await writeFile(
        input,
        `<script lang="ts">\nexport const scope = () => ({ title: "Home" });\n</script>\n<main>{missing}</main>`,
      );
      const result = await typecheckFile({ input });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected a type diagnostic.");
      expect(result.error).toContain("TS2339");
      expect(result.error).toContain(`${input}:4:8:`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prints accessibility findings in text and JSON without treating review hints as compile failures", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-a11y-"));
    try {
      const input = path.join(dir, "page.td");
      await writeFile(input, `<main><img src="x"><input placeholder="Email"></main>`);
      const text = await accessibilityFile({ input, format: "text" });
      expect(text.ok).toBe(true);
      if (text.ok) expect(text.value).toContain(`${input}:1:7: a11y img-alt (certain):`);
      const json = await accessibilityFile({ input, format: "json" });
      expect(json.ok).toBe(true);
      if (json.ok)
        expect(JSON.parse(json.value).map((finding: { ruleId: string }) => finding.ruleId)).toEqual([
          "img-alt",
          "control-name",
        ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("detects CLI entrypoints through npm bin symlinks", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-bin-"));
    try {
      const physicalDir = path.join(dir, "physical");
      const aliasDir = path.join(dir, "alias");
      const target = path.join(physicalDir, "dist", "cli.js");
      const link = path.join(physicalDir, "node_modules", ".bin", "tachyon-dom");
      await mkdir(path.dirname(target), { recursive: true });
      await mkdir(path.dirname(link), { recursive: true });
      await writeFile(target, "");
      await symlink(target, link);
      await symlink(physicalDir, aliasDir, "dir");

      await expect(isCliEntrypoint(link, pathToFileURL(path.join(aliasDir, "dist", "cli.js")).href)).resolves.toBe(
        true,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses language server stdio commands", () => {
    expect(parseArgs(["language-server", "--stdio"])).toEqual({
      ok: true,
      value: { command: "language-server", transport: "stdio" },
    });
    expect(parseArgs(["language-server"])).toEqual({
      ok: false,
      error: "Usage: tachyon-dom language-server --stdio",
    });
  });

  it("transforms tachyon html files through the Vite plugin", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") {
      throw new Error("Missing transform hook.");
    }

    const result = await plugin.transform.call(
      {
        error(error: string): never {
          throw new Error(error);
        },
      } as never,
      `<button>{label}</button>`,
      "/src/button.td",
    );

    expect(result).toMatchObject({
      map: null,
    });
    expect(typeof result === "object" && result?.code).toContain(`from "tachyon-dom/runtime/signal"`);
    expect(typeof result === "object" && result?.code).toContain(`sourceMappingURL=data:application/json;base64`);
  });

  it("defines the production lifecycle flag through the normal Vite config hook", async () => {
    const plugin = tachyonDom();
    if (typeof plugin.config !== "function") throw new Error("Missing config hook.");

    const production = await plugin.config.call(
      {} as never,
      { define: { EXISTING_DEFINE: "value" } },
      { command: "build", mode: "production" },
    );
    const development = await plugin.config.call({} as never, {}, { command: "serve", mode: "development" });

    expect(production).toEqual({
      define: { EXISTING_DEFINE: "value", __TACHYON_PRODUCTION__: "true" },
    });
    expect(development).toBeUndefined();
  });

  it("transforms .td SFC script blocks through the Vite plugin", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") {
      throw new Error("Missing transform hook.");
    }

    const result = await plugin.transform.call(
      {
        error(error: string): never {
          throw new Error(error);
        },
      } as never,
      `<script>
export const pageTitle = "Counter";
export default {
  count: 1,
  increment: () => undefined,
};
</script>
<button on:click={increment}>{count}</button>`,
      "/src/counter.td",
    );

    const code = typeof result === "object" ? result?.code : undefined;
    expect(code).toContain(`export const pageTitle = "Counter";`);
    expect(code).toContain(`const __tachyonSfcDefaultScope = {`);
    expect(code).toContain(`const scope = __tachyonCreateScope(inputScope);`);
    expect(code).toContain(`cleanups.push(__tachyonDelegate(root, "click", [], scope.increment));`);
  });

  it("uses the shared template type checker when Vite type checking is enabled", async () => {
    const plugin = tachyonDom({ typecheck: true });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    await expect(
      plugin.transform.call(
        {
          error(error: string): never {
            throw new Error(error);
          },
        } as never,
        `<script lang="ts">\nexport const scope = () => ({ title: "Home" });\n</script>\n<main>{missing}</main>`,
        "/src/type-error.td",
      ),
    ).rejects.toThrow("TS2339");
  });

  it("aliases generated runtime imports so SFC scripts can use named runtime imports", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") {
      throw new Error("Missing transform hook.");
    }

    const result = await plugin.transform.call(
      {
        error(error: string): never {
          throw new Error(error);
        },
      } as never,
      `<script>
import { mountKeyedList } from "tachyon-dom/runtime/list";
import { effect } from "tachyon-dom/runtime/signal";

export const bindRows = (root, rows, options) => effect(() => {
  mountKeyedList(root, [], rows(), options);
});
</script>
<ul><for each={rows} key={row.id}><li>{row.label}</li></for></ul>`,
      "/src/rows.td",
    );

    const code = typeof result === "object" ? result?.code : "";
    expect(code).toContain(`import { mountKeyedList } from "tachyon-dom/runtime/list";`);
    expect(code).toContain(`import { effect } from "tachyon-dom/runtime/signal";`);
    expect(code).toContain(
      `import { cleanupTextKeyedList as __tachyonCleanupTextKeyedList, mountGeneratedTextKeyedList as __tachyonMountTextKeyedList } from "tachyon-dom/runtime/list-text";`,
    );
    expect(code).toContain(
      `import { createRoot as __tachyonCreateRoot, effect as __tachyonEffect, read as __tachyonRead } from "tachyon-dom/runtime/signal";`,
    );
    expect(code).toContain(`__tachyonMountTextKeyedList(__tachyonTarget0, [], __tachyonRead(scope.rows)`);
    expect(code).toContain(`__tachyonCleanupTextKeyedList(__tachyonTarget0, [])`);
  });

  it("transforms target-specific .td query modules", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") {
      throw new Error("Missing transform hook.");
    }
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;

    const server = await plugin.transform.call(context, `<main>{title}</main>`, "/src/page.td?server");
    const stream = await plugin.transform.call(context, `<main>{title}</main>`, "/src/page.td?stream");
    const client = await plugin.transform.call(context, `<main>{title}</main>`, "/src/page.td?client");

    expect(typeof server === "object" && server?.code).toContain(`export const render = (scope) =>`);
    expect(typeof stream === "object" && stream?.code).toContain(`export const stream = async function*`);
    expect(typeof client === "object" && client?.code).toContain(
      `export const bind = (root, inputScope = {}) => __tachyonCreateRoot`,
    );
  });

  it("generates a Vite hydration chunk loader and boundary-only module", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const source = `<main><section hydrate:interaction="click"><button>{label}</button></section></main>`;
    const entry = await plugin.transform.call(context, source, "/src/lazy.td");
    const code = typeof entry === "object" ? String(entry?.code ?? "") : "";
    expect(code).toContain(`export const hydrationChunks = {`);
    expect(code).toContain(`import("/src/lazy.td?client&tachyon-hydration=td-h-0")`);
    expect(code).toContain(`export const hydrate = (bindRoot, hydrationRoot, inputScope = {})`);
    expect(code).toContain(`__tachyonSkipHydration`);

    const chunk = await plugin.transform.call(context, source, "/src/lazy.td?client&tachyon-hydration=td-h-0");
    const chunkCode = typeof chunk === "object" ? String(chunk?.code ?? "") : "";
    expect(chunkCode).toContain(`export const templateHtml = "<section><button> </button></section>"`);
    expect(chunkCode).toContain(`export const bind =`);
    expect(chunkCode).not.toContain(`export const hydrationChunks =`);
  });

  it.each(["closure", "this"])("runs SFC setup once when a Vite boundary chunk uses a %s reference", async (kind) => {
    await mkdir(path.join(process.cwd(), "node_modules", ".cache"), { recursive: true });
    const dir = await mkdtemp(path.join(process.cwd(), "node_modules", ".cache", "tachyon-lazy-setup-"));
    try {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(dir, "src", "lazy.td"),
        `<script setup>globalThis.__tachyonSetupRuns.push(1); const secret = "ready"; ${kind === "closure" ? "const label = () => secret;" : "function label() { return this.secret; }"}</script><main><section hydrate><button>{label()}</button></section></main>`,
      );
      await writeFile(path.join(dir, "src", "main.js"), `export { hydrate } from "./lazy.td";\n`);
      const sourceRoot = path.resolve(process.cwd(), "src");
      await viteBuild({
        configFile: false,
        logLevel: "silent",
        root: dir,
        plugins: [tachyonDom({ reactive: true })],
        resolve: {
          alias: [
            { find: /^tachyon-dom\/(.+)$/, replacement: `${sourceRoot}/$1.ts` },
            { find: "tachyon-dom", replacement: path.resolve(sourceRoot, "index.ts") },
          ],
        },
        build: {
          outDir: "dist",
          minify: false,
          rollupOptions: {
            input: path.join(dir, "src", "main.js"),
            preserveEntrySignatures: "strict",
            output: { entryFileNames: "entry.js", chunkFileNames: "[name].js", format: "es" },
          },
        },
      });
      const entryPath = path.join(dir, "dist", "entry.js");
      expect(await readdir(path.join(dir, "dist"))).toContain("entry.js");
      const entrySource = await readFile(entryPath, "utf8");
      const chunkImport = /import\("\.\/([^"]+\.js)"\)/.exec(entrySource);
      if (!chunkImport) throw new Error("Missing dynamic boundary chunk import in the built entry.");
      const chunkCode = await readFile(path.join(dir, "dist", chunkImport[1] as string), "utf8");
      expect(entrySource).toContain("__tachyonSetupRuns");
      expect(chunkCode).not.toContain("__tachyonSetupRuns");
      expect(chunkCode).not.toContain("__tachyonCreateScope");

      (globalThis as { __tachyonSetupRuns?: number[] }).__tachyonSetupRuns = [];
      document.body.innerHTML = `<main><!--tachyon-hydrate:td-h-0:start--><section><button>ready</button></section><!--tachyon-hydrate:td-h-0:end--></main>`;
      const entry = (await import(/* @vite-ignore */ pathToFileURL(entryPath).href)) as {
        hydrate: (bindRoot: Element, hydrationRoot: Element) => () => void;
      };
      const root = document.querySelector("main");
      if (!root) throw new Error("Missing hydration root.");
      const stop = entry.hydrate(root, root);
      try {
        expect((globalThis as { __tachyonSetupRuns?: number[] }).__tachyonSetupRuns).toEqual([1]);
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
        expect((globalThis as { __tachyonSetupRuns?: number[] }).__tachyonSetupRuns).toEqual([1]);
        expect(root.querySelector("button")?.textContent).toBe("ready");
      } finally {
        stop();
        delete (globalThis as { __tachyonSetupRuns?: number[] }).__tachyonSetupRuns;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shares one instance-owned store between the entry, eager bindings, and a boundary chunk", async () => {
    await mkdir(path.join(process.cwd(), "node_modules", ".cache"), { recursive: true });
    const dir = await mkdtemp(path.join(process.cwd(), "node_modules", ".cache", "tachyon-lazy-store-"));
    try {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(dir, "src", "shared.td"),
        `<script setup>globalThis.__tachyonStoreInits = (globalThis.__tachyonStoreInits ?? 0) + 1; const initialName = "Ada";</script>` +
          `<main><store name={initialName}/><input bind:value={name}><section hydrate><store note={"x"}/><output>{name}</output><input class="inner" bind:value={name}></section></main>`,
      );
      await writeFile(path.join(dir, "src", "main.js"), `export { hydrate, bind } from "./shared.td";\n`);
      const sourceRoot = path.resolve(process.cwd(), "src");
      await viteBuild({
        configFile: false,
        logLevel: "silent",
        root: dir,
        plugins: [tachyonDom({ reactive: true })],
        resolve: {
          alias: [
            { find: /^tachyon-dom\/(.+)$/, replacement: `${sourceRoot}/$1.ts` },
            { find: "tachyon-dom", replacement: path.resolve(sourceRoot, "index.ts") },
          ],
        },
        build: {
          outDir: "dist",
          minify: false,
          rollupOptions: {
            input: path.join(dir, "src", "main.js"),
            preserveEntrySignatures: "strict",
            output: { entryFileNames: "entry.js", chunkFileNames: "[name].js", format: "es" },
          },
        },
      });
      const entryPath = path.join(dir, "dist", "entry.js");
      const entrySource = await readFile(entryPath, "utf8");
      const chunkImport = /import\("\.\/([^"]+\.js)"\)/.exec(entrySource);
      if (!chunkImport) throw new Error("Missing dynamic boundary chunk import in the built entry.");
      const chunkCode = await readFile(path.join(dir, "dist", chunkImport[1] as string), "utf8");
      expect(chunkCode).not.toContain("__tachyonStoreInits");

      (globalThis as { __tachyonStoreInits?: number }).__tachyonStoreInits = 0;
      document.body.innerHTML = `<main><input><!--tachyon-hydrate:td-h-1:start--><section><output>Ada</output><input class="inner"></section><!--tachyon-hydrate:td-h-1:end--></main>`;
      const entry = (await import(/* @vite-ignore */ pathToFileURL(entryPath).href)) as {
        hydrate: (bindRoot: Element, hydrationRoot: Element) => () => void;
      };
      const root = document.querySelector("main");
      const outer = root?.querySelector("input");
      const inner = root?.querySelector("input.inner");
      const output = root?.querySelector("output");
      if (!root || !(outer instanceof HTMLInputElement) || !(inner instanceof HTMLInputElement) || !output) {
        throw new Error("Missing shared store fixture nodes.");
      }
      const stop = entry.hydrate(root, root);
      try {
        expect(outer.value).toBe("Ada");
        // Update the instance store through an eager binding before the
        // boundary chunk is loaded.
        outer.value = "Grace";
        outer.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
        expect(output.textContent).toBe("Grace");
        expect(inner.value).toBe("Grace");
        inner.value = "Linus";
        inner.dispatchEvent(new Event("input", { bubbles: true }));
        expect(outer.value).toBe("Linus");
        expect(output.textContent).toBe("Linus");
        expect((globalThis as { __tachyonStoreInits?: number }).__tachyonStoreInits).toBe(1);
      } finally {
        stop();
        delete (globalThis as { __tachyonStoreInits?: number }).__tachyonStoreInits;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates every boundary marker before binding when hydrating a generated entry", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const source = `<main><button on:click={first}>Eager</button><section hydrate>One</section><aside hydrate>Two</aside></main>`;
    const entry = await plugin.transform.call(context, source, "/src/preflight.td");
    const code = typeof entry === "object" ? String(entry?.code ?? "") : "";
    expect(code).toContain("__tachyonDiagnoseHydrationBoundaries(hydrationRoot");
    expect(code.indexOf("__tachyonDiagnoseHydrationBoundaries(hydrationRoot")).toBeLessThan(
      code.indexOf("bind(bindRoot"),
    );
  });

  it("generates a hydrate-only module without boundary bindings, boundary runtime imports, or bind", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const transformHook = plugin.transform;
    const source = `<script setup>const title = "Users";</script><main><h1>{title}</h1><section hydrate:interaction="click"><form on:submit={save}><input bind:value={name}><ul><for each={rows} key={row.id}><li class:active={row.active}>{row.label}</li></for></ul></form></section></main>`;
    const transform = async (id: string): Promise<string> => {
      const result = await transformHook.call(context, source, id);
      return typeof result === "object" ? String(result?.code ?? "") : "";
    };
    const hydrateOnly = await transform("/src/users.td?client&hydrate-only");
    const regular = await transform("/src/users.td");

    expect(hydrateOnly).toContain("export const hydrateOnly = true;");
    expect(hydrateOnly).toContain("export const hydrate = (bindRoot, hydrationRoot, inputScope = {})");
    expect(hydrateOnly).not.toContain("export const bind");
    expect(hydrateOnly).not.toContain(`from "tachyon-dom/runtime/form"`);
    expect(hydrateOnly).not.toContain(`from "tachyon-dom/runtime/event"`);
    expect(hydrateOnly).not.toContain(`from "tachyon-dom/runtime/list"`);
    expect(hydrateOnly).not.toContain(`from "tachyon-dom/runtime/class"`);
    expect(hydrateOnly).toContain(`from "tachyon-dom/runtime/text"`);
    expect(hydrateOnly).toContain(`import("/src/users.td?client&tachyon-hydration=td-h-1")`);
    expect(hydrateOnly).not.toContain("__tachyonSkipHydration) {");
    // The ordinary module keeps the synchronous mount contract.
    expect(regular).toContain("export const bind");
    expect(regular).toContain(`from "tachyon-dom/runtime/form"`);
    expect(regular).not.toContain("hydrateOnly");

    await expect(
      transformHook.call(context, source, "/src/users.td?client&hydrate-only&tachyon-hydration=td-h-9"),
    ).rejects.toThrow("Cannot generate hydration chunk for boundary td-h-9.");
    // A source revision that moves the boundary changes the chunk id, so a
    // stale chunk request from before the edit is rejected.
    const revised = await transformHook.call(
      context,
      `<main><p>Intro</p><h1>{title}</h1><section hydrate:interaction="click"><form on:submit={save}><input bind:value={name}></form></section></main>`,
      "/src/users.td?client&hydrate-only",
    );
    expect(typeof revised === "object" ? String(revised?.code ?? "") : "").toContain("tachyon-hydration=td-h-2");
    await expect(
      transformHook.call(
        context,
        `<main><p>Intro</p><h1>{title}</h1><section hydrate:interaction="click"><form on:submit={save}><input bind:value={name}></form></section></main>`,
        "/src/users.td?client&tachyon-hydration=td-h-1",
      ),
    ).rejects.toThrow("Cannot generate hydration chunk for boundary td-h-1.");
  });

  it("generates a mount-only module without hydration metadata and rejects mixing it with hydrate-only", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const transformHook = plugin.transform;
    const source = `<main><if test={visible}><button on:click={save}>{label}</button></if><p>{tail}</p></main>`;
    const transform2 = async (code: string, id: string): Promise<string> => {
      const result = await transformHook.call(context, code, id);
      return typeof result === "object" ? String(result?.code ?? "") : "";
    };
    const transform = (id: string): Promise<string> => transform2(source, id);

    const mountOnly = await transform("/src/panel.td?client&mount-only");
    const regular = await transform("/src/panel.td");

    expect(mountOnly).toContain("export const mountOnly = true;");
    expect(mountOnly).toContain("export const bind");
    expect(mountOnly).not.toContain("export const hydrationBoundaries");
    expect(mountOnly).not.toContain("export const hydrationDynamicRegions");
    expect(mountOnly).toContain("prepareConditionalCoreForMount as");
    expect(regular).toContain("export const hydrationDynamicRegions");
    expect(regular).not.toContain("mountOnly");

    await expect(transformHook.call(context, source, "/src/panel.td?client&mount-only&hydrate-only")).rejects.toThrow(
      "cannot be both hydrate-only and mount-only",
    );
    await expect(
      transformHook.call(context, source, "/src/panel.td?client&mount-only&tachyon-hydration=td-h-1"),
    ).rejects.toThrow("cannot also request a hydration chunk");
    await expect(transformHook.call(context, source, "/src/panel.td?server&mount-only")).rejects.toThrow(
      "must target the client",
    );

    // A template that declares a hydration boundary cannot be requested as mount-only at all, so the hydrate
    // entry, the chunk loaders, and the hydration runtime never reach a mount-only module.
    const boundarySource = `<main><section hydrate:interaction="click"><button on:click={save}>Save</button></section></main>`;
    await expect(transformHook.call(context, boundarySource, "/src/island.td?client&mount-only")).rejects.toThrow(
      "cannot contain hydration boundaries",
    );
    const boundaryNormal = await transform2(boundarySource, "/src/island.td?client");
    expect(boundaryNormal).toContain("export const hydrate");
    expect(boundaryNormal).toContain("hydrationChunks");
  });

  it("keeps boundary-only runtime modules out of the hydrate-only entry's static module graph", async () => {
    await mkdir(path.join(process.cwd(), "node_modules", ".cache"), { recursive: true });
    const dir = await mkdtemp(path.join(process.cwd(), "node_modules", ".cache", "tachyon-hydrate-only-"));
    try {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(dir, "src", "users.td"),
        `<script setup>globalThis.__tachyonHydrateOnlySetups = (globalThis.__tachyonHydrateOnlySetups ?? 0) + 1; const title = "Users"; const save = (event) => { event.preventDefault(); globalThis.__tachyonHydrateOnlySubmits = (globalThis.__tachyonHydrateOnlySubmits ?? 0) + 1; };</script>` +
          `<main><h1>{title}</h1><section hydrate><form on:submit={save}><input bind:value={name}><ul><for each={rows} key={row.id}><li class:active={row.active}>{row.label}</li></for></ul></form></section></main>`,
      );
      await writeFile(path.join(dir, "src", "main.js"), `export { hydrate } from "./users.td?client&hydrate-only";\n`);
      const sourceRoot = path.resolve(process.cwd(), "src");
      const output = await viteBuild({
        configFile: false,
        logLevel: "silent",
        root: dir,
        plugins: [tachyonDom({ reactive: true })],
        resolve: {
          alias: [
            { find: /^tachyon-dom\/(.+)$/, replacement: `${sourceRoot}/$1.ts` },
            { find: "tachyon-dom", replacement: path.resolve(sourceRoot, "index.ts") },
          ],
        },
        build: {
          outDir: "dist",
          minify: false,
          rollupOptions: {
            input: path.join(dir, "src", "main.js"),
            preserveEntrySignatures: "strict",
            output: { entryFileNames: "entry.js", chunkFileNames: "[name].js", format: "es" },
          },
        },
      });
      const outputs = Array.isArray(output) ? output : [output];
      const chunks = outputs.flatMap((result) =>
        "output" in result
          ? result.output.filter((item): item is typeof item & { type: "chunk" } => item.type === "chunk")
          : [],
      );
      const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
      const closure = (fileName: string, dynamic: boolean): Set<string> => {
        const modules = new Set<string>();
        const visited = new Set<string>();
        const visit = (name: string): void => {
          if (visited.has(name)) return;
          visited.add(name);
          const chunk = byName.get(name);
          if (!chunk) return;
          for (const id of Object.keys(chunk.modules)) modules.add(id);
          for (const imported of chunk.imports) visit(imported);
          if (dynamic) for (const imported of chunk.dynamicImports) visit(imported);
        };
        visit(fileName);
        return modules;
      };
      const entry = byName.get("entry.js");
      if (!entry) throw new Error("Missing entry chunk.");
      const boundaryChunkName = entry.dynamicImports[0];
      if (!boundaryChunkName) throw new Error("Missing boundary chunk import.");
      const staticClosure = closure("entry.js", false);
      const boundaryClosure = closure(boundaryChunkName, true);
      const runtimeIn = (modules: Set<string>, name: string): boolean =>
        [...modules].some((id) => id.endsWith(`/src/runtime/${name}.ts`));
      for (const name of ["form", "event", "list-text", "class"]) {
        expect(runtimeIn(staticClosure, name), `${name} runtime must stay out of the static closure`).toBe(false);
        expect(runtimeIn(boundaryClosure, name), `${name} runtime must ship with the boundary chunk`).toBe(true);
      }
      // The boundary's rows only bind text and class, so the generic list runtime is in neither closure.
      expect(runtimeIn(staticClosure, "list")).toBe(false);
      expect(runtimeIn(boundaryClosure, "list")).toBe(false);
      expect(runtimeIn(staticClosure, "text")).toBe(true);
      expect(runtimeIn(staticClosure, "signal")).toBe(true);

      (globalThis as { __tachyonHydrateOnlySetups?: number }).__tachyonHydrateOnlySetups = 0;
      document.body.innerHTML = `<main><h1>Users</h1><!--tachyon-hydrate:td-h-1:start--><section><form><input><ul></ul></form></section><!--tachyon-hydrate:td-h-1:end--></main>`;
      const built = (await import(/* @vite-ignore */ pathToFileURL(path.join(dir, "dist", "entry.js")).href)) as {
        hydrate: (bindRoot: Element, hydrationRoot: Element, scope?: Record<string, unknown>) => () => void;
        bind?: unknown;
      };
      expect(built.bind).toBeUndefined();
      const root = document.querySelector("main");
      if (!root) throw new Error("Missing root.");
      const stop = built.hydrate(root, root, { name: "", rows: [{ id: 1, label: "Ada", active: true }] });
      try {
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
        expect((globalThis as { __tachyonHydrateOnlySetups?: number }).__tachyonHydrateOnlySetups).toBe(1);
        expect(root.querySelector("li")?.textContent).toBe("Ada");
        expect(root.querySelector("li")?.classList.contains("active")).toBe(true);
      } finally {
        stop();
        delete (globalThis as { __tachyonHydrateOnlySetups?: number }).__tachyonHydrateOnlySetups;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("types hydrate-only modules as hydratable but not mountable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-hydrate-only-types-"));
    try {
      const usageFile = path.join(dir, "usage.ts");
      await writeFile(
        usageFile,
        [
          `import { hydrate, mount } from "tachyon-dom";`,
          `import * as page from "./page.td?client&hydrate-only";`,
          `import * as full from "./page.td?client";`,
          `const root = document.body;`,
          `hydrate(root, page, {});`,
          `hydrate(root, full, {});`,
          `mount(root, full, {});`,
          `// @ts-expect-error hydrate-only modules have no bind`,
          `mount(root, page, {});`,
          ``,
        ].join("\n"),
      );
      const program = ts.createProgram([usageFile, path.resolve("src/tachyon-html.d.ts")], {
        baseUrl: process.cwd(),
        lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noEmit: true,
        paths: { "tachyon-dom": ["src/index.ts"] },
        skipLibCheck: true,
        strict: true,
        target: ts.ScriptTarget.ES2022,
      });
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((diagnostic) => diagnostic.file?.fileName === usageFile)
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      expect(diagnostics).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // The Vite plugin's include pattern accepts .td, .tachyon, and .tachyon.html for every target mode,
  // so the ambient declarations have to cover the same three extensions or a template that only differs
  // by extension loses its types.
  it("declares mount-only and hydrate-only modules for every template extension", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-extension-mode-types-"));
    try {
      const usageFile = path.join(dir, "usage.ts");
      const extensions = ["td", "tachyon", "tachyon.html"];
      await writeFile(
        usageFile,
        [
          `import { hydrate, mount } from "tachyon-dom";`,
          ...extensions.flatMap((extension, index) => [
            `import * as mountOnly${index} from "./page.${extension}?client&mount-only";`,
            `import * as hydrateOnly${index} from "./page.${extension}?client&hydrate-only";`,
          ]),
          `const root = document.body;`,
          ...extensions.flatMap((_extension, index) => [
            `mount(root, mountOnly${index}, {});`,
            `hydrate(root, hydrateOnly${index}, {});`,
            `const mountOnlyFlag${index}: true = mountOnly${index}.mountOnly;`,
            `const hydrateOnlyFlag${index}: true = hydrateOnly${index}.hydrateOnly;`,
            `void mountOnlyFlag${index};`,
            `void hydrateOnlyFlag${index};`,
            `// @ts-expect-error mount-only modules carry no hydrate entry`,
            `void mountOnly${index}.hydrate;`,
            `// @ts-expect-error hydrate-only modules have no bind`,
            `mount(root, hydrateOnly${index}, {});`,
          ]),
          ``,
        ].join("\n"),
      );
      const program = ts.createProgram([usageFile, path.resolve("src/tachyon-html.d.ts")], {
        baseUrl: process.cwd(),
        lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noEmit: true,
        paths: { "tachyon-dom": ["src/index.ts"] },
        skipLibCheck: true,
        strict: true,
        target: ts.ScriptTarget.ES2022,
      });
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((diagnostic) => diagnostic.file?.fileName === usageFile)
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      expect(diagnostics).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("instruments binding locations in development transforms but not in production builds", async () => {
    await mkdir(path.join(process.cwd(), "node_modules", ".cache"), { recursive: true });
    const dir = await mkdtemp(path.join(process.cwd(), "node_modules", ".cache", "tachyon-diag-prod-"));
    try {
      await mkdir(path.join(dir, "src"), { recursive: true });
      const source = `<script setup>const title = "Dev";</script><main><h1>{title}</h1><section hydrate><p>{title}</p></section></main>`;
      await writeFile(path.join(dir, "src", "page.td"), source);
      const plugin = tachyonDom({ reactive: true, declarationOutput: false });
      if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
      const transformHook = plugin.transform;
      if (typeof plugin.configResolved === "function") {
        await (plugin.configResolved as (config: unknown) => void).call({} as never, {
          command: "serve",
          mode: "development",
          root: dir,
        });
      }
      const context = {
        error(error: string): never {
          throw new Error(error);
        },
      } as never;
      const dev = await transformHook.call(context, source, path.join(dir, "src", "page.td"));
      const devCode = typeof dev === "object" ? String(dev?.code ?? "") : "";
      expect(devCode).toContain(`__tachyonRegisterBindings("src/page.td", "`);
      // Only the root-relative template id is embedded in the registration,
      // never the absolute path (Vite module ids elsewhere stay absolute).
      const registration = /__tachyonRegisterBindings\(([^;]*)\);/.exec(devCode)?.[1] ?? "";
      expect(registration).not.toContain(dir);
      const chunk = await transformHook.call(
        context,
        source,
        `${path.join(dir, "src", "page.td")}?client&tachyon-hydration=td-h-1`,
      );
      const chunkCode = typeof chunk === "object" ? String(chunk?.code ?? "") : "";
      expect(chunkCode).toContain(`__tachyonRegisterBindings("src/page.td?tachyon-hydration=td-h-1", "`);
      await writeFile(path.join(dir, "src", "main.js"), `export { hydrate, bind } from "./page.td";\n`);
      const sourceRoot = path.resolve(process.cwd(), "src");
      await viteBuild({
        configFile: false,
        logLevel: "silent",
        root: dir,
        mode: "production",
        plugins: [tachyonDom({ reactive: true })],
        resolve: {
          alias: [
            { find: /^tachyon-dom\/(.+)$/, replacement: `${sourceRoot}/$1.ts` },
            { find: "tachyon-dom", replacement: path.resolve(sourceRoot, "index.ts") },
          ],
        },
        build: {
          outDir: "dist",
          minify: false,
          rollupOptions: {
            input: path.join(dir, "src", "main.js"),
            preserveEntrySignatures: "strict",
            output: { entryFileNames: "entry.js", chunkFileNames: "[name].js", format: "es" },
          },
        },
      });
      const files = await readdir(path.join(dir, "dist"));
      for (const file of files.filter((name) => name.endsWith(".js"))) {
        const code = await readFile(path.join(dir, "dist", file), "utf8");
        expect(code, file).not.toContain("registerTemplateBindings");
        expect(code, file).not.toContain("enterBindingLocation(");
        expect(code, file).not.toContain(`"src/page.td"`);
        expect(code, file).not.toContain("__tachyonDev");
        expect(code, file).not.toContain("runtime/diagnostics");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits no binding instrumentation for non-development builds or when the Vite root is unknown", async () => {
    const source = `<script setup>const title = "Dev";</script><main><h1>{title}</h1></main>`;
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const noRoot = tachyonDom({ reactive: true, declarationOutput: false });
    if (typeof noRoot.transform !== "function") throw new Error("Missing transform hook.");
    const withoutRoot = await noRoot.transform.call(context, source, "/absolute/app/src/page.td");
    expect(typeof withoutRoot === "object" ? String(withoutRoot?.code ?? "") : "").not.toContain(
      "__tachyonRegisterBindings",
    );

    const staging = tachyonDom({ reactive: true, declarationOutput: false });
    if (typeof staging.configResolved !== "function" || typeof staging.transform !== "function") {
      throw new Error("Missing hooks.");
    }
    await (staging.configResolved as (config: unknown) => void).call({} as never, {
      command: "build",
      mode: "staging",
      root: "/absolute/app",
    });
    const stagingCode = await staging.transform.call(context, source, "/absolute/app/src/page.td");
    expect(typeof stagingCode === "object" ? String(stagingCode?.code ?? "") : "").not.toContain(
      "__tachyonRegisterBindings",
    );
    const configHook = staging.config as (
      config: unknown,
      env: { command: string; mode: string },
    ) => { define?: Record<string, string> } | undefined;
    expect(
      configHook.call({} as never, {}, { command: "build", mode: "staging" })?.define?.__TACHYON_PRODUCTION__,
    ).toBe("true");
    expect(configHook.call({} as never, {}, { command: "build", mode: "development" })).toBeUndefined();
  });

  it("removes direct generated diagnostics from a production bundle", async () => {
    const compiled = compileTemplate(`<main><h1>{title}</h1><p>{message}</p></main>`);
    if (!compiled.ok) throw new Error(compiled.error.message);
    const dir = await mkdtemp(path.join(process.cwd(), "node_modules", ".cache", "tachyon-diag-direct-prod-"));
    try {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(dir, "src", "generated.js"),
        generateClientModule(compiled.value, {
          reactive: true,
          templateId: "direct-production-template",
          sourceRevision: "direct-production-revision",
        }),
      );
      const sourceRoot = path.resolve(process.cwd(), "src");
      await viteBuild({
        configFile: false,
        logLevel: "silent",
        root: dir,
        mode: "production",
        define: { __TACHYON_PRODUCTION__: "true" },
        resolve: {
          alias: [{ find: /^tachyon-dom\/(.+)$/, replacement: `${sourceRoot}/$1.ts` }],
        },
        build: {
          outDir: "dist",
          minify: true,
          rollupOptions: { input: path.join(dir, "src", "generated.js"), output: { entryFileNames: "entry.js" } },
        },
      });
      const output = await readFile(path.join(dir, "dist", "entry.js"), "utf8");
      expect(output).not.toContain("direct-production-template");
      expect(output).not.toContain("direct-production-revision");
      expect(output).not.toContain("registerTemplateBindings");
      expect(output).not.toContain("enterBindingLocation");
      expect(output).not.toContain("exitBindingLocation");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("type checks templates that are only imported through hydrate-only", async () => {
    const plugin = tachyonDom({ reactive: true, typecheck: true, declarationOutput: false });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const source = `<script setup lang="ts">const user = { name: "Ada" };</script><main><section hydrate><p>{user.missing}</p></section></main>`;
    await expect(plugin.transform.call(context, source, "/src/typed.td?client&hydrate-only")).rejects.toThrow(/TS2339/);
  });

  it("generates one lazy chunk request per top-level hydration boundary", async () => {
    const plugin = tachyonDom();
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const source = `<main><section hydrate>First</section><aside hydrate>Second</aside></main>`;

    const entry = await plugin.transform.call(context, source, "/src/multiple.td");
    const entryCode = typeof entry === "object" ? String(entry?.code ?? "") : "";
    expect(entryCode).toContain(`import("/src/multiple.td?client&tachyon-hydration=td-h-0")`);
    expect(entryCode).toContain(`import("/src/multiple.td?client&tachyon-hydration=td-h-1")`);

    const firstChunk = await plugin.transform.call(context, source, "/src/multiple.td?client&tachyon-hydration=td-h-0");
    const firstChunkCode = typeof firstChunk === "object" ? String(firstChunk?.code ?? "") : "";
    expect(firstChunkCode).toContain(`export const templateHtml = "<section>First</section>"`);
    expect(firstChunkCode).not.toContain("Second");

    await expect(
      plugin.transform.call(context, source, "/src/multiple.td?client&tachyon-hydration=td-h-missing"),
    ).rejects.toThrow("Cannot generate hydration chunk for boundary td-h-missing.");
  });

  it("applies one template whitespace policy to every Vite target", async () => {
    const plugin = tachyonDom({ reactive: true, templateWhitespace: "condense" });
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");
    const context = {
      error(error: string): never {
        throw new Error(error);
      },
    } as never;
    const source = `<main>
  <section hydrate:id={id}>Hello {name}!</section>
</main>`;

    const server = await plugin.transform.call(context, source, "/src/page.td?server");
    const stream = await plugin.transform.call(context, source, "/src/page.td?stream");
    const client = await plugin.transform.call(context, source, "/src/page.td?client");
    const codes = [server, stream, client].map((result) =>
      typeof result === "object" ? String(result?.code ?? "") : "",
    );

    expect(codes.every((code) => !code.includes("\\n  "))).toBe(true);
    expect(codes[0]).toContain("tachyon-hydrate:");
    expect(codes[1]).toContain("tachyon-hydrate:");
    expect(codes[2]).toContain("<!---->");
    expect(codes.every((code) => code.includes("Hello "))).toBe(true);
  });

  it("writes synchronized module declarations during Vite transforms", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-vite-types-"));
    try {
      const output = path.join(dir, "page.td.d.ts");
      const plugin = tachyonDom({ declarationOutput: () => output });
      if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");

      await plugin.transform.call(
        {
          error: (error: string): never => {
            throw new Error(error);
          },
        } as never,
        `<main>{title}</main>`,
        "/src/page.td",
      );

      await expect(readFile(output, "utf8")).resolves.toContain("title: unknown;");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("regenerates adjacent template declarations during normal Vite transforms", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-auto-types-"));
    try {
      const physicalDir = path.join(dir, "physical");
      const aliasDir = path.join(dir, "alias");
      const id = path.join(physicalDir, "page.td");
      await mkdir(physicalDir);
      await symlink(physicalDir, aliasDir, "dir");
      await writeFile(id, `<main>{title}</main>`);
      const plugin = tachyonDom();
      if (typeof plugin.transform !== "function" || typeof plugin.configResolved !== "function") {
        throw new Error("Missing Vite hooks.");
      }
      await plugin.configResolved.call(
        {} as never,
        {
          command: "serve",
          mode: "development",
          root: aliasDir,
        } as never,
      );
      const context = {
        error: (error: string): never => {
          throw new Error(error);
        },
      } as never;

      await plugin.transform.call(context, `<main>{title}</main>`, `${id}?raw`);
      await expect(readFile(`${id}.d.ts`, "utf8")).resolves.toContain("title: unknown;");
      await plugin.transform.call(context, `<main>{title}<small>{subtitle}</small></main>`, `${id}?raw`);
      await expect(readFile(`${id}.d.ts`, "utf8")).resolves.toContain("subtitle: unknown;");

      const generatedId = path.join(aliasDir, "generated.td");
      await plugin.transform.call(context, `<main>{generated}</main>`, `${generatedId}?raw`);
      await expect(readFile(`${generatedId}.d.ts`, "utf8")).resolves.toContain("generated: unknown;");

      const outsideDir = path.join(dir, "outside");
      await mkdir(outsideDir);
      await symlink(outsideDir, path.join(physicalDir, "external"), "dir");
      const escapedId = path.join(aliasDir, "external", "escaped.td");
      await plugin.transform.call(context, `<main>{escaped}</main>`, `${escapedId}?raw`);
      await expect(access(`${escapedId}.d.ts`)).rejects.toMatchObject({ code: "ENOENT" });

      const siblingDir = `${aliasDir}-other`;
      await mkdir(siblingDir);
      const siblingId = path.join(siblingDir, "sibling.td");
      await plugin.transform.call(context, `<main>{sibling}</main>`, `${siblingId}?raw`);
      await expect(access(`${siblingId}.d.ts`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps Vite declaration diagnostics aligned with SFC source locations", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-vite-diagnostic-location-"));
    try {
      const id = path.join(dir, "page.td");
      const source = `<script>\nexport const scope = () => ({});\n</script>\n<main>\n  <if></if>\n</main>`;
      const plugin = tachyonDom();
      if (typeof plugin.transform !== "function" || typeof plugin.configResolved !== "function") {
        throw new Error("Missing Vite hooks.");
      }
      await plugin.configResolved.call({} as never, { command: "serve", mode: "development", root: dir } as never);

      await expect(
        plugin.transform.call(
          {
            error(error: string): never {
              throw new Error(error);
            },
          } as never,
          source,
          `${id}?raw`,
        ),
      ).rejects.toThrow(`${id}:5:3: <if> requires test={condition}.`);
      await expect(access(`${id}.d.ts`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps CLI, Vite, testing, and LSP locations aligned for one SFC fixture", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-cross-surface-diagnostic-"));
    try {
      const id = path.join(dir, "page.td");
      const source = `<script>\nexport const scope = () => ({});\n</script>\n<main>\n  <if></if>\n</main>`;
      await writeFile(id, source);
      const cli = await compileFile({ input: id, target: "server", reactive: false, sourcemap: false });
      expect(cli.ok).toBe(false);
      if (cli.ok) throw new Error("Expected CLI diagnostic.");
      expect(cli.error).toContain(`${id}:5:3:`);
      await expect(renderTdForTest(id)).rejects.toThrow(`${id}:5:3:`);
      expect(diagnosticsForTachyonDocument(source)[0]?.range).toEqual({
        start: { line: 4, character: 2 },
        end: { line: 4, character: 6 },
      });

      const plugin = tachyonDom();
      if (typeof plugin.transform !== "function" || typeof plugin.configResolved !== "function") {
        throw new Error("Missing Vite hooks.");
      }
      await plugin.configResolved.call({} as never, { command: "serve", mode: "development", root: dir } as never);
      await expect(
        plugin.transform.call(
          {
            error(error: string): never {
              throw new Error(error);
            },
          } as never,
          source,
          `${id}?raw`,
        ),
      ).rejects.toThrow(`${id}:5:3:`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports missing scope fields and incorrectly typed handlers from per-file declarations", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-scope-errors-"));
    try {
      const diagnosticsFor = async (name: string, source: string, usage: string): Promise<string[]> => {
        const declarations = generateTachyonModuleTypes(source);
        if (!declarations.ok) throw new Error(declarations.error);
        const declarationFile = path.join(dir, `${name}.td.d.ts`);
        const usageFile = path.join(dir, `${name}.ts`);
        await writeFile(declarationFile, declarations.value);
        await writeFile(usageFile, usage);
        const program = ts.createProgram([usageFile, declarationFile], {
          lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          skipLibCheck: false,
          strict: true,
          target: ts.ScriptTarget.ES2022,
        });
        return ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      };
      const missing = await diagnosticsFor(
        "missing",
        `<script lang="ts">\nexport const scope = () => ({ title: "Home" });\n</script>\n<main>{title}<p>{missing}</p></main>`,
        `import { bind, scope } from "./missing.td";\nbind(document.body, scope());\n`,
      );
      const handler = await diagnosticsFor(
        "handler",
        `<script lang="ts">\nexport const scope = () => ({ onSave: 123 });\n</script>\n<button on:click={onSave}>Save</button>`,
        `import { bind, scope } from "./handler.td";\nbind(document.body, scope());\n`,
      );
      const call = await diagnosticsFor(
        "call",
        `<script lang="ts">\nexport const scope = () => ({ title: "Home" });\n</script>\n<h1>{title}</h1>`,
        `import { bind } from "./call.td";\nbind(document.body, {});\n`,
      );

      expect(missing.some((message) => message.includes("Property 'missing' is missing"))).toBe(true);
      expect(handler.some((message) => message.includes("onSave") && message.includes("(event: Event)"))).toBe(true);
      expect(call.some((message) => message.includes("Argument of type '{}'") && message.includes("title"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exports ambient types for .td modules through a package subpath", async () => {
    const packageJson = JSON.parse(await readFile(path.join(process.cwd(), "package.json"), "utf8")) as {
      exports?: Record<string, { types?: string; import?: string }>;
    };
    const tdModulesExport = packageJson.exports?.["./td-modules"];
    expect(tdModulesExport).toMatchObject({ types: "./dist/tachyon-html.d.ts" });

    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-td-types-"));
    try {
      const packageDir = path.join(dir, "node_modules", "tachyon-dom");
      await mkdir(path.join(packageDir, "dist"), { recursive: true });
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(packageDir, "package.json"),
        JSON.stringify(
          {
            name: "tachyon-dom",
            type: "module",
            exports: { "./td-modules": tdModulesExport },
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(packageDir, "dist", "tachyon-html.d.ts"),
        await readFile(path.join(process.cwd(), "src", "tachyon-html.d.ts"), "utf8"),
      );
      await writeFile(
        path.join(dir, "src", "app.ts"),
        `/// <reference types="tachyon-dom/td-modules" />
import defaultScope, { bind, componentBoundaries, hydrationBoundaries, scope, templateHtml } from "./view.td";
import { bind as bindClient, templateHtml as clientHtml } from "./view.td?client";
import { render, renderHydrationState } from "./view.td?server";
import { stream } from "./view.td?stream";
import rawSource from "./view.td?raw";

const root = document.createElement("main");
const resolvedDefaultScope = typeof defaultScope === "function" ? defaultScope({}) : defaultScope;
const resolvedNamedScope = typeof scope === "function" ? scope(resolvedDefaultScope) : scope;
const cleanup = bind(root, resolvedNamedScope);
if (typeof cleanup === "function") {
  cleanup();
}
bindClient(root, {});
const rendered: string = render({ title: "Home" });
const state: string = renderHydrationState("route", { ok: true });
const raw: string = rawSource;
const html: string = templateHtml + clientHtml + rendered + state + raw;
const markers: readonly unknown[] = hydrationBoundaries;
const components: readonly unknown[] = componentBoundaries;
const chunks: AsyncIterable<string> = stream({});
void html;
void markers;
void components;
void chunks;
`,
      );
      await writeFile(
        path.join(dir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              lib: ["ES2022", "DOM", "DOM.Iterable"],
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
            },
            include: ["src"],
          },
          null,
          2,
        ),
      );

      const configPath = path.join(dir, "tsconfig.json");
      const config = ts.readConfigFile(configPath, ts.sys.readFile);
      const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dir);
      const program = ts.createProgram(parsed.fileNames, parsed.options);
      const diagnostics = ts.getPreEmitDiagnostics(program);

      expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual(
        [],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("verifies package export and bin artifacts before release", async () => {
    const packageJson = JSON.parse(await readFile(path.join(process.cwd(), "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const workflow = await readFile(path.join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
    expect(packageJson.scripts?.["verify:package"]).toBe(
      "node scripts/verify-package-artifacts.mjs && node scripts/verify-middleware-context-types.mjs && node scripts/verify-client-route-types.mjs",
    );
    expect(packageJson.scripts?.["verify:client-route-types"]).toBe("node scripts/verify-client-route-types.mjs");
    expect(packageJson.scripts?.["verify:starters"]).toBe("node scripts/verify-generated-starters.mjs");
    expect(workflow).toContain("pnpm verify:package");
    expect(workflow).toContain("pnpm verify:starters");
    await expect(
      readFile(path.join(process.cwd(), "scripts", "verify-generated-starters.mjs"), "utf8"),
    ).resolves.toContain('"create-tachyon-dom"');

    const realResult = await verifyPackageArtifacts({ packageDir: process.cwd(), checkPack: false });
    expect(realResult.ok).toBe(true);
    if (!realResult.ok) {
      throw new Error(realResult.error);
    }
    expect(realResult.value.checkedFiles).toContain("dist/tachyon-html.d.ts");

    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-package-artifacts-"));
    try {
      await mkdir(path.join(dir, "dist"), { recursive: true });
      await writeFile(path.join(dir, "dist", "index.js"), "export {};\n");
      await writeFile(path.join(dir, "dist", "index.d.ts"), "export {};\n");
      await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify(
          {
            name: "fixture-package",
            version: "0.0.0",
            type: "module",
            files: ["dist"],
            bin: { fixture: "./dist/cli.js" },
            exports: {
              ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
              "./missing": { types: "./dist/missing.d.ts" },
            },
          },
          null,
          2,
        ),
      );

      const missing = await verifyPackageArtifacts({ packageDir: dir, checkPack: true });
      expect(missing.ok).toBe(false);
      expect(!missing.ok && missing.error).toContain("bin.fixture -> ./dist/cli.js");
      expect(!missing.ok && missing.error).toContain("exports../missing.types -> ./dist/missing.d.ts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates and dry-runs both npm packages before ordered publication", async () => {
    const workflow = await readFile(path.join(process.cwd(), ".github", "workflows", "release.yml"), "utf8");
    const createPackage = JSON.parse(
      await readFile(path.join(process.cwd(), "packages", "create-tachyon-dom", "package.json"), "utf8"),
    ) as { version?: string; files?: string[]; dependencies?: Record<string, string> };
    const ci = await readFile(".github/workflows/ci.yml", "utf8");
    expect(ci).toContain("workflow_call:");
    expect(workflow).toContain("uses: ./.github/workflows/ci.yml");
    expect(workflow).toMatch(/verify:\n\s+needs: required-ci/);
    const preparation = workflow.indexOf("pnpm prepare:release");
    const releaseGates = [
      "pnpm verify:starters",
      "pnpm check:browser-entry",
      "pnpm check:browser-feature-budgets",
      "pnpm check:client-bundle-attribution",
      "pnpm check:quick-example-size",
      "pnpm verify:whitespace-types",
    ];
    const dryRun = workflow.indexOf("--dry-run-artifacts", preparation);
    const upload = workflow.indexOf("actions/upload-artifact@", dryRun);
    const publishJob = workflow.indexOf("publish:", upload);
    const artifactVerification = workflow.indexOf("--verify-artifacts", publishJob);
    const preflight = workflow.indexOf("preflight-release-publication.mjs", artifactVerification);
    const rootPublish = workflow.indexOf("--package root", preflight);
    const createPublish = workflow.indexOf("--package create", rootPublish + 1);

    expect(preparation).toBeGreaterThan(-1);
    for (const command of releaseGates) {
      expect(ci).toContain(command);
      expect(workflow).not.toContain(`- run: ${command}\n`);
    }
    expect(dryRun).toBeGreaterThan(preparation);
    expect(upload).toBeGreaterThan(dryRun);
    expect(publishJob).toBeGreaterThan(upload);
    expect(artifactVerification).toBeGreaterThan(publishJob);
    expect(preflight).toBeGreaterThan(artifactVerification);
    expect(rootPublish).toBeGreaterThan(preflight);
    expect(createPublish).toBeGreaterThan(rootPublish);
    expect(workflow).toContain("permissions: {}\n");
    expect(workflow).toContain("group: tachyon-dom-npm-release");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).toMatch(
      /publish:\n\s+needs: verify[\s\S]+permissions:\n\s+contents: read\n\s+id-token: write\n\s+steps:/,
    );
    expect(workflow).not.toContain("finalize-release-tags.mjs");
    expect(workflow).not.toContain("NPM_TOKEN");
    expect(workflow).toContain("actions/download-artifact@");
    // Everything the release path runs must be pinned to a full commit SHA, never a moving tag.
    // Asserting the shape rather than specific SHAs still fails an unpinned addition, and unlike a
    // list of literals it does not have to be rewritten for a routine action version bump.
    const externalUses = [workflow, ci].flatMap((source) =>
      [...source.matchAll(/uses: (?!\.\/)(\S+)/g)].map((match) => match[1]),
    );
    expect(externalUses.length).toBeGreaterThan(0);
    for (const reference of externalUses) {
      expect(reference).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
    expect(createPackage.files).toContain("LICENSE");
    expect(createPackage.dependencies?.["tachyon-dom"]).toBe(createPackage.version);
  });

  it("packages a Cloudflare Pages worker with copied assets and ASSETS fallback", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-pages-package-"));
    try {
      const publicDir = path.join(dir, "public");
      const srcDir = path.join(dir, "src");
      const outDir = path.join(dir, "pages");
      await mkdir(path.join(publicDir, "assets"), { recursive: true });
      await mkdir(srcDir, { recursive: true });
      await writeFile(path.join(publicDir, "assets", "app.css"), "body{color:red}");
      await writeFile(
        path.join(srcDir, "entry.ts"),
        `export const renderRequest = (request, env) => new Response(String(env.SSR_API_BASE_URL) + ":" + new URL(request.url).pathname, { headers: { "x-rendered": "yes" } });\n`,
      );

      const result = await packageCloudflarePages({
        assetsDir: publicDir,
        entry: path.join(srcDir, "entry.ts"),
        outDir,
        runtimeEnvKeys: ["SSR_API_BASE_URL"],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error(result.error);
      }
      expect(await readdir(outDir)).toContain("_worker.js");
      expect(await readFile(path.join(outDir, "assets", "app.css"), "utf8")).toBe("body{color:red}");
      const workerCode = await readFile(result.value.workerPath, "utf8");
      const workerModule = (await import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(workerCode).toString("base64")}`
      )) as {
        default: { fetch: (request: Request, env: Record<string, unknown>, ctx: unknown) => Promise<Response> };
      };
      const assetFetch = vi.fn((request: Request) =>
        new URL(request.url).pathname === "/assets/app.css"
          ? new Response("asset css", { headers: { "content-type": "text/css" } })
          : new Response("missing", { status: 404 }),
      );

      const asset = await workerModule.default.fetch(
        new Request("https://example.com/assets/app.css"),
        { ASSETS: { fetch: assetFetch }, SSR_API_BASE_URL: "https://api.example" },
        {},
      );
      expect(await asset.text()).toBe("asset css");

      const page = await workerModule.default.fetch(
        new Request("https://example.com/dashboard"),
        { ASSETS: { fetch: assetFetch }, SSR_API_BASE_URL: "https://api.example" },
        {},
      );
      expect(page.headers.get("x-rendered")).toBe("yes");
      expect(await page.text()).toBe("https://api.example:/dashboard");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loads .td entry modules that auto-mount exported mount functions", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.load !== "function") {
      throw new Error("Missing load hook.");
    }

    const code = await plugin.load.call({} as never, "/src/app.td?entry&mount=start&root=%23root", {} as never);

    expect(code).toContain(`import * as module from "/src/app.td";`);
    expect(code).toContain(`document.querySelector("#root")`);
    expect(code).toContain(`module["start"]`);
    expect(code).toContain(`void mount(root);`);
  });

  it("logs dev server requests from the Vite plugin", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-vite-log-"));
    const logs: string[] = [];
    const server = await createServer({
      root: dir,
      logLevel: "silent",
      plugins: [
        tachyonDom({
          requestLog: {
            logger: (message) => logs.push(message),
          },
        }),
      ],
      server: {
        host: "127.0.0.1",
        port: 0,
      },
    });
    try {
      await writeFile(path.join(dir, "index.html"), `<main>ok</main>`);
      await server.listen();
      const localUrl = server.resolvedUrls?.local.find((url) => url.startsWith("http://127.0.0.1"));
      if (!localUrl) {
        throw new Error("Missing Vite local URL.");
      }

      const response = await fetch(`${localUrl}?token=secret`);
      await response.text();

      expect(logs.some((line) => /^GET \/ 200 \d+ms$/.test(line))).toBe(true);
      expect(logs.some((line) => line.includes("secret"))).toBe(false);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves SSR app HTML through the Vite app preset", async () => {
    const app = defineApp({
      pages: [
        {
          path: "/",
          fileName: "index.html",
          template: `<section><h1>{title}</h1></section>`,
          scope: { title: "Home" },
        },
      ],
    });
    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-vite-app-"));
    const server = await createServer({
      root: dir,
      logLevel: "silent",
      plugins: [tachyonApp(app)],
      server: {
        host: "127.0.0.1",
        port: 0,
      },
    });
    try {
      await server.listen();
      const localUrl = server.resolvedUrls?.local.find((url) => url.startsWith("http://127.0.0.1"));
      if (!localUrl) {
        throw new Error("Missing Vite local URL.");
      }

      const response = await fetch(localUrl);
      const html = await response.text();

      expect(response.status).toBe(200);
      expect(html).toContain("<h1>Home</h1>");
      expect(html).toContain('<main id="app">');
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves request-scoped SSR through a Vite middleware preset", async () => {
    type TachyonSsrForTest = (options: {
      fetch: (request: Request, context: { clientScript?: string }) => Response | Promise<Response>;
      staticAssets?: { rootDir: string; basePath?: string; fallthroughOnNotFound?: boolean };
      clientScript?: string | ((request: Request) => string | Promise<string>);
    }) => Plugin;
    const tachyonSsr = (viteIntegration as typeof viteIntegration & { tachyonSsr?: TachyonSsrForTest }).tachyonSsr;
    expect(tachyonSsr).toBeTypeOf("function");
    if (!tachyonSsr) {
      throw new Error("Missing tachyonSsr export.");
    }

    const dir = await mkdtemp(path.join(tmpdir(), "tachyon-dom-vite-ssr-"));
    const seenPaths: string[] = [];
    const server = await createServer({
      root: dir,
      logLevel: "silent",
      plugins: [
        tachyonSsr({
          fetch: (request, context) => {
            const url = new URL(request.url);
            seenPaths.push(`${url.pathname}${url.search}`);
            return new Response(
              `<main>${url.searchParams.get("name") ?? "Guest"}</main><script type="module" src="${context.clientScript ?? ""}"></script>`,
              { headers: { "content-type": "text/html; charset=utf-8" } },
            );
          },
          staticAssets: { rootDir: path.join(dir, "public"), basePath: "/", fallthroughOnNotFound: true },
          clientScript: (request) =>
            new URL(request.url).searchParams.has("prod") ? "/client/main.js" : "/src/client/main.ts",
        }),
      ],
      server: {
        host: "127.0.0.1",
        port: 0,
      },
    });
    try {
      await mkdir(path.join(dir, "public"), { recursive: true });
      await mkdir(path.join(dir, "src", "client"), { recursive: true });
      await writeFile(path.join(dir, "public", "logo.txt"), "static asset");
      await writeFile(path.join(dir, "src", "client", "main.ts"), "export const started = true;");

      await server.listen();
      const localUrl = server.resolvedUrls?.local.find((url) => url.startsWith("http://127.0.0.1"));
      if (!localUrl) {
        throw new Error("Missing Vite local URL.");
      }

      const page = await fetch(`${localUrl}dashboard?name=Ada`);
      const pageHtml = await page.text();
      const prodPage = await fetch(`${localUrl}dashboard?name=Ada&prod=1`);
      const prodHtml = await prodPage.text();
      const asset = await fetch(`${localUrl}logo.txt`);
      const assetText = await asset.text();
      const viteClient = await fetch(`${localUrl}@vite/client`);
      await viteClient.text();
      const sourceModule = await fetch(`${localUrl}src/client/main.ts`);
      const sourceModuleText = await sourceModule.text();

      expect(page.status).toBe(200);
      expect(pageHtml).toContain("<main>Ada</main>");
      expect(pageHtml).toContain(`src="/src/client/main.ts"`);
      expect(prodHtml).toContain(`src="/client/main.js"`);
      expect(asset.status).toBe(200);
      expect(assetText).toBe("static asset");
      expect(viteClient.status).toBe(200);
      expect(sourceModule.status).toBe(200);
      expect(sourceModuleText).toContain("started");
      expect(seenPaths).toEqual(["/dashboard?name=Ada", "/dashboard?name=Ada&prod=1"]);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits production source maps by default and exposes artifacts for upload hooks", async () => {
    const uploaded: string[] = [];
    const plugin = tachyonDom({
      onSourceMap: ({ id }) => {
        uploaded.push(id);
      },
    });
    if (typeof plugin.configResolved === "function") {
      await plugin.configResolved.call({} as never, { command: "build", mode: "production" } as never);
    } else if (plugin.configResolved) {
      await plugin.configResolved.handler.call({} as never, { command: "build", mode: "production" } as never);
    }
    if (typeof plugin.transform !== "function") {
      throw new Error("Missing transform hook.");
    }

    const result = await plugin.transform.call(
      {
        error(error: string): never {
          throw new Error(error);
        },
      } as never,
      `<button>{label}</button>`,
      "/src/button.tachyon.html",
    );

    expect(typeof result === "object" && result?.code).not.toContain("sourceMappingURL");
    expect(uploaded).toEqual(["/src/button.tachyon.html"]);
    expect(
      shouldEmitSourceMap({ sourcemap: true, productionSourceMap: false, command: "build", mode: "production" }),
    ).toBe(true);
  });

  it.each(["staging", "test"])("omits source maps from complete %s build transforms by default", async (mode) => {
    const source = `<button>{label}</button>`;
    const uploaded: string[] = [];
    const plugin = tachyonDom({
      onSourceMap: ({ id }) => {
        uploaded.push(id);
      },
    });
    if (typeof plugin.configResolved === "function") {
      await plugin.configResolved.call({} as never, { command: "build", mode } as never);
    } else if (plugin.configResolved) {
      await plugin.configResolved.handler.call({} as never, { command: "build", mode } as never);
    }
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");

    const result = await plugin.transform.call(
      {
        error(error: string): never {
          throw new Error(error);
        },
      } as never,
      source,
      `/src/${mode}.tachyon.html`,
    );
    const code = typeof result === "object" && result?.code ? String(result.code) : "";

    expect(code).not.toContain("sourceMappingURL");
    expect(code).not.toContain(source);
    expect(uploaded).toEqual([`/src/${mode}.tachyon.html`]);
  });

  it("embeds production source only after explicit opt-in", async () => {
    const source = `<button>{label}</button>`;
    const plugin = tachyonDom({ productionSourceMap: true });
    if (typeof plugin.configResolved === "function") {
      await plugin.configResolved.call({} as never, { command: "build", mode: "production" } as never);
    } else if (plugin.configResolved) {
      await plugin.configResolved.handler.call({} as never, { command: "build", mode: "production" } as never);
    }
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");

    const result = await plugin.transform.call(
      {
        error(error: string): never {
          throw new Error(error);
        },
      } as never,
      source,
      "/src/button.tachyon.html",
    );
    const code = typeof result === "object" && result?.code ? String(result.code) : "";
    const encoded = code.split("base64,")[1]?.trim();
    if (!encoded) throw new Error("Missing production source map.");
    const map = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SourceMap;

    expect(map.sourcesContent).toEqual([source]);
  });

  it("keeps source-map upload hooks independent from inline emission", async () => {
    const uploaded: string[] = [];
    const plugin = tachyonDom({
      sourcemap: false,
      onSourceMap: ({ id }) => {
        uploaded.push(id);
      },
    });
    if (typeof plugin.configResolved === "function") {
      await plugin.configResolved.call({} as never, { command: "build", mode: "production" } as never);
    } else if (plugin.configResolved) {
      await plugin.configResolved.handler.call({} as never, { command: "build", mode: "production" } as never);
    }
    if (typeof plugin.transform !== "function") throw new Error("Missing transform hook.");

    const result = await plugin.transform.call(
      {
        error: (error: string): never => {
          throw new Error(error);
        },
      } as never,
      `<button>{label}</button>`,
      "/src/button.tachyon.html",
    );

    expect(typeof result === "object" && result?.code).not.toContain("sourceMappingURL");
    expect(uploaded).toEqual(["/src/button.tachyon.html"]);
  });

  it("documents production source-map defaults and precedence", async () => {
    const appVite = await readFile("docs/app-vite.md", "utf8");

    expect(appVite).toContain("All build commands omit inline source maps by default");
    expect(appVite).toContain("custom modes such as `staging` and `test`");
    expect(appVite).toContain("`sourcemap` has highest precedence");
    expect(appVite).toContain("`productionSourceMap: true`");
    expect(appVite).toContain("`onSourceMap` still receives the map when inline emission is disabled");
  });

  it("generates a virtual route manifest with lazy route modules", async () => {
    const plugin = tachyonDomRoutes({
      routes: [
        { id: "home", path: "/", module: "/src/routes/index.td" },
        { id: "user", path: "/users/:id", module: "/src/routes/users/[id].tachyon.html" },
      ],
      files: ["/src/routes/about.td"],
      rootDir: "/src/routes",
    });
    if (typeof plugin.resolveId !== "function" || typeof plugin.load !== "function") {
      throw new Error("Missing virtual module hooks.");
    }

    const resolved = await plugin.resolveId.call({} as never, "virtual:tachyon-dom/routes", undefined, {} as never);
    const code = await plugin.load.call({} as never, resolved as string, {} as never);

    expect(resolved).toBe("\0virtual:tachyon-dom/routes");
    expect(code).toContain(`export const manifest = routes.map`);
    expect(code).toContain(`module: () => import("/src/routes/users/[id].tachyon.html")`);
    expect(code).toContain(`module: () => import("/src/routes/index.td")`);
    expect(code).toContain(`path: "/about"`);
  });

  it("wires hydration diagnostics into Vite entry modules", async () => {
    const plugin = tachyonDom({ reactive: true });
    if (typeof plugin.load !== "function") {
      throw new Error("Missing load hook.");
    }

    const code = await plugin.load.call({} as never, "/src/view.td?entry", {} as never);

    expect(code).toContain(`reportHydrationDiagnostics`);
    expect(code).toContain(`import.meta.hot`);
    expect(code).toContain(`module.hydrationBoundaries`);
  });

  it("sends route HMR updates for changed route modules", () => {
    const plugin = tachyonDomRoutes({
      routes: [{ id: "home", path: "/", module: "/src/routes/index.td" }],
    });
    if (typeof plugin.handleHotUpdate !== "function") {
      throw new Error("Missing HMR hook.");
    }
    const module = { id: "\0virtual:tachyon-dom/routes" };
    const sent: unknown[] = [];

    const result = plugin.handleHotUpdate.call(
      {} as never,
      {
        file: "/src/routes/index.td",
        modules: [{ id: "/src/routes/index.td" }],
        server: {
          ws: {
            send: (payload: unknown) => sent.push(payload),
          },
          moduleGraph: {
            getModuleById: () => module,
            invalidateModule: (invalidated: unknown) => sent.push({ invalidated }),
          },
        },
      } as never,
    );

    expect(result).toEqual([module, { id: "/src/routes/index.td" }]);
    expect(sent).toContainEqual({
      type: "custom",
      event: "tachyon-dom:routes-update",
      data: { routeIds: ["home"] },
    });
  });
});
