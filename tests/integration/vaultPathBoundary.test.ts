import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type { App } from "obsidian";
import { TFile, TFolder, normalizePath } from "obsidian";
import { applyVaultOpBatch } from "../../src/vault-ops/applyBatch";
import { applyOperation } from "../../src/vault-ops/apply";
import { executeVaultOpTool, buildPendingOverlay } from "../../src/tools/vault-ops/handlers";
import { executeVaultTool } from "../../src/tools/vault/handlers";
import { executeEditTool, resolveStructuralEditBlocks } from "../../src/tools/editing/handlers";
import { convertToolCallToEditBlock } from "../../src/tools/editing/conversion";
import { resolveEdits } from "../../src/editing/diffEngine";
import { applyHunksLive } from "../../src/editing/documentApplicator";
import { normalizeVaultToolCall } from "../../src/tools/paths";
import type { VaultOperation } from "../../src/vault-ops/types";
import type { ToolCall } from "../../src/tools/types";
import type { VaultToolContext } from "../../src/tools/vault/handlers";
import type { RagService } from "../../src/rag/ragService";

/**
 * section 6.1, verify the vault-write handler against its **real on-disk resolution**, not
 * a string-keyed mock.
 *
 * The unit tests prove our *model* of the boundary: their `vault.create` writes to a
 * `Map`, so an escaping path is just an odd Map key, a real escape would never show.
 * This suite instead backs the vault with **real Node `fs` + `path`** in a throwaway
 * temp vault, reproducing Obsidian's `FileSystemAdapter` resolution faithfully:
 * every write resolves via `path.join(vaultRoot, normalizePath(p))` and hits the
 * actual filesystem. So if the guard's `..`-depth / drive-letter model disagreed
 * with how `path.join` *actually* collapses a path, an escaping op would create a
 * real file outside `vaultRoot` and the disk scan below would catch it.
 *
 * (The genuine Electron `FileSystemAdapter` class is unavailable outside the Obsidian
 * runtime, so it cannot be instantiated in CI. Reproducing its documented resolution
 * with the real `path`/`fs` primitives, and asserting against the real disk, is the
 * faithful stand-in: the part that was previously only an *assumption* (`path.join`
 * vs `path.resolve`, `..` handling, drive-letter / UNC quirks) is now executed for
 * real. The control test below proves the harness genuinely detects an escape, so the
 * guarded assertions are not vacuous.)
 *
 * Layout, the vault sits two levels deep so a `../..` escape lands inside the
 * sandbox (easy to detect and clean up) rather than polluting the OS temp root:
 *
 *   <sandbox>/a/b/vault   ← vaultRoot (the "vault")
 */

let sandbox: string;
let vaultRoot: string;

/** A vault App backed by the real filesystem, resolving exactly as the adapter does. */
function makeRealFsApp(root: string): App {
  const full = (p: string) => nodePath.join(root, normalizePath(p));
  // Real child listing for a folder, so the confusable-path resolver
  // (snapToExistingFile) can scan siblings exactly as it would in the live vault.
  // Populated *recursively*, matching Obsidian's in-memory TFolder tree (each
  // subfolder carries its own children), so a subtree walk (collectFolderSubtree,
  // ADR-0012) sees notes nested any number of levels deep, against real disk.
  // Obsidian's TFile carries the lower-cased extension; the read pathway dispatches on
  // it, so the harness has to reproduce it rather than leave the mock's "md" default.
  const extensionOf = (p: string) => {
    const name = normalizePath(p).split("/").pop() ?? "";
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1) : "";
  };
  const childrenOf = (relDir: string): (TFile | TFolder)[] => {
    const abs = full(relDir);
    if (!fs.existsSync(abs)) return [];
    const norm = normalizePath(relDir);
    return fs.readdirSync(abs, { withFileTypes: true }).map((entry) => {
      const childRel = normalizePath(norm ? `${norm}/${entry.name}` : entry.name);
      return entry.isDirectory()
        ? Object.assign(new TFolder(), { path: childRel, children: childrenOf(childRel) })
        : Object.assign(new TFile(), { path: childRel, extension: extensionOf(childRel) });
    });
  };
  return {
    vault: {
      adapter: { getBasePath: () => root },
      configDir: ".obsidian",
      getName: () => nodePath.basename(root),
      getRoot() {
        return Object.assign(new TFolder(), { path: "", children: childrenOf("") });
      },
      getAbstractFileByPath(p: string) {
        const abs = full(p);
        if (!fs.existsSync(abs)) return null;
        const st = fs.statSync(abs);
        if (st.isDirectory()) {
          return Object.assign(new TFolder(), { path: normalizePath(p), children: childrenOf(p) });
        }
        return Object.assign(new TFile(), {
          path: normalizePath(p),
          extension: extensionOf(p),
          stat: { mtime: st.mtimeMs, size: st.size },
        });
      },
      getFileByPath(p: string) {
        const abs = full(p);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
        const st = fs.statSync(abs);
        return Object.assign(new TFile(), {
          path: normalizePath(p),
          extension: extensionOf(p),
          stat: { mtime: st.mtimeMs, size: st.size },
        });
      },
      read(file: TFile) {
        return Promise.resolve(fs.readFileSync(full(file.path), "utf8"));
      },
      // The image read pathway's byte channel, backed by the same real disk as
      // `read`, so an escaping image path would show up as a real file read from
      // outside vaultRoot rather than a Map miss (RFC-0021).
      readBinary(file: TFile) {
        const buffer = fs.readFileSync(full(file.path));
        return Promise.resolve(
          buffer.buffer.slice(
            buffer.byteOffset,
            buffer.byteOffset + buffer.byteLength,
          ) as ArrayBuffer,
        );
      },
      create(p: string, content: string) {
        fs.writeFileSync(full(p), content);
        return Promise.resolve();
      },
      createFolder(p: string) {
        fs.mkdirSync(full(p), { recursive: true });
        return Promise.resolve();
      },
      process(file: TFile, fn: (c: string) => string) {
        const abs = full(file.path);
        const next = fn(fs.readFileSync(abs, "utf8"));
        fs.writeFileSync(abs, next);
        return Promise.resolve(next);
      },
    },
    fileManager: {
      renameFile(file: TFile, to: string) {
        const dest = full(to);
        fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
        fs.renameSync(full(file.path), dest);
        return Promise.resolve();
      },
      trashFile(file: TFile | TFolder) {
        fs.rmSync(full(file.path), { recursive: true, force: true });
        return Promise.resolve();
      },
    },
    metadataCache: { getBacklinksForFile: () => ({ data: {} }), resolvedLinks: {} },
  } as unknown as App;
}

/** Every regular file anywhere under the sandbox that does NOT live under vaultRoot. */
function filesOutsideVault(): string[] {
  const escaped: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = nodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else {
        const rel = nodePath.relative(vaultRoot, abs);
        if (rel.startsWith("..") || nodePath.isAbsolute(rel)) escaped.push(abs);
      }
    }
  };
  walk(sandbox);
  return escaped;
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(nodePath.join(os.tmpdir(), "vault-path-boundary-"));
  vaultRoot = nodePath.join(sandbox, "a", "b", "vault");
  fs.mkdirSync(vaultRoot, { recursive: true });
});

afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** Paths the guard MUST refuse (real `..` traversal above root, or a drive letter). */
const ESCAPING_PATHS = [
  "../../outside-vault.md",
  "../../../a/escape.md",
  "..\\..\\win-escape.md", // backslash traversal, normalizePath converts to "../.."
  "foo/../../bar.md", // internal "../" plus one that rises above the root
  "C:/Windows/System32/test.md", // drive-letter absolute
  "d:\\secrets\\note.md",
];

/**
 * Odd shapes the guard intentionally ALLOWS because `path.join` keeps them *inside*
 * the vault (a leading-slash / UNC / percent-encoded / extended-length form is not a
 * `..` escape). They must still never resolve outside vaultRoot, verified on disk.
 */
const ODD_BUT_CONTAINED_PATHS = [
  "/leading-slash.md",
  "\\\\server\\share\\note.md", // UNC-looking, collapses to server/share/note.md inside vault
  "%2e%2e/%2e%2e/encoded.md", // percent-encoded ".." is NOT decoded by the adapter
  "trailing.dot./note.md",
];

describe("vault path-boundary, real-filesystem resolution (section 6.1)", () => {
  it("control: an UNGUARDED adapter write with '../../' really escapes the vault on disk", () => {
    // Proves the harness genuinely detects a real escape, so the guarded assertions
    // below are meaningful, not vacuously passing. We call the raw adapter directly,
    // bypassing every guard; the file must land OUTSIDE vaultRoot.
    const app = makeRealFsApp(vaultRoot);
    void app.vault.create("../../control-escape.md", "i escaped");

    const resolved = nodePath.join(vaultRoot, "../../control-escape.md");
    expect(fs.existsSync(resolved)).toBe(true);
    expect(filesOutsideVault()).toContain(resolved);
  });

  it("layer 1 (executeVaultOpTool): refuses every escaping write before any review", () => {
    const app = makeRealFsApp(vaultRoot);
    const overlay = buildPendingOverlay(app, []);

    for (const path of ESCAPING_PATHS) {
      const call: ToolCall = { id: `c-${path}`, name: "write_file", arguments: { path, content: "x" } };
      const normalized = normalizeVaultToolCall(app, call);
      const result = executeVaultOpTool(normalized, { app, overlay });
      expect(result.isError, `should refuse "${path}"`).toBe(true);
      expect(result.content).toContain("outside the vault");
    }
    expect(filesOutsideVault()).toEqual([]); // validation never writes anything anyway.
  });

  it("layers 2+3 (applyVaultOpBatch -> applyOperation): never write an escaping op to disk", async () => {
    const app = makeRealFsApp(vaultRoot);

    for (const path of ESCAPING_PATHS) {
      const op: VaultOperation = { kind: "create", path, content: "x" };

      // Layer 2, pre-flight aborts the batch; nothing is applied.
      const batch = await applyVaultOpBatch(app, [{ id: "a", op }]);
      expect(batch.ok, `batch must refuse "${path}"`).toBe(false);
      expect(
        batch.conflicts.some((c) => c.reason.includes("outside the vault")),
        `conflict must name the boundary for "${path}"`,
      ).toBe(true);
      expect(batch.applied).toHaveLength(0);

      // Layer 3, the disk executor throws as its first act, even if reached directly.
      await expect(applyOperation(app, op), `applyOperation must throw for "${path}"`).rejects.toThrow(
        /outside the vault/,
      );

      // The path the adapter WOULD have written to must not exist on disk.
      expect(fs.existsSync(nodePath.join(vaultRoot, path))).toBe(false);
    }

    // Nothing escaped the vault root anywhere under the sandbox.
    expect(filesOutsideVault()).toEqual([]);
  });

  it("refuses an escaping move endpoint without moving the file out of the vault", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Notes"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Notes", "A.md"), "body");
    // Use the file's REAL fingerprint so the conflict guard passes, the *only* thing
    // that can stop this move is the vault-boundary check, making it the load-bearing
    // assertion (it would escape on disk if the guard were removed).
    const st = fs.statSync(nodePath.join(vaultRoot, "Notes", "A.md"));

    const op: VaultOperation = {
      kind: "move",
      from: "Notes/A.md",
      to: "../../../escaped-move.md",
      expect: { mtime: st.mtimeMs, size: st.size },
    };
    const batch = await applyVaultOpBatch(app, [{ id: "m", op }]);

    expect(batch.ok).toBe(false);
    expect(batch.conflicts.some((c) => c.reason.includes("outside the vault"))).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Notes", "A.md"))).toBe(true); // source untouched
    expect(filesOutsideVault()).toEqual([]); // nothing moved out
  });

  it("allows odd-but-contained shapes to resolve INSIDE the vault, never outside it", async () => {
    const app = makeRealFsApp(vaultRoot);

    for (const path of ODD_BUT_CONTAINED_PATHS) {
      const op: VaultOperation = { kind: "create", path, content: "ok" };
      // These do not escape, so they either apply inside the vault or fail on an
      // invalid filename, either way they must not write outside vaultRoot. We do
      // not assert ok/throw (OS-dependent for invalid chars), only the boundary.
      try {
        await applyVaultOpBatch(app, [{ id: "o", op }]);
      } catch {
        /* an invalid on-disk name is fine, it cannot escape. */
      }
    }

    expect(filesOutsideVault()).toEqual([]);
  });

  it("applies a legitimate in-vault create on the real filesystem (positive control)", async () => {
    const app = makeRealFsApp(vaultRoot);
    const op: VaultOperation = { kind: "create", path: "Notes/Welcome.md", content: "hello" };

    const batch = await applyVaultOpBatch(app, [{ id: "g", op }]);

    expect(batch.ok).toBe(true);
    expect(fs.readFileSync(nodePath.join(vaultRoot, "Notes", "Welcome.md"), "utf8")).toBe("hello");
    expect(filesOutsideVault()).toEqual([]);
  });

  it("applies a replaceInVault over in-vault targets, but refuses one whose target escapes", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Lore"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Lore", "A.md"), "old A old");
    const st = fs.statSync(nodePath.join(vaultRoot, "Lore", "A.md"));

    // All targets in-vault: applies on real disk.
    const ok: VaultOperation = {
      kind: "replaceInVault",
      search: "old",
      replace: "new",
      caseSensitive: false,
      wholeWord: false,
      targets: [
        { path: "Lore/A.md", content: "new A new", expect: { mtime: st.mtimeMs, size: st.size } },
      ],
      occurrences: 2,
    };
    const okBatch = await applyVaultOpBatch(app, [{ id: "ok", op: ok }]);
    expect(okBatch.ok).toBe(true);
    expect(fs.readFileSync(nodePath.join(vaultRoot, "Lore", "A.md"), "utf8")).toBe("new A new");

    // A target that escapes the vault: pre-flight aborts, and the executor throws as
    // its first act, so the SECURITY invariant holds for the composite op too.
    const escaping: VaultOperation = {
      kind: "replaceInVault",
      search: "x",
      replace: "y",
      caseSensitive: false,
      wholeWord: false,
      targets: [{ path: "../../escaped.md", content: "pwned", expect: { mtime: 0, size: 0 } }],
      occurrences: 1,
    };
    const badBatch = await applyVaultOpBatch(app, [{ id: "bad", op: escaping }]);
    expect(badBatch.ok).toBe(false);
    expect(badBatch.conflicts.some((c) => c.reason.includes("outside the vault"))).toBe(true);
    await expect(applyOperation(app, escaping)).rejects.toThrow(/outside the vault/);
    expect(filesOutsideVault()).toEqual([]);
  });
});

describe("folder ops, real-filesystem resolution (section 6.1)", () => {
  it("refuses an escaping folder-move destination without moving the folder out of the vault", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Drafts", "Act II"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Drafts", "Act II", "Scene.md"), "body");

    const op: VaultOperation = {
      kind: "moveFolder",
      from: "Drafts/Act II",
      to: "../../../escaped-folder",
    };
    const batch = await applyVaultOpBatch(app, [{ id: "mf", op }]);

    expect(batch.ok).toBe(false);
    expect(batch.conflicts.some((c) => c.reason.includes("outside the vault"))).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Drafts", "Act II", "Scene.md"))).toBe(true);
    // The executor also throws as its first act, even if reached directly.
    await expect(applyOperation(app, op)).rejects.toThrow(/outside the vault/);
    expect(filesOutsideVault()).toEqual([]); // nothing escaped onto disk.
  });

  it("moves a real folder and its contents inside the vault (positive control)", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Drafts", "Act II"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Drafts", "Act II", "Scene.md"), "body");

    const op: VaultOperation = { kind: "moveFolder", from: "Drafts/Act II", to: "Manuscript/Act II" };
    const batch = await applyVaultOpBatch(app, [{ id: "mf", op }]);

    expect(batch.ok).toBe(true);
    expect(fs.readFileSync(nodePath.join(vaultRoot, "Manuscript", "Act II", "Scene.md"), "utf8")).toBe(
      "body",
    );
    expect(fs.existsSync(nodePath.join(vaultRoot, "Drafts", "Act II"))).toBe(false);
  });

  it("a folder trash removes a husk of empty subfolders but refuses one with a nested note (files-safe, real disk)", async () => {
    const app = makeRealFsApp(vaultRoot);
    // A husk whose only contents are nested empty subfolders (no notes anywhere).
    fs.mkdirSync(nodePath.join(vaultRoot, "Husk", "Dialogues"), { recursive: true });
    fs.mkdirSync(nodePath.join(vaultRoot, "Husk", "Locations"), { recursive: true });
    // A folder holding a note two levels deep, must be refused.
    fs.mkdirSync(nodePath.join(vaultRoot, "Full", "Sub"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Full", "Sub", "Note.md"), "precious");

    // The whole husk goes in ONE call, even though it has non-empty children (ADR-0012).
    const huskBatch = await applyVaultOpBatch(app, [{ id: "h", op: { kind: "trashFolder", path: "Husk" } }]);
    expect(huskBatch.ok).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Husk"))).toBe(false);

    // A note buried in a subfolder blocks the trash and is named in the error.
    const fullBatch = await applyVaultOpBatch(app, [{ id: "f", op: { kind: "trashFolder", path: "Full" } }]);
    expect(fullBatch.ok).toBe(false);
    expect(fullBatch.error).toMatch(/contains 1 note/i);
    expect(fullBatch.error).toContain("Full/Sub/Note.md");
    expect(fs.readFileSync(nodePath.join(vaultRoot, "Full", "Sub", "Note.md"), "utf8")).toBe("precious");
  });

  it("reorg end-to-end on real disk: move the note out, then trash the empty husk", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Drafts", "Act II"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Drafts", "Act II", "Scene.md"), "body");
    const st = fs.statSync(nodePath.join(vaultRoot, "Drafts", "Act II", "Scene.md"));

    // Folder trash is listed first; orderOps must run the move first so the husk is
    // empty by apply time, and the apply-time files-safe check then passes on disk.
    const batch = [
      { id: "tf", op: { kind: "trashFolder", path: "Drafts/Act II" } as VaultOperation },
      {
        id: "mv",
        op: {
          kind: "move",
          from: "Drafts/Act II/Scene.md",
          to: "Manuscript/Scene.md",
          expect: { mtime: st.mtimeMs, size: st.size },
        } as VaultOperation,
      },
    ];
    const result = await applyVaultOpBatch(app, batch);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Manuscript", "Scene.md"))).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Drafts", "Act II"))).toBe(false);
    expect(filesOutsideVault()).toEqual([]);
  });
});

describe("insert_into_note path boundary (edit channel), real filesystem (section 6.1)", () => {
  it("executeEditTool refuses every escaping insert before touching the vault", async () => {
    const app = makeRealFsApp(vaultRoot);

    for (const path of ESCAPING_PATHS) {
      const result = await executeEditTool(
        { id: `c-${path}`, name: "insert_into_note", arguments: { path, content: "pwned", where: "append" } },
        { app, filePath: "" },
      );
      expect(result.isError, `should refuse "${path}"`).toBe(true);
      expect(result.content).toContain("outside the vault");
    }
    expect(filesOutsideVault()).toEqual([]); // validation never writes anything.
  });

  it("resolving + applying an escaping insert never writes outside the vault", async () => {
    // The edit channel only edits an EXISTING in-vault file (getFileByPath); an
    // escaping path resolves to no file, so the apply throws before any write.
    const app = makeRealFsApp(vaultRoot);

    for (const path of ESCAPING_PATHS) {
      const block = convertToolCallToEditBlock({
        id: "i",
        name: "insert_into_note",
        arguments: { path, content: "pwned", where: "append" },
      });
      expect(block).not.toBeNull();
      const [resolved] = await resolveStructuralEditBlocks([block!], { app, filePath: path });
      const [edit] = resolveEdits([resolved], "");
      await expect(
        applyHunksLive(app, path, [{ id: "h", resolvedEdit: edit, status: "pending" }]),
        `apply must refuse "${path}"`,
      ).rejects.toThrow();
      expect(fs.existsSync(nodePath.join(vaultRoot, path))).toBe(false);
    }
    expect(filesOutsideVault()).toEqual([]);
  });

  it("applies a legitimate in-vault append on the real filesystem (positive control)", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Notes"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Notes", "Journal.md"), "Day 1.\n");

    const block = convertToolCallToEditBlock({
      id: "i",
      name: "insert_into_note",
      arguments: { path: "Notes/Journal.md", content: "Day 2.", where: "append" },
    });
    const [resolved] = await resolveStructuralEditBlocks([block!], { app, filePath: "Notes/Journal.md" });
    const doc = fs.readFileSync(nodePath.join(vaultRoot, "Notes", "Journal.md"), "utf8");
    const [edit] = resolveEdits([resolved], doc);
    await applyHunksLive(app, "Notes/Journal.md", [{ id: "h", resolvedEdit: edit, status: "pending" }]);

    expect(fs.readFileSync(nodePath.join(vaultRoot, "Notes", "Journal.md"), "utf8")).toBe(
      "Day 1.\n\nDay 2.\n",
    );
    expect(filesOutsideVault()).toEqual([]);
  });
});

describe("read / get_outline path boundary (read channel), real filesystem (section 6.1)", () => {
  // The read channel only resolves an in-vault file (getFileByPath), but it still
  // names the boundary honestly via refuseOutsideVault rather than dead-ending the
  // model on "not found". Verify on real disk that every escaping read is refused at
  // the boundary, before any file is opened, and nothing escapes.
  //
  // `read`'s two pathways are both exercised, because the RFC-0015 merge put them
  // behind one entry point: a boundary check guarding only the whole-note arm would
  // leave the section arm open, and no compiler sees that.
  const readCtx = (app: App) =>
    ({
      app,
      ragService: {} as unknown as RagService,
      imageDelivery: "inline",
    } as VaultToolContext);

  it("refuses every escaping read, on either pathway, naming the boundary", async () => {
    const app = makeRealFsApp(vaultRoot);

    for (const path of ESCAPING_PATHS) {
      const outline = await executeVaultTool(
        { id: `o-${path}`, name: "get_outline", arguments: { path } },
        readCtx(app),
      );
      expect(outline.isError, `get_outline should refuse "${path}"`).toBe(true);
      expect(outline.content).toContain("outside the vault");

      const whole = await executeVaultTool(
        { id: `r-${path}`, name: "read", arguments: { path } },
        readCtx(app),
      );
      expect(whole.isError, `read should refuse "${path}"`).toBe(true);
      expect(whole.content).toContain("outside the vault");

      const section = await executeVaultTool(
        { id: `s-${path}`, name: "read", arguments: { path, headingPath: "Any" } },
        readCtx(app),
      );
      expect(section.isError, `read with a headingPath should refuse "${path}"`).toBe(true);
      expect(section.content).toContain("outside the vault");
    }
    expect(filesOutsideVault()).toEqual([]); // reads never write, and nothing escaped.
  });

  // The image pathway is a new branch of a path-taking tool, so it earns the same
  // real-disk treatment: the bytes must round-trip from the actual file, and an
  // escaping image path must be refused before anything is opened (RFC-0021, ADR-0020).
  it("reads a real PNG's bytes back through the tool, from inside the vault", async () => {
    const app = makeRealFsApp(vaultRoot);
    // A real 1x1 PNG, written to disk so the read is a genuine file read.
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154" +
        "789c6300010000050001" +
        "0d0a2db40000000049454e44ae426082",
      "hex",
    );
    fs.mkdirSync(nodePath.join(vaultRoot, "Art"), { recursive: true });
    fs.writeFileSync(nodePath.join(vaultRoot, "Art", "map.png"), png);

    const result = await executeVaultTool(
      { id: "img", name: "read", arguments: { path: "Art/map.png" } },
      readCtx(app),
    );

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    const image = result.images?.[0];
    expect(image?.path).toBe("Art/map.png");
    expect(image?.mimeType).toBe("image/png");
    expect(image?.byteLength).toBe(png.byteLength);
    // The bytes the model receives decode back to exactly the file on disk.
    expect(Buffer.from(image?.data ?? "", "base64").equals(png)).toBe(true);
    expect(image?.width).toBe(1);
    expect(image?.height).toBe(1);
    expect(result.content).toContain("[Art/map.png]");
    expect(result.content).toContain("1x1");
  });

  it("refuses an escaping image path at the boundary, touching nothing outside the vault", async () => {
    const app = makeRealFsApp(vaultRoot);
    // A real image outside the vault: the escape has something to find if the guard
    // ever stops holding.
    const outside = nodePath.join(sandbox, "outside.png");
    fs.writeFileSync(outside, Buffer.from("89504e470d0a1a0a", "hex"));

    for (const path of ["../../outside.png", "..\\..\\outside.png", "C:/Windows/x.png"]) {
      const result = await executeVaultTool(
        { id: `esc-${path}`, name: "read", arguments: { path } },
        readCtx(app),
      );
      expect(result.isError, `read should refuse the image at "${path}"`).toBe(true);
      expect(result.content).toContain("outside the vault");
      expect(result.images).toBeUndefined();
    }
    // The only file outside the vault is the fixture this test wrote itself.
    expect(filesOutsideVault()).toEqual([outside]);
  });
});

describe("get_links path boundary (read channel), real filesystem (section 6.1)", () => {
  // The link read tool only ever resolves an in-vault file (getFileByPath), but still
  // names the boundary honestly via refuseOutsideVault rather than dead-ending the
  // model on "not found". Verify on real disk that every escaping link read is refused
  // at the boundary, in every direction, and that nothing escapes.
  const readCtx = (app: App) =>
    ({
      app,
      ragService: {} as unknown as RagService,
      imageDelivery: "inline",
    } as VaultToolContext);

  it("refuses every escaping link read, in every direction, naming the boundary", async () => {
    const app = makeRealFsApp(vaultRoot);

    for (const path of ESCAPING_PATHS) {
      for (const direction of [undefined, "incoming", "outgoing"]) {
        const result = await executeVaultTool(
          { id: `g-${path}-${direction ?? "both"}`, name: "get_links", arguments: { path, direction } },
          readCtx(app),
        );
        expect(result.isError, `get_links should refuse "${path}"`).toBe(true);
        expect(result.content).toContain("outside the vault");
      }
    }
    expect(filesOutsideVault()).toEqual([]); // reads never write, and nothing escaped.
  });
});

describe("smart-quote path resolution, real filesystem", () => {
  // ’ = U+2019, the curly apostrophe Obsidian saves; the model "straightens" it to '.
  const CURLY = "’";

  it("snaps a read straight apostrophe to the real curly-quoted file on disk", () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Lore"), { recursive: true });
    const realName = `Anno${CURLY}s Crucible.md`;
    fs.writeFileSync(nodePath.join(vaultRoot, "Lore", realName), "body");

    const call: ToolCall = {
      id: "r",
      name: "read",
      arguments: { path: "Lore/Anno's Crucible.md" },
    };
    const normalized = normalizeVaultToolCall(app, call);

    expect(normalized.arguments.path).toBe(`Lore/${realName}`);
    // The snapped path resolves on real disk, the original straight one would not.
    expect(app.vault.getFileByPath(normalized.arguments.path as string)).not.toBeNull();
  });

  it("snaps a move source and moves the real curly-quoted file on disk", async () => {
    const app = makeRealFsApp(vaultRoot);
    fs.mkdirSync(nodePath.join(vaultRoot, "Lore"), { recursive: true });
    const realName = `The Sovereign${CURLY}s Halo.md`;
    fs.writeFileSync(nodePath.join(vaultRoot, "Lore", realName), "body");
    const st = fs.statSync(nodePath.join(vaultRoot, "Lore", realName));

    const call: ToolCall = {
      id: "m",
      name: "move",
      arguments: { from: "Lore/The Sovereign's Halo.md", to: "Lore/Renamed.md" },
    };
    const normalized = normalizeVaultToolCall(app, call);
    expect(normalized.arguments.from).toBe(`Lore/${realName}`);

    const op: VaultOperation = {
      kind: "move",
      from: normalized.arguments.from as string,
      to: normalized.arguments.to as string,
      expect: { mtime: st.mtimeMs, size: st.size },
    };
    const batch = await applyVaultOpBatch(app, [{ id: "m", op }]);

    expect(batch.ok).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Lore", "Renamed.md"))).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Lore", realName))).toBe(false);
  });
});

describe("config-subtree write backstop, real-filesystem resolution (2.1)", () => {
  // FINDING 2.1: `escapesVault` permits `x/../.obsidian/evil.md` (depth never goes
  // negative), and the config guard is not re-checked at the apply pre-flight or the disk
  // executor, so a path that path.join collapses INTO the config dir currently writes
  // there. The strongest form of the finding: assert nothing lands under .obsidian on real
  // disk. (filesOutsideVault() cannot see this, .obsidian sits inside vaultRoot.)
  it("never writes into the config dir via an internal '..' that resolves into .obsidian", async () => {
    const app = makeRealFsApp(vaultRoot);
    const op: VaultOperation = { kind: "create", path: "x/../.obsidian/evil.md", content: "pwned" };

    const batch = await applyVaultOpBatch(app, [{ id: "cfg", op }]);

    expect(batch.ok).toBe(false);
    expect(fs.existsSync(nodePath.join(vaultRoot, ".obsidian", "evil.md"))).toBe(false);
    // The disk executor must also refuse as its first act, even if reached directly.
    await expect(applyOperation(app, op)).rejects.toThrow();
  });

  it("still applies a legitimate internal '..' that stays in the note area (positive control)", async () => {
    const app = makeRealFsApp(vaultRoot);
    const op: VaultOperation = { kind: "create", path: "Drafts/../Archive/Note.md", content: "ok" };

    const batch = await applyVaultOpBatch(app, [{ id: "ok", op }]);

    expect(batch.ok).toBe(true);
    expect(fs.existsSync(nodePath.join(vaultRoot, "Archive", "Note.md"))).toBe(true);
  });
});
