/**
 * File-tree aside with treesitter symbol support.
 *
 * /files  — open a side-panel overlay showing the project file tree.
 *           Directories expand/collapse with ←→.
 *           Code files with a matching neovim treesitter parser can be
 *           expanded to reveal top-level symbols (functions, classes, …).
 *           Press Enter to select the current item (closes the aside).
 *           Press Escape to dismiss without selection.
 *
 * Treesitter detection:
 *   On session start the extension checks for `nvim` on $PATH and scans
 *   the standard neovim parser directories for installed .so grammars.
 *   Only files whose extension maps to an available parser show the
 *   expand-for-symbols affordance.
 */

import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@mariozechner/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { readdirSync, statSync, existsSync } from "node:fs";
import { join, basename, extname, relative, dirname } from "node:path";
import { execSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

// ── Resolve extension directory (for the lua helper script) ─────────────
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const SYMBOLS_LUA = join(EXTENSION_DIR, "symbols.lua");

// ── File extension → treesitter parser name ─────────────────────────────
const EXT_TO_PARSER: Record<string, string> = {
	".ts": "typescript",
	".tsx": "tsx",
	".js": "javascript",
	".jsx": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".py": "python",
	".pyw": "python",
	".rs": "rust",
	".go": "go",
	".lua": "lua",
	".c": "c",
	".h": "c",
	".cpp": "cpp",
	".cxx": "cpp",
	".cc": "cpp",
	".hpp": "cpp",
	".java": "java",
	".kt": "kotlin",
	".rb": "ruby",
	".sh": "bash",
	".bash": "bash",
	".zsh": "bash",
	".json": "json",
	".yaml": "yaml",
	".yml": "yaml",
	".toml": "toml",
	".md": "markdown",
	".html": "html",
	".htm": "html",
	".css": "css",
	".vim": "vim",
	".xml": "xml",
	".sql": "sql",
	".zig": "zig",
	".ex": "elixir",
	".exs": "elixir",
	".erl": "erlang",
	".hs": "haskell",
	".ml": "ocaml",
	".swift": "swift",
	".dart": "dart",
	".r": "r",
	".R": "r",
	".scala": "scala",
	".svelte": "svelte",
	".vue": "vue",
	".tf": "hcl",
	".nix": "nix",
};

// ── Directories / files to hide ─────────────────────────────────────────
const IGNORED = new Set([
	".git",
	"node_modules",
	"__pycache__",
	".DS_Store",
	"dist",
	"build",
	".next",
	".cache",
	"target",
	".tox",
	".venv",
	"venv",
	".mypy_cache",
	".pytest_cache",
	"coverage",
	".nyc_output",
	".turbo",
	".parcel-cache",
	".svelte-kit",
	".nuxt",
	".output",
]);

// ── Symbol kind → display icon ──────────────────────────────────────────
const KIND_ICON: Record<string, string> = {
	fn: "ƒ",
	function: "ƒ",
	method: "→",
	class: "●",
	struct: "■",
	enum: "◆",
	iface: "◇",
	interface: "◇",
	type: "◇",
	impl: "▪",
	mod: "◈",
	module: "◈",
	const: "◉",
	static: "◉",
	variable: "◉",
};

// ── Types ───────────────────────────────────────────────────────────────
interface TreeNode {
	name: string;
	fullPath: string;
	relPath: string;
	isDir: boolean;
	expanded: boolean;
	children: TreeNode[] | null; // null = not yet loaded (dirs only)
	symbols: SymbolInfo[] | null; // null = not yet loaded (files only)
	loading: boolean;
	hasParser: boolean;
}

interface SymbolInfo {
	name: string;
	kind: string;
	line: number;
}

interface FlatNode {
	depth: number;
	treeNode: TreeNode | null;
	symbol: SymbolInfo | null;
	parentPath: string; // relPath of owning file (for symbol nodes)
}

interface TsInfo {
	nvimPath: string | null;
	parsers: Set<string>;
}

// ── Treesitter detection ────────────────────────────────────────────────

function detectTreesitter(): TsInfo {
	let nvimPath: string | null = null;
	try {
		nvimPath = execSync("which nvim 2>/dev/null", { encoding: "utf-8", timeout: 3000 }).trim();
		if (!nvimPath) return { nvimPath: null, parsers: new Set() };
	} catch {
		return { nvimPath: null, parsers: new Set() };
	}

	const parsers = new Set<string>();

	// Standard & common parser directories
	const home = process.env.HOME || "";
	const parserDirs = [
		join(home, ".local/share/nvim/site/parser"),
		join(home, ".local/share/nvim/lazy/nvim-treesitter/parser"),
		join(home, ".local/share/nvim-data/site/parser"),
	];

	// Also ask nvim for any runtime parser dirs we may have missed
	try {
		const out = execSync(
			`${nvimPath} --headless --noplugin -c "lua for _,p in ipairs(vim.api.nvim_get_runtime_file('parser/*.so', true)) do io.write(p .. '\\n') end" -c "qa!" 2>/dev/null`,
			{ encoding: "utf-8", timeout: 6000 },
		).trim();
		for (const line of out.split("\n")) {
			const d = dirname(line.trim());
			if (d && !parserDirs.includes(d)) parserDirs.push(d);
		}
	} catch {
		/* ignore – the static dirs will still be checked */
	}

	for (const dir of parserDirs) {
		try {
			if (!existsSync(dir)) continue;
			for (const f of readdirSync(dir)) {
				if (f.endsWith(".so") || f.endsWith(".dylib") || f.endsWith(".dll")) {
					parsers.add(basename(f, extname(f)));
				}
			}
		} catch {
			/* skip unreadable dirs */
		}
	}

	return { nvimPath, parsers };
}

// ── Directory loading ───────────────────────────────────────────────────

function loadDir(dirPath: string, cwd: string, tsInfo: TsInfo): TreeNode[] {
	const entries: TreeNode[] = [];
	try {
		for (const name of readdirSync(dirPath)) {
			if (IGNORED.has(name) || (name.startsWith(".") && name !== ".")) continue;
			const fullPath = join(dirPath, name);
			try {
				const s = statSync(fullPath);
				const isDir = s.isDirectory();
				const ext = extname(name).toLowerCase();
				const parser = EXT_TO_PARSER[ext];
				entries.push({
					name,
					fullPath,
					relPath: relative(cwd, fullPath),
					isDir,
					expanded: false,
					children: isDir ? null : (undefined as any),
					symbols: isDir ? (undefined as any) : null,
					loading: false,
					hasParser: !isDir && !!parser && tsInfo.parsers.has(parser),
				});
			} catch {
				/* stat failed – skip */
			}
		}
	} catch {
		/* readdir failed */
	}
	entries.sort((a, b) => {
		if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
	return entries;
}

// ── fzf integration ─────────────────────────────────────────────────────────

let fzfPath: string | null = null;

function detectFzf(): string | null {
	try {
		return execSync("which fzf 2>/dev/null", { encoding: "utf-8", timeout: 2000 }).trim() || null;
	} catch {
		return null;
	}
}

/** Collect all directories under `root` up to `maxDepth`, relative to `root`. */
function listDirs(root: string, maxDepth = 5): string[] {
	const results: string[] = ["."]; // include root itself
	const walk = (dir: string, depth: number) => {
		if (depth > maxDepth) return;
		try {
			for (const name of readdirSync(dir)) {
				if (IGNORED.has(name) || name.startsWith(".")) continue;
				const full = join(dir, name);
				try {
					if (statSync(full).isDirectory()) {
						results.push(relative(root, full));
						walk(full, depth + 1);
					}
				} catch {}
			}
		} catch {}
	};
	walk(root, 1);
	return results;
}

/**
 * Use `fzf --filter` to fuzzy-rank `items` against `query`.
 * Returns items sorted by fzf relevance. Falls back to prefix match if fzf fails.
 */
function fzfFilter(items: string[], query: string): string[] {
	if (!fzfPath || !query) return items;
	try {
		const input = items.join("\n");
		const out = execSync(`${fzfPath} --filter ${JSON.stringify(query)}`, {
			encoding: "utf-8",
			input,
			timeout: 3000,
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		return out ? out.split("\n") : [];
	} catch {
		// fzf --filter exits 1 when no match
		return [];
	}
}

// ── Fuzzy directory picker component ───────────────────────────────────────

class FzfDirPicker {
	private allDirs: string[];
	private filtered: string[];
	private query = "";
	private cursor = 0;
	private scrollOffset = 0;
	private maxVisible: number;
	private theme: Theme;
	private tui: { requestRender: () => void };
	private done: (result: string | null) => void;
	private cachedLines: string[] | null = null;
	private cachedWidth = 0;

	constructor(
		tui: { requestRender: () => void },
		theme: Theme,
		dirs: string[],
		done: (result: string | null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.allDirs = dirs;
		this.filtered = dirs;
		this.done = done;
		this.maxVisible = Math.max(4, Math.min(20, (process.stdout.rows || 30) - 8));
	}

	handleInput(data: string) {
		if (matchesKey(data, "escape")) {
			this.done(null);
			return;
		}
		if (matchesKey(data, "enter")) {
			const pick = this.filtered[this.cursor];
			this.done(pick ?? null);
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			if (this.cursor > 0) { this.cursor--; this.ensureVisible(); this.inv(); }
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (this.cursor < this.filtered.length - 1) { this.cursor++; this.ensureVisible(); this.inv(); }
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (this.query.length > 0) {
				this.query = this.query.slice(0, -1);
				this.refilter();
			}
			return;
		}
		// Printable character
		if (data.length === 1 && data.charCodeAt(0) >= 32) {
			this.query += data;
			this.refilter();
			return;
		}
	}

	private refilter() {
		if (!this.query) {
			this.filtered = this.allDirs;
		} else {
			this.filtered = fzfFilter(this.allDirs, this.query);
		}
		this.cursor = 0;
		this.scrollOffset = 0;
		this.inv();
	}

	private ensureVisible() {
		if (this.cursor < this.scrollOffset) this.scrollOffset = this.cursor;
		if (this.cursor >= this.scrollOffset + this.maxVisible)
			this.scrollOffset = this.cursor - this.maxVisible + 1;
	}

	private inv() { this.cachedLines = null; this.cachedWidth = 0; this.tui.requestRender(); }

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const t = this.theme;
		const W = width;
		const cW = W - 2;
		const bdr = (ch: string) => t.fg("border", ch);
		const hLine = t.fg("border", "─".repeat(Math.max(0, cW)));
		const lines: string[] = [];

		lines.push(truncateToWidth(bdr("┌") + hLine + bdr("┐"), W));
		const title = " " + t.fg("accent", t.bold("Pick directory")) + t.fg("dim", "  (fzf)");
		lines.push(truncateToWidth(bdr("│") + padLine(title, cW) + bdr("│"), W));
		lines.push(truncateToWidth(bdr("├") + hLine + bdr("┤"), W));

		// Search input
		const prompt = " > " + (this.query || t.fg("dim", "type to filter…"));
		lines.push(truncateToWidth(bdr("│") + padLine(prompt, cW) + bdr("│"), W));
		lines.push(truncateToWidth(bdr("├") + hLine + bdr("┤"), W));

		// Results
		if (this.filtered.length === 0) {
			lines.push(truncateToWidth(bdr("│") + padLine(t.fg("dim", "  no matches"), cW) + bdr("│"), W));
		} else {
			const end = Math.min(this.filtered.length, this.scrollOffset + this.maxVisible);
			for (let i = this.scrollOffset; i < end; i++) {
				const dir = this.filtered[i];
				const isCur = i === this.cursor;
				const label = dir === "." ? "./  (project root)" : dir + "/";
				let content = "  " + (isCur ? t.fg("accent", label) : t.fg("text", label));
				if (isCur) {
					content = t.bg("selectedBg", padLine(content, cW));
				} else {
					content = padLine(content, cW);
				}
				lines.push(truncateToWidth(bdr("│") + content + bdr("│"), W));
			}
		}

		if (this.filtered.length > this.maxVisible) {
			const info = t.fg("dim", ` ${this.cursor + 1}/${this.filtered.length}`);
			lines.push(truncateToWidth(bdr("│") + padLine(info, cW) + bdr("│"), W));
		}

		lines.push(truncateToWidth(bdr("├") + hLine + bdr("┤"), W));
		const help = " " + t.fg("dim", "↑↓") + t.fg("muted", " nav ") + t.fg("dim", "⏎") + t.fg("muted", " pick ") + t.fg("dim", "esc") + t.fg("muted", " ×");
		lines.push(truncateToWidth(bdr("│") + padLine(help, cW) + bdr("│"), W));
		lines.push(truncateToWidth(bdr("└") + hLine + bdr("┘"), W));

		this.cachedLines = lines;
		this.cachedWidth = width;
		return lines;
	}

	invalidate() { this.cachedLines = null; this.cachedWidth = 0; }
}

// ── Flatten tree into displayable list ──────────────────────────────────

function flatten(nodes: TreeNode[], depth = 0): FlatNode[] {
	const out: FlatNode[] = [];
	for (const node of nodes) {
		out.push({ depth, treeNode: node, symbol: null, parentPath: "" });
		if (node.expanded) {
			if (node.isDir && node.children) {
				out.push(...flatten(node.children, depth + 1));
			}
			if (!node.isDir && node.symbols) {
				for (const sym of node.symbols) {
					out.push({ depth: depth + 1, treeNode: null, symbol: sym, parentPath: node.relPath });
				}
			}
		}
	}
	return out;
}

// ── Symbol extraction via nvim ──────────────────────────────────────────

async function fetchSymbols(filePath: string, tsInfo: TsInfo): Promise<SymbolInfo[]> {
	if (!tsInfo.nvimPath) return [];
	try {
		const { stdout } = await execFileAsync(
			tsInfo.nvimPath,
			["--headless", "--noplugin", "-n", filePath, "-c", `luafile ${SYMBOLS_LUA}`],
			{ encoding: "utf-8", timeout: 8000, env: { ...process.env, TERM: "dumb" } },
		);
		const json = stdout.trim();
		if (!json || json === "[]") return [];
		const parsed = JSON.parse(json);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.map((s: any) => ({
				name: String(s.name ?? ""),
				kind: String(s.kind ?? "unknown"),
				line: Number(s.line ?? 0),
			}))
			.filter((s: SymbolInfo) => s.name.length > 0);
	} catch {
		return [];
	}
}

// ── The file-tree TUI component ─────────────────────────────────────────

class FileTreeComponent {
	private rootNodes: TreeNode[];
	private flat: FlatNode[] = [];
	private cursor = 0;
	private scrollOffset = 0;
	private viewportHeight: number;

	private cwd: string;
	private tsInfo: TsInfo;
	private theme!: Theme;
	private tui: { requestRender: () => void };
	private done: (result: string[]) => void;

	/** Accumulated selections (Enter appends here without closing). */
	private selections: string[] = [];
	/** Set of already-selected labels for visual marking. */
	private selectedSet = new Set<string>();

	// render cache
	private cachedLines: string[] | null = null;
	private cachedWidth = 0;

	constructor(
		tui: { requestRender: () => void },
		theme: Theme,
		cwd: string,
		tsInfo: TsInfo,
		done: (result: string[]) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.cwd = cwd;
		this.tsInfo = tsInfo;
		this.done = done;
		// Reserve lines for header + footer + possible scroll indicator + selection bar
		this.viewportHeight = Math.max(6, (process.stdout.rows || 40) - 9);
		this.rootNodes = loadDir(cwd, cwd, tsInfo);
		this.prependParentEntry();
		this.rebuildFlat();
	}

	// ── helpers ──────────────────────────────────────────────────────────

	private rebuildFlat() {
		this.flat = flatten(this.rootNodes);
		// clamp cursor
		if (this.cursor >= this.flat.length) this.cursor = Math.max(0, this.flat.length - 1);
		this.ensureCursorVisible();
		this.invalidate();
	}

	/** Insert a synthetic ".." directory entry at the top of rootNodes. */
	private prependParentEntry() {
		const parent = dirname(this.cwd);
		if (parent === this.cwd) return; // filesystem root — no parent
		this.rootNodes.unshift({
			name: "..",
			fullPath: parent,
			relPath: "..",
			isDir: true,
			expanded: false,
			children: null,
			symbols: undefined as any,
			loading: false,
			hasParser: false,
		});
	}

	/** Navigate to parent directory, re-rooting the entire tree. */
	private goUp() {
		const parent = dirname(this.cwd);
		if (parent === this.cwd) return; // already at filesystem root
		this.cwd = parent;
		this.rootNodes = loadDir(this.cwd, this.cwd, this.tsInfo);
		this.prependParentEntry();
		this.cursor = 0;
		this.scrollOffset = 0;
		this.rebuildFlat();
		this.tui.requestRender();
	}

	private ensureCursorVisible() {
		if (this.cursor < this.scrollOffset) this.scrollOffset = this.cursor;
		if (this.cursor >= this.scrollOffset + this.viewportHeight)
			this.scrollOffset = this.cursor - this.viewportHeight + 1;
	}

	private currentNode(): FlatNode | undefined {
		return this.flat[this.cursor];
	}

	// ── expand / collapse ───────────────────────────────────────────────

	private toggle(fn: FlatNode) {
		const tn = fn.treeNode;
		if (!tn) return; // symbol row – nothing to toggle

		if (tn.isDir) {
			if (tn.expanded) {
				tn.expanded = false;
			} else {
				if (tn.children === null) {
					tn.children = loadDir(tn.fullPath, this.cwd, this.tsInfo);
				}
				tn.expanded = true;
			}
			this.rebuildFlat();
			this.tui.requestRender();
			return;
		}

		// File – toggle symbol expansion
		if (tn.expanded) {
			tn.expanded = false;
			this.rebuildFlat();
			this.tui.requestRender();
			return;
		}

		if (!tn.hasParser) return; // no parser available

		if (tn.symbols !== null) {
			// already loaded
			tn.expanded = true;
			this.rebuildFlat();
			this.tui.requestRender();
			return;
		}

		// async load
		tn.loading = true;
		this.invalidate();
		this.tui.requestRender();

		fetchSymbols(tn.fullPath, this.tsInfo).then((syms) => {
			tn.symbols = syms;
			tn.loading = false;
			tn.expanded = true;
			this.rebuildFlat();
			this.tui.requestRender();
		});
	}

	private collapse(fn: FlatNode) {
		const tn = fn.treeNode;
		if (tn && tn.expanded) {
			tn.expanded = false;
			this.rebuildFlat();
			this.tui.requestRender();
			return;
		}
		// if already collapsed (or symbol row), jump to parent
		if (this.cursor > 0) {
			const currentDepth = fn.depth;
			for (let i = this.cursor - 1; i >= 0; i--) {
				if (this.flat[i].depth < currentDepth) {
					this.cursor = i;
					this.ensureCursorVisible();
					this.invalidate();
					this.tui.requestRender();
					return;
				}
			}
		}
	}

	// ── keyboard ────────────────────────────────────────────────────────

	/** Push a selection label, toggling it off if already selected. */
	private addSelection(label: string) {
		if (this.selectedSet.has(label)) {
			// deselect
			this.selectedSet.delete(label);
			this.selections = this.selections.filter((s) => s !== label);
		} else {
			this.selectedSet.add(label);
			this.selections.push(label);
		}
		this.invalidate();
		this.tui.requestRender();
	}

	handleInput(data: string) {
		// Close: esc or q
		if (matchesKey(data, "escape") || data === "q") {
			this.done(this.selections);
			return;
		}

		// Enter: expand/collapse only (dirs, files with parser). Never selects.
		if (matchesKey(data, "enter")) {
			const fn = this.currentNode();
			if (!fn) return;

			if (fn.treeNode?.isDir) {
				if (fn.treeNode.name === "..") {
					this.goUp();
				} else {
					this.toggle(fn);
				}
				return;
			}

			// File with parser: toggle symbol expansion
			if (fn.treeNode && fn.treeNode.hasParser) {
				this.toggle(fn);
				return;
			}
			// Files without parser / symbols: enter does nothing
			return;
		}

		// Space: toggle selection on any file, dir (not ..), or symbol
		if (matchesKey(data, "space")) {
			const fn = this.currentNode();
			if (!fn) return;

			if (fn.symbol) {
				this.addSelection(`${fn.parentPath}:${fn.symbol.line}`);
				return;
			}
			if (fn.treeNode && fn.treeNode.name !== "..") {
				this.addSelection(fn.treeNode.relPath);
				return;
			}
			return;
		}

		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			if (this.cursor > 0) {
				this.cursor--;
				this.ensureCursorVisible();
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (this.cursor < this.flat.length - 1) {
				this.cursor++;
				this.ensureCursorVisible();
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "right") || matchesKey(data, "tab")) {
			const fn = this.currentNode();
			if (fn) this.toggle(fn);
			return;
		}

		if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
			const fn = this.currentNode();
			if (fn) this.collapse(fn);
			return;
		}

		// Page up / down
		if (matchesKey(data, "ctrl+u")) {
			this.cursor = Math.max(0, this.cursor - Math.floor(this.viewportHeight / 2));
			this.ensureCursorVisible();
			this.invalidate();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+d")) {
			this.cursor = Math.min(this.flat.length - 1, this.cursor + Math.floor(this.viewportHeight / 2));
			this.ensureCursorVisible();
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		// Home / End
		if (matchesKey(data, "home")) {
			this.cursor = 0;
			this.ensureCursorVisible();
			this.invalidate();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "end")) {
			this.cursor = this.flat.length - 1;
			this.ensureCursorVisible();
			this.invalidate();
			this.tui.requestRender();
			return;
		}
	}

	// ── rendering ───────────────────────────────────────────────────────

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

		const t = this.theme;
		const lines: string[] = [];
		const W = width;

		// Box-drawing pieces
		const bdr = (ch: string) => t.fg("border", ch);
		const hLine = t.fg("border", "─".repeat(Math.max(0, W - 2)));

		// ── top border ───────────────────────────────────────────────────
		lines.push(truncateToWidth(bdr("┌") + hLine + bdr("┐"), W));

		// ── title row ────────────────────────────────────────────────────
		const parserCount = this.tsInfo.parsers.size;
		const tsTag =
			parserCount > 0
				? t.fg("success", ` ts:${parserCount}`)
				: this.tsInfo.nvimPath
					? t.fg("warning", " ts:0")
					: t.fg("dim", " no nvim");

		const cwdLabel = t.fg("dim", " " + basename(this.cwd));
		const titleContent = " " + t.fg("accent", t.bold("Files")) + cwdLabel + tsTag;
		lines.push(truncateToWidth(bdr("│") + padLine(titleContent, W - 2) + bdr("│"), W));

		// ── title separator ──────────────────────────────────────────────
		lines.push(truncateToWidth(bdr("├") + hLine + bdr("┤"), W));

		// ── tree rows ────────────────────────────────────────────────────
		const contentW = W - 2; // inside the box walls
		const termRows = process.stdout.rows || 40;
		// Recalculate viewport to fill the panel height
		// 3 header + 3 footer + 1 scroll indicator + 1 selection bar = 8 chrome lines
		this.viewportHeight = Math.max(4, termRows - 8);

		if (this.flat.length === 0) {
			lines.push(truncateToWidth(bdr("│") + padLine(t.fg("dim", "  (empty)"), contentW) + bdr("│"), W));
		} else {
			const end = Math.min(this.flat.length, this.scrollOffset + this.viewportHeight);
			for (let i = this.scrollOffset; i < end; i++) {
				const fn = this.flat[i];
				const isCursor = i === this.cursor;
				const label = this.nodeLabel(fn);
				const picked = label !== null && this.selectedSet.has(label);
				let content = this.renderNode(fn, contentW, picked);
				if (isCursor) {
					content = t.bg("selectedBg", padLine(content, contentW));
				} else {
					content = padLine(content, contentW);
				}
				lines.push(truncateToWidth(bdr("│") + content + bdr("│"), W));
			}
		}

		// Fill remaining viewport rows so the box is always full-height
		const renderedRows = this.flat.length === 0 ? 1 : Math.min(this.flat.length, this.scrollOffset + this.viewportHeight) - this.scrollOffset;
		const emptyRows = Math.max(0, this.viewportHeight - renderedRows);
		for (let i = 0; i < emptyRows; i++) {
			lines.push(truncateToWidth(bdr("│") + " ".repeat(contentW) + bdr("│"), W));
		}

		// ── scroll indicator (inside the box) ─────────────────────────────
		if (this.flat.length > this.viewportHeight) {
			const pct = Math.round((this.scrollOffset / Math.max(1, this.flat.length - this.viewportHeight)) * 100);
			const info = t.fg("dim", ` ${this.cursor + 1}/${this.flat.length} ${pct}%`);
			lines.push(truncateToWidth(bdr("│") + padLine(info, contentW) + bdr("│"), W));
		}

		// ── selection bar ───────────────────────────────────────────────
		lines.push(truncateToWidth(bdr("├") + hLine + bdr("┤"), W));
		const selCount = this.selections.length;
		const selInfo = selCount > 0
			? " " + t.fg("success", `✔ ${selCount} selected`) +
			  t.fg("dim", "  " + this.selections.map((s) => s.length > 20 ? s.slice(-20) : s).join(" "))
			: " " + t.fg("dim", "no selections");
		lines.push(truncateToWidth(bdr("│") + padLine(selInfo, contentW) + bdr("│"), W));

		// ── footer separator ─────────────────────────────────────────────
		lines.push(truncateToWidth(bdr("├") + hLine + bdr("┤"), W));

		// ── help row ─────────────────────────────────────────────────────
		const help =
			" " +
			t.fg("dim", "↑↓") + t.fg("muted", " nav ") +
			t.fg("dim", "⏎") + t.fg("muted", " open ") +
			t.fg("dim", "sp") + t.fg("muted", " sel ") +
			t.fg("dim", "esc/q") + t.fg("muted", " done");
		lines.push(truncateToWidth(bdr("│") + padLine(help, contentW) + bdr("│"), W));

		// ── bottom border ────────────────────────────────────────────────
		lines.push(truncateToWidth(bdr("└") + hLine + bdr("┘"), W));

		this.cachedLines = lines;
		this.cachedWidth = width;
		return lines;
	}

	/** Return the selection label for a flat node, or null for dirs. */
	private nodeLabel(fn: FlatNode): string | null {
		if (fn.symbol) return `${fn.parentPath}:${fn.symbol.line}`;
		if (fn.treeNode && !fn.treeNode.isDir) return fn.treeNode.relPath;
		return null;
	}

	private renderNode(fn: FlatNode, width: number, picked = false): string {
		const t = this.theme;
		// Indent: 1 space base + 2 per depth level
		const indent = " " + "  ".repeat(fn.depth);
		const check = picked ? t.fg("success", "✔ ") : "  ";

		if (fn.symbol) {
			const icon = KIND_ICON[fn.symbol.kind] || "·";
			const isType = fn.symbol.kind === "class" || fn.symbol.kind === "struct" || fn.symbol.kind === "enum";
			const kindColor = isType ? "warning" : "accent";
			const lineNum = t.fg("dim", " :" + fn.symbol.line);
			const nameStyle = picked ? t.fg("success", fn.symbol.name) : t.fg("text", fn.symbol.name);
			return truncateToWidth(
				`${indent}${check}${t.fg(kindColor as any, icon)} ${nameStyle}${lineNum}`,
				width,
			);
		}

		const tn = fn.treeNode!;

		if (tn.isDir) {
			if (tn.name === "..") {
				return truncateToWidth(`${indent}${t.fg("muted", "←")} ${t.fg("muted", "..")}`, width);
			}
			const arrow = tn.expanded ? t.fg("accent", "▾") : t.fg("muted", "▸");
			const dirName = t.fg("accent", t.bold(tn.name + "/"));
			return truncateToWidth(`${indent}${arrow} ${dirName}`, width);
		}

		// File
		if (tn.loading) {
			return truncateToWidth(`${indent}${t.fg("warning", "⟳")} ${t.fg("muted", tn.name)}`, width);
		}

		if (tn.hasParser) {
			const arrow = tn.expanded ? t.fg("muted", "▾") : t.fg("dim", "▸");
			const nameStyle = picked ? t.fg("success", tn.name) : t.fg("text", tn.name);
			return truncateToWidth(`${indent}${arrow} ${check}${nameStyle}`, width);
		}

		// Plain file (no parser)
		const nameStyle = picked ? t.fg("success", tn.name) : t.fg("dim", tn.name);
		return truncateToWidth(`${indent}  ${check}${nameStyle}`, width);
	}

	invalidate() {
		this.cachedLines = null;
		this.cachedWidth = 0;
	}
}

// ── Utility ─────────────────────────────────────────────────────────────

function padLine(text: string, width: number): string {
	const vw = visibleWidth(text);
	if (vw >= width) return truncateToWidth(text, width);
	return text + " ".repeat(width - vw);
}

// ── Shared overlay config ───────────────────────────────────────────────
const OVERLAY_OPTS = {
	overlay: true as const,
	overlayOptions: {
		anchor: "right-center" as const,
		width: "40%",
		minWidth: 28,
		maxHeight: "100%",
		margin: { top: 0, right: 0, bottom: 0, left: 0 },
	},
};

// ── Extension entry point ───────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	let tsInfo: TsInfo = { nvimPath: null, parsers: new Set() };

	pi.on("session_start", async (_event, ctx) => {
		tsInfo = detectTreesitter();
		fzfPath = detectFzf();
		const parts: string[] = [];
		if (tsInfo.parsers.size > 0) parts.push(`ts:${tsInfo.parsers.size}`);
		if (fzfPath) parts.push("fzf");
		if (parts.length > 0) {
			ctx.ui.setStatus(
				"file-tree",
				ctx.ui.theme.fg("dim", `🌳 ${parts.join(" ")}`),
			);
		}
	});

	pi.registerCommand("files", {
		description: "Open file-tree aside with treesitter symbol support. Usage: /files [relative/path]",
		getArgumentCompletions(prefix: string) {
			try {
				const base = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "";
				const dir = join(process.cwd(), base);
				const entries = readdirSync(dir)
					.filter((n) => {
						if (IGNORED.has(n) || n.startsWith(".")) return false;
						try { return statSync(join(dir, n)).isDirectory(); } catch { return false; }
					})
					.map((n) => ({ value: base + n + "/", label: base + n + "/" }))
					.filter((i) => i.value.startsWith(prefix));
				return entries.length > 0 ? entries : null;
			} catch { return null; }
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const arg = args.trim().replace(/^\/+|\/+$/g, "");
			let root = ctx.cwd;

			if (arg) {
				// Arg given — resolve it, using fzf fuzzy match if available
				const candidate = join(ctx.cwd, arg);
				try {
					if (statSync(candidate).isDirectory()) {
						root = candidate;
					} else {
						ctx.ui.notify(`Not a directory: ${arg}`, "warning");
						return;
					}
				} catch {
					// Exact path failed — try fzf fuzzy match
					if (fzfPath) {
						const dirs = listDirs(ctx.cwd);
						const matches = fzfFilter(dirs, arg);
						if (matches.length > 0) {
							const best = matches[0];
							root = best === "." ? ctx.cwd : join(ctx.cwd, best);
						} else {
							ctx.ui.notify(`No match for: ${arg}`, "error");
							return;
						}
					} else {
						ctx.ui.notify(`Path not found: ${arg}`, "error");
						return;
					}
				}
			} else if (fzfPath) {
				// No arg + fzf available — show fuzzy directory picker
				const dirs = listDirs(ctx.cwd);
				const picked = await ctx.ui.custom<string | null>(
					(tui, theme, _kb, done) => {
						const picker = new FzfDirPicker(tui, theme, dirs, done);
						return {
							render: (w: number) => picker.render(w),
							invalidate: () => picker.invalidate(),
							handleInput: (data: string) => picker.handleInput(data),
						};
					},
					{
						overlay: true,
						overlayOptions: {
							anchor: "center" as const,
							width: "50%",
							minWidth: 30,
							maxHeight: "60%",
						},
					},
				);
				if (picked === null) return; // user cancelled
				root = picked === "." ? ctx.cwd : join(ctx.cwd, picked);
			}

			const cwd = root;

			// Re-detect parsers each time the aside opens (picks up newly installed grammars)
			tsInfo = detectTreesitter();

			const result = await ctx.ui.custom<string[]>(
				(tui, theme, _kb, done) => {
					const comp = new FileTreeComponent(tui, theme, cwd, tsInfo, done);
					return {
						render: (w: number) => comp.render(w),
						invalidate: () => comp.invalidate(),
						handleInput: (data: string) => {
							comp.handleInput(data);
						},
					};
				},
				OVERLAY_OPTS,
			);

			if (result && result.length > 0) {
				const existing = ctx.ui.getEditorText().trim();
				const text = result.join(" ");
				ctx.ui.setEditorText(existing ? `${existing} ${text}` : text);
				ctx.ui.notify(`${result.length} item(s) added to prompt`, "info");
			}
		},
	});

	pi.registerShortcut("alt+c", {
		description: "Open file-tree aside",
		handler: async (ctx) => {
			const cwd = ctx.cwd;
			tsInfo = detectTreesitter();
			const result = await ctx.ui.custom<string[]>(
				(tui, theme, _kb, done) => {
					const comp = new FileTreeComponent(tui, theme, cwd, tsInfo, done);
					return {
						render: (w: number) => comp.render(w),
						invalidate: () => comp.invalidate(),
						handleInput: (data: string) => comp.handleInput(data),
					};
				},
				OVERLAY_OPTS,
			);
			if (result && result.length > 0) {
				const existing = ctx.ui.getEditorText().trim();
				const text = result.join(" ");
				ctx.ui.setEditorText(existing ? `${existing} ${text}` : text);
				ctx.ui.notify(`${result.length} item(s) added to prompt`, "info");
			}
		},
	});
}
