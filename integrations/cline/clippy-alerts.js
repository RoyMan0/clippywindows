/**
 * Clippy alerts for Cline (clippy-cline v2)
 *
 * A Cline plugin (Cline 4.x loads every .js in ~/.cline/plugins) that tells
 * Clippy when a Cline task needs you, so Clippy pops up the way it does for
 * Claude Code: Cline waiting for you to approve a tool, asking a question, or
 * finished. It also keeps the buddy's activity line current.
 *
 * Alerts only. Cline answers approvals and questions in its own panel and lets
 * a plugin hook take at most 3 seconds, so Clippy can't hold an approval open
 * the way it does for Claude — its cards say "go to VS Code" instead.
 *
 * How "waiting for approval" is seen: for each turn Cline first prepares every
 * tool call — runs plugins' beforeTool hooks, then, only if the tool needs
 * approval, waits for your click — and only then runs them, one after
 * another. So once a tool has been prepared, the next beforeTool or any
 * tool starting means Cline got its answer; nothing for APPROVAL_WAIT_MS
 * means it is asking you. Auto-approved tools never alert, even when the one
 * ahead of them runs for minutes.
 *
 * Where it sends: to Clippy on this computer (127.0.0.1:43117), or — on a
 * remote machine set up with Clippy's bridge (~/.clippy-relay/key exists) —
 * to the Clippy Bridge of the VS Code window this Cline runs in, which carries
 * it to Clippy on your computer. Every hook returns at once; a send that
 * fails is dropped. Nothing ever leaves the machine except over that bridge.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const APPROVAL_WAIT_MS = 1500;
const SEND_TIMEOUT_MS = 5000;
const MAX_QUEUED = 50;
const CLIPPY_PORT = Number(process.env.CLIPPY_PORT) || 43117;
const RELAY_PORT = 43118;
const RELAY_DIR = process.env.CLIPPY_RELAY_DIR || path.join(os.homedir(), ".clippy-relay");

let workspaceRoot = "";
// sessionId -> the tool Cline is preparing: { timer, alerted }
const preparing = new Map();

/* ---------------- where to send ---------------- */

function readKey() {
	try {
		return fs.readFileSync(path.join(RELAY_DIR, "key"), "utf8").trim();
	} catch {
		return "";
	}
}

function parentOf(pid) {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || 0;
	} catch {
		return 0;
	}
}

/** The bridge port of the VS Code window this process runs under (see relay/hook.sh). */
function windowPort() {
	let pid = process.pid;
	for (let i = 0; i < 30 && pid > 1; i++) {
		try {
			const port = Number(fs.readFileSync(path.join(RELAY_DIR, "hosts", String(pid)), "utf8").trim());
			if (port > 0) return port;
		} catch {}
		pid = parentOf(pid);
	}
	return RELAY_PORT;
}

function target() {
	const key = readKey();
	if (key) return { port: windowPort(), headers: { "X-Clippy-Relay-Key": key } };
	return { port: CLIPPY_PORT, headers: {} };
}

/**
 * One message to Clippy. Resolves when Clippy has taken it (or it couldn't
 * be reached); never rejects. Through the bridge it asks to be held until
 * Clippy itself has answered, so "delivered" means delivered, not queued.
 */
function post(event, payload, query) {
	return new Promise((resolve) => {
		try {
			const { port, headers } = target();
			const relayed = Boolean(headers["X-Clippy-Relay-Key"]);
			const body = JSON.stringify({ cwd: workspaceRoot || process.cwd(), ...payload });
			const q = [query, "source=cline", relayed ? "hold=1" : ""].filter(Boolean).join("&");
			const req = http.request(
				{
					host: "127.0.0.1",
					port,
					method: "POST",
					path: `/hook/${event}?${q}`,
					headers: {
						...headers,
						"Content-Type": "application/json",
						"X-Clippy-Hook": "#clippy",
						// Cline lives in VS Code's panel: Clippy then finds the window by
						// its folder and never types into it.
						"X-Clippy-Term": "vscode",
						"X-Clippy-Entrypoint": "cline-vscode",
					},
					timeout: SEND_TIMEOUT_MS,
				},
				(res) => {
					res.resume();
					res.on("end", resolve);
					res.on("error", resolve);
				},
			);
			req.on("timeout", () => req.destroy());
			req.on("error", resolve);
			req.on("close", resolve);
			req.end(body);
		} catch {
			resolve();
		}
	});
}

/**
 * Messages go one at a time, in order. Sent side by side they could overtake
 * each other — through the bridge especially — and a late "tool finished"
 * landing after "Cline finished" put the buddy away a second after it
 * popped up. Hooks still return at once: only this queue waits.
 */
let queue = Promise.resolve();
let queued = 0;
function send(event, payload, query = "") {
	if (queued >= MAX_QUEUED) return; // Clippy (or the bridge) isn't answering: drop, don't pile up
	queued++;
	queue = queue
		.then(() => post(event, payload, query))
		.finally(() => {
			queued--;
		});
}

/* ---------------- describing what Cline wants ---------------- */

const clip = (s, n = 160) => {
	const t = String(s ?? "").replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** run_commands takes many shapes: a list of strings, {command, args} entries, one command, a bare string. */
function commandsOf(input) {
	const one = (c) =>
		typeof c === "string" ? c : c && typeof c === "object" ? [c.command, ...(Array.isArray(c.args) ? c.args : [])].filter(Boolean).join(" ") : "";
	let list;
	if (Array.isArray(input)) list = input;
	else if (typeof input === "string") list = [input];
	else if (input && "commands" in input) list = Array.isArray(input.commands) ? input.commands : [input.commands];
	else if (input?.command) list = [input];
	else if (input?.cmd) list = [input.cmd];
	else list = [];
	return list.map(one).filter(Boolean);
}

function patchedFile(input) {
	const text = typeof input === "string" ? input : String(input?.input ?? input?.patch ?? "");
	const m = text.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m);
	return m ? m[1].trim() : "";
}

function firstUrl(input) {
	if (Array.isArray(input?.requests)) return String(input.requests[0]?.url || "");
	return String(input?.url || "");
}

function describe(toolName, input) {
	switch (toolName) {
		case "run_commands": {
			const cmds = commandsOf(input);
			return cmds.length ? `run \`${clip(cmds.join(" && "), 140)}\`` : "run a command";
		}
		case "editor":
			return input?.path ? `edit ${clip(path.basename(String(input.path)), 80)}` : "edit a file";
		case "apply_patch": {
			const file = patchedFile(input);
			return file ? `edit ${clip(path.basename(file), 80)}` : "apply a patch";
		}
		case "fetch_web_content": {
			const url = firstUrl(input);
			return url ? `fetch ${clip(url, 100)}` : "fetch a web page";
		}
		case "read_files":
			return "read files";
		case "search_codebase":
			return "search the code";
		case "skills":
			return input?.skill ? `use the ${clip(input.skill, 40)} skill` : "use a skill";
		default:
			return `use ${toolName}`;
	}
}

/**
 * The tool as Clippy's activity line knows it ("Running: npm test", "Editing
 * app.js"), with Cline's own name kept alongside.
 */
function asClippyTool(toolName, input) {
	switch (toolName) {
		case "run_commands":
			return { tool_name: "Bash", tool_input: { command: commandsOf(input).join(" && ") } };
		case "editor":
			return { tool_name: "Edit", tool_input: { file_path: String(input?.path || "") } };
		case "apply_patch":
			return { tool_name: "Edit", tool_input: { file_path: patchedFile(input) } };
		case "fetch_web_content":
			return { tool_name: "WebFetch", tool_input: { url: firstUrl(input) } };
		default:
			return { tool_name: toolName, tool_input: {} };
	}
}

const sessionOf = (snapshot) => String(snapshot?.conversationId || snapshot?.runId || snapshot?.agentId || "cline");

/* ---------------- the plugin ---------------- */

const plugin = {
	name: "clippy-alerts",
	manifest: { capabilities: ["hooks"] },

	setup(_api, ctx) {
		workspaceRoot = ctx?.workspaceInfo?.rootPath || workspaceRoot;
	},

	hooks: {
		beforeRun(ctx) {
			const sessionId = sessionOf(ctx?.snapshot);
			donePreparing(sessionId);
			// A new prompt (or a resumed task): whatever was waiting is moot.
			send("UserPromptSubmit", { session_id: sessionId, hook_event_name: "UserPromptSubmit" });
		},

		beforeTool({ snapshot, toolCall, input }) {
			const sessionId = sessionOf(snapshot);
			const toolName = String(toolCall?.toolName || "tool");
			// The tool prepared before this one has had its answer.
			donePreparing(sessionId);

			if (toolName === "ask_question") {
				const options = Array.isArray(input?.options) ? ` (${input.options.map((o) => clip(o, 40)).join(" / ")})` : "";
				send(
					"Notification",
					{
						session_id: sessionId,
						hook_event_name: "Notification",
						message: `Cline is asking: ${clip(input?.question, 200)}${options}`,
					},
					"kind=question",
				);
				return undefined;
			}

			send("PreToolUse", { session_id: sessionId, hook_event_name: "PreToolUse", cline_tool: toolName, ...asClippyTool(toolName, input) });

			const entry = { alerted: false, timer: null };
			entry.timer = setTimeout(() => {
				if (preparing.get(sessionId) !== entry) return;
				entry.alerted = true;
				send(
					"Notification",
					{
						session_id: sessionId,
						hook_event_name: "Notification",
						message: `Cline wants to ${describe(toolName, input)} — approve it in VS Code`,
					},
					"kind=permission_prompt",
				);
			}, APPROVAL_WAIT_MS);
			entry.timer.unref?.();
			preparing.set(sessionId, entry);
			return undefined;
		},

		onEvent(event) {
			const type = event?.type;
			if (type !== "tool-started" && type !== "tool-finished") return;
			const sessionId = sessionOf(event.snapshot);
			// Cline prepares (and asks about) every tool of a turn before it
			// runs the first, so any tool starting means no question is open.
			donePreparing(sessionId);
			const name = event?.toolCall?.toolName;
			if (type === "tool-finished" && name && name !== "ask_question") {
				send("PostToolUse", {
					session_id: sessionId,
					hook_event_name: "PostToolUse",
					cline_tool: name,
					...asClippyTool(name, event.toolCall.input),
					tool_response: {},
				});
			}
		},

		afterRun({ result, snapshot }) {
			const sessionId = sessionOf(snapshot);
			donePreparing(sessionId, { quiet: true });
			if (result?.status !== "completed") return;
			send("Stop", {
				session_id: sessionId,
				hook_event_name: "Stop",
				last_assistant_message: String(result?.outputText || "").slice(0, 4000),
			});
		},
	},
};

/**
 * Cline is past the tool it was preparing: answered, auto-approved, or the
 * run moved on. An approval alert already showing goes away.
 */
function donePreparing(sessionId, { quiet = false } = {}) {
	const entry = preparing.get(sessionId);
	if (!entry) return;
	clearTimeout(entry.timer);
	preparing.delete(sessionId);
	if (entry.alerted && !quiet) send("UserPromptSubmit", { session_id: sessionId, hook_event_name: "UserPromptSubmit" });
}

export { plugin };
export default plugin;
