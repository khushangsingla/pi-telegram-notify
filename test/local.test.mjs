import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	loadExtensions,
	discoverAndLoadExtensions,
} from "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";

const entryPoint = fileURLToPath(new URL("../index.ts", import.meta.url));
const extensionDir = dirname(entryPoint);
const telegramUrl = "https://api.telegram.org/bottest-token/sendMessage";
const webhookUrl = "https://notify.example.test/hook";

async function fixture(t, config = {}) {
	const env = {
		PI_NOTIFY_TELEGRAM_TOKEN: "test-token",
		PI_NOTIFY_TELEGRAM_CHAT_ID: "test-chat",
		PI_NOTIFY_WEBHOOK_URL: webhookUrl,
		PI_NOTIFY_PROJECT_IDENTIFIER: undefined,
		PI_SUBAGENT_CHILD: undefined,
		...config,
	};
	const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, options) => {
		requests.push({ url, ...options, payload: JSON.parse(options.body) });
		return { ok: true, status: 200 };
	});
	const load = async () => {
		const result = await loadExtensions([entryPoint], process.cwd());
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
		return result.extensions[0];
	};
	const extension = await load();
	const notices = [];
	const ctx = {
		sessionManager: {
			getSessionId: () => "session-123",
			getSessionName: () => "Test session",
			getCwd: () => "/test/project",
			getBranch: () => [{}, {}],
		},
		ui: { notify: (message, level) => notices.push({ message, level }) },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getSystemPrompt: () => "Main assistant",
	};
	const emit = async (name, event = {}, target = extension) => {
		for (const handler of target.handlers.get(name) ?? []) await handler(event, ctx);
	};
	const command = async (args = "", target = extension) => {
		await target.commands.get("notify").handler(args, ctx);
	};
	return { extension, load, ctx, requests, notices, emit, command };
}

const question = (toolCallId = "ask-1", args = { question: "Continue?" }) => ({
	toolName: "ask_user", toolCallId, args,
});

test("directory entry point is discovered once, including an explicit path", async (t) => {
	await fixture(t);
	const root = await mkdtemp(join(tmpdir(), "telegram-notify-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const project = join(root, "project");
	const agentDir = join(root, "agent");
	await mkdir(project, { recursive: true });
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	await symlink(extensionDir, join(agentDir, "extensions", "telegram-notify"), "dir");
	const result = await discoverAndLoadExtensions([entryPoint], project, agentDir);
	assert.deepEqual(result.errors, []);
	assert.equal(result.extensions.length, 1);
	assert.ok(result.extensions[0].commands.has("notify"));
});

test("configured notifications default to disabled and make no HTTP requests", async (t) => {
	const { emit, command, requests, notices } = await fixture(t);
	await command();
	assert.match(notices.at(-1).message, /disabled/);
	await emit("agent_settled", { aborted: false });
	await emit("tool_execution_start", question());
	assert.deepEqual(requests, []);
});

test("on enables both destinations and off disables both triggers", async (t) => {
	const { emit, command, requests, notices } = await fixture(t);
	await command(" ON ");
	await emit("agent_settled", { aborted: false });
	assert.deepEqual(requests.map((request) => request.url), [telegramUrl, webhookUrl]);
	const telegram = requests[0].payload;
	assert.equal(telegram.chat_id, "test-chat");
	assert.equal(telegram.disable_web_page_preview, true);
	assert.match(telegram.text, /Session: Test session \(session-123\)/);
	assert.match(telegram.text, /CWD: \/test\/project\nBranch length: 2/);
	assert.match(telegram.text, /Pi is ready for more input/);
	const webhook = requests[1].payload;
	assert.equal(webhook.message, telegram.text);
	assert.equal(webhook.sessionId, "session-123");
	assert.equal(webhook.sessionName, "Test session");
	assert.equal(webhook.branchLength, 2);
	assert.equal(webhook.eventAborted, false);
	assert.ok(!Number.isNaN(Date.parse(webhook.timestamp)));
	await command("status");
	assert.match(notices.at(-1).message, /enabled/);
	await command("off");
	await emit("agent_settled", { aborted: false });
	await emit("tool_execution_start", question());
	assert.equal(requests.length, 2);
});

test("enable/disable aliases and invalid arguments preserve the toggle", async (t) => {
	const { command, notices } = await fixture(t);
	await command("enable");
	await command("invalid");
	assert.deepEqual(notices.at(-1), { message: "Usage: /notify [on|off|status]", level: "warning" });
	await command("status");
	assert.match(notices.at(-1).message, /enabled/);
	await command("disable");
	await command();
	assert.match(notices.at(-1).message, /disabled/);
});

test("a fresh instance starts disabled without sharing pending ask_user calls", async (t) => {
	const { command, emit, load, requests, notices } = await fixture(t);
	await command("on");
	await emit("tool_execution_start", question());
	const fresh = await load();
	await command("status", fresh);
	assert.match(notices.at(-1).message, /disabled/);
	await emit("agent_settled", { aborted: false }, fresh);
	await emit("tool_execution_start", question(), fresh);
	assert.equal(requests.length, 2);
	await command("on", fresh);
	await emit("tool_execution_start", question(), fresh);
	assert.equal(requests.length, 4);
});

test("ask_user includes context/options, deduplicates, and clears at tool end", async (t) => {
	const { command, emit, requests } = await fixture(t);
	await command("on");
	const event = question("ask-1", {
		question: "Choose a destination",
		context: "A decision is needed.",
		options: ["One", { title: "Two", description: "Second choice" }],
	});
	await emit("tool_execution_start", event);
	await emit("tool_execution_start", event);
	assert.equal(requests.length, 2);
	assert.match(requests[0].payload.text, /Question Choose a destination/);
	assert.match(requests[0].payload.text, /Context: A decision is needed\./);
	assert.match(requests[0].payload.text, /Options:\n- One\n- Two — Second choice/);
	assert.equal(requests[1].payload.notificationType, "ask_user");
	assert.equal(requests[1].payload.toolCallId, "ask-1");
	await emit("tool_execution_end", { toolName: "ask_user", toolCallId: "ask-1" });
	await emit("tool_execution_start", event);
	assert.equal(requests.length, 4);
	await emit("tool_execution_start", { toolName: "bash", toolCallId: "bash-1" });
	assert.equal(requests.length, 4);
});

test("ask_user handles freeform, batches, and malformed inputs", async (t) => {
	const { command, emit, requests } = await fixture(t);
	await command("on");
	await emit("tool_execution_start", question("freeform", { question: "Your thoughts?" }));
	assert.match(requests[0].payload.text, /Question Your thoughts\?/);
	await emit("tool_execution_start", question("batch", {
		question: "Two decisions",
		questions: [{ question: "First?" }, { question: "Second?", options: [true, 3] }],
	}));
	assert.match(requests[2].payload.text, /Two decisions\nPi is waiting for answers to 2 question\(s\):\n1\. First\?\n2\. Second\?/);
	assert.match(requests[2].payload.text, /Options:\n- true\n- 3/);
	await emit("tool_execution_start", question("invalid", null));
	assert.match(requests[4].payload.text, /Pi is waiting for your input via ask_user\./);
});

test("ready notifications skip aborted, busy, pending, and subagent contexts", async (t) => {
	const { command, emit, ctx, requests } = await fixture(t);
	await command("on");
	await emit("agent_settled", { aborted: true });
	ctx.isIdle = () => false;
	await emit("agent_settled", { aborted: false });
	ctx.isIdle = () => true;
	ctx.hasPendingMessages = () => true;
	await emit("agent_settled", { aborted: false });
	ctx.hasPendingMessages = () => false;
	ctx.getSystemPrompt = () => "<active_agent name=\"worker\">";
	await emit("agent_settled", { aborted: false });
	ctx.getSystemPrompt = () => "Main assistant";
	process.env.PI_SUBAGENT_CHILD = "1";
	await emit("agent_settled", { aborted: false });
	assert.deepEqual(requests, []);
	delete process.env.PI_SUBAGENT_CHILD;
	await emit("agent_settled", { aborted: false });
	assert.equal(requests.length, 2);
});

test("background runs suppress ready notifications until completion notices arrive", async (t) => {
	const { command, emit, requests } = await fixture(t);
	await command("on");
	for (const asyncId of ["run-1", "run-2"]) {
		await emit("tool_execution_end", { toolName: "subagent", result: { details: { asyncId } } });
	}
	await emit("agent_settled", { aborted: false });
	assert.deepEqual(requests, []);
	await emit("message_start", {
		message: { customType: "subagent-notify", details: { runs: [{ runId: "run-1" }] } },
	});
	await emit("agent_settled", { aborted: false });
	assert.deepEqual(requests, []);
	await emit("message_start", {
		message: {
			content: [{ text: '<pi_subagents_notice type="subagent-notify">Done</pi_subagents_notice>' }],
			details: { childRuns: [{ workflowRunId: "run-2" }] },
		},
	});
	await emit("agent_settled", { aborted: false });
	assert.equal(requests.length, 2);
});

for (const [name, config, urls] of [
	["webhook-only", { PI_NOTIFY_TELEGRAM_TOKEN: undefined }, [webhookUrl]],
	["Telegram-only", { PI_NOTIFY_WEBHOOK_URL: undefined }, [telegramUrl]],
	["missing Telegram chat", { PI_NOTIFY_TELEGRAM_CHAT_ID: undefined }, [webhookUrl]],
	["unconfigured", { PI_NOTIFY_TELEGRAM_TOKEN: undefined, PI_NOTIFY_WEBHOOK_URL: undefined }, []],
]) {
	test(`${name} configuration skips missing destinations`, async (t) => {
		const { command, emit, requests } = await fixture(t, config);
		await command("on");
		await emit("agent_settled", { aborted: false });
		assert.deepEqual(requests.map((request) => request.url), urls);
	});
}

test("project identifier overrides the display name while preserving session metadata", async (t) => {
	const { command, emit, requests } = await fixture(t, { PI_NOTIFY_PROJECT_IDENTIFIER: " My project " });
	await command("on");
	await emit("agent_settled", { aborted: false });
	assert.match(requests[0].payload.text, /Session: My project \(session-123\)/);
	assert.equal(requests[1].payload.projectIdentifier, "My project");
	assert.equal(requests[1].payload.sessionName, "Test session");
});

test("delivery errors are logged without preventing the other destination", async (t) => {
	const { command, emit } = await fixture(t);
	const urls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		urls.push(url);
		return { ok: url !== telegramUrl, status: url === telegramUrl ? 500 : 200 };
	});
	const errors = [];
	t.mock.method(console, "error", (...args) => errors.push(args));
	await command("on");
	await emit("agent_settled", { aborted: false });
	assert.deepEqual(urls, [telegramUrl, webhookUrl]);
	assert.equal(errors.length, 1);
	assert.match(errors[0][1].message, /Telegram notification failed \(500\)/);
});
